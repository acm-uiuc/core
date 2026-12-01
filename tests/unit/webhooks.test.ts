import { afterAll, expect, test, beforeEach, vi, describe } from "vitest";
import init from "../../src/api/server.js";
import { mockClient } from "aws-sdk-client-mock";
import { secretObject } from "./secret.testdata.js";
import {
  DynamoDBClient,
  GetItemCommand,
  QueryCommand,
} from "@aws-sdk/client-dynamodb";
import supertest from "supertest";
import { marshall } from "@aws-sdk/util-dynamodb";
import stripe from "stripe";
import { genericConfig } from "../../src/common/config.js";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { randomUUID } from "crypto";

const ddbMock = mockClient(DynamoDBClient);
const sqsMock = mockClient(SQSClient);

const linkId = randomUUID();
const paymentLinkMock = {
  id: linkId,
  url: `https://buy.stripe.com/${linkId}`,
};

vi.mock(import("../../src/api/functions/stripe.js"), async (importOriginal) => {
  const mod = await importOriginal();
  return {
    ...mod,
    getPaymentMethodForPaymentIntent: vi.fn().mockImplementation(async () => {
      return {
        type: "us_bank_account",
        us_bank_account: {
          bank_name: "ACM Bank N.A.",
          account_type: "checking",
          last4: "0123",
        },
      };
    }),
    getPaymentMethodDescriptionString: vi.fn().mockImplementation(async () => {
      return "Your payment method here.";
    }),
  };
});

const app = await init();
describe("Test Stripe webhooks", async () => {
  test("Stripe Payment Link skips non-existing links", async () => {
    sqsMock.on(SendMessageCommand).rejects();
    ddbMock
      .on(QueryCommand, {
        TableName: genericConfig.StripeLinksDynamoTableName,
        IndexName: "LinkIdIndex",
      })
      .resolvesOnce({
        Items: [],
      });
    const payload = JSON.stringify({
      type: "checkout.session.completed",
      id: "evt_abc123",
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          payment_link: linkId,
          payment_intent: "pi_123",
          amount_total: 10000,
          currency: "usd",
          customer_details: {
            name: "Test User",
            email: "testuser@example.com",
          },
        },
      },
    });
    await app.ready();
    const response = await supertest(app.server)
      .post("/api/v1/stripe/webhook")
      .set("content-type", "application/json")
      .set(
        "stripe-signature",
        stripe.webhooks.generateTestHeaderString({
          payload,
          secret: secretObject.stripe_links_endpoint_secret,
        }),
      )
      .send(payload);
    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual(
      expect.objectContaining({
        handled: false,
      }),
    );
  });
  test("Stripe Payment Link validates webhook signature", async () => {
    sqsMock.on(SendMessageCommand).rejects();
    ddbMock
      .on(QueryCommand, {
        TableName: genericConfig.StripeLinksDynamoTableName,
        IndexName: "LinkIdIndex",
      })
      .rejects();
    const payload = JSON.stringify({
      type: "checkout.session.completed",
      id: "evt_abc123",
      data: {
        object: {
          payment_link: linkId,
          payment_intent: "pi_123",
          amount_total: 10000,
          currency: "usd",
          customer_details: {
            name: "Test User",
            email: "testuser@example.com",
          },
        },
      },
    });
    await app.ready();
    const response = await supertest(app.server)
      .post("/api/v1/stripe/webhook")
      .set("content-type", "application/json")
      .set(
        "stripe-signature",
        stripe.webhooks.generateTestHeaderString({ payload, secret: "nah" }),
      )
      .send(payload);
    expect(response.statusCode).toBe(400);
    expect(response.body).toStrictEqual({
      error: true,
      id: 104,
      message: "Stripe webhook could not be validated.",
      name: "ValidationError",
    });
  });
  test.each([
    ["dev", 200],
    ["prod", 400],
  ] as const)(
    "accepts a local CLI signing secret only in dev (%s)",
    async (runEnvironment, statusCode) => {
      const previousEnvironment = app.runEnvironment;
      const secret = "whsec_local_cli";
      const payload = JSON.stringify({
        id: "evt_local_cli",
        type: "ping",
        created: Math.floor(Date.now() / 1000),
        data: { object: {} },
      });
      vi.stubEnv("STRIPE_LINKS_ENDPOINT_SECRET", secret);
      app.runEnvironment = runEnvironment;
      try {
        await app.ready();
        const response = await supertest(app.server)
          .post("/api/v1/stripe/webhook")
          .set("content-type", "application/json")
          .set(
            "stripe-signature",
            stripe.webhooks.generateTestHeaderString({ payload, secret }),
          )
          .send(payload);
        expect(response.statusCode).toBe(statusCode);
        if (statusCode === 200) {
          expect(response.body.handled).toBe(false);
        } else {
          expect(response.body.message).toBe(
            "Stripe webhook could not be validated.",
          );
        }
      } finally {
        app.runEnvironment = previousEnvironment;
        vi.unstubAllEnvs();
      }
    },
  );
  test("Stripe Payment Link emails successfully", async () => {
    const queueId = randomUUID();
    sqsMock.on(SendMessageCommand).resolves({ MessageId: queueId });
    ddbMock
      .on(QueryCommand, {
        TableName: genericConfig.StripeLinksDynamoTableName,
        IndexName: "LinkIdIndex",
      })
      .resolves({
        Count: 1,
        Items: [
          marshall({
            linkId,
            userId: "testUser@illinois.edu",
            url: paymentLinkMock.url,
            active: true,
            invoiceId: "ACM102",
            amount: 100,
            createdAt: "2025-02-09T17:11:30.762Z",
          }),
        ],
      });
    const payload = JSON.stringify({
      type: "checkout.session.completed",
      id: "evt_abc123",
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          payment_link: linkId,
          amount_total: 10000,
          payment_intent: "pi_123",
          currency: "usd",
          payment_status: "paid",
          customer_details: {
            name: "Test User",
            email: "testuser@example.com",
          },
        },
      },
    });
    await app.ready();
    const response = await supertest(app.server)
      .post("/api/v1/stripe/webhook")
      .set("content-type", "application/json")
      .set(
        "stripe-signature",
        stripe.webhooks.generateTestHeaderString({
          payload,
          secret: secretObject.stripe_links_endpoint_secret,
        }),
      )
      .send(payload);
    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual(
      expect.objectContaining({
        handled: true,
        queueId,
      }),
    );
  });
  test("Stripe Payment Link acknowledges a paid link with no record", async () => {
    sqsMock.on(SendMessageCommand).rejects();
    ddbMock
      .on(QueryCommand, {
        TableName: genericConfig.StripeLinksDynamoTableName,
        IndexName: "LinkIdIndex",
      })
      .resolvesOnce({
        Items: [],
      });
    const payload = JSON.stringify({
      type: "checkout.session.completed",
      id: "evt_abc123",
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          payment_link: linkId,
          amount_total: 10000,
          payment_intent: "pi_123",
          currency: "usd",
          payment_status: "paid",
          customer_details: {
            name: "Test User",
            email: "testuser@example.com",
          },
        },
      },
    });
    await app.ready();
    const response = await supertest(app.server)
      .post("/api/v1/stripe/webhook")
      .set("content-type", "application/json")
      .set(
        "stripe-signature",
        stripe.webhooks.generateTestHeaderString({
          payload,
          secret: secretObject.stripe_links_endpoint_secret,
        }),
      )
      .send(payload);
    // Retrying can't make an unknown link resolvable, so don't ask Stripe to.
    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual(
      expect.objectContaining({
        handled: false,
      }),
    );
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    (app as any).redisClient.flushall();
    ddbMock.reset();
    sqsMock.reset();
    ddbMock.on(GetItemCommand).resolves({});
  });
});
