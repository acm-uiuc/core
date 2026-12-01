import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { SQSClient } from "@aws-sdk/client-sqs";
import { ValidLoggers } from "api/types.js";
import { sleep } from "api/utils.js";
import {
  ConfigType,
  notificationRecipients,
  SecretConfig,
} from "common/config.js";
import { RunEnvironment } from "common/roles.js";
import { Proceeds, RampCreditOutcome } from "common/types/stripe.js";
import { SQSMessageMetadata } from "common/types/sqsMessage.js";
import { createHash, randomUUID } from "crypto";
import Stripe from "stripe";
import {
  deactivatePaidStripeLink,
  enqueueSubscriberCallback,
  getStripeAccountIdentity,
  getStripeNetProceeds,
  getStripePaymentIntentData,
  notifyLinkOwner,
  stripeRequestOptions,
} from "../stripe.js";
import {
  RampFundLimitResult,
  RampProviderContext,
  RampSession,
  RampTargetValidation,
  acquireVerifiedRampSession,
  setRampFundLimit,
  validateRampTarget,
} from "./client.js";
import {
  APPLY_GRACE_MS,
  NOTICE_DELAY_MS,
  AdvanceNotice,
  ApplyingSettlement,
  FundControl,
  PendingSettlement,
  ResolvedSettlement,
  Settlement,
  StripeLinkRoute,
  StripeLinkSettlementKey,
  acquireSettlementLease,
  beginUpdate,
  claimFund,
  enqueueStripeLinkSettlement,
  finishApplying,
  getStripeLinkRoute,
  isConditionFailure,
  queuedNoticeSchema,
  readControl,
  readSettlement,
  releaseSettlementLease,
  resolvePending,
  settlementOwner,
  updateSettlementRecord,
} from "./records.js";

// Tolerance before continuationDueAt so an on-time or slightly early SQS
// wakeup never falsely stands down as a duplicate.
const CONTINUATION_EARLY_TOLERANCE_MS = 5_000;
const MAX_PASSES = 12;

const htmlEntities: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const usdFormatter = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});

function escapeHtml(value: string | null) {
  return (value ?? "Unknown").replace(
    /[&<>"']/g,
    (character) => htmlEntities[character]!,
  );
}
function dollars(amount: number) {
  return usdFormatter.format(amount / 100);
}

function formatAdvanceNoticeEmail(
  route: StripeLinkRoute,
  record: PendingSettlement,
  proceeds: Proceeds,
  announcedNotBefore: number,
): string {
  return `As of ${new Date(announcedNotBefore - NOTICE_DELAY_MS).toISOString()}, Core plans to increase Ramp fund ${escapeHtml(route.target.fundName)} by ${dollars(proceeds.netCents)} for invoice ${escapeHtml(route.invoiceId)}, no earlier than ${new Date(announcedNotBefore).toISOString()}. Processing may be later or skipped. Pause automatic credits before a manual edit. A later result email supersedes this planning notice.
Gross: ${dollars(proceeds.grossCents)}. Stripe fees: ${dollars(proceeds.feeCents)}. Net proceeds: ${dollars(proceeds.netCents)}.
Payment reference: ${escapeHtml(settlementOwner(record))}. This is a spending-limit change, not a cash deposit.`;
}

function formatOutcomeEmail(
  route: StripeLinkRoute,
  record: ResolvedSettlement,
): string {
  const fund = escapeHtml(route.target.fundName);
  const invoice = escapeHtml(route.invoiceId);
  const outcome = record.outcome;
  const proceeds = outcome.proceeds;
  let result: string;
  switch (outcome.status) {
    case "credited":
      result =
        outcome.proceeds.netCents === 0
          ? `Ramp fund ${fund} spending limit remains ${dollars(outcome.newLimitCents)}. Verified net proceeds are zero; no Ramp mutation was made.`
          : `Ramp fund ${fund} spending limit increased from ${dollars(outcome.previousLimitCents)} to ${dollars(outcome.newLimitCents)}, crediting ${dollars(outcome.proceeds.netCents)} after Stripe fees for invoice ${invoice}.`;
      break;
    case "fund_missing":
      result = `Payment succeeded; Ramp fund ${fund} no longer exists or was terminated and was not credited.`;
      break;
    case "access_revoked":
      result = `Payment succeeded; the creator's management permission for Ramp fund ${fund} was observed lost and the fund was not credited.`;
      break;
    case "fund_ineligible":
      result = `Payment succeeded; Ramp fund ${fund} is no longer an eligible active non-repeating finite USD fund and was not credited.`;
      break;
    case "unavailable":
      result = `Payment succeeded, but Ramp fund ${fund} was not credited (${escapeHtml(outcome.reason)}). ${proceeds ? "" : "Stripe fees and net proceeds could not be verified."} Contact Treasurer.`;
      break;
    case "unconfirmed":
      result = `Payment succeeded; the update to Ramp fund ${fund} from ${dollars(outcome.previousLimitCents)} to ${dollars(outcome.newLimitCents)} may have applied. Further automatic credits to this fund are blocked pending Treasurer reconciliation. Do not repeat this update.`;
      break;
  }
  return `ACM @ UIUC has received ${record.grossCents === route.amount ? "full" : "partial"} payment for Invoice ${invoice} (${dollars(record.grossCents)} paid by ${escapeHtml(record.payerName)}, ${escapeHtml(record.payerEmail)}).

${record.paymentMethod ? `Payment method: ${escapeHtml(record.paymentMethod)}.\n` : ""}
${record.grossCents === route.amount ? "This invoice should now be considered settled.\n" : ""}
${result}

Gross: ${dollars(record.grossCents)}.${proceeds ? ` Stripe fees: ${dollars(proceeds.feeCents)}. Net proceeds: ${dollars(proceeds.netCents)}.` : ""}
Payment reference: ${escapeHtml(settlementOwner(record))}. Recorded at ${escapeHtml(record.outcomeRecordedAt)} (result version ${record.outcomeVersion}). This result supersedes earlier planning notices and result emails for this payment.
Please contact Officer Board with any questions.`;
}

export type ProcessorOptions = {
  dynamoClient: DynamoDBClient;
  sqsClient: SQSClient;
  secretConfig: SecretConfig;
  environmentConfig: ConfigType;
  runEnvironment: RunEnvironment;
  key: StripeLinkSettlementKey;
  metadata: SQSMessageMetadata;
  logger: ValidLoggers;
  stripeClient?: Stripe;
  remainingTimeInMillis?: () => number;
  remoteDeadline?: number;
};

type StepContext = {
  dynamoClient: DynamoDBClient;
  sqsClient: SQSClient;
  secretConfig: SecretConfig;
  environmentConfig: ConfigType;
  runEnvironment: RunEnvironment;
  key: StripeLinkSettlementKey;
  metadata: SQSMessageMetadata;
  logger: ValidLoggers;
  stripeClient: Stripe;
  providerContext: RampProviderContext;
  route: StripeLinkRoute;
  localDeadline: number;
  remoteDeadline: number;
  verifiedAccount: boolean;
};

type StepResult =
  | { action: "done" }
  | { action: "continue" }
  | {
      action: "defer";
      delaySeconds: number;
      waitReason?: PendingSettlement["waitReason"];
    };

function unavailableOutcome(
  record: PendingSettlement,
  reason: Extract<RampCreditOutcome, { status: "unavailable" }>["reason"],
): RampCreditOutcome {
  return {
    status: "unavailable",
    grossCents: record.grossCents,
    reason,
    ...(record.proceeds ? { proceeds: record.proceeds } : {}),
  };
}

// Run callback enqueue and full-payment link deactivation independently so a
// transient Stripe deactivation failure never blocks financial settlement or
// the final owner confirmation email. Returns any error to rethrow after the
// step finishes.
async function runPaymentDeliveries(
  ctx: StepContext,
  record: Settlement,
): Promise<{
  callbackDone: boolean;
  deactivatedDone: boolean;
  error?: unknown;
}> {
  let callbackDone = record.callbackQueued === true;
  let deactivatedDone = record.deactivated === true;
  const tasks: Promise<void>[] = [];

  if (!callbackDone) {
    tasks.push(
      (async () => {
        await enqueueSubscriberCallback({
          sqsClient: ctx.sqsClient,
          environmentConfig: ctx.environmentConfig,
          requestLog: ctx.logger,
          requestId: ctx.metadata.reqId,
          eventId: record.eventId,
          eventType: "payment.succeeded",
          linkId: ctx.route.linkId,
          callbackUrl: ctx.route.callbackUrl,
          invoiceId: ctx.route.invoiceId,
          amount: record.grossCents,
          currency: record.currency,
          paidInFull: record.grossCents === ctx.route.amount,
          paymentMethod: record.paymentMethod,
          payerName: record.payerName,
          payerEmail: record.payerEmail,
          occurredAt: record.occurredAt,
          deadline: ctx.localDeadline,
        });
        await updateSettlementRecord(
          ctx.dynamoClient,
          record,
          "SET callbackQueued = :true",
          "attribute_exists(primaryKey)",
          { ":true": true },
          undefined,
          ctx.localDeadline,
        );
        callbackDone = true;
      })(),
    );
  }
  if (!deactivatedDone) {
    tasks.push(
      (async () => {
        if (record.grossCents === ctx.route.amount) {
          await deactivatePaidStripeLink({
            dynamoClient: ctx.dynamoClient,
            stripeClient: ctx.stripeClient,
            entry: ctx.route,
            eventId: record.eventId,
            requestLog: ctx.logger,
            deadline: Math.min(ctx.localDeadline, ctx.remoteDeadline),
          });
        }
        await updateSettlementRecord(
          ctx.dynamoClient,
          record,
          "SET deactivated = :true",
          "attribute_exists(primaryKey)",
          { ":true": true },
          undefined,
          ctx.localDeadline,
        );
        deactivatedDone = true;
      })(),
    );
  }

  const results = await Promise.allSettled(tasks);
  const failed = results.find((r) => r.status === "rejected");
  return {
    callbackDone,
    deactivatedDone,
    error: failed?.status === "rejected" ? failed.reason : undefined,
  };
}

async function stepResolved(
  ctx: StepContext,
  record: ResolvedSettlement,
): Promise<StepResult> {
  if (record.ownerEmailQueuedVersion === record.outcomeVersion) {
    return { action: "done" };
  }
  await notifyLinkOwner({
    sqsClient: ctx.sqsClient,
    environmentConfig: ctx.environmentConfig,
    requestLog: ctx.logger,
    requestId: ctx.metadata.reqId,
    eventId: record.eventId,
    userId: ctx.route.userId,
    cc: [notificationRecipients[ctx.runEnvironment].Treasurer],
    subject: `Payment received for Invoice ${ctx.route.invoiceId}`,
    content: formatOutcomeEmail(ctx.route, record),
    deadline: ctx.localDeadline,
  });
  try {
    await updateSettlementRecord(
      ctx.dynamoClient,
      record,
      "SET ownerEmailQueuedVersion = :version",
      "#state = :resolved AND outcomeVersion = :version AND (attribute_not_exists(ownerEmailQueuedVersion) OR ownerEmailQueuedVersion < :version)",
      { ":resolved": "resolved", ":version": record.outcomeVersion },
      { "#state": "state" },
      ctx.localDeadline,
    );
    return { action: "done" };
  } catch (error) {
    if (!isConditionFailure(error)) {
      throw error;
    }
    // Reconciliation bumped outcomeVersion, or another sender already acked.
    return { action: "continue" };
  }
}

async function stepApplying(
  ctx: StepContext,
  record: ApplyingSettlement,
): Promise<StepResult> {
  if (Date.now() < record.writeStartedAt + APPLY_GRACE_MS) {
    return {
      action: "defer",
      delaySeconds: Math.max(
        1,
        Math.ceil((record.writeStartedAt + APPLY_GRACE_MS - Date.now()) / 1000),
      ),
    };
  }
  try {
    await finishApplying(
      ctx.dynamoClient,
      ctx.route,
      record,
      {
        status: "unconfirmed",
        proceeds: record.proceeds,
        previousLimitCents: record.previousLimitCents,
        newLimitCents: record.newLimitCents,
      },
      "Original write invocation did not persist a confirmed result; request finality requires reconciliation.",
      ctx.localDeadline,
    );
  } catch (error) {
    if (!isConditionFailure(error)) {
      throw error;
    }
  }
  return { action: "continue" };
}

async function verifyStripeIntegration(
  ctx: StepContext,
  record: PendingSettlement,
): Promise<boolean> {
  if (ctx.verifiedAccount) {
    return true;
  }
  try {
    const account = await getStripeAccountIdentity({
      stripeClient: ctx.stripeClient,
      stripeApiKey: ctx.secretConfig.stripe_secret_key,
      dynamoClient: ctx.dynamoClient,
      deadline: ctx.remoteDeadline,
    });
    if (
      account !== ctx.key.stripeAccountId ||
      ctx.key.livemode !== (ctx.runEnvironment === "prod") ||
      ctx.route.target.namespace !==
        (ctx.runEnvironment === "prod" ? "production" : "sandbox")
    ) {
      throw new Error(
        "Stripe account/mode or Ramp namespace drifted from immutable routing.",
      );
    }
    if (record.proceeds) {
      // Verify the payment under this credential without re-estimating fees.
      const intent = await getStripePaymentIntentData({
        stripeClient: ctx.stripeClient,
        stripeApiKey: ctx.secretConfig.stripe_secret_key,
        paymentIntentId: ctx.key.paymentIntentId,
        requestOptions: stripeRequestOptions(ctx.remoteDeadline),
      });
      if (
        intent.id !== ctx.key.paymentIntentId ||
        intent.livemode !== ctx.key.livemode ||
        intent.status !== "succeeded" ||
        intent.currency !== record.currency ||
        intent.amount_received !== record.grossCents
      ) {
        throw new Error(
          "Stripe credential does not match the immutable payment.",
        );
      }
    }
    ctx.verifiedAccount = true;
    return true;
  } catch (error) {
    ctx.logger.warn(
      { err: error, paymentIntentId: ctx.key.paymentIntentId },
      "Stripe integration identity unavailable.",
    );
    return false;
  }
}

async function resolveSafely(
  ctx: StepContext,
  record: PendingSettlement,
  outcome: RampCreditOutcome,
  owned: boolean,
): Promise<StepResult> {
  try {
    await resolvePending(
      ctx.dynamoClient,
      ctx.route,
      record,
      outcome,
      owned,
      ctx.localDeadline,
    );
  } catch (error) {
    if (!isConditionFailure(error)) {
      throw error;
    }
  }
  return { action: "continue" };
}

async function stepLoadProceeds(
  ctx: StepContext,
  record: PendingSettlement,
): Promise<StepResult> {
  if (Date.now() >= ctx.remoteDeadline) {
    return { action: "defer", delaySeconds: 60 };
  }
  if (!(await verifyStripeIntegration(ctx, record))) {
    return {
      action: "defer",
      delaySeconds: 60,
      waitReason: "provider_unavailable",
    };
  }
  let intent: Stripe.PaymentIntent;
  try {
    intent = await getStripePaymentIntentData({
      stripeClient: ctx.stripeClient,
      stripeApiKey: ctx.secretConfig.stripe_secret_key,
      paymentIntentId: ctx.key.paymentIntentId,
      expand: ["latest_charge.balance_transaction"],
      requestOptions: stripeRequestOptions(ctx.remoteDeadline),
    });
  } catch (error) {
    ctx.logger.warn(
      { err: error, paymentIntentId: ctx.key.paymentIntentId },
      "Stripe proceeds unavailable.",
    );
    return {
      action: "defer",
      delaySeconds: 60,
      waitReason: "provider_unavailable",
    };
  }
  let proceeds: Proceeds | null;
  try {
    proceeds = getStripeNetProceeds(intent);
    if (
      intent.id !== ctx.key.paymentIntentId ||
      intent.livemode !== ctx.key.livemode ||
      intent.status !== "succeeded" ||
      intent.amount_received !== record.grossCents ||
      (proceeds && proceeds.grossCents !== record.grossCents)
    ) {
      throw new Error("Invalid immutable payment proceeds.");
    }
  } catch (error) {
    ctx.logger.warn(
      { err: error, paymentIntentId: ctx.key.paymentIntentId },
      "Invalid Stripe proceeds; no Ramp write.",
    );
    return resolveSafely(
      ctx,
      record,
      unavailableOutcome(record, "invalid_proceeds"),
      false,
    );
  }
  if (!proceeds) {
    return {
      action: "defer",
      delaySeconds: 60,
      waitReason: "fees_unavailable",
    };
  }
  try {
    await updateSettlementRecord(
      ctx.dynamoClient,
      record,
      "SET proceeds = :proceeds",
      "#state = :pending AND attribute_not_exists(proceeds)",
      { ":pending": "pending", ":proceeds": proceeds },
      { "#state": "state" },
      ctx.localDeadline,
    );
  } catch (error) {
    if (!isConditionFailure(error)) {
      throw error;
    }
  }
  return { action: "continue" };
}

async function stepAdvanceNotice(
  ctx: StepContext,
  record: PendingSettlement & { proceeds: Proceeds },
): Promise<StepResult | null> {
  if (record.proceeds.netCents <= 0) {
    return null;
  }
  if (!record.advanceNotice) {
    const announcedNotBefore = Date.now() + NOTICE_DELAY_MS;
    if (announcedNotBefore >= record.waitDeadline) {
      return {
        action: "defer",
        delaySeconds: Math.max(
          1,
          Math.ceil((record.waitDeadline - Date.now()) / 1000),
        ),
        waitReason: "coordination_window_expired",
      };
    }
    try {
      await updateSettlementRecord(
        ctx.dynamoClient,
        record,
        "SET advanceNotice = :notice",
        "#state = :pending AND proceeds.netCents > :zero AND attribute_not_exists(advanceNotice) AND waitDeadline > :announced",
        {
          ":pending": "pending",
          ":zero": 0,
          ":announced": announcedNotBefore,
          ":notice": { status: "planned", announcedNotBefore },
        },
        { "#state": "state" },
        ctx.localDeadline,
      );
    } catch (error) {
      if (!isConditionFailure(error)) {
        throw error;
      }
    }
    return { action: "continue" };
  }
  if (record.advanceNotice.status === "planned") {
    const notice = record.advanceNotice;
    // Never emit a Treasurer planning notice if the window can no longer fit.
    if (Date.now() + NOTICE_DELAY_MS >= record.waitDeadline) {
      return resolveSafely(
        ctx,
        record,
        unavailableOutcome(record, "coordination_window_expired"),
        false,
      );
    }
    await notifyLinkOwner({
      sqsClient: ctx.sqsClient,
      environmentConfig: ctx.environmentConfig,
      requestLog: ctx.logger,
      requestId: ctx.metadata.reqId,
      eventId: record.eventId,
      userId: notificationRecipients[ctx.runEnvironment].Treasurer,
      subject: `Planned Ramp credit for Invoice ${ctx.route.invoiceId}`,
      content: formatAdvanceNoticeEmail(
        ctx.route,
        record,
        record.proceeds,
        notice.announcedNotBefore,
      ),
      deadline: ctx.localDeadline,
    });
    const queuedAt = Date.now();
    const queuedNotice: AdvanceNotice = queuedNoticeSchema.parse({
      ...notice,
      status: "queued",
      queuedAt,
      notBefore: Math.max(
        notice.announcedNotBefore,
        queuedAt + NOTICE_DELAY_MS,
      ),
    });
    try {
      await updateSettlementRecord(
        ctx.dynamoClient,
        record,
        "SET advanceNotice = :notice",
        "#state = :pending AND advanceNotice.#status = :planned AND advanceNotice.announcedNotBefore = :announced",
        {
          ":pending": "pending",
          ":planned": "planned",
          ":announced": notice.announcedNotBefore,
          ":notice": queuedNotice,
        },
        { "#state": "state", "#status": "status" },
        ctx.localDeadline,
      );
    } catch (error) {
      if (!isConditionFailure(error)) {
        throw error;
      }
    }
    return { action: "continue" };
  }
  if (record.advanceNotice.notBefore >= record.waitDeadline) {
    return resolveSafely(
      ctx,
      record,
      unavailableOutcome(record, "coordination_window_expired"),
      false,
    );
  }
  if (Date.now() < record.advanceNotice.notBefore) {
    return {
      action: "defer",
      delaySeconds: Math.max(
        1,
        Math.ceil((record.advanceNotice.notBefore - Date.now()) / 1000),
      ),
    };
  }
  return null;
}

async function commitApplyingOutcome(
  ctx: StepContext,
  applying: ApplyingSettlement,
  outcome: RampCreditOutcome,
  evidence: string,
): Promise<void> {
  // Retry ONLY the local commit until localDeadline; never retry the PATCH or
  // fall back into the outer APPLY_GRACE_MS branch while holding a known result.
  let lastError: unknown;
  for (let attempt = 0; Date.now() < ctx.localDeadline; attempt++) {
    try {
      await finishApplying(
        ctx.dynamoClient,
        ctx.route,
        applying,
        outcome,
        evidence,
        ctx.localDeadline,
      );
      return;
    } catch (error) {
      lastError = error;
      if (isConditionFailure(error)) {
        const current = await readSettlement(
          ctx.dynamoClient,
          ctx.key,
          ctx.localDeadline,
        );
        if (
          current?.state !== "applying" ||
          current.operationToken !== applying.operationToken
        ) {
          return;
        }
      }
      const backoffMs = Math.min(500, 50 * 2 ** attempt);
      if (Date.now() + backoffMs >= ctx.localDeadline) {
        break;
      }
      await sleep(backoffMs);
    }
  }
  throw (
    lastError ??
    new Error("Local deadline exhausted while persisting Ramp PATCH result.")
  );
}

async function stepClaimAndApply(
  ctx: StepContext,
  record: PendingSettlement & { proceeds: Proceeds },
): Promise<StepResult> {
  if (Date.now() >= ctx.remoteDeadline) {
    return { action: "defer", delaySeconds: 60 };
  }
  if (!(await verifyStripeIntegration(ctx, record))) {
    return {
      action: "defer",
      delaySeconds: 60,
      waitReason: "provider_unavailable",
    };
  }
  if (
    record.proceeds.netCents > 0 &&
    ctx.runEnvironment === "prod" &&
    ctx.secretConfig.ramp_credits_enabled !== true
  ) {
    return {
      action: "defer",
      delaySeconds: 60,
      waitReason: "provider_unavailable",
    };
  }

  const control: FundControl = await readControl(
    ctx.dynamoClient,
    ctx.route,
    ctx.localDeadline,
  );
  const owned = control.activeSettlementKey === settlementOwner(record);
  if (!owned) {
    try {
      await claimFund(ctx.dynamoClient, ctx.route, record, ctx.localDeadline);
      return { action: "continue" };
    } catch (error) {
      // Ambiguous claim response may have established OUR owner. Prove it.
      const [current, freshControl] = await Promise.all([
        readSettlement(ctx.dynamoClient, ctx.key, ctx.localDeadline),
        readControl(ctx.dynamoClient, ctx.route, ctx.localDeadline),
      ]);
      if (
        current?.state !== "pending" ||
        freshControl.activeSettlementKey === settlementOwner(record) ||
        Date.now() >= record.waitDeadline
      ) {
        return { action: "continue" };
      }
      if (!isConditionFailure(error)) {
        throw error;
      }
      return {
        action: "defer",
        delaySeconds: 60,
        waitReason: freshControl.pauseToken ? "fund_paused" : "fund_busy",
      };
    }
  }

  let fund: RampTargetValidation;
  try {
    fund = await validateRampTarget({
      context: ctx.providerContext,
      target: ctx.route.target,
    });
  } catch (error) {
    ctx.logger.warn(
      { err: error, paymentIntentId: ctx.key.paymentIntentId },
      "Ramp validation unavailable.",
    );
    return {
      action: "defer",
      delaySeconds: 60,
      waitReason: "provider_unavailable",
    };
  }
  if (fund.status !== "eligible") {
    return resolveSafely(
      ctx,
      record,
      { status: fund.status, proceeds: record.proceeds },
      true,
    );
  }
  if (
    control.lastConfirmedLimitCents !== undefined &&
    control.lastConfirmedLimitCents !== fund.limitCents
  ) {
    ctx.logger.warn(
      {
        expected: control.lastConfirmedLimitCents,
        observed: fund.limitCents,
        fundId: ctx.route.target.fundId,
      },
      "Ramp limit differs from confirmed baseline; no write.",
    );
    return { action: "defer", delaySeconds: 60, waitReason: "fund_busy" };
  }
  if (record.proceeds.netCents === 0) {
    return resolveSafely(
      ctx,
      record,
      {
        status: "credited",
        proceeds: record.proceeds,
        previousLimitCents: fund.limitCents,
        newLimitCents: fund.limitCents,
      },
      true,
    );
  }

  const newLimitCents = fund.limitCents + record.proceeds.netCents;
  if (!Number.isSafeInteger(newLimitCents)) {
    return resolveSafely(
      ctx,
      record,
      unavailableOutcome(record, "invalid_proceeds"),
      true,
    );
  }

  // Pre-acquire Ramp session before entering `applying` so transient OAuth or
  // cache errors defer cleanly while still `pending`.
  let session: RampSession;
  try {
    session = await acquireVerifiedRampSession(
      ctx.providerContext,
      ctx.route.target,
    );
  } catch (error) {
    ctx.logger.warn(
      { err: error, paymentIntentId: ctx.key.paymentIntentId },
      "Ramp session unavailable before write.",
    );
    return {
      action: "defer",
      delaySeconds: 60,
      waitReason: "provider_unavailable",
    };
  }

  // Reserve time for the bounded PATCH plus primary-region commit/handoff.
  if (
    ctx.remoteDeadline - Date.now() < 3_000 ||
    ctx.localDeadline - Date.now() < 5_000
  ) {
    return { action: "defer", delaySeconds: 60 };
  }

  const operation = {
    operationToken: randomUUID(),
    idempotencyKey: createHash("sha256")
      .update(settlementOwner(record))
      .digest("hex"),
    previousLimitCents: fund.limitCents,
    newLimitCents,
    writeStartedAt: Date.now(),
  };

  let applying: ApplyingSettlement | null = null;
  try {
    await beginUpdate(
      ctx.dynamoClient,
      ctx.route,
      record,
      operation,
      ctx.localDeadline,
    );
    applying = { ...record, state: "applying", ...operation };
  } catch (error) {
    const reread = await readSettlement(
      ctx.dynamoClient,
      ctx.key,
      ctx.localDeadline,
    );
    if (
      reread?.state === "applying" &&
      reread.operationToken === operation.operationToken
    ) {
      applying = reread;
    } else if (isConditionFailure(error)) {
      return { action: "continue" };
    } else {
      throw error;
    }
  }

  // Only THIS original invocation's fresh token can dispatch.
  let result: RampFundLimitResult;
  if (Date.now() >= ctx.remoteDeadline) {
    result = {
      status: "rejected",
      evidence:
        "Provider budget expired before PATCH dispatch; no request was sent.",
    };
  } else {
    try {
      result = await setRampFundLimit({
        context: ctx.providerContext,
        target: ctx.route.target,
        amountCents: newLimitCents,
        idempotencyKey: operation.idempotencyKey,
        session,
      });
    } catch (error) {
      result = {
        status: "unconfirmed",
        evidence:
          error instanceof Error ? error.message : "Unknown PATCH failure.",
      };
    }
  }

  const outcome: RampCreditOutcome =
    result.status === "confirmed"
      ? {
          status: "credited",
          proceeds: applying.proceeds,
          previousLimitCents: applying.previousLimitCents,
          newLimitCents: applying.newLimitCents,
        }
      : result.status === "fund_missing"
        ? { status: "fund_missing", proceeds: applying.proceeds }
        : result.status === "rejected"
          ? {
              status: "unavailable",
              grossCents: record.grossCents,
              proceeds: applying.proceeds,
              reason: "provider_unavailable",
            }
          : {
              status: "unconfirmed",
              proceeds: applying.proceeds,
              previousLimitCents: applying.previousLimitCents,
              newLimitCents: applying.newLimitCents,
            };

  ctx.logger.info(
    {
      paymentIntentId: ctx.key.paymentIntentId,
      operationToken: operation.operationToken,
      idempotencyKey: operation.idempotencyKey,
      providerEvidence: result.evidence,
      outcome,
    },
    "Ramp update result; never retry the PATCH.",
  );

  await commitApplyingOutcome(
    ctx,
    applying,
    outcome,
    result.evidence ?? result.status,
  );
  return { action: "continue" };
}

async function stepPending(
  ctx: StepContext,
  record: PendingSettlement,
): Promise<StepResult> {
  if (Date.now() >= record.waitDeadline) {
    const control = await readControl(
      ctx.dynamoClient,
      ctx.route,
      ctx.localDeadline,
    );
    const owned = control.activeSettlementKey === settlementOwner(record);
    const reason = !record.proceeds
      ? (record.waitReason ?? "fees_unavailable")
      : record.proceeds.netCents > 0 &&
          (!record.advanceNotice ||
            record.advanceNotice.status === "planned" ||
            record.advanceNotice.notBefore >= record.waitDeadline)
        ? "coordination_window_expired"
        : control.pauseToken && !owned
          ? "fund_paused"
          : control.activeSettlementKey && !owned
            ? "fund_busy"
            : (record.waitReason ?? "provider_unavailable");
    return resolveSafely(
      ctx,
      record,
      unavailableOutcome(record, reason),
      owned,
    );
  }
  if (!record.proceeds) {
    return stepLoadProceeds(ctx, record);
  }
  const withProceeds = record as PendingSettlement & { proceeds: Proceeds };
  const noticeStep = await stepAdvanceNotice(ctx, withProceeds);
  if (noticeStep) {
    return noticeStep;
  }
  return stepClaimAndApply(ctx, withProceeds);
}

export async function processStripeLinkSettlement(
  options: ProcessorOptions,
): Promise<void> {
  const startedAt = Date.now();
  const remaining = options.remainingTimeInMillis?.() ?? 30_000;
  const remoteDeadline = Math.min(
    startedAt + 12_000,
    startedAt + remaining - 5_000,
    options.remoteDeadline ?? Infinity,
  );
  const localDeadline = Math.min(
    startedAt + remaining - 1_000,
    remoteDeadline + 5_000,
  );
  const { dynamoClient, sqsClient, key, metadata, logger, runEnvironment } =
    options;
  // Immutable per-invocation config snapshot; never retry a PATCH.
  const secretConfig = { ...options.secretConfig };
  const environmentConfig = { ...options.environmentConfig };
  const stripeClient =
    options.stripeClient ??
    new Stripe(secretConfig.stripe_secret_key, {
      timeout: Math.max(1, remoteDeadline - Date.now()),
      maxNetworkRetries: 0,
    });
  const providerContext: RampProviderContext = {
    secretConfig,
    environmentConfig,
    dynamoClient,
    deadline: remoteDeadline,
  };

  const leaseId = randomUUID();
  const initialRecord = await acquireSettlementLease(
    dynamoClient,
    key,
    leaseId,
    localDeadline + 1_000,
    localDeadline,
  );
  if (!initialRecord) {
    // Throw so SQS retries after visibility timeout: never silently ACK a fresh
    // or reconciliation delivery when another worker holds or failed to clear
    // its lease.
    throw new Error(
      "Stripe settlement is not published yet or another worker holds its lease.",
    );
  }

  let leaseHeld = true;
  let releaseContinuationDueAt: number | null | undefined;
  try {
    // Stand down early duplicate deliveries only while unfinished and a
    // scheduled continuation is still strictly in the future. Never skip a
    // resolved settlement (e.g. operator reconciliation email delivery).
    if (
      initialRecord.state !== "resolved" &&
      initialRecord.continuationDueAt !== undefined &&
      Date.now() <
        initialRecord.continuationDueAt - CONTINUATION_EARLY_TOLERANCE_MS
    ) {
      logger.info(
        { paymentIntentId: key.paymentIntentId },
        "Stripe settlement already has a future continuation scheduled; standing down.",
      );
      return;
    }

    const route = await getStripeLinkRoute({
      dynamoClient,
      linkId: initialRecord.linkId,
      deadline: localDeadline,
    });
    if (
      !route ||
      route.stripeAccountId !== key.stripeAccountId ||
      route.livemode !== key.livemode
    ) {
      throw new Error(
        "Immutable Stripe settlement routing is missing or mismatched.",
      );
    }

    const ctx: StepContext = {
      dynamoClient,
      sqsClient,
      secretConfig,
      environmentConfig,
      runEnvironment,
      key,
      metadata,
      logger,
      stripeClient,
      providerContext,
      route,
      localDeadline,
      remoteDeadline,
      verifiedAccount: false,
    };

    let record: Settlement | null = initialRecord;
    let deliveryError: unknown;
    let deliveriesDone =
      initialRecord.callbackQueued === true &&
      initialRecord.deactivated === true;

    for (
      let pass = 0;
      pass < MAX_PASSES && Date.now() < localDeadline;
      pass++
    ) {
      if (pass > 0) {
        record = await readSettlement(dynamoClient, key, localDeadline);
        if (!record) {
          throw new Error("Stripe settlement disappeared during processing.");
        }
      }
      if (!deliveriesDone) {
        const delivery = await runPaymentDeliveries(ctx, record);
        deliveriesDone = delivery.callbackDone && delivery.deactivatedDone;
        deliveryError = delivery.error;
      }

      const step =
        record.state === "resolved"
          ? await stepResolved(ctx, record)
          : record.state === "applying"
            ? await stepApplying(ctx, record)
            : await stepPending(ctx, record);

      if (step.action === "done") {
        if (deliveryError) {
          throw deliveryError;
        }
        releaseContinuationDueAt = null;
        return;
      }

      if (step.action === "defer") {
        if (step.waitReason && record.state === "pending") {
          try {
            await updateSettlementRecord(
              dynamoClient,
              record,
              "SET waitReason = :reason",
              "#state = :pending",
              { ":pending": "pending", ":reason": step.waitReason },
              { "#state": "state" },
              localDeadline,
            );
          } catch (error) {
            if (!isConditionFailure(error)) {
              throw error;
            }
          }
        }
        const rawDelay = Math.max(
          1,
          Math.min(900, Math.ceil(step.delaySeconds)),
        );
        const delay = deliveryError ? Math.min(30, rawDelay) : rawDelay;
        await enqueueStripeLinkSettlement({
          sqsClient,
          environmentConfig,
          key,
          metadata,
          delaySeconds: delay,
          deadline: localDeadline,
        });
        releaseContinuationDueAt = Date.now() + delay * 1000;
        return;
      }
    }

    throw new Error(
      "Stripe settlement did not finish before local deadline or pass limit; retry delivery.",
    );
  } finally {
    if (leaseHeld) {
      leaseHeld = false;
      await releaseSettlementLease(
        dynamoClient,
        key,
        leaseId,
        Math.max(localDeadline, Date.now() + 1_000),
        releaseContinuationDueAt,
      ).catch((error) =>
        logger.warn(
          { err: error, paymentIntentId: key.paymentIntentId },
          "Could not release Stripe settlement lease.",
        ),
      );
    }
  }
}
