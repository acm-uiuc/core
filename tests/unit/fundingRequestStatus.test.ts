import { beforeEach, describe, expect, test, vi } from "vitest";
import init from "../../src/api/server.js";
import { mockClient } from "aws-sdk-client-mock";
import {
  DynamoDBClient,
  GetItemCommand,
  QueryCommand,
  TransactionCanceledException,
  TransactWriteItemsCommand,
} from "@aws-sdk/client-dynamodb";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";
import supertest from "supertest";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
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
const sqsMock = mockClient(SQSClient);
const app = await init();

const TREASURER = "funding-status-treasurer@acm.illinois.edu";
const VIEW_ALL = "funding-status-view-all@acm.illinois.edu";
const LEAD = "funding-status-lead@acm.illinois.edu";
const NO_ROLES = "funding-status-no-roles@acm.illinois.edu";

const rolesByUser: Record<string, AppRoles[]> = {
  [TREASURER]: [AppRoles.FUNDING_REQUEST_ADMIN],
  [VIEW_ALL]: [AppRoles.FUNDING_REQUEST_VIEW_ALL],
  [LEAD]: [AppRoles.AT_LEAST_ONE_ORG_MANAGER],
  [NO_ROLES]: [],
};

const jwtFor = (email: string) => createJwt(undefined, [], email);

const REQUEST_ID = "req-1";
const baseUrl = `/api/v1/fundingRequests/${REQUEST_ID}`;
const statusUrl = `${baseUrl}/status`;

const storedRow = (extra: Record<string, unknown> = {}) =>
  marshall({
    semesterId: "fa26",
    "orgId#requestId": `C01#${REQUEST_ID}`,
    requestId: REQUEST_ID,
    orgId: "C01",
    title: "Hackathon pizza",
    description: "Pizza for 60 attendees at the fall hackathon.",
    requestedAmountCents: 45000,
    currentStatus: FundingRequestStatus.SUBMITTED,
    createdBy: "requester@illinois.edu",
    createdAt: "2026-10-20T12:00:00.000Z",
    updatedAt: "2026-10-20T12:00:00.000Z",
    expiresAt: 1900000000,
    ...extra,
  });

const mockStoredRow = (extra: Record<string, unknown> = {}) => {
  ddbMock
    .on(QueryCommand, { IndexName: "RequestIdIndex" })
    .resolves({ Items: [storedRow(extra)] });
  ddbMock.on(GetItemCommand).resolves({ Item: storedRow(extra) });
};

const postStatusAs = (user: string, body: Record<string, unknown>) =>
  supertest(app.server)
    .post(statusUrl)
    .set("authorization", `Bearer ${jwtFor(user)}`)
    .send(body);

const writes = () => ddbMock.commandCalls(TransactWriteItemsCommand);
const sentItems = () => {
  expect(writes()).toHaveLength(1);
  return writes()[0].args[0].input.TransactItems!;
};

beforeEach(() => {
  ddbMock.reset();
  sqsMock.reset();
  sqsMock.on(SendMessageCommand).resolves({ MessageId: "mocked" });
  vi.mocked(getUserRoles).mockImplementation(
    async (_client, user) => rolesByUser[user as string] ?? [],
  );
  vi.mocked(getUserOrgRoles).mockReset();
  vi.mocked(getUserOrgRoles).mockResolvedValue([]);
  mockStoredRow();
  ddbMock.on(TransactWriteItemsCommand).resolves({});
});

describe("POST /api/v1/fundingRequests/:requestId/status: who can use it", () => {
  const approve = {
    status: FundingRequestStatus.APPROVED,
    notes: "Approved.",
    approvedAmountCents: 40000,
  };

  test("rejects a request with no token", async () => {
    await app.ready();
    const response = await supertest(app.server).post(statusUrl).send(approve);
    expect(response.statusCode).toBe(401);
  });

  test("rejects a user with no roles", async () => {
    await app.ready();
    const response = await postStatusAs(NO_ROLES, approve);
    expect(response.statusCode).toBe(403);
    expect(writes()).toHaveLength(0);
  });

  test("rejects an org lead, even for their own org's request", async () => {
    await app.ready();
    vi.mocked(getUserOrgRoles).mockResolvedValue([
      { org: "C01", role: "LEAD" },
    ]);
    const response = await postStatusAs(LEAD, approve);
    expect(response.statusCode).toBe(403);
    expect(writes()).toHaveLength(0);
  });

  test("rejects a view-all user: viewing is not approving", async () => {
    await app.ready();
    const response = await postStatusAs(VIEW_ALL, approve);
    expect(response.statusCode).toBe(403);
    expect(writes()).toHaveLength(0);
  });

  test("returns 404 for a request that does not exist", async () => {
    await app.ready();
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    const response = await postStatusAs(TREASURER, approve);
    expect(response.statusCode).toBe(404);
    expect(writes()).toHaveLength(0);
  });
});

describe("POST /api/v1/fundingRequests/:requestId/status: validation", () => {
  test("requires notes", async () => {
    await app.ready();
    const response = await postStatusAs(TREASURER, {
      status: FundingRequestStatus.DENIED,
      notes: "   ",
    });
    expect(response.statusCode).toBe(400);
    expect(writes()).toHaveLength(0);
  });

  test("requires an approved amount when approving", async () => {
    await app.ready();
    const response = await postStatusAs(TREASURER, {
      status: FundingRequestStatus.APPROVED,
      notes: "Approved.",
    });
    expect(response.statusCode).toBe(400);
    expect(writes()).toHaveLength(0);
  });

  test("rejects an approved amount on anything but an approval", async () => {
    await app.ready();
    const response = await postStatusAs(TREASURER, {
      status: FundingRequestStatus.DENIED,
      notes: "Out of budget.",
      approvedAmountCents: 100,
    });
    expect(response.statusCode).toBe(400);
    expect(writes()).toHaveLength(0);
  });

  test("rejects approving more than was requested", async () => {
    await app.ready();
    const response = await postStatusAs(TREASURER, {
      status: FundingRequestStatus.APPROVED,
      notes: "Approved.",
      approvedAmountCents: 45001,
    });
    expect(response.statusCode).toBe(400);
    expect(writes()).toHaveLength(0);
  });

  test("rejects statuses the treasurer can't set", async () => {
    await app.ready();
    for (const status of [
      FundingRequestStatus.SUBMITTED,
      FundingRequestStatus.EDITED,
      "withdrawn",
    ]) {
      const response = await postStatusAs(TREASURER, {
        status,
        notes: "Trying anyway.",
      });
      expect(response.statusCode).toBe(400);
    }
    expect(writes()).toHaveLength(0);
  });
});

describe("POST /api/v1/fundingRequests/:requestId/status: allowed changes", () => {
  test.each([
    [FundingRequestStatus.SUBMITTED, FundingRequestStatus.PAID],
    [FundingRequestStatus.NEEDS_UPDATE, FundingRequestStatus.NEEDS_UPDATE],
    [FundingRequestStatus.NEEDS_UPDATE, FundingRequestStatus.PAID],
    [FundingRequestStatus.APPROVED, FundingRequestStatus.DENIED],
    [FundingRequestStatus.DENIED, FundingRequestStatus.APPROVED],
    [FundingRequestStatus.PAID, FundingRequestStatus.DENIED],
  ])("rejects %s -> %s with a 409", async (from, to) => {
    await app.ready();
    mockStoredRow({ currentStatus: from });
    const response = await postStatusAs(TREASURER, {
      status: to,
      notes: "Changing status.",
      ...(to === FundingRequestStatus.APPROVED
        ? { approvedAmountCents: 100 }
        : {}),
    });
    expect(response.statusCode).toBe(409);
    expect(writes()).toHaveLength(0);
  });

  test("approving saves the status, the amount, and a history entry together", async () => {
    await app.ready();
    const response = await postStatusAs(TREASURER, {
      status: FundingRequestStatus.APPROVED,
      notes: "Approved, minus delivery.",
      approvedAmountCents: 40000,
    });
    expect(response.statusCode).toBe(201);
    expect(response.body).toEqual({
      id: REQUEST_ID,
      status: FundingRequestStatus.APPROVED,
    });

    const items = sentItems();
    const update = items[0].Update!;
    expect(update.TableName).toBe(genericConfig.FundingRequestsTableName);
    expect(unmarshall(update.Key!)).toEqual({
      semesterId: "fa26",
      "orgId#requestId": `C01#${REQUEST_ID}`,
    });
    const values = unmarshall(update.ExpressionAttributeValues!);
    expect(values[":status"]).toBe(FundingRequestStatus.APPROVED);
    expect(values[":approvedAmountCents"]).toBe(40000);
    expect(update.ConditionExpression).toContain(
      "#currentStatus = :readStatus",
    );
    expect(update.ConditionExpression).toContain("#updatedAt = :readUpdatedAt");
    expect(values[":readStatus"]).toBe(FundingRequestStatus.SUBMITTED);

    const history = unmarshall(items[1].Put!.Item!);
    expect(items[1].Put!.TableName).toBe(
      genericConfig.FundingRequestsStatusTableName,
    );
    expect(history).toMatchObject({
      requestId: REQUEST_ID,
      status: FundingRequestStatus.APPROVED,
      createdBy: TREASURER,
      notes: "Approved, minus delivery.",
      amountCents: 40000,
      expiresAt: 1900000000,
    });
    expect(history["createdAt#status"]).toMatch(/#approved$/);
    expect(items).toHaveLength(3);
  });

  test("approving the full requested amount is allowed", async () => {
    await app.ready();
    const response = await postStatusAs(TREASURER, {
      status: FundingRequestStatus.APPROVED,
      notes: "Approved in full.",
      approvedAmountCents: 45000,
    });
    expect(response.statusCode).toBe(201);
  });

  test.each([
    [FundingRequestStatus.SUBMITTED, FundingRequestStatus.DENIED],
    [FundingRequestStatus.SUBMITTED, FundingRequestStatus.NEEDS_UPDATE],
    [FundingRequestStatus.NEEDS_UPDATE, FundingRequestStatus.DENIED],
    [FundingRequestStatus.APPROVED, FundingRequestStatus.PAID],
  ])(
    "allows %s -> %s without touching the approved amount",
    async (from, to) => {
      await app.ready();
      mockStoredRow({ currentStatus: from });
      const response = await postStatusAs(TREASURER, {
        status: to,
        notes: "Status change.",
      });
      expect(response.statusCode).toBe(201);
      const items = sentItems();
      const values = unmarshall(items[0].Update!.ExpressionAttributeValues!);
      expect(values[":status"]).toBe(to);
      expect(values).not.toHaveProperty(":approvedAmountCents");
      expect(unmarshall(items[1].Put!.Item!)).not.toHaveProperty("amountCents");
    },
  );

  test("returns 409 if the request changed in the meantime", async () => {
    await app.ready();
    ddbMock.on(TransactWriteItemsCommand).rejects(
      new TransactionCanceledException({
        message: "Transaction cancelled",
        $metadata: {},
        CancellationReasons: [{ Code: "ConditionalCheckFailed" }],
      }),
    );
    const response = await postStatusAs(TREASURER, {
      status: FundingRequestStatus.DENIED,
      notes: "Out of budget.",
    });
    expect(response.statusCode).toBe(409);
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  test("returns 500 if the database write fails for another reason", async () => {
    await app.ready();
    ddbMock.on(TransactWriteItemsCommand).rejects(new Error("boom"));
    const response = await postStatusAs(TREASURER, {
      status: FundingRequestStatus.DENIED,
      notes: "Out of budget.",
    });
    expect(response.statusCode).toBe(500);
  });
});

describe("POST /api/v1/fundingRequests/:requestId/status: email", () => {
  test("emails the person who submitted the request", async () => {
    await app.ready();
    await postStatusAs(TREASURER, {
      status: FundingRequestStatus.APPROVED,
      notes: "Approved, minus delivery.",
      approvedAmountCents: 40000,
    });
    const calls = sqsMock.commandCalls(SendMessageCommand);
    expect(calls).toHaveLength(1);
    const body = JSON.parse(calls[0].args[0].input.MessageBody!);
    expect(body.payload.to).toEqual(["requester@illinois.edu"]);
    expect(body.payload.subject).toBe("Funding Request Status Updated");
    expect(body.payload.content).toContain("Approved");
    expect(body.payload.content).toContain("$400.00");
    expect(body.payload.content).toContain("Approved, minus delivery.");
    expect(body.payload.callToActionButton.url).toContain(
      `/fundingRequests/${REQUEST_ID}`,
    );
  });

  test("user-typed text in the email can't inject HTML", async () => {
    await app.ready();
    mockStoredRow({ title: 'Pizza <img src="x" onerror="alert(1)">' });
    await postStatusAs(TREASURER, {
      status: FundingRequestStatus.DENIED,
      notes: '<a href="https://evil.example">Verify your account</a>',
    });
    const body = JSON.parse(
      sqsMock.commandCalls(SendMessageCommand)[0].args[0].input.MessageBody!,
    );
    expect(body.payload.content).not.toContain("<a ");
    expect(body.payload.content).not.toContain("<img");
    expect(body.payload.content).toContain(
      "&lt;a href=&quot;https://evil.example&quot;&gt;Verify your account&lt;/a&gt;",
    );
  });

  test("still succeeds if the email can't be queued", async () => {
    await app.ready();
    sqsMock.on(SendMessageCommand).rejects(new Error("queue down"));
    const response = await postStatusAs(TREASURER, {
      status: FundingRequestStatus.DENIED,
      notes: "Out of budget.",
    });
    expect(response.statusCode).toBe(201);
    expect(writes()).toHaveLength(1);
  });
});

describe("treasurer access to the rest of funding requests", () => {
  test("can view any org's request", async () => {
    await app.ready();
    const response = await supertest(app.server)
      .get(baseUrl)
      .set("authorization", `Bearer ${jwtFor(TREASURER)}`);
    expect(response.statusCode).toBe(200);
    expect(response.body.requestId).toBe(REQUEST_ID);
    expect(getUserOrgRoles).not.toHaveBeenCalled();
  });

  test("can list every request in a semester", async () => {
    await app.ready();
    ddbMock.on(QueryCommand).resolves({ Items: [storedRow()] });
    const response = await supertest(app.server)
      .get("/api/v1/fundingRequests")
      .query({ semesterId: "fa26" })
      .set("authorization", `Bearer ${jwtFor(TREASURER)}`);
    expect(response.statusCode).toBe(200);
    expect(response.body).toHaveLength(1);
    const query = ddbMock.commandCalls(QueryCommand)[0].args[0].input;
    expect(query.KeyConditionExpression).toBe("semesterId = :semesterId");
  });

  test("can edit any org's request without leading it", async () => {
    await app.ready();
    const response = await supertest(app.server)
      .patch(baseUrl)
      .set("authorization", `Bearer ${jwtFor(TREASURER)}`)
      .send({ requestedAmountCents: 40000, reason: "Fixed the amount." });
    expect(response.statusCode).toBe(200);
    expect(writes()).toHaveLength(1);
  });

  test("an org lead still can't edit another org's request", async () => {
    await app.ready();
    vi.mocked(getUserOrgRoles).mockResolvedValue([
      { org: "S01", role: "LEAD" },
    ]);
    const response = await supertest(app.server)
      .patch(baseUrl)
      .set("authorization", `Bearer ${jwtFor(LEAD)}`)
      .send({ requestedAmountCents: 40000, reason: "Fixed the amount." });
    expect(response.statusCode).toBe(404);
    expect(writes()).toHaveLength(0);
  });
});
