export const title = "Stripe-Ramp Settlement Financial State Machine";

export const state = (v) => {
  const s1 = v.sState?.p1 ?? "?";
  const o1 = v.sOutcome?.p1 ?? "none";
  const s2 = v.sState?.p2 ?? "?";
  const o2 = v.sOutcome?.p2 ?? "none";
  const act = v.ctrlActive === "NONE" ? "free" : `lock:${v.ctrlActive}`;
  const pause = v.ctrlPause === "NONE" ? "" : ",paused";
  return `p1:${s1}(${o1}) p2:${s2}(${o2}) [${act}${pause}, limit=${v.rampLimit}, base=${v.ctrlBaseline}]`;
};

export const step = (action) => {
  switch (action) {
    case "Tick":
      return "clock advances";
    case "RampReplicaCatchUp":
      return "Ramp read replica catches up";
    case "ActPersistProceeds":
      return "persists verified Stripe proceeds";
    case "ActPlanAdvanceNotice":
      return "plans 10m Treasurer advance notice";
    case "ActQueueAdvanceNotice":
      return "marks Treasurer notice queued (sets notBefore)";
    case "ActResolveLateNoticeWindow":
      return "resolves coordination_window_expired";
    case "ActClaimFund":
      return "claims per-fund activeSettlementKey";
    case "ActValidateAndCheckBaseline":
      return "validates Ramp target and checks baseline";
    case "ActResolveIneligibleClaimed":
      return "resolves missing/revoked/ineligible and releases lock";
    case "ActBeginUpdate":
      return "commits applying state with fresh operationToken";
    case "ActBeginUpdateFail":
      return "stale worker aborts on beginUpdate condition failure";
    case "ActDispatchRampPatch":
      return "dispatches single Ramp limit PATCH";
    case "ActFinishApplyingByWinner":
      return "commits PATCH outcome via finishApplying";
    case "ActRecoverApplyingAfterGrace":
      return "marks applying unconfirmed after 90s grace (keeps lock)";
    case "ActResolvePendingDeadline":
      return "resolves pending payment after 1h waitDeadline";
    case "ActStartOwnerEmail":
      return "starts owner result email send";
    case "ActAckOwnerEmail":
      return "conditionally records ownerEmailQueuedVersion";
    case "ActWorkerCrash":
      return "worker crashes / loses local state";
    case "ActOpPause":
      return "operator acquires pauseToken";
    case "ActOpManualEditAndResume":
      return "operator edits Ramp limit while drained, updates baseline, resumes";
    case "ActOpReconcileUnconfirmed":
      return "operator reconciles unconfirmed write to v2 and releases lock";
    case "ActOpResume":
      return "operator clears pauseToken";
    case "Done":
      return "all payments settled and delivered";
    default:
      return action;
  }
};
