import { beforeEach, describe, expect, test, vi } from "vitest";
import init from "../../src/api/server.js";
import { mockClient } from "aws-sdk-client-mock";
import {
  DynamoDBClient,
  GetItemCommand,
  QueryCommand,
} from "@aws-sdk/client-dynamodb";
import { marshall } from "@aws-sdk/util-dynamodb";
import supertest from "supertest";
import { createJwt } from "./utils.js";
import { genericConfig } from "../../src/common/config.js";
import { AppRoles } from "../../src/common/roles.js";
import { getUserRoles } from "../../src/api/functions/authorization.js";
import { getUserOrgRoles } from "../../src/api/functions/organizations.js";
import { FundingRequestStatus } from "../../src/common/types/fundingRequest.js";

vi.mock("../../src/api/functions/organizations.js", () => ({
  getUserOrgRoles: vi.fn(),
}));

const ddbMock = mockClient(DynamoDBClient);
const app = await init();

// Unique emails per role so cached roles never leak between tests.
const ADMIN = "funding-detail-admin@acm.illinois.edu";
const LEAD = "funding-detail-lead@acm.illinois.edu";
const NO_ROLES = "funding-detail-no-roles@acm.illinois.edu";

const rolesByUser: Record<string, AppRoles[]> = {
  [ADMIN]: [AppRoles.FUNDING_REQUEST_VIEW_ALL],
  [LEAD]: [AppRoles.AT_LEAST_ONE_ORG_MANAGER],
  [NO_ROLES]: [],
};

const jwtFor = (email: string) => createJwt(undefined, [], email);

const REQUEST_ID = "6667e095-8b04-4877-b361-f636f459ba42";
const detailUrl = `/api/v1/fundingRequests/${REQUEST_ID}`;
const historyUrl = `${detailUrl}/history`;

// A main-table row in the shape the create endpoint writes.
const mainRow = (extra: Record<string, unknown> = {}) =>
  marshall({
    semesterId: "fa26",
    "orgId#requestId": `C01#${REQUEST_ID}`,
    requestId: REQUEST_ID,
    orgId: "C01",
    title: "Workshop pizza",
    description: "Pizza for our intro workshop on Nov 12.",
    requestedAmountCents: 12550,
    currentStatus: FundingRequestStatus.SUBMITTED,
    createdBy: "lead@illinois.edu",
    createdAt: "2026-11-01T15:00:00.000Z",
    updatedAt: "2026-11-01T15:00:00.000Z",
    expiresAt: 1900000000,
    ...extra,
  });

const historyRow = (
  createdAt: string,
  status: FundingRequestStatus,
  extra: Record<string, unknown> = {},
) =>
  marshall({
    requestId: REQUEST_ID,
    "createdAt#status": `${createdAt}#${status}`,
    status,
    semesterId: "fa26",
    createdBy: "treasurer@illinois.edu",
    notes: `Moved to ${status}`,
    expiresAt: 1900000000,
    ...extra,
  });

const mockMainTable = (items: ReturnType<typeof mainRow>[]) => {
  ddbMock
    .on(QueryCommand, { TableName: genericConfig.FundingRequestsTableName })
    .resolves({ Items: items });
  ddbMock
    .on(GetItemCommand, { TableName: genericConfig.FundingRequestsTableName })
    .resolves({ Item: items[0] });
};

const mockHistoryTable = (items: ReturnType<typeof historyRow>[]) =>
  ddbMock
    .on(QueryCommand, {
      TableName: genericConfig.FundingRequestsStatusTableName,
    })
    .resolves({ Items: items });

const historyQueries = () =>
  ddbMock
    .commandCalls(QueryCommand)
    .filter(
      (c) =>
        c.args[0].input.TableName ===
        genericConfig.FundingRequestsStatusTableName,
    );

beforeEach(() => {
  ddbMock.reset();
  vi.mocked(getUserRoles).mockImplementation(
    async (_client, user) => rolesByUser[user as string] ?? [],
  );
  vi.mocked(getUserOrgRoles).mockReset();
});

describe("GET /api/v1/fundingRequests/:requestId", () => {
  test("rejects requests without a token", async () => {
    await app.ready();
    const response = await supertest(app.server).get(detailUrl);
    expect(response.statusCode).toBe(401);
  });

  test("rejects users without a funding request role", async () => {
    await app.ready();
    const response = await supertest(app.server)
      .get(detailUrl)
      .set("authorization", `Bearer ${jwtFor(NO_ROLES)}`);
    expect(response.statusCode).toBe(403);
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
  });

  test("view-all users get the full request, looked up by ID alone", async () => {
    await app.ready();
    mockMainTable([mainRow()]);
    const response = await supertest(app.server)
      .get(detailUrl)
      .set("authorization", `Bearer ${jwtFor(ADMIN)}`);

    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({
      requestId: REQUEST_ID,
      semesterId: "fa26",
      orgId: "C01",
      title: "Workshop pizza",
      description: "Pizza for our intro workshop on Nov 12.",
      requestedAmountCents: 12550,
      status: FundingRequestStatus.SUBMITTED,
      createdBy: "lead@illinois.edu",
      createdAt: "2026-11-01T15:00:00.000Z",
      updatedAt: "2026-11-01T15:00:00.000Z",
    });
    // Internal columns are never sent to the browser.
    expect(response.body).not.toHaveProperty("expiresAt");
    expect(response.body).not.toHaveProperty("orgId#requestId");

    const calls = ddbMock.commandCalls(QueryCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input).toMatchObject({
      TableName: genericConfig.FundingRequestsTableName,
      IndexName: "RequestIdIndex",
      KeyConditionExpression: "requestId = :requestId",
      ExpressionAttributeValues: { ":requestId": { S: REQUEST_ID } },
    });
    expect(getUserOrgRoles).not.toHaveBeenCalled();
  });

  test("reads the row itself with a consistent read, since the index can lag", async () => {
    await app.ready();
    ddbMock
      .on(QueryCommand, { TableName: genericConfig.FundingRequestsTableName })
      .resolves({ Items: [mainRow({ title: "Old title" })] });
    ddbMock
      .on(GetItemCommand, { TableName: genericConfig.FundingRequestsTableName })
      .resolves({ Item: mainRow({ title: "New title" }) });
    const response = await supertest(app.server)
      .get(detailUrl)
      .set("authorization", `Bearer ${jwtFor(ADMIN)}`);
    expect(response.statusCode).toBe(200);
    expect(response.body.title).toBe("New title");
    expect(ddbMock.commandCalls(GetItemCommand)[0].args[0].input).toEqual({
      TableName: genericConfig.FundingRequestsTableName,
      Key: marshall({
        semesterId: "fa26",
        "orgId#requestId": `C01#${REQUEST_ID}`,
      }),
      ConsistentRead: true,
    });
  });

  test("includes the approved amount once it is set", async () => {
    await app.ready();
    mockMainTable([
      mainRow({
        approvedAmountCents: 10000,
        currentStatus: FundingRequestStatus.APPROVED,
      }),
    ]);
    const response = await supertest(app.server)
      .get(detailUrl)
      .set("authorization", `Bearer ${jwtFor(ADMIN)}`);
    expect(response.statusCode).toBe(200);
    expect(response.body).toMatchObject({
      approvedAmountCents: 10000,
      status: FundingRequestStatus.APPROVED,
    });
  });

  test("org leads can view their own org's request", async () => {
    await app.ready();
    vi.mocked(getUserOrgRoles).mockResolvedValue([
      { org: "C01", role: "LEAD" },
    ]);
    mockMainTable([mainRow()]);
    const response = await supertest(app.server)
      .get(detailUrl)
      .set("authorization", `Bearer ${jwtFor(LEAD)}`);
    expect(response.statusCode).toBe(200);
    expect(response.body.requestId).toBe(REQUEST_ID);
  });

  test("leads of a different org get a 404, the same as a missing request", async () => {
    await app.ready();
    vi.mocked(getUserOrgRoles).mockResolvedValue([
      { org: "C02", role: "LEAD" },
    ]);
    mockMainTable([mainRow()]);
    const response = await supertest(app.server)
      .get(detailUrl)
      .set("authorization", `Bearer ${jwtFor(LEAD)}`);
    expect(response.statusCode).toBe(404);
    expect(response.body).not.toHaveProperty("title");
  });

  test("plain members of the request's org get a 404", async () => {
    await app.ready();
    vi.mocked(getUserOrgRoles).mockResolvedValue([
      { org: "C01", role: "MEMBER" },
      { org: "C02", role: "LEAD" },
    ]);
    mockMainTable([mainRow()]);
    const response = await supertest(app.server)
      .get(detailUrl)
      .set("authorization", `Bearer ${jwtFor(LEAD)}`);
    expect(response.statusCode).toBe(404);
  });

  test("returns 404 when the request does not exist", async () => {
    await app.ready();
    mockMainTable([]);
    const response = await supertest(app.server)
      .get(detailUrl)
      .set("authorization", `Bearer ${jwtFor(ADMIN)}`);
    expect(response.statusCode).toBe(404);
  });

  test("returns a server error when DynamoDB fails", async () => {
    await app.ready();
    ddbMock.on(QueryCommand).rejects(new Error("boom"));
    const response = await supertest(app.server)
      .get(detailUrl)
      .set("authorization", `Bearer ${jwtFor(ADMIN)}`);
    expect(response.statusCode).toBe(500);
  });
});

describe("GET /api/v1/fundingRequests/:requestId/history", () => {
  test("rejects requests without a token", async () => {
    await app.ready();
    const response = await supertest(app.server).get(historyUrl);
    expect(response.statusCode).toBe(401);
  });

  test("rejects users without a funding request role", async () => {
    await app.ready();
    const response = await supertest(app.server)
      .get(historyUrl)
      .set("authorization", `Bearer ${jwtFor(NO_ROLES)}`);
    expect(response.statusCode).toBe(403);
  });

  test("returns every history entry oldest first, parsed from the sort key", async () => {
    await app.ready();
    mockMainTable([mainRow()]);
    mockHistoryTable([
      historyRow("2026-11-01T15:00:00.000Z", FundingRequestStatus.SUBMITTED, {
        createdBy: "lead@illinois.edu",
        notes: "Request submitted.",
      }),
      historyRow("2026-11-03T15:00:00.000Z", FundingRequestStatus.APPROVED, {
        amountCents: 10000,
        notes: "Approved for $100.",
      }),
    ]);
    const response = await supertest(app.server)
      .get(historyUrl)
      .set("authorization", `Bearer ${jwtFor(ADMIN)}`);

    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual([
      {
        status: FundingRequestStatus.SUBMITTED,
        createdAt: "2026-11-01T15:00:00.000Z",
        createdBy: "lead@illinois.edu",
        notes: "Request submitted.",
      },
      {
        status: FundingRequestStatus.APPROVED,
        createdAt: "2026-11-03T15:00:00.000Z",
        createdBy: "treasurer@illinois.edu",
        notes: "Approved for $100.",
        amountCents: 10000,
      },
    ]);
    expect(historyQueries()[0].args[0].input).toMatchObject({
      KeyConditionExpression: "requestId = :requestId",
      ExpressionAttributeValues: { ":requestId": { S: REQUEST_ID } },
      ScanIndexForward: true,
    });
  });

  test("includes what changed for edits", async () => {
    await app.ready();
    mockMainTable([mainRow()]);
    mockHistoryTable([
      historyRow("2026-11-02T15:00:00.000Z", FundingRequestStatus.EDITED, {
        createdBy: "lead@illinois.edu",
        notes: "Fixed the amount",
        diff: JSON.stringify({
          requestedAmountCents: { old: 12550, new: 13000 },
        }),
      }),
    ]);
    const response = await supertest(app.server)
      .get(historyUrl)
      .set("authorization", `Bearer ${jwtFor(ADMIN)}`);
    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual([
      {
        status: FundingRequestStatus.EDITED,
        createdAt: "2026-11-02T15:00:00.000Z",
        createdBy: "lead@illinois.edu",
        notes: "Fixed the amount",
        diff: { requestedAmountCents: { old: 12550, new: 13000 } },
      },
    ]);
  });

  test("follows DynamoDB pagination", async () => {
    await app.ready();
    mockMainTable([mainRow()]);
    ddbMock
      .on(QueryCommand, {
        TableName: genericConfig.FundingRequestsStatusTableName,
      })
      .resolvesOnce({
        Items: [
          historyRow(
            "2026-11-01T15:00:00.000Z",
            FundingRequestStatus.SUBMITTED,
          ),
        ],
        LastEvaluatedKey: marshall({ requestId: REQUEST_ID }),
      })
      .resolvesOnce({
        Items: [
          historyRow(
            "2026-11-02T15:00:00.000Z",
            FundingRequestStatus.NEEDS_UPDATE,
          ),
        ],
      });
    const response = await supertest(app.server)
      .get(historyUrl)
      .set("authorization", `Bearer ${jwtFor(ADMIN)}`);
    expect(response.statusCode).toBe(200);
    expect(response.body.map((x: { status: string }) => x.status)).toEqual([
      FundingRequestStatus.SUBMITTED,
      FundingRequestStatus.NEEDS_UPDATE,
    ]);
  });

  test("leads of a different org get a 404 and the history is never read", async () => {
    await app.ready();
    vi.mocked(getUserOrgRoles).mockResolvedValue([
      { org: "C02", role: "LEAD" },
    ]);
    mockMainTable([mainRow()]);
    mockHistoryTable([
      historyRow("2026-11-01T15:00:00.000Z", FundingRequestStatus.SUBMITTED),
    ]);
    const response = await supertest(app.server)
      .get(historyUrl)
      .set("authorization", `Bearer ${jwtFor(LEAD)}`);
    expect(response.statusCode).toBe(404);
    expect(historyQueries()).toHaveLength(0);
  });

  test("returns 404 for a request that does not exist", async () => {
    await app.ready();
    mockMainTable([]);
    const response = await supertest(app.server)
      .get(historyUrl)
      .set("authorization", `Bearer ${jwtFor(ADMIN)}`);
    expect(response.statusCode).toBe(404);
  });
});
