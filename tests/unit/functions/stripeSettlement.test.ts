import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import {
  ConditionalCheckFailedException,
  DeleteItemCommand,
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
  TransactionCanceledException,
  TransactWriteItemsCommand,
  UpdateItemCommand,
} from "@aws-sdk/client-dynamodb";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { marshall } from "@aws-sdk/util-dynamodb";
import pino from "pino";
import Stripe from "stripe";
import { processStripeLinkSettlement } from "../../../src/api/functions/ramp/settlement.js";
import {
  NOTICE_DELAY_MS,
  resolveStripeLinkForEvent,
} from "../../../src/api/functions/ramp/records.js";
import {
  setRampFundLimit,
  validateRampTarget,
} from "../../../src/api/functions/ramp/client.js";
import {
  deactivatePaidStripeLink,
  getPaymentMethodDescriptionString,
  getPaymentMethodForPaymentIntent,
} from "../../../src/api/functions/stripe.js";
import { isConditionFailure } from "../../../src/api/utils.js";
import { ConfigType, SecretConfig } from "../../../src/common/config.js";

const ddbMock = mockClient(DynamoDBClient);
const sqsMock = mockClient(SQSClient);
const logger = pino({ level: "silent" });
const key = {
  stripeAccountId: "acct_123",
  livemode: false,
  paymentIntentId: "pi_123",
};
const route = {
  primaryKey: "STRIPE_LINK_ROUTE",
  sortKey: "plink_123",
  linkId: "plink_123",
  userId: "owner@acm.illinois.edu",
  invoiceId: "INV-123",
  amount: 10000,
  productId: "prod_123",
  url: "https://buy.stripe.com/test_plink",
  createdAt: "2026-10-20T12:00:00.000Z",
  target: {
    namespace: "sandbox" as const,
    businessId: "9edaa632-031d-4f10-bb37-41c44d7d361a",
    fundId: "59a2cc80-38f0-478e-b9cd-59b56a3b9999",
    fundName: "Test Fund",
    rampUserId: "bcb19f24-6264-45ef-bb3f-30c9429b9b4b",
    creatorTenantId: "c8d9148f-9a59-4db3-827d-42ea0c2b6e2e",
    creatorObjectId: "09c1ff32-7be9-40fc-a680-fc942c2883e1",
  },
  stripeAccountId: "acct_123",
  livemode: false,
};
const conditionalFailure = () =>
  new ConditionalCheckFailedException({
    message: "The conditional request failed",
    $metadata: {},
  });
const pendingRecord = (extra: Record<string, unknown> = {}) => ({
  primaryKey: "STRIPE_LINK_SETTLEMENT#TEST#acct_123",
  sortKey: "pi_123",
  ...key,
  linkId: "plink_123",
  sessionId: "cs_123",
  eventId: "evt_123",
  occurredAt: "2026-10-20T12:00:00.000Z",
  grossCents: 10000,
  currency: "usd",
  payerName: "Payer",
  payerEmail: "payer@example.com",
  paymentMethod: "Credit/Debit Card (Visa ending in 4242)",
  waitDeadline: Date.now() + 3_600_000,
  callbackQueued: true,
  deactivated: true,
  state: "pending",
  ...extra,
});
const baseProceeds = {
  grossCents: 10000,
  feeCents: 320,
  netCents: 9680,
  chargeId: "ch_123",
  balanceTransactionId: "txn_123",
};
const makeStripeMock = (overrides: Record<string, unknown> = {}) =>
  ({
    accounts: {
      retrieveCurrent: vi.fn(async () => ({ id: "acct_123" })),
    },
    paymentIntents: {
      retrieve: vi.fn(async () => ({
        id: "pi_123",
        livemode: false,
        status: "succeeded",
        currency: "usd",
        amount_received: 10000,
        latest_charge: {
          id: "ch_123",
          payment_intent: "pi_123",
          status: "succeeded",
          captured: true,
          currency: "usd",
          balance_transaction: {
            id: "txn_123",
            source: "ch_123",
            currency: "usd",
            amount: 10000,
            fee: 320,
            net: 9680,
          },
        },
      })),
    },
    products: { update: vi.fn(async () => ({})) },
    paymentLinks: { update: vi.fn(async () => ({})) },
    ...overrides,
  }) as unknown as Stripe;

const runSettlement = (
  extra: Partial<Parameters<typeof processStripeLinkSettlement>[0]> = {},
) =>
  processStripeLinkSettlement({
    dynamoClient: new DynamoDBClient({ region: "us-east-2" }),
    sqsClient: new SQSClient({ region: "us-east-2" }),
    secretConfig: {
      stripe_secret_key: "sk_test_123",
      ramp_client_id: "ramp_cid",
      ramp_client_secret: "ramp_csec",
    } as SecretConfig,
    environmentConfig: {
      SqsQueueUrl: "https://sqs.example.com/queue",
      RampApiBaseUrl: "https://demo-api.ramp.com",
      UserFacingUrl: "https://core.acm.illinois.edu",
    } as ConfigType,
    runEnvironment: "dev",
    key,
    metadata: { reqId: "req_123", initiator: "evt_123" },
    logger,
    stripeClient: makeStripeMock(),
    remainingTimeInMillis: () => 30_000,
    ...extra,
  });

const queuedMessages = () =>
  sqsMock
    .commandCalls(SendMessageCommand)
    .map((call) => JSON.parse(call.args[0].input.MessageBody!));

describe("Stripe link settlement processing", () => {
  beforeEach(() => {
    ddbMock.reset();
    sqsMock.reset();
    sqsMock.on(SendMessageCommand).resolves({ MessageId: "msg_123" });
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    ddbMock.on(PutItemCommand).resolves({});
    ddbMock.on(DeleteItemCommand).resolves({});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("throws on lease contention so SQS retries instead of dropping deliveries", async () => {
    ddbMock.on(UpdateItemCommand).rejects(conditionalFailure());
    await expect(runSettlement()).rejects.toThrow(/lease|not published/i);
    expect(queuedMessages()).toHaveLength(0);
  });

  test("early duplicate stands down while unfinished and future continuationDueAt is set", async () => {
    ddbMock.on(UpdateItemCommand).resolves({
      Attributes: marshall(
        pendingRecord({ continuationDueAt: Date.now() + 60_000 }),
      ),
    });
    await runSettlement();
    expect(queuedMessages()).toHaveLength(0);
    const updates = ddbMock
      .commandCalls(UpdateItemCommand)
      .map((call) => call.args[0].input.UpdateExpression);
    expect(updates).toEqual([
      "SET leaseId = :id, leaseUntil = :until",
      "REMOVE leaseId, leaseUntil",
    ]);
  });

  test("reconciled resolved settlement is never skipped by stale continuationDueAt and clears it", async () => {
    const reconciled = pendingRecord({
      state: "resolved",
      proceeds: baseProceeds,
      outcome: {
        status: "credited",
        proceeds: baseProceeds,
        previousLimitCents: 50000,
        newLimitCents: 59680,
      },
      outcomeVersion: 2,
      outcomeRecordedAt: "2026-10-20T12:15:00.000Z",
      ownerEmailQueuedVersion: 1,
      continuationDueAt: Date.now() + 60_000,
    });
    ddbMock
      .on(UpdateItemCommand)
      .resolves({ Attributes: marshall(reconciled) });
    ddbMock
      .on(GetItemCommand, {
        Key: marshall({
          primaryKey: "STRIPE_LINK_ROUTE",
          sortKey: "plink_123",
        }),
      })
      .resolves({ Item: marshall(route) });

    await runSettlement();

    const emails = queuedMessages().filter(
      (msg) => msg.function === "emailNotifications",
    );
    expect(emails).toHaveLength(1);
    expect(emails[0].payload.content).toContain("result version 2");
    const releaseCall = ddbMock.commandCalls(UpdateItemCommand).at(-1)!.args[0]
      .input;
    expect(releaseCall.UpdateExpression).toBe(
      "REMOVE leaseId, leaseUntil, continuationDueAt",
    );
  });

  test("rethrows persistent non-condition DynamoDB write errors instead of spawning continuations", async () => {
    const expiredRecord = pendingRecord({
      waitDeadline: Date.now() - 1_000,
    });
    ddbMock
      .on(UpdateItemCommand)
      .resolves({ Attributes: marshall(expiredRecord) });
    ddbMock
      .on(GetItemCommand, {
        Key: marshall({
          primaryKey: "STRIPE_LINK_ROUTE",
          sortKey: "plink_123",
        }),
      })
      .resolves({ Item: marshall(route) });
    ddbMock
      .on(GetItemCommand, {
        Key: marshall({
          primaryKey: `RAMP_FUND#sandbox#${route.target.businessId}#${route.target.fundId}`,
          sortKey: "CONTROL",
        }),
      })
      .resolves({});
    ddbMock
      .on(TransactWriteItemsCommand)
      .rejects(new Error("AccessDeniedException"));

    await expect(runSettlement()).rejects.toThrow("AccessDeniedException");
    // Must not spawn a fresh continuation that would reset SQS retries.
    expect(queuedMessages()).toHaveLength(0);
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(1);
  });

  test("planned notice with expired coordination window resolves without sending Treasurer email", async () => {
    const plannedExpired = pendingRecord({
      proceeds: baseProceeds,
      waitDeadline: Date.now() + 30_000, // less than NOTICE_DELAY_MS
      advanceNotice: {
        status: "planned",
        announcedNotBefore: Date.now() + 10_000,
      },
    });
    const resolvedRecord = {
      ...plannedExpired,
      state: "resolved",
      outcome: {
        status: "unavailable",
        grossCents: 10000,
        reason: "coordination_window_expired",
        proceeds: baseProceeds,
      },
      outcomeVersion: 1,
      outcomeRecordedAt: "2026-10-20T12:59:30.000Z",
    };
    ddbMock
      .on(UpdateItemCommand)
      .resolves({ Attributes: marshall(plannedExpired) });
    ddbMock
      .on(GetItemCommand, {
        Key: marshall({
          primaryKey: "STRIPE_LINK_ROUTE",
          sortKey: "plink_123",
        }),
      })
      .resolves({ Item: marshall(route) });
    ddbMock
      .on(GetItemCommand, {
        Key: marshall({
          primaryKey: "STRIPE_LINK_SETTLEMENT#TEST#acct_123",
          sortKey: "pi_123",
        }),
      })
      .resolves({ Item: marshall(resolvedRecord) });
    ddbMock.on(TransactWriteItemsCommand).resolves({});

    await runSettlement();

    const emails = queuedMessages().filter(
      (msg) => msg.function === "emailNotifications",
    );
    expect(emails).toHaveLength(1);
    expect(emails[0].payload.subject).toBe(
      "Payment received for Invoice INV-123",
    );
    expect(emails[0].payload.content).toContain("coordination_window_expired");
  });

  test("prod with ramp_credits_enabled !== true defers without claiming the fund lock", async () => {
    const dueProd = pendingRecord({
      primaryKey: "STRIPE_LINK_SETTLEMENT#LIVE#acct_123",
      livemode: true,
      proceeds: baseProceeds,
      advanceNotice: {
        status: "queued",
        announcedNotBefore: Date.now() - 10_000,
        queuedAt: Date.now() - NOTICE_DELAY_MS - 10_000,
        notBefore: Date.now() - 10_000,
      },
    });
    const prodRoute = {
      ...route,
      livemode: true,
      target: { ...route.target, namespace: "production" as const },
    };
    ddbMock.on(UpdateItemCommand).resolves({ Attributes: marshall(dueProd) });
    ddbMock
      .on(GetItemCommand, {
        Key: marshall({
          primaryKey: "STRIPE_LINK_ROUTE",
          sortKey: "plink_123",
        }),
      })
      .resolves({ Item: marshall(prodRoute) });

    await runSettlement({
      runEnvironment: "prod",
      key: { ...key, livemode: true },
      secretConfig: {
        stripe_secret_key: "sk_live_123",
        ramp_credits_enabled: false,
      } as SecretConfig,
      stripeClient: makeStripeMock({
        paymentIntents: {
          retrieve: vi.fn(async () => ({
            id: "pi_123",
            livemode: true,
            status: "succeeded",
            currency: "usd",
            amount_received: 10000,
          })),
        },
      }),
    });

    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
    const msgs = queuedMessages();
    expect(msgs).toHaveLength(1);
    expect(msgs[0].function).toBe("processStripeLinkSettlement");
  });

  test("deactivation failure does not block final owner confirmation email, then throws to retry deactivation", async () => {
    const resolvedNeedDeact = pendingRecord({
      deactivated: undefined,
      state: "resolved",
      proceeds: baseProceeds,
      outcome: {
        status: "credited",
        proceeds: baseProceeds,
        previousLimitCents: 50000,
        newLimitCents: 59680,
      },
      outcomeVersion: 1,
      outcomeRecordedAt: "2026-10-20T12:15:00.000Z",
    });
    ddbMock.on(UpdateItemCommand).resolves({
      Attributes: marshall(resolvedNeedDeact, { removeUndefinedValues: true }),
    });
    ddbMock
      .on(GetItemCommand, {
        Key: marshall({
          primaryKey: "STRIPE_LINK_ROUTE",
          sortKey: "plink_123",
        }),
      })
      .resolves({ Item: marshall(route) });

    await expect(
      runSettlement({
        stripeClient: makeStripeMock({
          products: {
            update: vi.fn(async () => {
              throw new Error("Stripe product gone");
            }),
          },
        }),
      }),
    ).rejects.toThrow("Stripe product gone");

    const emails = queuedMessages().filter(
      (msg) => msg.function === "emailNotifications",
    );
    expect(emails).toHaveLength(1);
    expect(emails[0].payload.subject).toBe(
      "Payment received for Invoice INV-123",
    );
  });

  test("retries transient finishApplying failure after confirmed Ramp PATCH without discarding outcome", async () => {
    const dueRecord = pendingRecord({
      proceeds: baseProceeds,
      advanceNotice: {
        status: "queued",
        announcedNotBefore: Date.now() - 10_000,
        queuedAt: Date.now() - NOTICE_DELAY_MS - 10_000,
        notBefore: Date.now() - 10_000,
      },
    });
    const resolvedCredited = {
      ...dueRecord,
      state: "resolved",
      outcome: {
        status: "credited",
        proceeds: baseProceeds,
        previousLimitCents: 50000,
        newLimitCents: 59680,
      },
      outcomeVersion: 1,
      outcomeRecordedAt: "2026-10-20T12:15:00.000Z",
    };

    const fetchMock = vi.fn(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        const targetUrl = String(url);
        if (targetUrl.endsWith("/developer/v1/token")) {
          return new Response(
            JSON.stringify({ access_token: "tok_123", expires_in: 3600 }),
            { status: 200 },
          );
        }
        if (targetUrl.endsWith("/developer/v1/business")) {
          return new Response(JSON.stringify({ id: route.target.businessId }), {
            status: 200,
          });
        }
        if (
          targetUrl.includes(`/developer/v1/users/${route.target.rampUserId}`)
        ) {
          return new Response(
            JSON.stringify({
              id: route.target.rampUserId,
              email: "owner@acm.illinois.edu",
              status: "USER_ACTIVE",
              role: "BUSINESS_ADMIN",
              business_id: route.target.businessId,
            }),
            { status: 200 },
          );
        }
        if (targetUrl.includes(`/developer/v1/funds/${route.target.fundId}`)) {
          const amount = init?.method === "PATCH" ? 59680 : 50000;
          return new Response(
            JSON.stringify({
              id: route.target.fundId,
              display_name: "Test Fund",
              state: "ACTIVE",
              spending_restrictions: {
                interval: "TOTAL",
                limit: { amount, currency_code: "USD" },
                temporary_limit: null,
              },
              members: [],
            }),
            { status: 200 },
          );
        }
        throw new Error(`Unexpected URL ${targetUrl}`);
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    ddbMock.on(UpdateItemCommand).resolves({ Attributes: marshall(dueRecord) });
    ddbMock
      .on(GetItemCommand, {
        Key: marshall({
          primaryKey: "STRIPE_LINK_ROUTE",
          sortKey: "plink_123",
        }),
      })
      .resolves({ Item: marshall(route) });
    ddbMock
      .on(GetItemCommand, {
        Key: marshall({
          primaryKey: `RAMP_FUND#sandbox#${route.target.businessId}#${route.target.fundId}`,
          sortKey: "CONTROL",
        }),
      })
      .resolves({
        Item: marshall({
          activeSettlementKey: "STRIPE_LINK_SETTLEMENT#TEST#acct_123#pi_123",
          lastConfirmedLimitCents: 50000,
        }),
      });
    ddbMock
      .on(GetItemCommand, {
        Key: marshall({
          primaryKey: "STRIPE_LINK_SETTLEMENT#TEST#acct_123",
          sortKey: "pi_123",
        }),
      })
      .resolves({ Item: marshall(resolvedCredited) });

    // 1st TransactWriteItems = beginUpdate (succeeds)
    // 2nd = finishApplying (transient throttling error)
    // 3rd = finishApplying retry (succeeds!)
    ddbMock
      .on(TransactWriteItemsCommand)
      .resolvesOnce({})
      .rejectsOnce(new Error("ProvisionedThroughputExceededException"))
      .resolvesOnce({});

    await runSettlement();

    const patchCalls = fetchMock.mock.calls.filter(
      ([, init]) => init?.method === "PATCH",
    );
    expect(patchCalls).toHaveLength(1);
    const txCalls = ddbMock.commandCalls(TransactWriteItemsCommand);
    expect(txCalls).toHaveLength(3);
  });
});

describe("Stripe & Ramp helper bug regressions", () => {
  beforeEach(() => {
    ddbMock.reset();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("getPaymentMethodForPaymentIntent uses expanded payment_method object without calling retrieve", async () => {
    const retrieveMock = vi.fn();
    const expandedMethod = {
      id: "pm_123",
      type: "card",
      card: { display_brand: "visa", last4: "4242" },
    } as unknown as Stripe.PaymentMethod;
    const stripeClient = {
      paymentMethods: { retrieve: retrieveMock },
    } as unknown as Stripe;

    const result = await getPaymentMethodForPaymentIntent({
      paymentIntentId: "pi_123",
      stripeApiKey: "sk_test_123",
      stripeClient,
      paymentIntentData: {
        id: "pi_123",
        payment_method: expandedMethod,
      } as unknown as Stripe.PaymentIntent,
    });
    expect(result).toBe(expandedMethod);
    expect(retrieveMock).not.toHaveBeenCalled();
  });

  test("getPaymentMethodDescriptionString supports link and unknown card brands", () => {
    expect(
      getPaymentMethodDescriptionString({
        paymentMethod: { type: "link", link: {} } as Stripe.PaymentMethod,
        paymentMethodType: "link",
      }),
    ).toBe("Link");
    expect(
      getPaymentMethodDescriptionString({
        paymentMethod: {
          type: "card",
          card: { display_brand: "new_network", last4: "9999" },
        } as unknown as Stripe.PaymentMethod,
        paymentMethodType: "card",
      }),
    ).toBe("Credit/Debit Card (Unknown Brand ending in 9999)");
  });

  test("isConditionFailure distinguishes ConditionalCheckFailed from TransactionConflict", () => {
    const condTx = new TransactionCanceledException({
      message: "Transaction cancelled",
      CancellationReasons: [
        { Code: "None" },
        { Code: "ConditionalCheckFailed" },
      ],
      $metadata: {},
    });
    const conflictTx = new TransactionCanceledException({
      message: "Transaction cancelled",
      CancellationReasons: [{ Code: "TransactionConflict" }],
      $metadata: {},
    });
    expect(isConditionFailure(condTx)).toBe(true);
    expect(isConditionFailure(conflictTx)).toBe(false);
    expect(isConditionFailure(conditionalFailure())).toBe(true);
  });

  test("resolveStripeLinkForEvent uses authoritative route even when presentation rows are duplicated", async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        marshall({ linkId: "plink_123" }),
        marshall({ linkId: "plink_123" }),
      ],
    });
    ddbMock.on(GetItemCommand).resolves({ Item: marshall(route) });

    const resolved = await resolveStripeLinkForEvent({
      regionalDynamoClient: new DynamoDBClient({ region: "us-east-2" }),
      primaryRouteClient: new DynamoDBClient({ region: "us-east-2" }),
      linkId: "plink_123",
    });
    expect(resolved.route?.linkId).toBe("plink_123");
    expect(resolved.ambiguousPresentationCount).toBe(0);
  });

  test("setRampFundLimit does not discard a valid 200 PATCH response if deadline passes during body read", async () => {
    const baseNow = Date.now();
    let calls = 0;
    vi.spyOn(Date, "now").mockImplementation(() =>
      calls++ < 2 ? baseNow : baseNow + 10_000,
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              id: route.target.fundId,
              display_name: "Test Fund",
              state: "ACTIVE",
              spending_restrictions: {
                interval: "TOTAL",
                limit: { amount: 59680, currency_code: "USD" },
                temporary_limit: null,
              },
              members: [],
            }),
            { status: 200 },
          ),
      ),
    );
    try {
      const res = await setRampFundLimit({
        context: {
          secretConfig: {
            ramp_client_id: "cid",
            ramp_client_secret: "csec",
          } as SecretConfig,
          environmentConfig: {
            RampApiBaseUrl: "https://demo-api.ramp.com",
          } as ConfigType,
          dynamoClient: new DynamoDBClient({ region: "us-east-2" }),
          deadline: baseNow + 5_000,
        },
        target: route.target,
        amountCents: 59680,
        idempotencyKey: "idem_123",
        session: { token: "tok_123", businessId: route.target.businessId },
      });
      expect(res.status).toBe("confirmed");
    } finally {
      vi.restoreAllMocks();
    }
  });

  test("validateRampTarget requires filtered-list agreement for non-admin users", async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    ddbMock.on(PutItemCommand).resolves({});
    const activeFund = {
      id: route.target.fundId,
      display_name: "Test Fund",
      state: "ACTIVE",
      spending_restrictions: {
        interval: "TOTAL",
        limit: { amount: 50000, currency_code: "USD" },
        temporary_limit: null,
      },
      members: [{ user_id: route.target.rampUserId, suspension: null }],
    };
    const suspendedListedFund = {
      ...activeFund,
      members: [
        {
          user_id: route.target.rampUserId,
          suspension: {
            suspended_at: "2026-10-20T12:00:00.000Z",
            suspended_by_ramp: false,
            suspended_by_user_id: null,
          },
        },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: RequestInfo | URL) => {
        const targetUrl = String(url);
        if (targetUrl.endsWith("/developer/v1/token")) {
          return new Response(
            JSON.stringify({ access_token: "tok_123", expires_in: 3600 }),
            { status: 200 },
          );
        }
        if (targetUrl.endsWith("/developer/v1/business")) {
          return new Response(JSON.stringify({ id: route.target.businessId }), {
            status: 200,
          });
        }
        if (
          targetUrl.includes(`/developer/v1/users/${route.target.rampUserId}`)
        ) {
          return new Response(
            JSON.stringify({
              id: route.target.rampUserId,
              email: "owner@acm.illinois.edu",
              status: "USER_ACTIVE",
              role: "BUSINESS_USER",
              business_id: route.target.businessId,
            }),
            { status: 200 },
          );
        }
        if (targetUrl.includes(`/developer/v1/funds/${route.target.fundId}`)) {
          return new Response(JSON.stringify(activeFund), { status: 200 });
        }
        if (targetUrl.includes("/developer/v1/funds?")) {
          return new Response(
            JSON.stringify({
              data: [suspendedListedFund],
              page: { next: null },
            }),
            { status: 200 },
          );
        }
        throw new Error(`Unexpected URL ${targetUrl}`);
      }),
    );

    const validation = await validateRampTarget({
      context: {
        secretConfig: {
          ramp_client_id: "cid",
          ramp_client_secret: "csec",
        } as SecretConfig,
        environmentConfig: {
          RampApiBaseUrl: "https://demo-api.ramp.com",
        } as ConfigType,
        dynamoClient: new DynamoDBClient({ region: "us-east-2" }),
        deadline: Date.now() + 10_000,
      },
      target: route.target,
    });
    expect(validation).toEqual({ status: "access_revoked" });
  });
});

describe("deactivatePaidStripeLink", () => {
  beforeEach(() => {
    ddbMock.reset();
  });

  test("treats a presentation row removed by TTL as already deactivated", async () => {
    ddbMock.on(TransactWriteItemsCommand).rejects(conditionalFailure());
    ddbMock.on(GetItemCommand).resolves({});
    const stripeClient = {
      products: { update: async () => ({}) },
      paymentLinks: { update: async () => ({}) },
    } as unknown as Stripe;
    await expect(
      deactivatePaidStripeLink({
        dynamoClient: new DynamoDBClient({ region: "us-east-2" }),
        stripeClient,
        entry: {
          userId: "owner@acm.illinois.edu",
          linkId: "plink_123",
          invoiceId: "INV-123",
          productId: "prod_123",
        },
        eventId: "evt_123",
        requestLog: logger,
      }),
    ).resolves.toBeUndefined();
  });

  test("still retries when the row is active", async () => {
    ddbMock.on(TransactWriteItemsCommand).rejects(conditionalFailure());
    ddbMock
      .on(GetItemCommand)
      .resolves({ Item: marshall({ active: true, linkId: "plink_123" }) });
    const stripeClient = {
      products: { update: async () => ({}) },
      paymentLinks: { update: async () => ({}) },
    } as unknown as Stripe;
    await expect(
      deactivatePaidStripeLink({
        dynamoClient: new DynamoDBClient({ region: "us-east-2" }),
        stripeClient,
        entry: {
          userId: "owner@acm.illinois.edu",
          linkId: "plink_123",
          invoiceId: "INV-123",
        },
        eventId: "evt_123",
        requestLog: logger,
      }),
    ).rejects.toThrow();
  });
});
