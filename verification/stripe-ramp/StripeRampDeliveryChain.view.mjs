export const title = "Stripe-Ramp Settlement Lease & Continuation Chain";

export const state = (v) => {
  const phase = v.sPhase;
  const ver = `v${v.outcomeVersion}/mail:${v.emailQueuedVer}`;
  const lease = v.leaseId === "NONE" ? "no-lease" : `lease:${v.leaseId}`;
  const q = Array.isArray(v.sqsQueue) ? v.sqsQueue.length : 0;
  const due = v.continuationDueAt === -1 ? "" : `, due@${v.continuationDueAt}`;
  return `${phase} (${ver}, ${lease}, q=${q}${due}, t=${v.now})`;
};

export const step = (action) => {
  switch (action) {
    case "Tick":
      return "clock advances";
    case "ActDequeueAndAcquireLease":
      return "worker dequeues message and acquires lease";
    case "ActDequeueLeaseHeldThrowAndRetry":
      return "worker sees lease held, throws so SQS retries after visibility timeout";
    case "ActStandDownEarlyDuplicate":
      return "early duplicate stands down while future continuation is scheduled";
    case "ActScheduleAdvanceNoticeWait":
      return "queues 10m notice continuation and records continuationDueAt";
    case "ActWaitBeforeNotBefore":
      return "requeues continuation before notBefore";
    case "ActProcessDueAndResolve":
      return "resolves settlement (clears continuationDueAt) and queues v1 email";
    case "ActProcessResolvedEmail":
      return "queues resolved email for current outcomeVersion";
    case "ActReleaseLeaseOnReturn":
      return "finally releases lease and clears continuationDueAt";
    case "OperatorReconcileAndEnqueue":
      return "operator reconciles to v2 and enqueues message";
    case "Done":
      return "settled and current outcome email delivered";
    default:
      return action;
  }
};
