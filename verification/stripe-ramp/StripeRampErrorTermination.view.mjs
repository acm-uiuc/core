export const title = "Stripe-Ramp Persistent Financial Error vs SQS DLQ";

export const state = (v) => {
  if (v.msgStatus === "dlq") return "Escalated to DLQ";
  if (v.msgStatus === "queued") {
    return `Queued (attempt ${v.receiveCount}, total runs ${v.totalDeliveries})`;
  }
  return `Processing pass ${v.pass} (attempt ${v.receiveCount}, total runs ${v.totalDeliveries})`;
};

export const step = (action) => {
  switch (action) {
    case "DeliverMessage":
      return "SQS delivers message to worker";
    case "PassHitsPersistentErrorThrows":
      return "non-condition write error rethrown immediately to SQS";
    case "PassHitsConditionFailureRetries":
      return "condition failure rereads fresh state on next pass";
    case "PostLoopThrowError":
      return "pass/deadline limit throws to SQS (no fresh continuation)";
    case "Done":
      return "stopped in DLQ";
    default:
      return action;
  }
};
