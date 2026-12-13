import {
  type DynamoDBClient,
  GetItemCommand,
  QueryCommand,
  type QueryCommandInput,
  type TransactWriteItem,
} from "@aws-sdk/client-dynamodb";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";
import { type FastifyBaseLogger } from "fastify";
import { type OrganizationId } from "@acm-uiuc/js-shared";
import { genericConfig } from "common/config.js";
import { AppRoles } from "common/roles.js";
import { DatabaseFetchError, NotFoundError } from "common/errors/index.js";
import { generateProjectionParams } from "common/utils.js";
import {
  editableFundingRequestStatuses,
  type FundingRequestDetail,
  type FundingRequestHistoryEntry,
  type FundingRequestHistoryResponse,
  type FundingRequestListItem,
  type FundingRequestListResponse,
  FundingRequestStatus,
} from "common/types/fundingRequest.js";
import { type RequestEditDiff } from "common/types/generic.js";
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
  if (
    userRoles?.has(AppRoles.FUNDING_REQUEST_VIEW_ALL) ||
    userRoles?.has(AppRoles.FUNDING_REQUEST_ADMIN)
  ) {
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
}: FundingRequestRow): FundingRequestDetail =>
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

export type FundingRequestRow = {
  semesterId: string;
  "orgId#requestId": string;
  requestId: string;
  orgId: OrganizationId;
  title: string;
  description: string;
  requestedAmountCents: number;
  approvedAmountCents?: number;
  currentStatus: FundingRequestStatus;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: number;
};

type AccessibleFundingRequestArgs = {
  requestId: string;
  username: string;
  userRoles: Set<AppRoles> | undefined;
  dynamoClient: DynamoDBClient;
  logger: FastifyBaseLogger;
  url: string;
};

export async function getAccessibleFundingRequestRow({
  requestId,
  username,
  userRoles,
  dynamoClient,
  logger,
  url,
}: AccessibleFundingRequestArgs): Promise<FundingRequestRow> {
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
  const { semesterId, "orgId#requestId": sortKey } = unmarshall(
    response.Items[0],
  );
  const [row, scope] = await Promise.all([
    dynamoClient.send(
      new GetItemCommand({
        TableName: genericConfig.FundingRequestsTableName,
        Key: marshall({ semesterId, "orgId#requestId": sortKey }),
        ConsistentRead: true,
      }),
    ),
    getFundingRequestScope({ username, userRoles, dynamoClient, logger }),
  ]);
  if (!row.Item) {
    throw new NotFoundError({ endpointName: url });
  }
  const item = unmarshall(row.Item) as FundingRequestRow;
  if (!canViewFundingRequest(scope, String(item.orgId))) {
    throw new NotFoundError({ endpointName: url });
  }
  return item;
}

export async function getAccessibleFundingRequest(
  args: AccessibleFundingRequestArgs,
): Promise<FundingRequestDetail> {
  return toDetail(await getAccessibleFundingRequestRow(args));
}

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
    const [createdAt] = String(item["createdAt#status"]).split("#");
    return {
      status: item.status,
      createdAt,
      createdBy: item.createdBy,
      notes: item.notes,
      amountCents: item.amountCents,
      diff: parseDiff(item.diff),
    } as FundingRequestHistoryEntry;
  });
}

const parseDiff = (diff: unknown): RequestEditDiff | undefined => {
  if (typeof diff !== "string") {
    return undefined;
  }
  try {
    return JSON.parse(diff);
  } catch {
    return undefined;
  }
};

export function diffFundingRequest(
  existing: FundingRequestRow,
  updates: Record<string, unknown>,
): RequestEditDiff {
  const existingRecord = existing as unknown as Record<string, unknown>;
  const diff: RequestEditDiff = {};
  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) {
      continue;
    }
    const oldValue = existingRecord[key];
    if (JSON.stringify(oldValue ?? null) !== JSON.stringify(value)) {
      diff[key] = { old: oldValue ?? null, new: value };
    }
  }
  return diff;
}

export function buildFundingRequestEditItems({
  existing,
  diff,
  reason,
  editedBy,
  now,
}: {
  existing: FundingRequestRow;
  diff: RequestEditDiff;
  reason: string;
  editedBy: string;
  now: string;
}): TransactWriteItem[] {
  const names: Record<string, string> = {
    "#currentStatus": "currentStatus",
    "#updatedAt": "updatedAt",
  };
  const values: Record<string, unknown> = {
    ":updatedAt": now,
    ":readUpdatedAt": existing.updatedAt,
  };
  const setParts = ["#updatedAt = :updatedAt"];
  Object.entries(diff).forEach(([field, change], i) => {
    names[`#u${i}`] = field;
    values[`:u${i}`] = change.new;
    setParts.push(`#u${i} = :u${i}`);
  });
  editableFundingRequestStatuses.forEach((status, i) => {
    values[`:editable${i}`] = status;
  });
  const editableList = editableFundingRequestStatuses
    .map((_, i) => `:editable${i}`)
    .join(", ");

  return [
    {
      Update: {
        TableName: genericConfig.FundingRequestsTableName,
        Key: marshall({
          semesterId: existing.semesterId,
          "orgId#requestId": existing["orgId#requestId"],
        }),
        UpdateExpression: `SET ${setParts.join(", ")}`,
        ConditionExpression: `attribute_exists(requestId) AND #currentStatus IN (${editableList}) AND #updatedAt = :readUpdatedAt`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: marshall(values),
      },
    },
    {
      Put: {
        TableName: genericConfig.FundingRequestsStatusTableName,
        Item: marshall(
          {
            requestId: existing.requestId,
            semesterId: existing.semesterId,
            "createdAt#status": `${now}#${FundingRequestStatus.EDITED}`,
            status: FundingRequestStatus.EDITED,
            createdBy: editedBy,
            notes: reason,
            diff: JSON.stringify(diff),
            expiresAt: existing.expiresAt,
          },
          { removeUndefinedValues: true },
        ),
      },
    },
  ];
}

export function buildFundingRequestStatusItems({
  existing,
  status,
  notes,
  approvedAmountCents,
  updatedBy,
  now,
}: {
  existing: FundingRequestRow;
  status: FundingRequestStatus;
  notes: string;
  approvedAmountCents?: number;
  updatedBy: string;
  now: string;
}): TransactWriteItem[] {
  const names: Record<string, string> = {
    "#currentStatus": "currentStatus",
    "#updatedAt": "updatedAt",
  };
  const values: Record<string, unknown> = {
    ":status": status,
    ":updatedAt": now,
    ":readStatus": existing.currentStatus,
    ":readUpdatedAt": existing.updatedAt,
  };
  const setParts = ["#currentStatus = :status", "#updatedAt = :updatedAt"];
  if (approvedAmountCents !== undefined) {
    names["#approvedAmountCents"] = "approvedAmountCents";
    values[":approvedAmountCents"] = approvedAmountCents;
    setParts.push("#approvedAmountCents = :approvedAmountCents");
  }
  return [
    {
      Update: {
        TableName: genericConfig.FundingRequestsTableName,
        Key: marshall({
          semesterId: existing.semesterId,
          "orgId#requestId": existing["orgId#requestId"],
        }),
        UpdateExpression: `SET ${setParts.join(", ")}`,
        ConditionExpression:
          "attribute_exists(requestId) AND #currentStatus = :readStatus AND #updatedAt = :readUpdatedAt",
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: marshall(values),
      },
    },
    {
      Put: {
        TableName: genericConfig.FundingRequestsStatusTableName,
        Item: marshall(
          {
            requestId: existing.requestId,
            semesterId: existing.semesterId,
            "createdAt#status": `${now}#${status}`,
            status,
            createdBy: updatedBy,
            notes,
            amountCents: approvedAmountCents,
            expiresAt: existing.expiresAt,
          },
          { removeUndefinedValues: true },
        ),
      },
    },
  ];
}

export const escapeHtml = (text: string): string =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
