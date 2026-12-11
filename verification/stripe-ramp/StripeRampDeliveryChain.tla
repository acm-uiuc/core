-------------------- MODULE StripeRampDeliveryChain --------------------
(***************************************************************************
 * Formal model of the fixed worker lease, continuation chain, early-duplicate
 * stand-down, and operator reconciliation notification delivery:
 *
 *   - src/api/functions/ramp/settlement.ts:
 *       acquireSettlementLease throw on contention (L978-989)
 *       early duplicate stand-down when state /= resolved and
 *         now < continuationDueAt - CONTINUATION_EARLY_TOLERANCE_MS (L996-1007)
 *       stepResolved (L276-313) & clear continuationDueAt on done (L1068-1072)
 *       finally releaseSettlementLease (L1110-1126)
 *   - src/api/functions/ramp/records.ts:
 *       acquireSettlementLease (L672-708)
 *       releaseSettlementLease (L711-745)
 *       resolvePending / finishApplying atomic REMOVE continuationDueAt
 *       enqueueStripeLinkSettlement (L634-668, no continuation flag)
 *   - src/api/routes/stripe.ts:
 *       webhook enqueue settlement message (L1019-1025)
 *   - src/api/README.md:
 *       operator reconciliation (L144-165: bumps outcomeVersion 1 -> 2 and
 *       enqueues a settlement SQS message)
 ***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS
  Workers,        \* e.g. {"w1"} or {"w1", "w2"}
  NoticeDelay,    \* Scaled 10-min notice delay (e.g. 2)
  LeaseDuration,  \* Scaled localDeadline + 1s (e.g. 1)
  ChainStaleMs,   \* Retained for cfg compatibility (unused after removing 20m blackout)
  MaxTime         \* Clock bound (e.g. 6)

NONE == "NONE"

VARIABLES
  now,

  \* DynamoDB settlement record fields relevant to lease/chain/delivery
  sPhase,             \* "pending_init" | "waiting_notice" | "resolved_unconf" | "resolved_final"
  notBefore,          \* Int (-1 until waiting_notice)
  outcomeVersion,     \* 0..2
  emailQueuedVer,     \* 0..2
  leaseId,            \* Workers \cup {NONE}
  leaseUntil,         \* Int (-1 when no lease)
  continuationDueAt,  \* Int (-1 when unset or cleared on resolution/done)

  \* Reliable SQS queue of pending messages for this single settlement.
  \* Each message is a record [dueAt: 0..MaxTime] (no continuation flag needed).
  sqsQueue,

  \* Active worker state
  \*   "idle"
  \*   "acquired"         : acquired lease, about to run pass 0
  \*   "resolved_checked" : sent email for outcomeVersion, about to return &
  \*                        execute finally { releaseSettlementLease(..., null) }
  wState,
  wReadVer,           \* [Workers -> 0..2]

  \* Operator reconciliation happened (at most once)
  reconciled

vars == <<
  now, sPhase, notBefore, outcomeVersion, emailQueuedVer,
  leaseId, leaseUntil, continuationDueAt, sqsQueue,
  wState, wReadVer, reconciled
>>

-----------------------------------------------------------------------------
Init ==
  /\ now = 0
  /\ sPhase = "pending_init"
  /\ notBefore = -1
  /\ outcomeVersion = 0
  /\ emailQueuedVer = 0
  /\ leaseId = NONE
  /\ leaseUntil = -1
  /\ continuationDueAt = -1
  /\ sqsQueue = {[dueAt |-> 0]}
  /\ wState = [w \in Workers |-> "idle"]
  /\ wReadVer = [w \in Workers |-> 0]
  /\ reconciled = FALSE

-----------------------------------------------------------------------------
Tick ==
  /\ now < MaxTime
  /\ now' = now + 1
  /\ UNCHANGED <<
       sPhase, notBefore, outcomeVersion, emailQueuedVer,
       leaseId, leaseUntil, continuationDueAt, sqsQueue,
       wState, wReadVer, reconciled
     >>

\* Guard: Worker does NOT stand down at settlement.ts:996-1007
\* Stand-down applies ONLY when state /= resolved AND continuationDueAt is strictly
\* in the future (now < continuationDueAt - tolerance).
PassesStandDownCheck ==
  sPhase \in {"resolved_unconf", "resolved_final"} \/ continuationDueAt = -1 \/ now >= continuationDueAt

(* Worker dequeues a due message and acquires the settlement lease
 * Mapped to settlement.ts:978-989 & records.ts:672-708 *)
ActDequeueAndAcquireLease ==
  \E w \in Workers, msg \in sqsQueue :
    /\ wState[w] = "idle"
    /\ msg.dueAt <= now
    /\ (leaseUntil = -1 \/ leaseUntil < now)
    /\ leaseId' = w
    /\ leaseUntil' = now + LeaseDuration
    /\ wState' = [wState EXCEPT ![w] = "acquired"]
    /\ sqsQueue' = sqsQueue \ {msg}
    /\ UNCHANGED <<
         now, sPhase, notBefore, outcomeVersion, emailQueuedVer,
         continuationDueAt, wReadVer, reconciled
       >>

(* Worker dequeues a due message while another worker holds the lease:
 * settlement.ts:986-989 THROWS so SQS retries after visibility timeout
 * (represented by re-making the message due at now + LeaseDuration + 1,
 * clamped to MaxTime, rather than deleting/ACKing it!). *)
ActDequeueLeaseHeldThrowAndRetry ==
  \E w \in Workers, msg \in sqsQueue :
    /\ wState[w] = "idle"
    /\ msg.dueAt <= now
    /\ ~(leaseUntil = -1 \/ leaseUntil < now)
    /\ LET retryAt == IF now + LeaseDuration + 1 <= MaxTime THEN now + LeaseDuration + 1 ELSE MaxTime IN
       sqsQueue' = (sqsQueue \ {msg}) \cup {[dueAt |-> retryAt]}
    /\ UNCHANGED <<
         now, sPhase, notBefore, outcomeVersion, emailQueuedVer,
         leaseId, leaseUntil, continuationDueAt, wState, wReadVer, reconciled
       >>

(* Early duplicate stand-down: ONLY while unfinished (state /= resolved) and
 * continuationDueAt is still strictly in the future (settlement.ts:996-1007). *)
ActStandDownEarlyDuplicate ==
  \E w \in Workers :
    /\ wState[w] = "acquired"
    /\ ~PassesStandDownCheck
    /\ wState' = [wState EXCEPT ![w] = "idle"]
    /\ IF leaseId = w THEN
         /\ leaseId' = NONE
         /\ leaseUntil' = -1
       ELSE
         UNCHANGED <<leaseId, leaseUntil>>
    /\ UNCHANGED <<
         now, sPhase, notBefore, outcomeVersion, emailQueuedVer,
         continuationDueAt, sqsQueue, wReadVer, reconciled
       >>

(* Pending init -> queues 10m advance notice continuation & records continuationDueAt *)
ActScheduleAdvanceNoticeWait ==
  \E w \in Workers :
    /\ wState[w] = "acquired"
    /\ PassesStandDownCheck
    /\ sPhase = "pending_init"
    /\ LET due == IF now + NoticeDelay <= MaxTime THEN now + NoticeDelay ELSE MaxTime IN
       /\ sPhase' = "waiting_notice"
       /\ notBefore' = due
       /\ sqsQueue' = sqsQueue \cup {[dueAt |-> due]}
       /\ IF leaseId = w THEN
            /\ continuationDueAt' = due
            /\ leaseId' = NONE
            /\ leaseUntil' = -1
          ELSE
            UNCHANGED <<continuationDueAt, leaseId, leaseUntil>>
       /\ wState' = [wState EXCEPT ![w] = "idle"]
    /\ UNCHANGED <<now, outcomeVersion, emailQueuedVer, wReadVer, reconciled>>

(* Waiting notice & now < notBefore -> requeues continuation for notBefore *)
ActWaitBeforeNotBefore ==
  \E w \in Workers :
    /\ wState[w] = "acquired"
    /\ PassesStandDownCheck
    /\ sPhase = "waiting_notice"
    /\ now < notBefore
    /\ sqsQueue' = sqsQueue \cup {[dueAt |-> notBefore]}
    /\ IF leaseId = w THEN
         /\ continuationDueAt' = notBefore
         /\ leaseId' = NONE
         /\ leaseUntil' = -1
       ELSE
         UNCHANGED <<continuationDueAt, leaseId, leaseUntil>>
    /\ wState' = [wState EXCEPT ![w] = "idle"]
    /\ UNCHANGED <<now, sPhase, notBefore, outcomeVersion, emailQueuedVer, wReadVer, reconciled>>

(* Waiting notice & now >= notBefore -> resolves to credited or unconfirmed,
 * atomically REMOVING continuationDueAt (records.ts:849, 902), sends v1 email,
 * then enters resolved_checked before finally { releaseSettlementLease(..., null) }. *)
ActProcessDueAndResolve ==
  \E w \in Workers, outcome \in {"credited", "unconfirmed"} :
    /\ wState[w] = "acquired"
    /\ PassesStandDownCheck
    /\ sPhase = "waiting_notice"
    /\ now >= notBefore
    /\ sPhase' = IF outcome = "credited" THEN "resolved_final" ELSE "resolved_unconf"
    /\ outcomeVersion' = 1
    /\ emailQueuedVer' = 1
    /\ continuationDueAt' = -1
    /\ wState' = [wState EXCEPT ![w] = "resolved_checked"]
    /\ wReadVer' = [wReadVer EXCEPT ![w] = 1]
    /\ UNCHANGED <<now, notBefore, leaseId, leaseUntil, sqsQueue, reconciled>>

(* Resolved settlement (e.g. after reconciliation bumped outcomeVersion to 2):
 * NEVER skipped; sends email for current outcomeVersion and enters resolved_checked. *)
ActProcessResolvedEmail ==
  \E w \in Workers :
    /\ wState[w] = "acquired"
    /\ PassesStandDownCheck
    /\ sPhase \in {"resolved_unconf", "resolved_final"}
    /\ emailQueuedVer' = outcomeVersion
    /\ wState' = [wState EXCEPT ![w] = "resolved_checked"]
    /\ wReadVer' = [wReadVer EXCEPT ![w] = outcomeVersion]
    /\ UNCHANGED <<
         now, sPhase, notBefore, outcomeVersion, leaseId, leaseUntil,
         continuationDueAt, sqsQueue, reconciled
       >>

(* finally { releaseSettlementLease(..., null) } removes leaseId, leaseUntil,
 * and continuationDueAt (records.ts:711-745, settlement.ts:1071, 1110-1126). *)
ActReleaseLeaseOnReturn ==
  \E w \in Workers :
    /\ wState[w] = "resolved_checked"
    /\ IF leaseId = w THEN
         /\ leaseId' = NONE
         /\ leaseUntil' = -1
         /\ continuationDueAt' = -1
       ELSE
         UNCHANGED <<leaseId, leaseUntil, continuationDueAt>>
    /\ wState' = [wState EXCEPT ![w] = "idle"]
    /\ wReadVer' = [wReadVer EXCEPT ![w] = 0]
    /\ UNCHANGED <<
         now, sPhase, notBefore, outcomeVersion, emailQueuedVer,
         sqsQueue, reconciled
       >>

(* Operator reconciles unconfirmed -> v2 and enqueues settlement message
 * per src/api/README.md:144-165. *)
OperatorReconcileAndEnqueue ==
  /\ ~reconciled
  /\ sPhase = "resolved_unconf"
  /\ outcomeVersion = 1
  /\ reconciled' = TRUE
  /\ sPhase' = "resolved_final"
  /\ outcomeVersion' = 2
  /\ sqsQueue' = sqsQueue \cup {[dueAt |-> now]}
  /\ UNCHANGED <<
       now, notBefore, emailQueuedVer, leaseId, leaseUntil,
       continuationDueAt, wState, wReadVer
     >>

\* Valid terminal stutter states: either credited/reconciled and all emails sent,
\* or unconfirmed (v1 email sent, waiting for operator — who may or may not act
\* before MaxTime) with no pending messages.
Done ==
  /\ sqsQueue = {}
  /\ \A w \in Workers : wState[w] = "idle"
  /\ sPhase \in {"resolved_unconf", "resolved_final"}
  /\ emailQueuedVer = outcomeVersion
  /\ UNCHANGED vars

-----------------------------------------------------------------------------
Next ==
  \/ Tick
  \/ ActDequeueAndAcquireLease
  \/ ActDequeueLeaseHeldThrowAndRetry
  \/ ActStandDownEarlyDuplicate
  \/ ActScheduleAdvanceNoticeWait
  \/ ActWaitBeforeNotBefore
  \/ ActProcessDueAndResolve
  \/ ActProcessResolvedEmail
  \/ ActReleaseLeaseOnReturn
  \/ OperatorReconcileAndEnqueue
  \/ Done

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* INVARIANTS *)

Quiescent ==
  /\ sqsQueue = {}
  /\ \A w \in Workers : wState[w] = "idle"

\* 1. Under reliable SQS, the protocol must NEVER become quiescent with
\*    unfinished financial work or an unsent outcome email!
NoOrphanedWork ==
  Quiescent =>
    /\ sPhase \in {"resolved_unconf", "resolved_final"}
    /\ emailQueuedVer = outcomeVersion

\* 2. After operator reconciliation (outcomeVersion = 2) enqueues the documented
\*    SQS message, the corrected v2 email must NEVER be dropped!
ReconciliationEmailNotDropped ==
  (reconciled /\ Quiescent) => emailQueuedVer = 2

=============================================================================
