import { withRoles, withTags } from "api/components/index.js";
import {
  cancelPaymentIntent,
  capturePaymentIntent,
} from "api/functions/stripe.js";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { genericConfig } from "common/config.js";
import {
  InternalServerError,
  ItemNotAvailableError,
  ResourceConflictError,
  UnauthenticatedError,
  ValidationError,
} from "common/errors/index.js";
import { AppRoles } from "common/roles.js";
import {
  AvailableSQSFunctions,
  SQSPayload,
  vendingDispensePayloadSchema,
} from "common/types/sqsMessage.js";
import { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import rawbody from "fastify-raw-body";
import {
  FastifyZodOpenApiSchema,
  FastifyZodOpenApiTypeProvider,
} from "fastify-zod-openapi";
import Stripe from "stripe";
import * as z from "zod/v4";

const STRIPE_TRANSACTION_INITIATOR = "acm-vending";

const createCheckoutSessionSchema = vendingDispensePayloadSchema.extend({
  stripePriceId: z.string().startsWith("price_").min(7),
});

const checkoutSessionIdSchema = z.object({
  checkoutSessionId: z.string().startsWith("cs_").min(4).max(255),
});

enum VendingPaymentStatus {
  PENDING,
  AUTHORIZED,
  CAPTURED,
  CANCELED,
}

function vendingSchema<T extends FastifyZodOpenApiSchema>(schema: T) {
  return withRoles(
    [AppRoles.VENDING_MACHINE],
    withTags(["Vending"], { ...schema, security: [{ apiKeyHeader: [] }] }),
    { disableApiKeyAuth: false, notes: "Requires an API key." },
  );
}

async function getVendingCheckout(stripe: Stripe, checkoutSessionId: string) {
  let session: Stripe.Checkout.Session;
  try {
    session = await stripe.checkout.sessions.retrieve(checkoutSessionId, {
      expand: ["payment_intent"],
    });
  } catch (error) {
    if (
      error instanceof Stripe.errors.StripeInvalidRequestError &&
      error.code === "resource_missing"
    ) {
      throw new ItemNotAvailableError({
        message: "Vending checkout session not found.",
      });
    }
    throw error;
  }

  if (
    session.mode !== "payment" ||
    session.metadata?.initiator !== STRIPE_TRANSACTION_INITIATOR
  ) {
    throw new ItemNotAvailableError({
      message: "Vending checkout session not found.",
    });
  }
  const paymentIntent = session.payment_intent;
  if (typeof paymentIntent === "string") {
    throw new InternalServerError({
      message: "Stripe did not expand the vending payment intent.",
    });
  }
  return { session, paymentIntent };
}

function getPaymentStatus({
  session,
  paymentIntent,
}: Awaited<ReturnType<typeof getVendingCheckout>>): VendingPaymentStatus {
  if (paymentIntent?.status === "succeeded") {
    return VendingPaymentStatus.CAPTURED;
  }
  if (session.status === "expired" || paymentIntent?.status === "canceled") {
    return VendingPaymentStatus.CANCELED;
  }
  if (
    session.status === "complete" &&
    paymentIntent?.status === "requires_capture" &&
    paymentIntent.amount_capturable > 0 &&
    paymentIntent.amount_capturable === session.amount_total
  ) {
    return VendingPaymentStatus.AUTHORIZED;
  }
  return VendingPaymentStatus.PENDING;
}

const vendingPlugin: FastifyPluginAsync = async (fastify) => {
  await fastify.register(rawbody, {
    field: "rawBody",
    global: false,
    runFirst: true,
  });

  const authorizeVending = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => {
    if (
      typeof request.headers["x-api-key"] !== "string" ||
      !request.headers["x-api-key"]
    ) {
      throw new UnauthenticatedError({
        message: "A vending API key is required.",
      });
    }
    await fastify.authorizeFromSchema(request, reply);
  };

  fastify.withTypeProvider<FastifyZodOpenApiTypeProvider>().post(
    "/create-checkout-session",
    {
      schema: vendingSchema({
        summary: "Creates a Stripe checkout session with manual capture.",
        body: createCheckoutSessionSchema,
        response: {
          200: z.object({
            vendId: z.uuid(),
            checkoutSession: z.object({ id: z.string(), url: z.url() }),
          }),
        },
      }),
      onRequest: authorizeVending,
    },
    async (request, reply) => {
      const { vendId, slotId, stripePriceId } = request.body;
      try {
        const stripe = new Stripe(fastify.secretConfig.stripe_secret_key);
        const checkoutSession = await stripe.checkout.sessions.create(
          {
            mode: "payment",
            currency: "usd",
            payment_method_types: ["card"],
            line_items: [{ price: stripePriceId, quantity: 1 }],
            metadata: {
              vendId,
              slotId,
              initiator: STRIPE_TRANSACTION_INITIATOR,
            },
            payment_intent_data: {
              capture_method: "manual",
              statement_descriptor_suffix: "VENDING",
            },
            allow_promotion_codes: false,
            custom_text: {
              submit: {
                message:
                  "Your payment method will be charged only if the item dispenses.",
              },
            },
            success_url: "https://acm.gg",
            cancel_url: "https://acm.gg",
          },
          { idempotencyKey: `vending:${vendId}:create` },
        );
        if (!checkoutSession.url) {
          throw new InternalServerError({
            message: "Could not create Stripe checkout session.",
          });
        }
        return reply.status(200).send({
          vendId,
          checkoutSession: {
            id: checkoutSession.id,
            url: checkoutSession.url,
          },
        });
      } catch (error) {
        if (error instanceof Stripe.errors.StripeIdempotencyError) {
          throw new ResourceConflictError({
            message:
              "This vend ID was already used with different checkout details.",
          });
        }
        if (error instanceof Stripe.errors.StripeInvalidRequestError) {
          throw new ValidationError({
            message:
              "Stripe could not create a checkout with the supplied price.",
          });
        }
        throw error;
      }
    },
  );

  fastify.withTypeProvider<FastifyZodOpenApiTypeProvider>().post(
    "/checkout-completed",
    {
      config: { rawBody: true },
      schema: withTags(["Vending"], {
        summary:
          "Stripe webhook which queues a vend upon successfully authorizing a payment hold.",
        hide: true,
      }),
    },
    async (request, reply) => {
      const signature = request.headers["stripe-signature"];
      if (!request.rawBody || typeof signature !== "string") {
        throw new ValidationError({
          message: "Missing Stripe signature or raw request body.",
        });
      }
      const endpointSecret =
        fastify.secretConfig.vending_stripe_endpoint_secret;
      if (!endpointSecret) {
        throw new InternalServerError({
          message: "The vending Stripe webhook is not configured.",
        });
      }

      let event: Stripe.Event;
      try {
        event = Stripe.webhooks.constructEvent(
          request.rawBody,
          signature,
          endpointSecret,
        );
      } catch {
        throw new ValidationError({
          message: "The Stripe webhook could not be successfully validated.",
        });
      }

      if (
        event.type !== "checkout.session.completed" ||
        event.data.object.metadata?.initiator !== STRIPE_TRANSACTION_INITIATOR
      ) {
        return reply.status(200).send();
      }

      const stripe = new Stripe(fastify.secretConfig.stripe_secret_key);
      const checkout = await getVendingCheckout(stripe, event.data.object.id);
      if (getPaymentStatus(checkout) !== VendingPaymentStatus.AUTHORIZED) {
        return reply.status(200).send();
      }
      const dispense = vendingDispensePayloadSchema.safeParse(
        checkout.session.metadata,
      );
      if (!dispense.success) {
        throw new ValidationError({
          message: "The Checkout Session is missing valid vend metadata.",
        });
      }

      const message: SQSPayload<AvailableSQSFunctions.DispenseVendingItem> = {
        function: AvailableSQSFunctions.DispenseVendingItem,
        metadata: { reqId: request.id, initiator: event.id },
        payload: dispense.data,
      };
      fastify.sqsClient ??= new SQSClient({ region: genericConfig.AwsRegion });
      await fastify.sqsClient.send(
        new SendMessageCommand({
          QueueUrl: fastify.environmentConfig.SqsQueueUrl,
          MessageBody: JSON.stringify(message),
          MessageGroupId: "vendingDispensal",
        }),
      );
      return reply.status(200).send();
    },
  );

  fastify.withTypeProvider<FastifyZodOpenApiTypeProvider>().post(
    "/capture",
    {
      schema: vendingSchema({
        summary: "Captures an authorized payment after a successful dispensal.",
        body: checkoutSessionIdSchema,
      }),
      onRequest: authorizeVending,
    },
    async (request, reply) => {
      const { checkoutSessionId } = request.body;
      const stripe = new Stripe(fastify.secretConfig.stripe_secret_key);
      const checkout = await getVendingCheckout(stripe, checkoutSessionId);
      const status = getPaymentStatus(checkout);
      if (status === VendingPaymentStatus.CAPTURED) {
        return reply.status(200).send();
      }
      if (
        status !== VendingPaymentStatus.AUTHORIZED ||
        !checkout.paymentIntent
      ) {
        throw new ResourceConflictError({
          message: "The vending payment is not available for capture.",
        });
      }
      const captured = await capturePaymentIntent({
        stripeApiKey: fastify.secretConfig.stripe_secret_key,
        paymentIntentId: checkout.paymentIntent.id,
        idempotencyKey: `vending:${checkoutSessionId}:capture`,
      });
      if (captured.status !== "succeeded") {
        throw new ResourceConflictError({
          message: "Stripe has not completed capture of the vending payment.",
        });
      }
      return reply.status(200).send();
    },
  );

  fastify.withTypeProvider<FastifyZodOpenApiTypeProvider>().post(
    "/cancel",
    {
      schema: vendingSchema({
        summary:
          "Expires an open checkout session or releases an active payment hold.",
        body: checkoutSessionIdSchema,
      }),
      onRequest: authorizeVending,
    },
    async (request, reply) => {
      const { checkoutSessionId } = request.body;
      const stripe = new Stripe(fastify.secretConfig.stripe_secret_key);
      const checkout = await getVendingCheckout(stripe, checkoutSessionId);
      const { session, paymentIntent } = checkout;
      const status = getPaymentStatus(checkout);
      if (status === VendingPaymentStatus.CANCELED) {
        return reply.status(200).send();
      }
      if (status === VendingPaymentStatus.CAPTURED) {
        throw new ResourceConflictError({
          message: "The vending payment has already been captured.",
        });
      }

      // A completed Checkout Session can only be canceled through its hold.
      if (session.status === "open") {
        const expired = await stripe.checkout.sessions.expire(
          checkoutSessionId,
          {},
          { idempotencyKey: `vending:${checkoutSessionId}:expire` },
        );
        if (expired.status === "expired") {
          return reply.status(200).send();
        }
      } else if (paymentIntent?.status === "requires_capture") {
        const canceled = await cancelPaymentIntent({
          stripeApiKey: fastify.secretConfig.stripe_secret_key,
          paymentIntentId: paymentIntent.id,
          idempotencyKey: `vending:${checkoutSessionId}:cancel`,
        });
        if (canceled.status === "canceled") {
          return reply.status(200).send();
        }
      }
      throw new ResourceConflictError({
        message: "The vending checkout cannot be canceled.",
      });
    },
  );
};

export default vendingPlugin;
