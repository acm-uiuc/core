------------------- MODULE StripeRampErrorTermination -------------------
(***************************************************************************
 * Formal model of error handling and SQS retry / DLQ termination in the
 * fixed src/api/functions/ramp/settlement.ts:
 *   - Non-condition DynamoDB write errors (e.g. AccessDeniedException,
 *     ValidationException, throttling) are RETHROWN immediately inside
 *     stepApplying / resolveSafely / stepLoadProceeds / stepAdvanceNotice /
 *     stepClaimAndApply / commitApplyingOutcome (never swallowed into a
 *     financialError variable or converted into a new continuation!).
 *   - Exhausting MAX_PASSES or localDeadline throws (settlement.ts:1107-1109)
 *     so SQS retries count toward maxReceiveCount = 3 and escalate to DLQ
 *     (terraform/modules/sqs/main.tf:20-23).
 *
 * Property checked:
 *   BoundedFailureDeliveries: Under a persistent write failure, total SQS
 *   deliveries stay bounded by MaxReceiveCount (3) and escalate to DLQ.
 ***************************************************************************)
EXTENDS Integers

CONSTANTS
  MaxPasses,        \* Scaled MAX_PASSES (e.g. 2)
  MaxReceiveCount,  \* SQS redrive maxReceiveCount = 3
  MaxDeliveries     \* Bound to detect runaway spawning (> MaxReceiveCount, e.g. 5)

VARIABLES
  msgStatus,        \* "queued" | "processing" | "dlq"
  receiveCount,     \* SQS ApproximateReceiveCount on the current message (0..MaxReceiveCount)
  totalDeliveries,  \* Total Lambda invocations across all deliveries
  pass              \* Current pass counter inside processStripeLinkSettlement (0..MaxPasses)

vars == <<msgStatus, receiveCount, totalDeliveries, pass>>

Init ==
  /\ msgStatus = "queued"
  /\ receiveCount = 0
  /\ totalDeliveries = 0
  /\ pass = 0

\* SQS delivers the queued message to Lambda (increments receiveCount)
DeliverMessage ==
  /\ msgStatus = "queued"
  /\ totalDeliveries < MaxDeliveries
  /\ msgStatus' = "processing"
  /\ receiveCount' = receiveCount + 1
  /\ totalDeliveries' = totalDeliveries + 1
  /\ pass' = 0

\* Persistent non-condition DynamoDB write error is rethrown immediately ->
\* SQS retries same message up to MaxReceiveCount, then moves it to DLQ.
PassHitsPersistentErrorThrows ==
  /\ msgStatus = "processing"
  /\ pass < MaxPasses
  /\ IF receiveCount >= MaxReceiveCount THEN
       msgStatus' = "dlq"
     ELSE
       msgStatus' = "queued"
  /\ pass' = 0
  /\ UNCHANGED <<receiveCount, totalDeliveries>>

\* Condition failure advances pass counter to reread state (up to MaxPasses)
PassHitsConditionFailureRetries ==
  /\ msgStatus = "processing"
  /\ pass < MaxPasses
  /\ pass' = pass + 1
  /\ UNCHANGED <<msgStatus, receiveCount, totalDeliveries>>

\* Exhausting MAX_PASSES or localDeadline throws (settlement.ts:1107-1109) ->
\* SQS retries same message up to MaxReceiveCount, then moves it to DLQ.
PostLoopThrowError ==
  /\ msgStatus = "processing"
  /\ pass = MaxPasses
  /\ IF receiveCount >= MaxReceiveCount THEN
       msgStatus' = "dlq"
     ELSE
       msgStatus' = "queued"
  /\ pass' = 0
  /\ UNCHANGED <<receiveCount, totalDeliveries>>

Done ==
  /\ msgStatus = "dlq"
  /\ UNCHANGED vars

Next ==
  \/ DeliverMessage
  \/ PassHitsPersistentErrorThrows
  \/ PassHitsConditionFailureRetries
  \/ PostLoopThrowError
  \/ Done

Spec == Init /\ [][Next]_vars

\* INVARIANT: Under a persistent write error (or persistent condition contention),
\* total deliveries never exceed MaxReceiveCount (3) before reaching DLQ.
BoundedFailureDeliveries ==
  totalDeliveries <= MaxReceiveCount

=============================================================================
