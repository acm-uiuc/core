import {
  type DynamoDBClient,
  QueryCommand,
  type QueryCommandInput,
} from "@aws-sdk/client-dynamodb";
import { unmarshall } from "@aws-sdk/util-dynamodb";
import { type FastifyBaseLogger } from "fastify";
import { type OrganizationId } from "@acm-uiuc/js-shared";
import { genericConfig } from "common/config.js";
import { AppRoles } from "common/roles.js";
import { DatabaseFetchError, NotFoundError } from "common/errors/index.js";
import { generateProjectionParams } from "common/utils.js";
import {
  type FundingRequestDetail,
  type FundingRequestHistoryEntry,
  type FundingRequestHistoryResponse,
  type FundingRequestListItem,
  type FundingRequestListResponse,
} from "common/types/fundingRequest.js";
import { getUserOrgRoles } from "./organizations.js";

export type FundingRequestScope = "all" | OrganizationId[];

export async function getFundingRequestScope({
  username,
  userRoles,
  dynamoClient,
  logger,
}: {
  username: string;
  userRoles: Set<AppRoles> | undefined;
  dynamoClient: DynamoDBClient;
  logger: FastifyBaseLogger;
}): Promise<FundingRequestScope> {
  if (userRoles?.has(AppRoles.FUNDING_REQUEST_VIEW_ALL)) {
    return "all";
  }
  const orgRoles = await getUserOrgRoles({ username, dynamoClient, logger });
  return [
    ...new Set(orgRoles.filter((x) => x.role === "LEAD").map((x) => x.org)),
  ];
}

const LIST_FIELDS = [
  "requestId",
  "semesterId",
  "orgId",
  "title",
  "requestedAmountCents",
  "approvedAmountCents",
  "currentStatus",
  "createdBy",
  "createdAt",
] as const;

const projection = generateProjectionParams({ userFields: [...LIST_FIELDS] });

async function queryAllPages(
  dynamoClient: DynamoDBClient,
  input: QueryCommandInput,
) {
  const items: Record<string, unknown>[] = [];
  let exclusiveStartKey: QueryCommandInput["ExclusiveStartKey"];
  do {
    const response = await dynamoClient.send(
      new QueryCommand({ ...input, ExclusiveStartKey: exclusiveStartKey }),
    );
    if (!response.Items) {
      throw new DatabaseFetchError({
        message: "Could not get funding requests.",
      });
    }
    items.push(...response.Items.map((x) => unmarshall(x)));
    exclusiveStartKey = response.LastEvaluatedKey;
  } while (exclusiveStartKey);
  return items;
}

export async function listFundingRequests({
  semesterId,
  scope,
  dynamoClient,
}: {
  semesterId: string;
  scope: FundingRequestScope;
  dynamoClient: DynamoDBClient;
}): Promise<FundingRequestListResponse> {
  const TableName = genericConfig.FundingRequestsTableName;
  let queries: QueryCommandInput[];
  if (scope === "all") {
    queries = [
      {
        TableName,
        KeyConditionExpression: "semesterId = :semesterId",
        ExpressionAttributeValues: { ":semesterId": { S: semesterId } },
        ...projection,
      },
    ];
  } else {
    queries = scope.map((orgId) => ({
      TableName,
      KeyConditionExpression:
        "semesterId = :semesterId AND begins_with(#sortKey, :orgPrefix)",
      ExpressionAttributeValues: {
        ":semesterId": { S: semesterId },
        ":orgPrefix": { S: `${orgId}#` },
      },
      ProjectionExpression: projection.ProjectionExpression,
      ExpressionAttributeNames: {
        ...projection.ExpressionAttributeNames,
        "#sortKey": "orgId#requestId",
      },
    }));
  }

  const results = await Promise.all(
    queries.map((q) => queryAllPages(dynamoClient, q)),
  );

  return results
    .flat()
    .map(({ currentStatus, ...rest }) => ({ ...rest, status: currentStatus }))
    .map((item) => item as FundingRequestListItem)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export const canViewFundingRequest = (
  scope: FundingRequestScope,
  orgId: string,
) => scope === "all" || scope.includes(orgId as OrganizationId);

const toDetail = ({
  currentStatus,
  ...rest
}: Record<string, unknown>): FundingRequestDetail =>
  ({
    requestId: rest.requestId,
    semesterId: rest.semesterId,
    orgId: rest.orgId,
    title: rest.title,
    description: rest.description,
    requestedAmountCents: rest.requestedAmountCents,
    approvedAmountCents: rest.approvedAmountCents,
    status: currentStatus,
    createdBy: rest.createdBy,
    createdAt: rest.createdAt,
    updatedAt: rest.updatedAt,
  }) as FundingRequestDetail;

/**
 * Looks up a funding request by ID (via the RequestIdIndex, so no semester is
 * needed) and returns it only if the user is allowed to see it. A request the
 * user can't see is treated exactly like one that doesn't exist, so people
 * can't probe for other orgs' request IDs.
 */
export async function getAccessibleFundingRequest({
  requestId,
  username,
  userRoles,
  dynamoClient,
  logger,
  url,
}: {
  requestId: string;
  username: string;
  userRoles: Set<AppRoles> | undefined;
  dynamoClient: DynamoDBClient;
  logger: FastifyBaseLogger;
  url: string;
}): Promise<FundingRequestDetail> {
  const response = await dynamoClient.send(
    new QueryCommand({
      TableName: genericConfig.FundingRequestsTableName,
      IndexName: "RequestIdIndex",
      KeyConditionExpression: "requestId = :requestId",
      ExpressionAttributeValues: { ":requestId": { S: requestId } },
    }),
  );
  if (!response.Items) {
    throw new DatabaseFetchError({
      message: "Could not get funding request.",
    });
  }
  if (response.Items.length === 0) {
    throw new NotFoundError({ endpointName: url });
  }
  const item = unmarshall(response.Items[0]);
  const scope = await getFundingRequestScope({
    username,
    userRoles,
    dynamoClient,
    logger,
  });
  if (!canViewFundingRequest(scope, String(item.orgId))) {
    throw new NotFoundError({ endpointName: url });
  }
  return toDetail(item);
}

/** Every history entry for a request, oldest first. */
export async function getFundingRequestHistory({
  requestId,
  dynamoClient,
}: {
  requestId: string;
  dynamoClient: DynamoDBClient;
}): Promise<FundingRequestHistoryResponse> {
  const items = await queryAllPages(dynamoClient, {
    TableName: genericConfig.FundingRequestsStatusTableName,
    KeyConditionExpression: "requestId = :requestId",
    ExpressionAttributeValues: { ":requestId": { S: requestId } },
    ScanIndexForward: true,
  });
  return items.map((item) => {
    // Sort key is "createdAt#status"; the timestamp itself never contains "#".
    const [createdAt] = String(item["createdAt#status"]).split("#");
    return {
      status: item.status,
      createdAt,
      createdBy: item.createdBy,
      notes: item.notes,
      amountCents: item.amountCents,
    } as FundingRequestHistoryEntry;
  });
}
