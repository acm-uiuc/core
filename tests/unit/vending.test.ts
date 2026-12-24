import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBClient, GetItemCommand } from "@aws-sdk/client-dynamodb";
import {
  IoTDataPlaneClient,
  PublishCommand,
} from "@aws-sdk/client-iot-data-plane";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { marshall } from "@aws-sdk/util-dynamodb";
import type { Context } from "aws-lambda";
import Stripe from "stripe";
import { createApiKey } from "../../src/api/functions/apiKey.js";
import { genericConfig } from "../../src/common/config.js";
import { AppRoles } from "../../src/common/roles.js";
import { AvailableSQSFunctions } from "../../src/common/types/sqsMessage.js";
import { createJwt } from "./utils.js";

const stripe = vi.hoisted(() => ({
  createSession: vi.fn(),
  retrieveSession: vi.fn(),
  expireSession: vi.fn(),
  captureIntent: vi.fn(),
  cancelIntent: vi.fn(),
}));

vi.mock("stripe", async (importOriginal) => {
  const { default: StripeSdk } =
    await importOriginal<typeof import("stripe")>();
  return {
    default: class extends StripeSdk {
      constructor(...args: ConstructorParameters<typeof StripeSdk>) {
        super(...args);
        this.checkout.sessions.create = stripe.createSession;
        this.checkout.sessions.retrieve = stripe.retrieveSession;
        this.checkout.sessions.expire = stripe.expireSession;
        this.paymentIntents.capture = stripe.captureIntent;
        this.paymentIntents.cancel = stripe.cancelIntent;
      }
    },
  };
});

const dynamo = mockClient(DynamoDBClient);
const sqs = mockClient(SQSClient);
const iot = mockClient(IoTDataPlaneClient);
const sts = mockClient(STSClient);

const dispenseTopic = "vending/vending_machine_qa/commands/vend";
const publishRoleArn =
  "arn:aws:iam::728393074025:role/test-vending-publisher-qa";
const { handler: consumeQueue } = await (async () => {
  vi.stubEnv("VENDING_IOT_ENDPOINT", "https://example.test");
  vi.stubEnv("VENDING_IOT_REGION", "us-east-2");
  vi.stubEnv("VENDING_DISPENSE_TOPIC", dispenseTopic);
  vi.stubEnv("VENDING_IOT_PUBLISH_ROLE_ARN", publishRoleArn);
  try {
    return await import("../../src/api/sqs/index.js");
  } finally {
    vi.unstubAllEnvs();
  }
})();
const { default: init } = await import("../../src/api/server.js");
const app = await init();
const vendingKey = await createApiKey();
const otherKey = await createApiKey();

const vend = {
  vendId: "31910f4d-26e9-4865-9384-8c2eab6b5687",
  slotId: "A#4",
};
const createBody = { ...vend, stripePriceId: "price_test" };
const checkoutSessionId = "cs_test";
const paymentIntentId = "pi_test";
const sessionBody = { checkoutSessionId };
const pendingSession = {
  id: checkoutSessionId,
  mode: "payment",
  status: "open",
  amount_total: 150,
  currency: "usd",
  payment_intent: null,
  metadata: { ...vend, initiator: "acm-vending" },
};
const authorizedIntent = {
  id: paymentIntentId,
  status: "requires_capture",
  amount_capturable: 150,
  currency: "usd",
};
const authorizedSession = {
  ...pendingSession,
  status: "complete",
  payment_intent: authorizedIntent,
};

beforeEach(() => {
  dynamo.reset();
  sqs.reset();
  iot.reset();
  sts.reset();
  dynamo
    .on(GetItemCommand, {
      TableName: genericConfig.ApiKeyTable,
      Key: { keyId: { S: vendingKey.keyId } },
    })
    .resolves({
      Item: marshall({
        keyId: vendingKey.keyId,
        keyHash: vendingKey.hashedKey,
        roles: [AppRoles.VENDING_MACHINE],
      }),
    });
  dynamo
    .on(GetItemCommand, {
      TableName: genericConfig.ApiKeyTable,
      Key: { keyId: { S: otherKey.keyId } },
    })
    .resolves({
      Item: marshall({
        keyId: otherKey.keyId,
        keyHash: otherKey.hashedKey,
        roles: [],
      }),
    });
  for (const mock of Object.values(stripe)) {
    mock.mockReset().mockRejectedValue(new Error("Unexpected Stripe call"));
  }
});

afterAll(() => app.close());

function postVending(
  route: string,
  payload: object,
  headers: Record<string, string> = { "x-api-key": vendingKey.apiKey },
) {
  return app.inject({
    method: "POST",
    url: `/api/v1/vending/${route}`,
    payload,
    headers,
  });
}

describe("Vending API authorization", () => {
  test.each([
    ["create-checkout-session", createBody],
    ["capture", sessionBody],
    ["cancel", sessionBody],
  ] as const)(
    "%s requires an API key with the vending role",
    async (route, body) => {
      expect((await postVending(route, body, {})).statusCode).toBe(401);
      expect(
        (
          await postVending(route, body, {
            authorization: `Bearer ${createJwt()}`,
          })
        ).statusCode,
      ).toBe(401);
      expect(
        (await postVending(route, body, { "x-api-key": otherKey.apiKey }))
          .statusCode,
      ).toBe(403);
      for (const mock of Object.values(stripe)) {
        expect(mock).not.toHaveBeenCalled();
      }
    },
  );
});

describe("Vending checkout", () => {
  test("uses the caller's vend and Price IDs and a stable Stripe idempotency key", async () => {
    const checkoutSession = {
      id: checkoutSessionId,
      url: "https://checkout.stripe.com/c/pay/cs_test",
    };
    stripe.createSession.mockResolvedValue(checkoutSession);

    for (let i = 0; i < 2; i++) {
      const response = await postVending("create-checkout-session", createBody);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ vendId: vend.vendId, checkoutSession });
    }

    const [firstRequest, secondRequest] = stripe.createSession.mock.calls;
    expect(firstRequest).toEqual([
      expect.objectContaining({
        mode: "payment",
        currency: "usd",
        line_items: [{ price: createBody.stripePriceId, quantity: 1 }],
        payment_intent_data: expect.objectContaining({
          capture_method: "manual",
        }),
        payment_method_types: ["card"],
        allow_promotion_codes: false,
        metadata: { ...vend, initiator: "acm-vending" },
      }),
      { idempotencyKey: `vending:${vend.vendId}:create` },
    ]);
    expect(secondRequest).toEqual(firstRequest);
    expect(dynamo.calls().map((call) => call.args[0].input)).toEqual([
      expect.objectContaining({ TableName: genericConfig.ApiKeyTable }),
    ]);
    expect(stripe.captureIntent).not.toHaveBeenCalled();
  });

  test("requires the calling service to supply a vend ID and Stripe Price ID", async () => {
    expect(
      (await postVending("create-checkout-session", { slotId: vend.slotId }))
        .statusCode,
    ).toBe(400);
    expect(stripe.createSession).not.toHaveBeenCalled();
  });

  test("returns a conflict when Stripe rejects a reused vend ID", async () => {
    stripe.createSession.mockRejectedValue(
      new Stripe.errors.StripeIdempotencyError({
        message: "Parameters differ",
      }),
    );
    expect(
      (await postVending("create-checkout-session", createBody)).statusCode,
    ).toBe(409);
  });

  test("rejects a price that Stripe cannot use for checkout", async () => {
    stripe.createSession.mockRejectedValue(
      new Stripe.errors.StripeInvalidRequestError({ code: "resource_missing" }),
    );

    expect(
      (await postVending("create-checkout-session", createBody)).statusCode,
    ).toBe(400);
  });

  test("returns an error when Stripe creates a session without a URL", async () => {
    stripe.createSession.mockResolvedValue({
      id: checkoutSessionId,
      url: null,
    });

    expect(
      (await postVending("create-checkout-session", createBody)).statusCode,
    ).toBe(500);
  });
});

describe("Vending Checkout Session validation", () => {
  test.each([
    { ...authorizedSession, metadata: { initiator: "acm-store" } },
    { ...authorizedSession, mode: "subscription" },
  ])("rejects sessions outside vending payment mode", async (session) => {
    stripe.retrieveSession.mockResolvedValue(session);

    expect((await sendCheckoutCompleted()).statusCode).toBe(404);
    expect((await postVending("capture", sessionBody)).statusCode).toBe(404);
    expect((await postVending("cancel", sessionBody)).statusCode).toBe(404);
    expect(sqs.calls()).toHaveLength(0);
    expect(stripe.captureIntent).not.toHaveBeenCalled();
    expect(stripe.cancelIntent).not.toHaveBeenCalled();
    expect(stripe.expireSession).not.toHaveBeenCalled();
  });

  test.each(["capture", "cancel"])(
    "requires a Checkout Session ID for %s",
    async (route) => {
      expect(
        (await postVending(route, { vendId: vend.vendId })).statusCode,
      ).toBe(400);
      expect(stripe.retrieveSession).not.toHaveBeenCalled();
    },
  );

  test("reports a missing Stripe session as not found", async () => {
    stripe.retrieveSession.mockRejectedValue(
      new Stripe.errors.StripeInvalidRequestError({ code: "resource_missing" }),
    );

    expect((await postVending("capture", sessionBody)).statusCode).toBe(404);
    expect(stripe.captureIntent).not.toHaveBeenCalled();
  });

  test("surfaces a Stripe retrieval failure without queueing a dispense", async () => {
    stripe.retrieveSession.mockRejectedValue(new Error("Stripe unavailable"));

    expect((await sendCheckoutCompleted()).statusCode).toBe(500);
    expect(sqs.calls()).toHaveLength(0);
  });

  test("rejects a session with an unexpanded PaymentIntent", async () => {
    stripe.retrieveSession.mockResolvedValue({
      ...authorizedSession,
      payment_intent: paymentIntentId,
    });

    expect((await sendCheckoutCompleted()).statusCode).toBe(500);
    expect(sqs.calls()).toHaveLength(0);
  });
});

function sendCheckoutCompleted({
  type = "checkout.session.completed",
  initiator = pendingSession.metadata.initiator,
  secret = app.secretConfig.vending_stripe_endpoint_secret,
} = {}) {
  const payload = JSON.stringify({
    id: "evt_test",
    type,
    data: {
      object: {
        id: checkoutSessionId,
        metadata: { ...pendingSession.metadata, initiator },
      },
    },
  });
  return app.inject({
    method: "POST",
    url: "/api/v1/vending/checkout-completed",
    payload,
    headers: {
      "content-type": "application/json",
      "stripe-signature": Stripe.webhooks.generateTestHeaderString({
        payload,
        secret,
      }),
    },
  });
}

describe("Vending dispense", () => {
  test("queues the authorized vend and publishes it to the machine over MQTT", async () => {
    stripe.retrieveSession.mockResolvedValue(authorizedSession);
    sqs.on(SendMessageCommand).resolves({});
    sts.on(AssumeRoleCommand).resolves({
      Credentials: {
        AccessKeyId: "test-access-key",
        SecretAccessKey: "test-secret-key",
        SessionToken: "test-session-token",
        Expiration: new Date(Date.now() + 900_000),
      },
    });
    iot
      .on(PublishCommand)
      .rejectsOnce("Broker unavailable")
      .callsFake(async (_input, getClient) => {
        const credentials = await getClient().config.credentials();
        expect(credentials.accessKeyId).toBe("test-access-key");
        return {};
      });

    expect((await sendCheckoutCompleted()).statusCode).toBe(200);
    const [queued] = sqs.commandCalls(SendMessageCommand);
    expect(queued.args[0].input.QueueUrl).toBe(
      app.environmentConfig.SqsQueueUrl,
    );
    const body = queued.args[0].input.MessageBody!;
    expect(JSON.parse(body)).toEqual({
      function: AvailableSQSFunctions.DispenseVendingItem,
      metadata: { reqId: expect.any(String), initiator: "evt_test" },
      payload: vend,
    });
    expect(dynamo.calls()).toHaveLength(0);
    expect(stripe.captureIntent).not.toHaveBeenCalled();

    const event = {
      Records: [
        {
          body,
          messageId: "dispense-test",
          eventSource: "aws:sqs",
          eventSourceARN:
            "arn:aws:sqs:us-east-2:427040638965:infra-core-api-sqs",
        },
      ],
    };
    const context = { getRemainingTimeInMillis: () => 10_000 } as Context;
    expect(await consumeQueue(event, context)).toEqual({
      batchItemFailures: [{ itemIdentifier: "dispense-test" }],
    });
    expect(await consumeQueue(event, context)).toEqual({
      batchItemFailures: [],
    });
    expect(sts.commandCalls(AssumeRoleCommand)[0].args[0].input.RoleArn).toBe(
      publishRoleArn,
    );
    const publishes = iot.commandCalls(PublishCommand);
    expect(publishes).toHaveLength(2);
    for (const publish of publishes) {
      expect(publish.args[0].input).toMatchObject({
        topic: dispenseTopic,
        qos: 1,
        retain: false,
        payload: Buffer.from(JSON.stringify(vend)),
      });
    }
  });

  test("returns a failure to Stripe when the queue send fails, then accepts its retry", async () => {
    stripe.retrieveSession.mockResolvedValue(authorizedSession);
    sqs.on(SendMessageCommand).rejectsOnce("Queue unavailable").resolves({});

    expect((await sendCheckoutCompleted()).statusCode).toBe(500);
    expect((await sendCheckoutCompleted()).statusCode).toBe(200);
    const payloads = sqs
      .commandCalls(SendMessageCommand)
      .map((call) => JSON.parse(call.args[0].input.MessageBody!).payload);
    expect(payloads).toEqual([vend, vend]);
  });

  test("requires a Stripe signature even when a vending API key is supplied", async () => {
    const response = await postVending("checkout-completed", {});
    expect(response.statusCode).toBe(400);
    expect(stripe.retrieveSession).not.toHaveBeenCalled();
    expect(sqs.calls()).toHaveLength(0);
  });

  test("rejects a webhook signed with a different secret", async () => {
    expect(
      (await sendCheckoutCompleted({ secret: "whsec_wrong" })).statusCode,
    ).toBe(400);
    expect(stripe.retrieveSession).not.toHaveBeenCalled();
    expect(sqs.calls()).toHaveLength(0);
  });

  test("returns an error when the webhook signing secret is missing", async () => {
    const secret = app.secretConfig.vending_stripe_endpoint_secret;
    app.secretConfig.vending_stripe_endpoint_secret = "";
    try {
      expect((await sendCheckoutCompleted({ secret })).statusCode).toBe(500);
      expect(stripe.retrieveSession).not.toHaveBeenCalled();
      expect(sqs.calls()).toHaveLength(0);
    } finally {
      app.secretConfig.vending_stripe_endpoint_secret = secret;
    }
  });

  test.each([{ type: "checkout.session.expired" }, { initiator: "acm-store" }])(
    "ignores unrelated Stripe events (%j)",
    async (event) => {
      expect((await sendCheckoutCompleted(event)).statusCode).toBe(200);
      expect(stripe.retrieveSession).not.toHaveBeenCalled();
      expect(sqs.calls()).toHaveLength(0);
    },
  );

  test("requires valid vend metadata on the current Checkout Session", async () => {
    stripe.retrieveSession.mockResolvedValue({
      ...authorizedSession,
      metadata: { initiator: "acm-vending", slotId: vend.slotId },
    });

    expect((await sendCheckoutCompleted()).statusCode).toBe(400);
    expect(sqs.calls()).toHaveLength(0);
  });
});

const checkoutDecisions = {
  open: {
    unavailable: "expire",
    held: "expire",
    canceled: "canceled",
    captured: "captured",
  },
  complete: {
    unavailable: "reject",
    held: "authorize",
    canceled: "canceled",
    captured: "captured",
  },
  expired: {
    unavailable: "canceled",
    held: "canceled",
    canceled: "canceled",
    captured: "captured",
  },
  unknown: {
    unavailable: "reject",
    held: "release",
    canceled: "canceled",
    captured: "captured",
  },
} as const;

const intentCases = [
  { status: null, state: "unavailable" },
  { status: "processing", state: "unavailable" },
  { status: "requires_action", state: "unavailable" },
  { status: "requires_confirmation", state: "unavailable" },
  { status: "requires_payment_method", state: "unavailable" },
  { status: "unrecognized", state: "unavailable" },
  { status: "requires_capture", state: "held" },
  { status: "canceled", state: "canceled" },
  { status: "succeeded", state: "captured" },
] as const;

const amountCases = [
  { label: "missing total", total: null, capturable: 150, fullHold: false },
  { label: "negative total", total: -1, capturable: -1, fullHold: false },
  { label: "zero total", total: 0, capturable: 0, fullHold: false },
  { label: "partial hold", total: 150, capturable: 149, fullHold: false },
  { label: "full hold", total: 150, capturable: 150, fullHold: true },
  { label: "excess hold", total: 150, capturable: 151, fullHold: false },
];

const expectedActions = {
  reject: { dispense: false, capture: "reject", cancel: "reject" },
  expire: { dispense: false, capture: "reject", cancel: "expire" },
  release: { dispense: false, capture: "reject", cancel: "release" },
  authorize: { dispense: true, capture: "capture", cancel: "release" },
  canceled: { dispense: false, capture: "reject", cancel: "acknowledge" },
  captured: { dispense: false, capture: "acknowledge", cancel: "reject" },
} as const;

const sessionStatuses = [
  "open",
  "complete",
  "expired",
  null,
  "unrecognized",
] as const;

const paymentCases = sessionStatuses.flatMap((status) =>
  intentCases.flatMap((intent) =>
    amountCases.map((amount) => {
      const knownStatus =
        status === null || status === "unrecognized" ? "unknown" : status;
      const decision = checkoutDecisions[knownStatus][intent.state];
      return {
        label: `${status}/${intent.status}/${amount.label}`,
        session: {
          ...pendingSession,
          status,
          amount_total: amount.total,
          payment_intent:
            intent.status === null
              ? null
              : {
                  ...authorizedIntent,
                  status: intent.status,
                  amount_capturable: amount.capturable,
                },
        },
        expected:
          expectedActions[
            decision === "authorize" && !amount.fullHold ? "release" : decision
          ],
      };
    }),
  ),
);

describe("Vending payment state model", () => {
  test.each(paymentCases)("$label", async ({ session, expected }) => {
    stripe.retrieveSession.mockResolvedValue(session);
    stripe.captureIntent.mockResolvedValue({ status: "succeeded" });
    stripe.cancelIntent.mockResolvedValue({ status: "canceled" });
    stripe.expireSession.mockResolvedValue({ status: "expired" });
    sqs.on(SendMessageCommand).resolves({});

    expect((await sendCheckoutCompleted()).statusCode).toBe(200);
    expect(sqs.commandCalls(SendMessageCommand)).toHaveLength(
      Number(expected.dispense),
    );
    expect(stripe.captureIntent).not.toHaveBeenCalled();
    expect(stripe.cancelIntent).not.toHaveBeenCalled();
    expect(stripe.expireSession).not.toHaveBeenCalled();

    // Each route sees the same Stripe snapshot. Check each operation independently.
    expect((await postVending("capture", sessionBody)).statusCode).toBe(
      expected.capture === "reject" ? 409 : 200,
    );
    const captures = Number(expected.capture === "capture");
    expect(stripe.captureIntent).toHaveBeenCalledTimes(captures);
    expect(stripe.cancelIntent).not.toHaveBeenCalled();
    expect(stripe.expireSession).not.toHaveBeenCalled();

    expect((await postVending("cancel", sessionBody)).statusCode).toBe(
      expected.cancel === "reject" ? 409 : 200,
    );
    expect(stripe.cancelIntent).toHaveBeenCalledTimes(
      Number(expected.cancel === "release"),
    );
    expect(stripe.expireSession).toHaveBeenCalledTimes(
      Number(expected.cancel === "expire"),
    );
    expect(stripe.captureIntent).toHaveBeenCalledTimes(captures);
    expect(sqs.commandCalls(SendMessageCommand)).toHaveLength(
      Number(expected.dispense),
    );
  });
});

describe("Vending capture", () => {
  test("captures the hold and acknowledges a retry using Stripe's current state", async () => {
    stripe.retrieveSession
      .mockResolvedValueOnce(authorizedSession)
      .mockResolvedValueOnce({
        ...authorizedSession,
        payment_intent: { ...authorizedIntent, status: "succeeded" },
      });
    stripe.captureIntent.mockResolvedValue({ status: "succeeded" });

    expect((await postVending("capture", sessionBody)).statusCode).toBe(200);
    expect((await postVending("capture", sessionBody)).statusCode).toBe(200);
    expect(stripe.captureIntent).toHaveBeenCalledExactlyOnceWith(
      paymentIntentId,
      undefined,
      { idempotencyKey: `vending:${checkoutSessionId}:capture` },
    );
  });

  test("reports an unsuccessful Stripe capture", async () => {
    stripe.retrieveSession.mockResolvedValue(authorizedSession);
    stripe.captureIntent.mockResolvedValue({ status: "processing" });

    expect((await postVending("capture", sessionBody)).statusCode).toBe(409);
  });
});

describe("Vending cancellation", () => {
  test("expires an open Checkout Session and acknowledges a retry", async () => {
    const expiredSession = { ...pendingSession, status: "expired" };
    stripe.retrieveSession
      .mockResolvedValueOnce(pendingSession)
      .mockResolvedValueOnce(expiredSession);
    stripe.expireSession.mockResolvedValue(expiredSession);

    expect((await postVending("cancel", sessionBody)).statusCode).toBe(200);
    expect((await postVending("cancel", sessionBody)).statusCode).toBe(200);
    expect(stripe.expireSession).toHaveBeenCalledExactlyOnceWith(
      checkoutSessionId,
      {},
      { idempotencyKey: `vending:${checkoutSessionId}:expire` },
    );
    expect(stripe.cancelIntent).not.toHaveBeenCalled();
  });

  test("releases a payment hold and acknowledges a retry", async () => {
    const canceledIntent = { ...authorizedIntent, status: "canceled" };
    stripe.retrieveSession
      .mockResolvedValueOnce(authorizedSession)
      .mockResolvedValueOnce({
        ...authorizedSession,
        payment_intent: canceledIntent,
      });
    stripe.cancelIntent.mockResolvedValue(canceledIntent);

    expect((await postVending("cancel", sessionBody)).statusCode).toBe(200);
    expect((await postVending("cancel", sessionBody)).statusCode).toBe(200);
    expect(stripe.cancelIntent).toHaveBeenCalledExactlyOnceWith(
      paymentIntentId,
      { cancellation_reason: undefined },
      { idempotencyKey: `vending:${checkoutSessionId}:cancel` },
    );
    expect(stripe.expireSession).not.toHaveBeenCalled();
  });

  test.each([
    {
      session: pendingSession,
      action: "expireSession",
      result: { status: "open" },
    },
    {
      session: authorizedSession,
      action: "cancelIntent",
      result: { status: "requires_capture" },
    },
  ] as const)(
    "reports a conflict when $action fails to reach its terminal state",
    async ({ session, action, result }) => {
      stripe.retrieveSession.mockResolvedValue(session);
      stripe[action].mockResolvedValue(result);

      expect((await postVending("cancel", sessionBody)).statusCode).toBe(409);
      expect(stripe[action]).toHaveBeenCalledOnce();
    },
  );
});
