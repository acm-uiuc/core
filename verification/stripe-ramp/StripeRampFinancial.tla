---------------------- MODULE StripeRampFinancial ----------------------
(***************************************************************************
 * Formal model of the Stripe-to-Ramp settlement financial state machine,
 * advance-notice coordination window, per-fund serialization, baseline
 * protection against stale Ramp reads, and operator pause/reconciliation.
 *
 * Strictly mapped to the current code in:
 *   - src/api/functions/ramp/records.ts
 *   - src/api/functions/ramp/settlement.ts
 *   - src/api/functions/ramp/client.ts
 *   - src/api/README.md (operator pause / manual edit / reconciliation)
 *
 * Every non-atomic I/O boundary (DynamoDB read -> Ramp API -> DynamoDB
 * conditional write / TransactWriteItems) is modeled as separate steps so
 * TLC explores every concurrent interleaving, crash, retry, stale Ramp
 * read-replica response, and ambiguous Ramp PATCH timeout/5xx.
 ***************************************************************************)
EXTENDS Integers, FiniteSets, TLC

CONSTANTS
  Payments,        \* e.g. {"p1", "p2"} targeting the same Ramp fund
  Workers,         \* e.g. {"w1", "w2"} concurrent worker invocations
  Operators,       \* e.g. {"op1"}
  NetP1,           \* Verified net cents for p1 (e.g. 10)
  NetP2,           \* Verified net cents for p2 (e.g. 20, or 0 for zero-net check)
  InitialLimit,    \* Initial Ramp fund limit, e.g. 100
  ManualEditDelta, \* Operator manual limit increase while paused, e.g. 5
  NoticeDelay,     \* Ten-minute advance-notice delay (scaled, e.g. 1)
  ApplyGrace,      \* 90-second applying grace period (scaled, e.g. 1)
  WaitDeadline,    \* Fixed one-hour pending wait deadline (scaled, e.g. 2)
  MaxTime          \* Clock bound (e.g. 3)

NONE == "NONE"

Net == [p \in Payments |-> IF p = "p1" THEN NetP1 ELSE NetP2]

WorkerSym == Permutations(Workers)

VARIABLES
  \* Discrete global clock (comparable UTC worker clocks, per README)
  now,

  \* Per-payment settlement record (STRIPE_LINK_SETTLEMENT#...)
  \* Mapped to stripeLinkSettlementSchema in src/api/functions/ramp/records.ts:113-229
  sState,             \* [Payments -> {"pending", "applying", "resolved"}]
  sProceeds,          \* [Payments -> {"none", "verified"}]
  sNoticeStatus,      \* [Payments -> {"none", "planned", "queued"}]
  sAnnouncedNotBefore,\* [Payments -> Int]  (-1 when none)
  sQueuedAt,          \* [Payments -> Int]  (-1 when not queued)
  sNotBefore,         \* [Payments -> Int]  (-1 when not queued)
  sOpTokenIssued,     \* [Payments -> BOOLEAN] whether beginUpdate issued an operationToken
  sPrevLimit,         \* [Payments -> Int]  (-1 when none)
  sNewLimit,          \* [Payments -> Int]  (-1 when none)
  sWriteStartedAt,    \* [Payments -> Int]  (-1 when none)
  sOutcome,           \* [Payments -> {"none","credited","fund_ineligible","unavailable","unconfirmed"}]
  sOutcomeVersion,    \* [Payments -> 0..2]
  sEmailQueuedVer,    \* [Payments -> 0..2]

  \* Per-fund control record (RAMP_FUND#...#CONTROL)
  \* Mapped to fundControlSchema in src/api/functions/ramp/records.ts:234-239
  ctrlActive,         \* Payments \cup {NONE}
  ctrlPause,          \* Operators \cup {NONE}
  ctrlBaseline,       \* Int (-1 when absent; lastConfirmedLimitCents)

  \* External Ramp fund state (authoritative limit vs lagging read replica)
  rampLimit,          \* Nat
  rampReplicaLimit,   \* Nat (can lag behind rampLimit)
  rampApplied,        \* [Payments -> BOOLEAN] whether Ramp actually applied PATCH
  patchDispatched,    \* [Payments -> Nat] count of PATCH HTTP requests sent

  \* Ghost accounting for operator manual edits
  manualDelta,        \* Nat
  manualEditDone,     \* BOOLEAN (at most 1 manual edit for finite state space)

  \* Concurrent worker local state (models split read->remote->write steps,
  \* overlapping workers after lease lapse, crashes, and late finalizers).
  \* wHasFreshToken[w] = TRUE iff w is the original invocation that won beginUpdate
  \* for wPay[w] (reset to FALSE on crash/exit, isomorphic to randomUUID()).
  wPay,               \* [Workers -> Payments \cup {NONE}]
  wPhase,             \* [Workers -> {"idle","validated","patching","patch_done","sending_email"}]
  wObsLimit,          \* [Workers -> Int]
  wHasFreshToken,     \* [Workers -> BOOLEAN]
  wPatchRes,          \* [Workers -> {"none","confirmed","rejected","unconfirmed"}]
  wEmailVer           \* [Workers -> 0..2]

vars == <<
  now, sState, sProceeds, sNoticeStatus, sAnnouncedNotBefore, sQueuedAt,
  sNotBefore, sOpTokenIssued, sPrevLimit, sNewLimit, sWriteStartedAt, sOutcome,
  sOutcomeVersion, sEmailQueuedVer, ctrlActive, ctrlPause, ctrlBaseline,
  rampLimit, rampReplicaLimit, rampApplied, patchDispatched,
  manualDelta, manualEditDone,
  wPay, wPhase, wObsLimit, wHasFreshToken, wPatchRes, wEmailVer
>>

-----------------------------------------------------------------------------
(* Helper: sum of Net[p] over a subset S of Payments *)
RECURSIVE SumNet(_)
SumNet(S) ==
  IF S = {} THEN 0
  ELSE LET p == CHOOSE x \in S : TRUE
       IN Net[p] + SumNet(S \ {p})

-----------------------------------------------------------------------------
Init ==
  /\ now = 0
  /\ sState = [p \in Payments |-> "pending"]
  /\ sProceeds = [p \in Payments |-> "none"]
  /\ sNoticeStatus = [p \in Payments |-> "none"]
  /\ sAnnouncedNotBefore = [p \in Payments |-> -1]
  /\ sQueuedAt = [p \in Payments |-> -1]
  /\ sNotBefore = [p \in Payments |-> -1]
  /\ sOpTokenIssued = [p \in Payments |-> FALSE]
  /\ sPrevLimit = [p \in Payments |-> -1]
  /\ sNewLimit = [p \in Payments |-> -1]
  /\ sWriteStartedAt = [p \in Payments |-> -1]
  /\ sOutcome = [p \in Payments |-> "none"]
  /\ sOutcomeVersion = [p \in Payments |-> 0]
  /\ sEmailQueuedVer = [p \in Payments |-> 0]
  /\ ctrlActive = NONE
  /\ ctrlPause = NONE
  /\ ctrlBaseline = -1
  /\ rampLimit = InitialLimit
  /\ rampReplicaLimit = InitialLimit
  /\ rampApplied = [p \in Payments |-> FALSE]
  /\ patchDispatched = [p \in Payments |-> 0]
  /\ manualDelta = 0
  /\ manualEditDone = FALSE
  /\ wPay = [w \in Workers |-> NONE]
  /\ wPhase = [w \in Workers |-> "idle"]
  /\ wObsLimit = [w \in Workers |-> -1]
  /\ wHasFreshToken = [w \in Workers |-> FALSE]
  /\ wPatchRes = [w \in Workers |-> "none"]
  /\ wEmailVer = [w \in Workers |-> 0]

-----------------------------------------------------------------------------
(* Time & Ramp read-replica progression *)

Tick ==
  /\ now < MaxTime
  /\ now' = now + 1
  /\ UNCHANGED <<
       sState, sProceeds, sNoticeStatus, sAnnouncedNotBefore, sQueuedAt,
       sNotBefore, sOpTokenIssued, sPrevLimit, sNewLimit, sWriteStartedAt,
       sOutcome, sOutcomeVersion, sEmailQueuedVer, ctrlActive, ctrlPause,
       ctrlBaseline, rampLimit, rampReplicaLimit, rampApplied, patchDispatched,
       manualDelta, manualEditDone,
       wPay, wPhase, wObsLimit, wHasFreshToken, wPatchRes, wEmailVer
     >>

\* Ramp read replica catches up to authoritative rampLimit
RampReplicaCatchUp ==
  /\ rampReplicaLimit # rampLimit
  /\ rampReplicaLimit' = rampLimit
  /\ UNCHANGED <<
       now, sState, sProceeds, sNoticeStatus, sAnnouncedNotBefore, sQueuedAt,
       sNotBefore, sOpTokenIssued, sPrevLimit, sNewLimit, sWriteStartedAt,
       sOutcome, sOutcomeVersion, sEmailQueuedVer, ctrlActive, ctrlPause,
       ctrlBaseline, rampLimit, rampApplied, patchDispatched,
       manualDelta, manualEditDone,
       wPay, wPhase, wObsLimit, wHasFreshToken, wPatchRes, wEmailVer
     >>

-----------------------------------------------------------------------------
(* Step 1: Persist verified Stripe proceeds once
 * Mapped to settlement.ts:558-614
 * Condition: #state = :pending AND attribute_not_exists(proceeds) *)
PersistProceeds(p) ==
  /\ now < WaitDeadline
  /\ sState[p] = "pending"
  /\ sProceeds[p] = "none"
  /\ sProceeds' = [sProceeds EXCEPT ![p] = "verified"]
  /\ UNCHANGED <<
       now, sState, sNoticeStatus, sAnnouncedNotBefore, sQueuedAt,
       sNotBefore, sOpTokenIssued, sPrevLimit, sNewLimit, sWriteStartedAt,
       sOutcome, sOutcomeVersion, sEmailQueuedVer, ctrlActive, ctrlPause,
       ctrlBaseline, rampLimit, rampReplicaLimit, rampApplied, patchDispatched,
       manualDelta, manualEditDone,
       wPay, wPhase, wObsLimit, wHasFreshToken, wPatchRes, wEmailVer
     >>

(* Step 2a: Plan Treasurer advance notice (positive net only)
 * Mapped to settlement.ts:615-644
 * Condition: #state = :pending AND proceeds.netCents > 0
 *            AND attribute_not_exists(advanceNotice)
 *            AND waitDeadline > announcedNotBefore *)
PlanAdvanceNotice(p) ==
  /\ now < WaitDeadline
  /\ sState[p] = "pending"
  /\ sProceeds[p] = "verified"
  /\ Net[p] > 0
  /\ sNoticeStatus[p] = "none"
  /\ now + NoticeDelay < WaitDeadline
  /\ sNoticeStatus' = [sNoticeStatus EXCEPT ![p] = "planned"]
  /\ sAnnouncedNotBefore' = [sAnnouncedNotBefore EXCEPT ![p] = now + NoticeDelay]
  /\ UNCHANGED <<
       now, sState, sProceeds, sQueuedAt, sNotBefore, sOpTokenIssued,
       sPrevLimit, sNewLimit, sWriteStartedAt, sOutcome, sOutcomeVersion,
       sEmailQueuedVer, ctrlActive, ctrlPause, ctrlBaseline, rampLimit,
       rampReplicaLimit, rampApplied, patchDispatched, manualDelta,
       manualEditDone, wPay, wPhase, wObsLimit, wHasFreshToken, wPatchRes,
       wEmailVer
     >>

(* Step 2b: Mark advance notice queued after SQS email acceptance
 * Mapped to settlement.ts:645-690
 * Condition: #state = :pending AND advanceNotice.status = :planned
 *            AND advanceNotice.announcedNotBefore = :announced *)
QueueAdvanceNotice(p) ==
  /\ now < WaitDeadline
  /\ sState[p] = "pending"
  /\ sNoticeStatus[p] = "planned"
  /\ LET nb == IF sAnnouncedNotBefore[p] >= now + NoticeDelay
               THEN sAnnouncedNotBefore[p]
               ELSE now + NoticeDelay
     IN
       /\ sNoticeStatus' = [sNoticeStatus EXCEPT ![p] = "queued"]
       /\ sQueuedAt' = [sQueuedAt EXCEPT ![p] = now]
       /\ sNotBefore' = [sNotBefore EXCEPT ![p] = nb]
  /\ UNCHANGED <<
       now, sState, sProceeds, sAnnouncedNotBefore, sOpTokenIssued,
       sPrevLimit, sNewLimit, sWriteStartedAt, sOutcome, sOutcomeVersion,
       sEmailQueuedVer, ctrlActive, ctrlPause, ctrlBaseline, rampLimit,
       rampReplicaLimit, rampApplied, patchDispatched, manualDelta,
       manualEditDone, wPay, wPhase, wObsLimit, wHasFreshToken, wPatchRes,
       wEmailVer
     >>

(* Step 2c: Immediate resolve if queued notBefore >= waitDeadline
 * Mapped to settlement.ts:691-694 -> resolvePending(..., owned) *)
ResolveLateNoticeWindow(p) ==
  /\ now < WaitDeadline
  /\ sState[p] = "pending"
  /\ sProceeds[p] = "verified"
  /\ Net[p] > 0
  /\ sNoticeStatus[p] = "queued"
  /\ sNotBefore[p] >= WaitDeadline
  /\ ctrlActive # p
  /\ sState' = [sState EXCEPT ![p] = "resolved"]
  /\ sOutcome' = [sOutcome EXCEPT ![p] = "unavailable"]
  /\ sOutcomeVersion' = [sOutcomeVersion EXCEPT ![p] = 1]
  /\ UNCHANGED <<
       now, sProceeds, sNoticeStatus, sAnnouncedNotBefore, sQueuedAt,
       sNotBefore, sOpTokenIssued, sPrevLimit, sNewLimit, sWriteStartedAt,
       sEmailQueuedVer, ctrlActive, ctrlPause, ctrlBaseline, rampLimit,
       rampReplicaLimit, rampApplied, patchDispatched, manualDelta,
       manualEditDone, wPay, wPhase, wObsLimit, wHasFreshToken, wPatchRes,
       wEmailVer
     >>

(* Step 3: Claim per-fund serialization lock
 * Mapped to records.ts:648-673 (claimFund)
 * TransactWriteItems:
 *   ConditionCheck(settlement): state = pending /\ waitDeadline > now /\
 *     (net = 0 \/ (net > 0 /\ notice.status = queued /\ notBefore <= now))
 *   Update(control): SET activeSettlementKey = if_not_exists(..., owner)
 *     Condition: (active absent /\ pause absent) \/ active = owner *)
ClaimFund(p) ==
  /\ sState[p] = "pending"
  /\ sProceeds[p] = "verified"
  /\ now < WaitDeadline
  /\ (Net[p] = 0 \/ (Net[p] > 0 /\ sNoticeStatus[p] = "queued" /\ sNotBefore[p] <= now))
  /\ ((ctrlActive = NONE /\ ctrlPause = NONE) \/ ctrlActive = p)
  /\ ctrlActive' = IF ctrlActive = NONE THEN p ELSE ctrlActive
  /\ UNCHANGED <<
       now, sState, sProceeds, sNoticeStatus, sAnnouncedNotBefore, sQueuedAt,
       sNotBefore, sOpTokenIssued, sPrevLimit, sNewLimit, sWriteStartedAt,
       sOutcome, sOutcomeVersion, sEmailQueuedVer, ctrlPause, ctrlBaseline,
       rampLimit, rampReplicaLimit, rampApplied, patchDispatched, manualDelta,
       manualEditDone, wPay, wPhase, wObsLimit, wHasFreshToken, wPatchRes,
       wEmailVer
     >>

(* Step 4a: Worker validates Ramp target and checks confirmed baseline
 * Mapped to settlement.ts:734-780 & client.ts:670-745
 * Reads either authoritative rampLimit or lagging rampReplicaLimit.
 * If baseline exists and differs from observed limit, worker defers.
 * If Net[p] = 0, resolves immediately without PATCH (settlement.ts:767-775). *)
ValidateAndCheckBaseline(w, p) ==
  /\ wPhase[w] = "idle"
  /\ now < WaitDeadline
  /\ sState[p] = "pending"
  /\ sProceeds[p] = "verified"
  /\ ctrlActive = p
  /\ \E obs \in {rampLimit, rampReplicaLimit} :
       /\ (ctrlBaseline = -1 \/ ctrlBaseline = obs)
       /\ IF Net[p] = 0 THEN
            /\ sState' = [sState EXCEPT ![p] = "resolved"]
            /\ sOutcome' = [sOutcome EXCEPT ![p] = "credited"]
            /\ sOutcomeVersion' = [sOutcomeVersion EXCEPT ![p] = 1]
            /\ ctrlBaseline' = obs
            /\ ctrlActive' = NONE
            /\ UNCHANGED <<wPay, wPhase, wObsLimit>>
          ELSE
            /\ wPay' = [wPay EXCEPT ![w] = p]
            /\ wPhase' = [wPhase EXCEPT ![w] = "validated"]
            /\ wObsLimit' = [wObsLimit EXCEPT ![w] = obs]
            /\ UNCHANGED <<sState, sOutcome, sOutcomeVersion, ctrlBaseline, ctrlActive>>
  /\ UNCHANGED <<
       now, sProceeds, sNoticeStatus, sAnnouncedNotBefore, sQueuedAt,
       sNotBefore, sOpTokenIssued, sPrevLimit, sNewLimit, sWriteStartedAt,
       sEmailQueuedVer, ctrlPause, rampLimit, rampReplicaLimit, rampApplied,
       patchDispatched, manualDelta, manualEditDone, wHasFreshToken,
       wPatchRes, wEmailVer
     >>

(* Step 4b: Worker finds fund missing / revoked / ineligible during validation
 * Mapped to settlement.ts:748-751 -> resolvePending(..., claimed=TRUE) *)
ResolveIneligibleClaimed(p) ==
  /\ now < WaitDeadline
  /\ sState[p] = "pending"
  /\ sProceeds[p] = "verified"
  /\ ctrlActive = p
  /\ sState' = [sState EXCEPT ![p] = "resolved"]
  /\ sOutcome' = [sOutcome EXCEPT ![p] = "fund_ineligible"]
  /\ sOutcomeVersion' = [sOutcomeVersion EXCEPT ![p] = 1]
  /\ ctrlActive' = NONE
  /\ UNCHANGED <<
       now, sProceeds, sNoticeStatus, sAnnouncedNotBefore, sQueuedAt,
       sNotBefore, sOpTokenIssued, sPrevLimit, sNewLimit, sWriteStartedAt,
       sEmailQueuedVer, ctrlPause, ctrlBaseline, rampLimit, rampReplicaLimit,
       rampApplied, patchDispatched, manualDelta, manualEditDone,
       wPay, wPhase, wObsLimit, wHasFreshToken, wPatchRes, wEmailVer
     >>

(* Step 5: Atomically enter applying state before PATCH dispatch
 * Mapped to records.ts:674-714 (beginUpdate) & settlement.ts:796-824 *)
BeginUpdate(w) ==
  /\ wPhase[w] = "validated"
  /\ LET p == wPay[w] IN
     /\ sState[p] = "pending"
     /\ sProceeds[p] = "verified"
     /\ Net[p] > 0
     /\ sNoticeStatus[p] = "queued"
     /\ sNotBefore[p] <= now
     /\ now < WaitDeadline
     /\ ctrlActive = p
     /\ sState' = [sState EXCEPT ![p] = "applying"]
     /\ sOpTokenIssued' = [sOpTokenIssued EXCEPT ![p] = TRUE]
     /\ sPrevLimit' = [sPrevLimit EXCEPT ![p] = wObsLimit[w]]
     /\ sNewLimit' = [sNewLimit EXCEPT ![p] = wObsLimit[w] + Net[p]]
     /\ sWriteStartedAt' = [sWriteStartedAt EXCEPT ![p] = now]
     /\ wHasFreshToken' = [wHasFreshToken EXCEPT ![w] = TRUE]
     /\ wPhase' = [wPhase EXCEPT ![w] = "patching"]
  /\ UNCHANGED <<
       now, sProceeds, sNoticeStatus, sAnnouncedNotBefore, sQueuedAt,
       sNotBefore, sOutcome, sOutcomeVersion, sEmailQueuedVer, ctrlActive,
       ctrlPause, ctrlBaseline, rampLimit, rampReplicaLimit, rampApplied,
       patchDispatched, manualDelta, manualEditDone, wPay, wObsLimit,
       wPatchRes, wEmailVer
     >>

(* Stale validated worker sees beginUpdate condition failure and aborts *)
BeginUpdateFail(w) ==
  /\ wPhase[w] = "validated"
  /\ LET p == wPay[w] IN
     ~(sState[p] = "pending" /\ ctrlActive = p /\ now < WaitDeadline)
  /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
  /\ wPay' = [wPay EXCEPT ![w] = NONE]
  /\ wObsLimit' = [wObsLimit EXCEPT ![w] = -1]
  /\ UNCHANGED <<
       now, sState, sProceeds, sNoticeStatus, sAnnouncedNotBefore, sQueuedAt,
       sNotBefore, sOpTokenIssued, sPrevLimit, sNewLimit, sWriteStartedAt,
       sOutcome, sOutcomeVersion, sEmailQueuedVer, ctrlActive, ctrlPause,
       ctrlBaseline, rampLimit, rampReplicaLimit, rampApplied, patchDispatched,
       manualDelta, manualEditDone, wHasFreshToken, wPatchRes, wEmailVer
     >>

(* Step 6: Winning invocation dispatches single Ramp PATCH
 * Mapped to settlement.ts:816-850 & client.ts:750-884
 * Delayed network packet can arrive even after RecoverApplyingAfterGrace
 * marked unconfirmed (because unconfirmed retains ctrlActive = p!). *)
DispatchRampPatch(w, mode) ==
  /\ wPhase[w] = "patching"
  /\ wHasFreshToken[w]
  /\ mode \in {"confirmed", "rejected", "unconfirmed_applied", "unconfirmed_not_applied"}
  /\ LET p == wPay[w] IN
     /\ sOpTokenIssued[p]
     /\ patchDispatched' = [patchDispatched EXCEPT ![p] = @ + 1]
     /\ IF mode = "confirmed" THEN
          /\ rampLimit' = sNewLimit[p]
          /\ rampApplied' = [rampApplied EXCEPT ![p] = TRUE]
          /\ wPatchRes' = [wPatchRes EXCEPT ![w] = "confirmed"]
        ELSE IF mode = "unconfirmed_applied" THEN
          /\ rampLimit' = sNewLimit[p]
          /\ rampApplied' = [rampApplied EXCEPT ![p] = TRUE]
          /\ wPatchRes' = [wPatchRes EXCEPT ![w] = "unconfirmed"]
        ELSE IF mode = "unconfirmed_not_applied" THEN
          /\ UNCHANGED <<rampLimit, rampApplied>>
          /\ wPatchRes' = [wPatchRes EXCEPT ![w] = "unconfirmed"]
        ELSE
          /\ UNCHANGED <<rampLimit, rampApplied>>
          /\ wPatchRes' = [wPatchRes EXCEPT ![w] = "rejected"]
     /\ wPhase' = [wPhase EXCEPT ![w] = "patch_done"]
  /\ UNCHANGED <<
       now, sState, sProceeds, sNoticeStatus, sAnnouncedNotBefore, sQueuedAt,
       sNotBefore, sOpTokenIssued, sPrevLimit, sNewLimit, sWriteStartedAt,
       sOutcome, sOutcomeVersion, sEmailQueuedVer, ctrlActive, ctrlPause,
       ctrlBaseline, rampReplicaLimit, manualDelta, manualEditDone, wPay,
       wObsLimit, wHasFreshToken, wEmailVer
     >>

(* Worker crashes while holding local state (before PATCH or after PATCH) *)
WorkerCrash(w) ==
  /\ wPhase[w] \in {"validated", "patching", "patch_done", "sending_email"}
  /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
  /\ wPay' = [wPay EXCEPT ![w] = NONE]
  /\ wObsLimit' = [wObsLimit EXCEPT ![w] = -1]
  /\ wHasFreshToken' = [wHasFreshToken EXCEPT ![w] = FALSE]
  /\ wPatchRes' = [wPatchRes EXCEPT ![w] = "none"]
  /\ wEmailVer' = [wEmailVer EXCEPT ![w] = 0]
  /\ UNCHANGED <<
       now, sState, sProceeds, sNoticeStatus, sAnnouncedNotBefore, sQueuedAt,
       sNotBefore, sOpTokenIssued, sPrevLimit, sNewLimit, sWriteStartedAt,
       sOutcome, sOutcomeVersion, sEmailQueuedVer, ctrlActive, ctrlPause,
       ctrlBaseline, rampLimit, rampReplicaLimit, rampApplied, patchDispatched,
       manualDelta, manualEditDone
     >>

(* Step 7a: Winning invocation commits PATCH outcome via finishApplying
 * Mapped to settlement.ts:851-915 & records.ts:777-828 *)
FinishApplyingByWinner(w) ==
  /\ wPhase[w] = "patch_done"
  /\ LET p == wPay[w]
         outcome ==
           IF wPatchRes[w] = "confirmed" THEN "credited"
           ELSE IF wPatchRes[w] = "rejected" THEN "unavailable"
           ELSE "unconfirmed"
     IN
     /\ IF sState[p] = "applying" /\ wHasFreshToken[w] /\ sOpTokenIssued[p] /\ ctrlActive = p THEN
          /\ sState' = [sState EXCEPT ![p] = "resolved"]
          /\ sOutcome' = [sOutcome EXCEPT ![p] = outcome]
          /\ sOutcomeVersion' = [sOutcomeVersion EXCEPT ![p] = 1]
          /\ IF outcome = "unconfirmed" THEN
               UNCHANGED <<ctrlActive, ctrlBaseline>>
             ELSE IF outcome = "credited" THEN
               /\ ctrlBaseline' = sNewLimit[p]
               /\ ctrlActive' = NONE
             ELSE
               /\ ctrlActive' = NONE
               /\ UNCHANGED ctrlBaseline
        ELSE
          UNCHANGED <<sState, sOutcome, sOutcomeVersion, ctrlActive, ctrlBaseline>>
     /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
     /\ wPay' = [wPay EXCEPT ![w] = NONE]
     /\ wObsLimit' = [wObsLimit EXCEPT ![w] = -1]
     /\ wHasFreshToken' = [wHasFreshToken EXCEPT ![w] = FALSE]
     /\ wPatchRes' = [wPatchRes EXCEPT ![w] = "none"]
  /\ UNCHANGED <<
       now, sProceeds, sNoticeStatus, sAnnouncedNotBefore, sQueuedAt,
       sNotBefore, sOpTokenIssued, sPrevLimit, sNewLimit, sWriteStartedAt,
       sEmailQueuedVer, ctrlPause, rampLimit, rampReplicaLimit, rampApplied,
       patchDispatched, manualDelta, manualEditDone, wEmailVer
     >>

(* Step 7b: Recovery worker marks applying -> unconfirmed after APPLY_GRACE_MS
 * Mapped to settlement.ts:412-442 -> finishApplying(..., unconfirmed) *)
RecoverApplyingAfterGrace(p) ==
  /\ sState[p] = "applying"
  /\ now >= sWriteStartedAt[p] + ApplyGrace
  /\ ctrlActive = p
  /\ sState' = [sState EXCEPT ![p] = "resolved"]
  /\ sOutcome' = [sOutcome EXCEPT ![p] = "unconfirmed"]
  /\ sOutcomeVersion' = [sOutcomeVersion EXCEPT ![p] = 1]
  /\ UNCHANGED <<
       now, sProceeds, sNoticeStatus, sAnnouncedNotBefore, sQueuedAt,
       sNotBefore, sOpTokenIssued, sPrevLimit, sNewLimit, sWriteStartedAt,
       sEmailQueuedVer, ctrlActive, ctrlPause, ctrlBaseline, rampLimit,
       rampReplicaLimit, rampApplied, patchDispatched, manualDelta,
       manualEditDone, wPay, wPhase, wObsLimit, wHasFreshToken, wPatchRes,
       wEmailVer
     >>

(* Step 8: Pending waitDeadline expires -> resolvePending(..., unavailable)
 * Mapped to settlement.ts:488-503 & records.ts:715-776 *)
ResolvePendingDeadline(p) ==
  /\ now >= WaitDeadline
  /\ sState[p] = "pending"
  /\ sState' = [sState EXCEPT ![p] = "resolved"]
  /\ sOutcome' = [sOutcome EXCEPT ![p] = "unavailable"]
  /\ sOutcomeVersion' = [sOutcomeVersion EXCEPT ![p] = 1]
  /\ ctrlActive' = IF ctrlActive = p THEN NONE ELSE ctrlActive
  /\ UNCHANGED <<
       now, sProceeds, sNoticeStatus, sAnnouncedNotBefore, sQueuedAt,
       sNotBefore, sOpTokenIssued, sPrevLimit, sNewLimit, sWriteStartedAt,
       sEmailQueuedVer, ctrlPause, ctrlBaseline, rampLimit, rampReplicaLimit,
       rampApplied, patchDispatched, manualDelta, manualEditDone,
       wPay, wPhase, wObsLimit, wHasFreshToken, wPatchRes, wEmailVer
     >>

(* Step 9: Versioned owner email notification (split read/send vs conditional ack)
 * Mapped to settlement.ts:213-245 *)
StartOwnerEmail(w, p) ==
  /\ wPhase[w] = "idle"
  /\ sState[p] = "resolved"
  /\ sEmailQueuedVer[p] # sOutcomeVersion[p]
  /\ wPay' = [wPay EXCEPT ![w] = p]
  /\ wPhase' = [wPhase EXCEPT ![w] = "sending_email"]
  /\ wEmailVer' = [wEmailVer EXCEPT ![w] = sOutcomeVersion[p]]
  /\ UNCHANGED <<
       now, sState, sProceeds, sNoticeStatus, sAnnouncedNotBefore, sQueuedAt,
       sNotBefore, sOpTokenIssued, sPrevLimit, sNewLimit, sWriteStartedAt,
       sOutcome, sOutcomeVersion, sEmailQueuedVer, ctrlActive, ctrlPause,
       ctrlBaseline, rampLimit, rampReplicaLimit, rampApplied, patchDispatched,
       manualDelta, manualEditDone, wObsLimit, wHasFreshToken, wPatchRes
     >>

AckOwnerEmail(w) ==
  /\ wPhase[w] = "sending_email"
  /\ LET p == wPay[w]
         v == wEmailVer[w]
     IN
     /\ IF sState[p] = "resolved" /\ sOutcomeVersion[p] = v /\ sEmailQueuedVer[p] < v THEN
          sEmailQueuedVer' = [sEmailQueuedVer EXCEPT ![p] = v]
        ELSE
          UNCHANGED sEmailQueuedVer
     /\ wPhase' = [wPhase EXCEPT ![w] = "idle"]
     /\ wPay' = [wPay EXCEPT ![w] = NONE]
     /\ wEmailVer' = [wEmailVer EXCEPT ![w] = 0]
  /\ UNCHANGED <<
       now, sState, sProceeds, sNoticeStatus, sAnnouncedNotBefore, sQueuedAt,
       sNotBefore, sOpTokenIssued, sPrevLimit, sNewLimit, sWriteStartedAt,
       sOutcome, sOutcomeVersion, ctrlActive, ctrlPause, ctrlBaseline,
       rampLimit, rampReplicaLimit, rampApplied, patchDispatched, manualDelta,
       manualEditDone, wObsLimit, wHasFreshToken, wPatchRes
     >>

-----------------------------------------------------------------------------
(* Operator maintenance & reconciliation procedures
 * Mapped to src/api/README.md:131-165 *)

OpPause(op) ==
  /\ ctrlPause = NONE
  /\ ctrlPause' = op
  /\ UNCHANGED <<
       now, sState, sProceeds, sNoticeStatus, sAnnouncedNotBefore, sQueuedAt,
       sNotBefore, sOpTokenIssued, sPrevLimit, sNewLimit, sWriteStartedAt,
       sOutcome, sOutcomeVersion, sEmailQueuedVer, ctrlActive, ctrlBaseline,
       rampLimit, rampReplicaLimit, rampApplied, patchDispatched, manualDelta,
       manualEditDone, wPay, wPhase, wObsLimit, wHasFreshToken, wPatchRes,
       wEmailVer
     >>

OpManualEditAndResume(op) ==
  /\ ctrlPause = op
  /\ ctrlActive = NONE
  /\ ~manualEditDone
  /\ rampLimit' = rampLimit + ManualEditDelta
  /\ manualDelta' = manualDelta + ManualEditDelta
  /\ manualEditDone' = TRUE
  /\ ctrlBaseline' = rampLimit + ManualEditDelta
  /\ ctrlPause' = NONE
  /\ UNCHANGED <<
       now, sState, sProceeds, sNoticeStatus, sAnnouncedNotBefore, sQueuedAt,
       sNotBefore, sOpTokenIssued, sPrevLimit, sNewLimit, sWriteStartedAt,
       sOutcome, sOutcomeVersion, sEmailQueuedVer, ctrlActive, rampReplicaLimit,
       rampApplied, patchDispatched, wPay, wPhase, wObsLimit, wHasFreshToken,
       wPatchRes, wEmailVer
     >>

OpReconcileUnconfirmed(op, p) ==
  /\ ctrlPause = op
  /\ ctrlActive = p
  /\ sState[p] = "resolved"
  /\ sOutcome[p] = "unconfirmed"
  /\ sOutcomeVersion[p] = 1
  \* README L146 precondition: original sender is quiescent & finality proven
  /\ \A w \in Workers : ~(wPay[w] = p /\ wPhase[w] = "patching")
  /\ sOutcome' = [sOutcome EXCEPT ![p] = IF rampApplied[p] THEN "credited" ELSE "unavailable"]
  /\ sOutcomeVersion' = [sOutcomeVersion EXCEPT ![p] = 2]
  /\ ctrlBaseline' = rampLimit
  /\ ctrlActive' = NONE
  /\ UNCHANGED <<
       now, sState, sProceeds, sNoticeStatus, sAnnouncedNotBefore, sQueuedAt,
       sNotBefore, sOpTokenIssued, sPrevLimit, sNewLimit, sWriteStartedAt,
       sEmailQueuedVer, ctrlPause, rampLimit, rampReplicaLimit, rampApplied,
       patchDispatched, manualDelta, manualEditDone, wPay, wPhase, wObsLimit,
       wHasFreshToken, wPatchRes, wEmailVer
     >>

OpResume(op) ==
  /\ ctrlPause = op
  /\ ctrlActive = NONE
  /\ ctrlPause' = NONE
  /\ UNCHANGED <<
       now, sState, sProceeds, sNoticeStatus, sAnnouncedNotBefore, sQueuedAt,
       sNotBefore, sOpTokenIssued, sPrevLimit, sNewLimit, sWriteStartedAt,
       sOutcome, sOutcomeVersion, sEmailQueuedVer, ctrlActive, ctrlBaseline,
       rampLimit, rampReplicaLimit, rampApplied, patchDispatched, manualDelta,
       manualEditDone, wPay, wPhase, wObsLimit, wHasFreshToken, wPatchRes,
       wEmailVer
     >>

Done ==
  /\ \A p \in Payments :
       sState[p] = "resolved" /\ sOutcome[p] # "unconfirmed" /\ sEmailQueuedVer[p] = sOutcomeVersion[p]
  /\ ctrlActive = NONE
  /\ ctrlPause = NONE
  /\ \A w \in Workers : wPhase[w] = "idle"
  /\ UNCHANGED vars

-----------------------------------------------------------------------------
ActPersistProceeds == \E p \in Payments : PersistProceeds(p)
ActPlanAdvanceNotice == \E p \in Payments : PlanAdvanceNotice(p)
ActQueueAdvanceNotice == \E p \in Payments : QueueAdvanceNotice(p)
ActResolveLateNoticeWindow == \E p \in Payments : ResolveLateNoticeWindow(p)
ActClaimFund == \E p \in Payments : ClaimFund(p)
ActValidateAndCheckBaseline == \E w \in Workers, p \in Payments : ValidateAndCheckBaseline(w, p)
ActResolveIneligibleClaimed == \E p \in Payments : ResolveIneligibleClaimed(p)
ActBeginUpdate == \E w \in Workers : BeginUpdate(w)
ActBeginUpdateFail == \E w \in Workers : BeginUpdateFail(w)
ActDispatchRampPatch == \E w \in Workers, mode \in {"confirmed", "rejected", "unconfirmed_applied", "unconfirmed_not_applied"} : DispatchRampPatch(w, mode)
ActFinishApplyingByWinner == \E w \in Workers : FinishApplyingByWinner(w)
ActRecoverApplyingAfterGrace == \E p \in Payments : RecoverApplyingAfterGrace(p)
ActResolvePendingDeadline == \E p \in Payments : ResolvePendingDeadline(p)
ActStartOwnerEmail == \E w \in Workers, p \in Payments : StartOwnerEmail(w, p)
ActAckOwnerEmail == \E w \in Workers : AckOwnerEmail(w)
ActWorkerCrash == \E w \in Workers : WorkerCrash(w)
ActOpPause == \E op \in Operators : OpPause(op)
ActOpManualEditAndResume == \E op \in Operators : OpManualEditAndResume(op)
ActOpReconcileUnconfirmed == \E op \in Operators, p \in Payments : OpReconcileUnconfirmed(op, p)
ActOpResume == \E op \in Operators : OpResume(op)

Next ==
  \/ Tick
  \/ RampReplicaCatchUp
  \/ ActPersistProceeds
  \/ ActPlanAdvanceNotice
  \/ ActQueueAdvanceNotice
  \/ ActResolveLateNoticeWindow
  \/ ActClaimFund
  \/ ActValidateAndCheckBaseline
  \/ ActResolveIneligibleClaimed
  \/ ActBeginUpdate
  \/ ActBeginUpdateFail
  \/ ActDispatchRampPatch
  \/ ActFinishApplyingByWinner
  \/ ActRecoverApplyingAfterGrace
  \/ ActResolvePendingDeadline
  \/ ActStartOwnerEmail
  \/ ActAckOwnerEmail
  \/ ActWorkerCrash
  \/ ActOpPause
  \/ ActOpManualEditAndResume
  \/ ActOpReconcileUnconfirmed
  \/ ActOpResume
  \/ Done

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* INVARIANTS *)

TypeOK ==
  /\ now \in 0..MaxTime
  /\ \A p \in Payments :
       /\ sState[p] \in {"pending", "applying", "resolved"}
       /\ sProceeds[p] \in {"none", "verified"}
       /\ sNoticeStatus[p] \in {"none", "planned", "queued"}
       /\ sOutcomeVersion[p] \in 0..2
       /\ sEmailQueuedVer[p] \in 0..2
       \* Zod schema invariants from records.ts:162-183
       /\ (sNoticeStatus[p] # "none" =>
             sProceeds[p] = "verified" /\ Net[p] > 0 /\ sAnnouncedNotBefore[p] < WaitDeadline)
       /\ (sNoticeStatus[p] = "queued" =>
             sNotBefore[p] >= sAnnouncedNotBefore[p] /\ sNotBefore[p] >= sQueuedAt[p] + NoticeDelay)
       /\ (sState[p] = "applying" =>
             /\ sProceeds[p] = "verified"
             /\ Net[p] > 0
             /\ sNewLimit[p] - sPrevLimit[p] = Net[p]
             /\ sNoticeStatus[p] = "queued"
             /\ sWriteStartedAt[p] >= sNotBefore[p]
             /\ sWriteStartedAt[p] < WaitDeadline)

\* 1. Never dispatch more than one Ramp PATCH for a payment
NoDoublePatch ==
  \A p \in Payments : patchDispatched[p] <= 1

\* 2. Only the active fund owner with the persisted operation token can have an
\*    in-flight PATCH, and at most one worker across the entire fund is patching.
SingleOwnerAtPatch ==
  /\ \A w \in Workers :
       wPhase[w] = "patching" =>
         LET p == wPay[w] IN
         /\ ctrlActive = p
         /\ (sState[p] = "applying" \/ (sState[p] = "resolved" /\ sOutcome[p] = "unconfirmed"))
         /\ wHasFreshToken[w]
         /\ sOpTokenIssued[p]
  /\ \A w1, w2 \in Workers :
       (wPhase[w1] = "patching" /\ wPhase[w2] = "patching") => w1 = w2

\* 3. Positive-net payments NEVER claim, enter applying, or PATCH before their
\*    confirmed ten-minute advance-notice window (notBefore >= queuedAt + NoticeDelay)
AdvanceNoticeGate ==
  \A p \in Payments :
    Net[p] > 0 =>
      /\ ((ctrlActive = p \/ sState[p] = "applying" \/ patchDispatched[p] > 0) =>
            /\ sNoticeStatus[p] = "queued"
            /\ sNotBefore[p] >= sQueuedAt[p] + NoticeDelay
            /\ sNotBefore[p] >= sAnnouncedNotBefore[p])
      /\ (sState[p] = "applying" => sWriteStartedAt[p] >= sNotBefore[p])
      /\ (ctrlActive = p /\ sState[p] = "pending" => now >= sNotBefore[p])

\* 4. Unconfirmed outcome retains the fund lock until operator reconciliation
UnconfirmedHoldsLock ==
  \A p \in Payments :
    (sState[p] = "resolved" /\ sOutcome[p] = "unconfirmed") => ctrlActive = p

\* 5. Fund conservation: whenever no payment is mid-apply or unconfirmed,
\*    Ramp's actual limit equals InitialLimit + sum of credited nets + manual edits.
FundConservation ==
  (\A p \in Payments : sState[p] # "applying" /\ sOutcome[p] # "unconfirmed") =>
    rampLimit = InitialLimit + SumNet({p \in Payments : sOutcome[p] = "credited"}) + manualDelta

\* 6. Whenever baseline is recorded and no payment is mid-apply or unconfirmed,
\*    lastConfirmedLimitCents equals the true Ramp limit.
BaselineAccurate ==
  (ctrlBaseline # -1 /\ \A p \in Payments : sState[p] # "applying" /\ sOutcome[p] # "unconfirmed") =>
    ctrlBaseline = rampLimit

\* 7. Owner email queued version never exceeds outcome version
EmailVersionSafe ==
  \A p \in Payments : sEmailQueuedVer[p] <= sOutcomeVersion[p]

=============================================================================
