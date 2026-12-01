import { AvailableSQSFunctions } from "common/types/sqsMessage.js";
import {
  currentEnvironmentConfig,
  runEnvironment,
  SQSHandlerFunction,
} from "../index.js";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { genericConfig, SecretConfig } from "common/config.js";
import { SQSClient } from "@aws-sdk/client-sqs";
import { getSecretConfig } from "../utils.js";
import { deliverSubscriberCallback } from "api/functions/subscriberCallback.js";
import {
  primaryDynamoClient,
  resolveStripeLinkForEvent,
} from "api/functions/ramp/records.js";
import { processStripeLinkSettlement } from "api/functions/ramp/settlement.js";

const dynamoClient = new DynamoDBClient({ region: genericConfig.AwsRegion });
const sqsClient = new SQSClient({ region: genericConfig.AwsRegion });

export const stripeLinkSubscriberCallbackHandler: SQSHandlerFunction<
  AvailableSQSFunctions.StripeLinkSubscriberCallback
> = async (payload, _metadata, logger, context) => {
  const remaining = context?.getRemainingTimeInMillis?.();
  const deadline =
    remaining === undefined ? undefined : Date.now() + remaining - 5_000;

  const { route, presentation, ambiguousPresentationCount } =
    await resolveStripeLinkForEvent({
      regionalDynamoClient: dynamoClient,
      linkId: payload.linkId,
      deadline,
    });

  if (ambiguousPresentationCount > 1) {
    // Each row carries its own callbackUrl and signingSecret, so picking one
    // arbitrarily could send payment details to the wrong subscriber. Fail
    // instead, and let the message land in the DLQ for investigation.
    logger.error(
      { linkId: payload.linkId, itemCount: ambiguousPresentationCount },
      "Multiple Stripe links found for subscriber callback; refusing to deliver.",
    );
    throw new Error(
      `Multiple Stripe links found for linkId ${payload.linkId}; refusing to deliver.`,
    );
  }

  const destination = route ?? presentation;
  if (!destination) {
    logger.warn(
      { linkId: payload.linkId },
      "Stripe link not found for subscriber callback, retrying.",
    );
    throw new Error("Stripe link not found for subscriber callback, retrying");
  }

  const { callbackUrl, signingSecret } = destination;
  if (!callbackUrl || !signingSecret) {
    logger.info(
      { linkId: payload.linkId },
      "Stripe link has no callbackUrl/signingSecret; dropping message.",
    );
    return;
  }
  await deliverSubscriberCallback({
    callbackUrl,
    signingSecret,
    eventId: payload.eventId,
    body: {
      type: payload.eventType,
      eventId: payload.eventId,
      linkId: payload.linkId,
      invoiceId: payload.invoiceId,
      amount: payload.amount,
      currency: payload.currency,
      paidInFull: payload.paidInFull,
      paymentMethod: payload.paymentMethod ?? null,
      payerName: payload.payerName ?? null,
      payerEmail: payload.payerEmail ?? null,
      occurredAt: payload.occurredAt,
    },
    logger,
  });
};

export const processStripeLinkSettlementHandler: SQSHandlerFunction<
  AvailableSQSFunctions.ProcessStripeLinkSettlement
> = async (payload, metadata, logger, context) => {
  const secretConfig: SecretConfig = await getSecretConfig({
    logger,
    commonConfig: { region: genericConfig.AwsRegion },
  });
  await processStripeLinkSettlement({
    dynamoClient: primaryDynamoClient,
    sqsClient,
    secretConfig,
    environmentConfig: currentEnvironmentConfig,
    runEnvironment,
    key: payload,
    metadata,
    logger,
    remainingTimeInMillis: context?.getRemainingTimeInMillis,
  });
};
