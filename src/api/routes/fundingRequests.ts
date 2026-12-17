import { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";
import { FastifyZodOpenApiTypeProvider } from "fastify-zod-openapi";
import * as z from "zod/v4";
import rateLimiter from "api/plugins/rateLimiter.js";
import { withRoles, withTags } from "api/components/index.js";
import {
  BaseError,
  DatabaseInsertError,
  InternalServerError,
  ResourceConflictError,
  UnauthorizedError,
  ValidationError,
} from "common/errors/index.js";
import { AppRoles } from "common/roles.js";
import { assertAuthenticated } from "api/authenticated.js";
import {
  TransactionCanceledException,
  TransactWriteItemsCommand,
} from "@aws-sdk/client-dynamodb";
import { marshall } from "@aws-sdk/util-dynamodb";
import { genericConfig, notificationRecipients } from "common/config.js";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { AvailableSQSFunctions, SQSPayload } from "common/types/sqsMessage.js";
import { OrganizationId, Organizations } from "@acm-uiuc/js-shared";
import { buildAuditLogTransactPut } from "api/functions/auditLog.js";
import { Modules } from "common/modules.js";
import {
  FUNDING_REQUEST_RETENTION_DAYS,
  FUNDING_REQUEST_RETENTION_DAYS_QA,
} from "common/constants.js";
import {
  formatCentsAsUsd,
  fundingRequestCreateSchema,
  fundingRequestDetail,
  fundingRequestEditSchema,
  fundingRequestHistoryResponse,
  fundingRequestListQuery,
  fundingRequestListResponse,
  fundingRequestPostResponse,
  FundingRequestStatus,
  fundingRequestStatusUpdateSchema,
  fundingRequestWithdrawSchema,
  getNextFundingRequestStatuses,
  isWithdrawableFundingRequestStatus,
  formatFundingRequestStatus,
  isEditableFundingRequestStatus,
} from "common/types/fundingRequest.js";
import {
  buildFundingRequestEditItems,
  buildFundingRequestStatusItems,
  diffFundingRequest,
  escapeHtml,
  getAccessibleFundingRequest,
  getAccessibleFundingRequestRow,
  getFundingRequestHistory,
  getFundingRequestScope,
  listFundingRequests,
} from "api/functions/fundingRequests.js";
import { getUserOrgRoles } from "api/functions/organizations.js";

// TODO: the remaining endpoints still use [] (any authenticated user) until
// they are implemented with their own roles.

const requestIdParams = z.object({
  requestId: z.string().min(1).meta({
    description: "Funding request ID.",
    example: "6667e095-8b04-4877-b361-f636f459ba42",
  }),
});

async function assertCanManageFundingRequest({
  fastify,
  request,
  orgId,
  allowTreasurer = true,
}: {
  fastify: FastifyInstance;
  request: FastifyRequest;
  orgId: OrganizationId;
  allowTreasurer?: boolean;
}): Promise<void> {
  if (
    allowTreasurer &&
    request.userRoles?.has(AppRoles.FUNDING_REQUEST_ADMIN)
  ) {
    return;
  }
  if (!request.username) {
    throw new UnauthorizedError({ message: "User is not authenticated." });
  }
  const userOrgRoles = await getUserOrgRoles({
    username: request.username,
    dynamoClient: fastify.dynamoClient,
    logger: request.log,
  });
  const leadsOrg = userOrgRoles.some(
    (x) => x.org === orgId && x.role === "LEAD",
  );
  if (!leadsOrg) {
    throw new UnauthorizedError({
      message:
        "User is not authorized to manage funding requests for this organization.",
    });
  }
}

const fundingRequestRoutes: FastifyPluginAsync = async (fastify, _options) => {
  await fastify.register(rateLimiter, {
    limit: 20,
    duration: 30,
    rateLimitIdentifier: "fundingRequests",
  });

  fastify.withTypeProvider<FastifyZodOpenApiTypeProvider>().post(
    "",
    {
      schema: withRoles(
        [AppRoles.AT_LEAST_ONE_ORG_MANAGER],
        withTags(["Funding Requests"], {
          summary: "Create a new funding request.",
          body: fundingRequestCreateSchema,
          response: {
            201: {
              description: "The funding request was created.",
              content: {
                "application/json": {
                  schema: fundingRequestPostResponse,
                },
              },
            },
          },
        }),
      ),
      onRequest: fastify.authorizeFromSchema,
    },
    assertAuthenticated(async (request, reply) => {
      const { orgId, semesterId, title, description, requestedAmountCents } =
        request.body;
      await assertCanManageFundingRequest({ fastify, request, orgId });

      const requestId = request.id;
      const createdAt = new Date().toISOString();
      const expiresAt =
        Math.floor(Date.now() / 1000) +
        86400 *
          (fastify.runEnvironment === "prod"
            ? FUNDING_REQUEST_RETENTION_DAYS
            : FUNDING_REQUEST_RETENTION_DAYS_QA);
      const mainRow = {
        semesterId,
        "orgId#requestId": `${orgId}#${requestId}`,
        requestId,
        orgId,
        title,
        description,
        requestedAmountCents,
        currentStatus: FundingRequestStatus.SUBMITTED,
        createdBy: request.username,
        createdAt,
        updatedAt: createdAt,
        expiresAt,
      };
      const historyRow = {
        requestId,
        "createdAt#status": `${createdAt}#${FundingRequestStatus.SUBMITTED}`,
        status: FundingRequestStatus.SUBMITTED,
        semesterId,
        createdBy: request.username,
        notes: "Request submitted.",
        expiresAt,
      };
      const logStatement = buildAuditLogTransactPut({
        entry: {
          module: Modules.FUNDING_REQUESTS,
          actor: request.username,
          target: `${semesterId}/${requestId}`,
          requestId: request.id,
          message: `Created funding request "${title}".`,
        },
      });

      try {
        await fastify.dynamoClient.send(
          new TransactWriteItemsCommand({
            TransactItems: [
              {
                Put: {
                  TableName: genericConfig.FundingRequestsTableName,
                  Item: marshall(mainRow, { removeUndefinedValues: true }),
                  ConditionExpression: "attribute_not_exists(requestId)",
                },
              },
              {
                Put: {
                  TableName: genericConfig.FundingRequestsStatusTableName,
                  Item: marshall(historyRow, { removeUndefinedValues: true }),
                },
              },
              ...(logStatement ? [logStatement] : []),
            ],
          }),
        );
      } catch (e) {
        if (e instanceof BaseError) {
          throw e;
        }
        request.log.error(e);
        throw new DatabaseInsertError({
          message: "Could not save funding request.",
        });
      }

      reply.status(201).send({
        id: requestId,
        status: FundingRequestStatus.SUBMITTED,
      });
      const sqsPayload: SQSPayload<AvailableSQSFunctions.EmailNotifications> = {
        function: AvailableSQSFunctions.EmailNotifications,
        metadata: {
          initiator: request.username,
          reqId: request.id,
        },
        payload: {
          to: [notificationRecipients[fastify.runEnvironment].Treasurer],
          subject: "New Funding Request",
          content: `A new funding request "${title}" for ${formatCentsAsUsd(requestedAmountCents)} has been submitted by ${Organizations[orgId].name}. Please visit the management portal for more details.`,
          callToActionButton: {
            name: "View Funding Request",
            url: `${fastify.environmentConfig.UserFacingUrl}/fundingRequests/${requestId}`,
          },
        },
      };
      if (!fastify.sqsClient) {
        fastify.sqsClient = new SQSClient({
          region: genericConfig.AwsRegion,
        });
      }
      const result = await fastify.sqsClient.send(
        new SendMessageCommand({
          QueueUrl: fastify.environmentConfig.SqsQueueUrl,
          MessageBody: JSON.stringify(sqsPayload),
          MessageGroupId: "fundingRequestNotification",
        }),
      );
      if (!result.MessageId) {
        request.log.error(result);
        throw new InternalServerError({
          message: "Could not add funding request email to queue.",
        });
      }
      request.log.info(
        `Queued funding request email to SQS with message ID ${result.MessageId}`,
      );
    }),
  );

  fastify.withTypeProvider<FastifyZodOpenApiTypeProvider>().get(
    "",
    {
      schema: withRoles(
        [
          AppRoles.FUNDING_REQUEST_VIEW_ALL,
          AppRoles.FUNDING_REQUEST_ADMIN,
          AppRoles.AT_LEAST_ONE_ORG_MANAGER,
        ],
        withTags(["Funding Requests"], {
          summary: "List funding requests the user can access.",
          querystring: fundingRequestListQuery,
          response: {
            200: {
              description: "The funding requests the user can access.",
              content: {
                "application/json": {
                  schema: fundingRequestListResponse,
                },
              },
            },
          },
        }),
      ),
      onRequest: fastify.authorizeFromSchema,
    },
    assertAuthenticated(async (request, reply) => {
      const scope = await getFundingRequestScope({
        username: request.username,
        userRoles: request.userRoles,
        dynamoClient: fastify.dynamoClient,
        logger: request.log,
      });
      if (scope !== "all" && scope.length === 0) {
        return reply.status(200).send([]);
      }
      const items = await listFundingRequests({
        semesterId: request.query.semesterId,
        scope,
        dynamoClient: fastify.dynamoClient,
      });
      return reply.status(200).send(items);
    }),
  );

  fastify.withTypeProvider<FastifyZodOpenApiTypeProvider>().get(
    "/:requestId",
    {
      schema: withRoles(
        [
          AppRoles.FUNDING_REQUEST_VIEW_ALL,
          AppRoles.FUNDING_REQUEST_ADMIN,
          AppRoles.AT_LEAST_ONE_ORG_MANAGER,
        ],
        withTags(["Funding Requests"], {
          summary: "Get a single funding request.",
          params: requestIdParams,
          response: {
            200: {
              description: "The funding request.",
              content: {
                "application/json": { schema: fundingRequestDetail },
              },
            },
          },
        }),
      ),
      onRequest: fastify.authorizeFromSchema,
    },
    assertAuthenticated(async (request, reply) => {
      const fundingRequest = await getAccessibleFundingRequest({
        requestId: request.params.requestId,
        username: request.username,
        userRoles: request.userRoles,
        dynamoClient: fastify.dynamoClient,
        logger: request.log,
        url: request.url,
      });
      return reply.status(200).send(fundingRequest);
    }),
  );

  fastify.withTypeProvider<FastifyZodOpenApiTypeProvider>().patch(
    "/:requestId",
    {
      schema: withRoles(
        [AppRoles.AT_LEAST_ONE_ORG_MANAGER, AppRoles.FUNDING_REQUEST_ADMIN],
        withTags(["Funding Requests"], {
          summary:
            "Edit a funding request. Only allowed while it is submitted or needs an update.",
          params: requestIdParams,
          body: fundingRequestEditSchema,
          response: {
            200: {
              description: "The funding request was updated.",
              content: {
                "application/json": {
                  schema: z.object({
                    id: z.string(),
                  }),
                },
              },
            },
          },
        }),
      ),
      onRequest: fastify.authorizeFromSchema,
    },
    assertAuthenticated(async (request, reply) => {
      const { requestId } = request.params;
      const { reason, ...updates } = request.body;
      if (Object.values(updates).every((v) => v === undefined)) {
        throw new ValidationError({
          message: "At least one field must be provided to update.",
        });
      }
      const existing = await getAccessibleFundingRequestRow({
        requestId,
        username: request.username,
        userRoles: request.userRoles,
        dynamoClient: fastify.dynamoClient,
        logger: request.log,
        url: request.url,
      });
      await assertCanManageFundingRequest({
        fastify,
        request,
        orgId: existing.orgId,
      });
      if (!isEditableFundingRequestStatus(existing.currentStatus)) {
        throw new ResourceConflictError({
          message: `Funding request cannot be edited while in the "${formatFundingRequestStatus(existing.currentStatus)}" state.`,
        });
      }
      const diff = diffFundingRequest(existing, updates);
      const changedFields = Object.keys(diff);
      if (changedFields.length === 0) {
        throw new ValidationError({
          message: "The submitted values match the current funding request.",
        });
      }

      const items = buildFundingRequestEditItems({
        existing,
        diff,
        reason,
        editedBy: request.username,
        now: new Date().toISOString(),
      });
      const logStatement = buildAuditLogTransactPut({
        entry: {
          module: Modules.FUNDING_REQUESTS,
          actor: request.username,
          target: `${existing.semesterId}/${requestId}`,
          requestId: request.id,
          message: `Edited funding request. Changed fields: ${changedFields.join(", ")}.`,
        },
      });

      try {
        await fastify.dynamoClient.send(
          new TransactWriteItemsCommand({
            TransactItems: [...items, ...(logStatement ? [logStatement] : [])],
          }),
        );
      } catch (e) {
        if (e instanceof BaseError) {
          throw e;
        }
        if (
          e instanceof TransactionCanceledException &&
          e.CancellationReasons?.[0]?.Code === "ConditionalCheckFailed"
        ) {
          throw new ResourceConflictError({
            message:
              "This funding request changed while you were editing it. Reload the page and try again.",
          });
        }
        request.log.error(e);
        throw new DatabaseInsertError({
          message: "Could not update funding request.",
        });
      }

      return reply.status(200).send({ id: requestId });
    }),
  );

  fastify.withTypeProvider<FastifyZodOpenApiTypeProvider>().post(
    "/:requestId/status",
    {
      schema: withRoles(
        [AppRoles.FUNDING_REQUEST_ADMIN],
        withTags(["Funding Requests"], {
          summary: "Update the status of a funding request (treasurer only).",
          params: requestIdParams,
          body: fundingRequestStatusUpdateSchema,
          response: {
            201: {
              description: "The status was updated.",
              content: {
                "application/json": {
                  schema: z.object({
                    id: z.string(),
                    status: z.enum(FundingRequestStatus),
                  }),
                },
              },
            },
          },
        }),
      ),
      onRequest: fastify.authorizeFromSchema,
    },
    assertAuthenticated(async (request, reply) => {
      const { requestId } = request.params;
      const { status, notes, approvedAmountCents } = request.body;
      const existing = await getAccessibleFundingRequestRow({
        requestId,
        username: request.username,
        userRoles: request.userRoles,
        dynamoClient: fastify.dynamoClient,
        logger: request.log,
        url: request.url,
      });
      if (
        !getNextFundingRequestStatuses(existing.currentStatus).includes(status)
      ) {
        throw new ResourceConflictError({
          message: `A funding request can't go from "${formatFundingRequestStatus(existing.currentStatus)}" to "${formatFundingRequestStatus(status)}".`,
        });
      }
      if (
        approvedAmountCents !== undefined &&
        approvedAmountCents > existing.requestedAmountCents
      ) {
        throw new ValidationError({
          message: `The approved amount can't be more than the ${formatCentsAsUsd(existing.requestedAmountCents)} requested.`,
        });
      }

      const items = buildFundingRequestStatusItems({
        existing,
        status,
        notes,
        approvedAmountCents,
        updatedBy: request.username,
        now: new Date().toISOString(),
      });
      const logStatement = buildAuditLogTransactPut({
        entry: {
          module: Modules.FUNDING_REQUESTS,
          actor: request.username,
          target: `${existing.semesterId}/${requestId}`,
          requestId: request.id,
          message: `Changed funding request status from "${existing.currentStatus}" to "${status}".`,
        },
      });
      try {
        await fastify.dynamoClient.send(
          new TransactWriteItemsCommand({
            TransactItems: [...items, ...(logStatement ? [logStatement] : [])],
          }),
        );
      } catch (e) {
        if (e instanceof BaseError) {
          throw e;
        }
        if (
          e instanceof TransactionCanceledException &&
          e.CancellationReasons?.[0]?.Code === "ConditionalCheckFailed"
        ) {
          throw new ResourceConflictError({
            message:
              "This funding request changed while you were updating it. Reload the page and try again.",
          });
        }
        request.log.error(e);
        throw new DatabaseInsertError({
          message: "Could not update funding request status.",
        });
      }

      try {
        const amountText =
          approvedAmountCents === undefined
            ? ""
            : ` for ${formatCentsAsUsd(approvedAmountCents)}`;
        const sqsPayload: SQSPayload<AvailableSQSFunctions.EmailNotifications> =
          {
            function: AvailableSQSFunctions.EmailNotifications,
            metadata: { initiator: request.username, reqId: request.id },
            payload: {
              to: [existing.createdBy],
              subject: "Funding Request Status Updated",
              content: `Your funding request "${escapeHtml(existing.title)}" is now "${formatFundingRequestStatus(status)}"${amountText}.\n\nNotes from the treasurer:\n${escapeHtml(notes)}`,
              callToActionButton: {
                name: "View Funding Request",
                url: `${fastify.environmentConfig.UserFacingUrl}/fundingRequests/${requestId}`,
              },
            },
          };
        if (!fastify.sqsClient) {
          fastify.sqsClient = new SQSClient({
            region: genericConfig.AwsRegion,
          });
        }
        await fastify.sqsClient.send(
          new SendMessageCommand({
            QueueUrl: fastify.environmentConfig.SqsQueueUrl,
            MessageBody: JSON.stringify(sqsPayload),
            MessageGroupId: "fundingRequestNotification",
          }),
        );
      } catch (e) {
        request.log.error(e, "Could not queue funding request status email.");
      }

      return reply.status(201).send({ id: requestId, status });
    }),
  );

  fastify.withTypeProvider<FastifyZodOpenApiTypeProvider>().get(
    "/:requestId/history",
    {
      schema: withRoles(
        [
          AppRoles.FUNDING_REQUEST_VIEW_ALL,
          AppRoles.FUNDING_REQUEST_ADMIN,
          AppRoles.AT_LEAST_ONE_ORG_MANAGER,
        ],
        withTags(["Funding Requests"], {
          summary: "Get the history of a funding request.",
          params: requestIdParams,
          response: {
            200: {
              description: "The request's history, oldest first.",
              content: {
                "application/json": { schema: fundingRequestHistoryResponse },
              },
            },
          },
        }),
      ),
      onRequest: fastify.authorizeFromSchema,
    },
    assertAuthenticated(async (request, reply) => {
      const { requestId } = request.params;
      await getAccessibleFundingRequestRow({
        requestId,
        username: request.username,
        userRoles: request.userRoles,
        dynamoClient: fastify.dynamoClient,
        logger: request.log,
        url: request.url,
      });
      const history = await getFundingRequestHistory({
        requestId,
        dynamoClient: fastify.dynamoClient,
      });
      return reply.status(200).send(history);
    }),
  );

  fastify.withTypeProvider<FastifyZodOpenApiTypeProvider>().post(
    "/:requestId/withdraw",
    {
      schema: withRoles(
        [AppRoles.AT_LEAST_ONE_ORG_MANAGER],
        withTags(["Funding Requests"], {
          summary:
            "Withdraw a funding request. Only a lead of the request's organization can withdraw it, while it is submitted or needs an update.",
          params: requestIdParams,
          body: fundingRequestWithdrawSchema,
          response: {
            201: {
              description: "The funding request was withdrawn.",
              content: {
                "application/json": {
                  schema: z.object({
                    id: z.string(),
                    status: z.literal(FundingRequestStatus.WITHDRAWN),
                  }),
                },
              },
            },
          },
        }),
      ),
      onRequest: fastify.authorizeFromSchema,
    },
    assertAuthenticated(async (request, reply) => {
      const { requestId } = request.params;
      const { reason } = request.body;
      const existing = await getAccessibleFundingRequestRow({
        requestId,
        username: request.username,
        userRoles: request.userRoles,
        dynamoClient: fastify.dynamoClient,
        logger: request.log,
        url: request.url,
      });
      await assertCanManageFundingRequest({
        fastify,
        request,
        orgId: existing.orgId,
        allowTreasurer: false,
      });
      if (!isWithdrawableFundingRequestStatus(existing.currentStatus)) {
        throw new ResourceConflictError({
          message: `A funding request can't be withdrawn while it is "${formatFundingRequestStatus(existing.currentStatus)}".`,
        });
      }

      const items = buildFundingRequestStatusItems({
        existing,
        status: FundingRequestStatus.WITHDRAWN,
        notes: reason,
        updatedBy: request.username,
        now: new Date().toISOString(),
      });
      const logStatement = buildAuditLogTransactPut({
        entry: {
          module: Modules.FUNDING_REQUESTS,
          actor: request.username,
          target: `${existing.semesterId}/${requestId}`,
          requestId: request.id,
          message: "Withdrew funding request.",
        },
      });
      try {
        await fastify.dynamoClient.send(
          new TransactWriteItemsCommand({
            TransactItems: [...items, ...(logStatement ? [logStatement] : [])],
          }),
        );
      } catch (e) {
        if (e instanceof BaseError) {
          throw e;
        }
        if (
          e instanceof TransactionCanceledException &&
          e.CancellationReasons?.[0]?.Code === "ConditionalCheckFailed"
        ) {
          throw new ResourceConflictError({
            message:
              "This funding request changed before it could be withdrawn. Reload the page and try again.",
          });
        }
        request.log.error(e);
        throw new DatabaseInsertError({
          message: "Could not withdraw funding request.",
        });
      }

      try {
        const sqsPayload: SQSPayload<AvailableSQSFunctions.EmailNotifications> =
          {
            function: AvailableSQSFunctions.EmailNotifications,
            metadata: { initiator: request.username, reqId: request.id },
            payload: {
              to: [notificationRecipients[fastify.runEnvironment].Treasurer],
              subject: "Funding Request Withdrawn",
              content: `The funding request "${escapeHtml(existing.title)}" for ${formatCentsAsUsd(existing.requestedAmountCents)} from ${Organizations[existing.orgId].name} was withdrawn.\n\nReason:\n${escapeHtml(reason)}`,
              callToActionButton: {
                name: "View Funding Request",
                url: `${fastify.environmentConfig.UserFacingUrl}/fundingRequests/${requestId}`,
              },
            },
          };
        if (!fastify.sqsClient) {
          fastify.sqsClient = new SQSClient({
            region: genericConfig.AwsRegion,
          });
        }
        await fastify.sqsClient.send(
          new SendMessageCommand({
            QueueUrl: fastify.environmentConfig.SqsQueueUrl,
            MessageBody: JSON.stringify(sqsPayload),
            MessageGroupId: "fundingRequestNotification",
          }),
        );
      } catch (e) {
        request.log.error(
          e,
          "Could not queue funding request withdrawal email.",
        );
      }

      return reply
        .status(201)
        .send({ id: requestId, status: FundingRequestStatus.WITHDRAWN });
    }),
  );
};

export default fundingRequestRoutes;
