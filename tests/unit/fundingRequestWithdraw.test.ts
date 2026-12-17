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
import {
  genericConfig,
  notificationRecipients,
} from "../../src/common/config.js";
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

const LEAD = "funding-withdraw-lead@acm.illinois.edu";
const TREASURER = "funding-withdraw-treasurer@acm.illinois.edu";
const VIEW_ALL = "funding-withdraw-view-all@acm.illinois.edu";
const NO_ROLES = "funding-withdraw-no-roles@acm.illinois.edu";

const rolesByUser: Record<string, AppRoles[]> = {
  [LEAD]: [AppRoles.AT_LEAST_ONE_ORG_MANAGER],
  [TREASURER]: [AppRoles.FUNDING_REQUEST_ADMIN],
  [VIEW_ALL]: [AppRoles.FUNDING_REQUEST_VIEW_ALL],
  [NO_ROLES]: [],
};

const jwtFor = (email: string) => createJwt(undefined, [], email);

const REQUEST_ID = "req-1";
const withdrawUrl = `/api/v1/fundingRequests/${REQUEST_ID}/withdraw`;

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

const leadOf = (org: string) =>
  vi
    .mocked(getUserOrgRoles)
    .mockResolvedValue([{ org: org as any, role: "LEAD" }]);

const withdrawAs = (user: string, body: Record<string, unknown>) =>
  supertest(app.server)
    .post(withdrawUrl)
    .set("authorization", `Bearer ${jwtFor(user)}`)
    .send(body);

const writes = () => ddbMock.commandCalls(TransactWriteItemsCommand);

const reason = { reason: "The event was canceled." };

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

describe("POST /api/v1/fundingRequests/:requestId/withdraw: who can use it", () => {
  test("rejects a request with no token", async () => {
    await app.ready();
    const response = await supertest(app.server).post(withdrawUrl).send(reason);
    expect(response.statusCode).toBe(401);
  });

  test("rejects a user who doesn't lead any org", async () => {
    await app.ready();
    const response = await withdrawAs(NO_ROLES, reason);
    expect(response.statusCode).toBe(403);
    expect(writes()).toHaveLength(0);
  });

  test("rejects a view-all user", async () => {
    await app.ready();
    const response = await withdrawAs(VIEW_ALL, reason);
    expect(response.statusCode).toBe(403);
    expect(writes()).toHaveLength(0);
  });

  test("rejects the treasurer, who should deny instead", async () => {
    await app.ready();
    const response = await withdrawAs(TREASURER, reason);
    expect(response.statusCode).toBe(403);
    expect(writes()).toHaveLength(0);
  });

  test("hides another org's request behind a 404", async () => {
    await app.ready();
    leadOf("S01");
    const response = await withdrawAs(LEAD, reason);
    expect(response.statusCode).toBe(404);
    expect(writes()).toHaveLength(0);
  });

  test("rejects a lead who is only a member of the request's org", async () => {
    await app.ready();
    vi.mocked(getUserOrgRoles).mockResolvedValue([
      { org: "C01", role: "MEMBER" },
      { org: "S01", role: "LEAD" },
    ]);
    const response = await withdrawAs(LEAD, reason);
    expect(response.statusCode).toBe(404);
    expect(writes()).toHaveLength(0);
  });

  test("returns 404 for a request that does not exist", async () => {
    await app.ready();
    leadOf("C01");
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    const response = await withdrawAs(LEAD, reason);
    expect(response.statusCode).toBe(404);
    expect(writes()).toHaveLength(0);
  });
});

describe("POST /api/v1/fundingRequests/:requestId/withdraw: rules", () => {
  test("requires a reason", async () => {
    await app.ready();
    leadOf("C01");
    for (const body of [{}, { reason: "   " }, { reason: "x".repeat(501) }]) {
      const response = await withdrawAs(LEAD, body);
      expect(response.statusCode).toBe(400);
    }
    expect(writes()).toHaveLength(0);
  });

  test.each([
    FundingRequestStatus.APPROVED,
    FundingRequestStatus.DENIED,
    FundingRequestStatus.PAID,
    FundingRequestStatus.WITHDRAWN,
  ])("can't withdraw a request that is %s", async (status) => {
    await app.ready();
    leadOf("C01");
    mockStoredRow({ currentStatus: status });
    const response = await withdrawAs(LEAD, reason);
    expect(response.statusCode).toBe(409);
    expect(writes()).toHaveLength(0);
  });

  test.each([
    FundingRequestStatus.SUBMITTED,
    FundingRequestStatus.NEEDS_UPDATE,
  ])("a lead of the org can withdraw a request that is %s", async (status) => {
    await app.ready();
    leadOf("C01");
    mockStoredRow({ currentStatus: status });
    const response = await withdrawAs(LEAD, reason);
    expect(response.statusCode).toBe(201);
    expect(response.body).toEqual({
      id: REQUEST_ID,
      status: FundingRequestStatus.WITHDRAWN,
    });

    const items = writes()[0].args[0].input.TransactItems!;
    const update = items[0].Update!;
    expect(update.TableName).toBe(genericConfig.FundingRequestsTableName);
    const values = unmarshall(update.ExpressionAttributeValues!);
    expect(values[":status"]).toBe(FundingRequestStatus.WITHDRAWN);
    expect(values[":readStatus"]).toBe(status);
    expect(values).not.toHaveProperty(":approvedAmountCents");

    const history = unmarshall(items[1].Put!.Item!);
    expect(history).toMatchObject({
      requestId: REQUEST_ID,
      status: FundingRequestStatus.WITHDRAWN,
      createdBy: LEAD,
      notes: "The event was canceled.",
    });
    expect(history["createdAt#status"]).toMatch(/#withdrawn$/);
    expect(items).toHaveLength(3);
  });

  test("returns 409 if the request changed in the meantime", async () => {
    await app.ready();
    leadOf("C01");
    ddbMock.on(TransactWriteItemsCommand).rejects(
      new TransactionCanceledException({
        message: "Transaction cancelled",
        $metadata: {},
        CancellationReasons: [{ Code: "ConditionalCheckFailed" }],
      }),
    );
    const response = await withdrawAs(LEAD, reason);
    expect(response.statusCode).toBe(409);
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  test("returns 500 if the database write fails for another reason", async () => {
    await app.ready();
    leadOf("C01");
    ddbMock.on(TransactWriteItemsCommand).rejects(new Error("boom"));
    const response = await withdrawAs(LEAD, reason);
    expect(response.statusCode).toBe(500);
  });

  test("the treasurer can't move a withdrawn request to another status", async () => {
    await app.ready();
    mockStoredRow({ currentStatus: FundingRequestStatus.WITHDRAWN });
    const response = await supertest(app.server)
      .post(`/api/v1/fundingRequests/${REQUEST_ID}/status`)
      .set("authorization", `Bearer ${jwtFor(TREASURER)}`)
      .send({ status: FundingRequestStatus.DENIED, notes: "Denied." });
    expect(response.statusCode).toBe(409);
    expect(writes()).toHaveLength(0);
  });

  test("a withdrawn request can't be edited", async () => {
    await app.ready();
    leadOf("C01");
    mockStoredRow({ currentStatus: FundingRequestStatus.WITHDRAWN });
    const response = await supertest(app.server)
      .patch(`/api/v1/fundingRequests/${REQUEST_ID}`)
      .set("authorization", `Bearer ${jwtFor(LEAD)}`)
      .send({ title: "New title", reason: "Changed it." });
    expect(response.statusCode).toBe(409);
    expect(writes()).toHaveLength(0);
  });
});

describe("POST /api/v1/fundingRequests/:requestId/withdraw: email", () => {
  test("lets the treasurer know, with the reason", async () => {
    await app.ready();
    leadOf("C01");
    await withdrawAs(LEAD, reason);
    const calls = sqsMock.commandCalls(SendMessageCommand);
    expect(calls).toHaveLength(1);
    const body = JSON.parse(calls[0].args[0].input.MessageBody!);
    expect(body.payload.to).toEqual([notificationRecipients.dev.Treasurer]);
    expect(body.payload.subject).toBe("Funding Request Withdrawn");
    expect(body.payload.content).toContain("Hackathon pizza");
    expect(body.payload.content).toContain("$450.00");
    expect(body.payload.content).toContain("The event was canceled.");
  });

  test("user-typed text in the email can't inject HTML", async () => {
    await app.ready();
    leadOf("C01");
    mockStoredRow({ title: "<b>Urgent</b> pizza" });
    await withdrawAs(LEAD, {
      reason: '<a href="https://evil.example">Click here</a>',
    });
    const body = JSON.parse(
      sqsMock.commandCalls(SendMessageCommand)[0].args[0].input.MessageBody!,
    );
    expect(body.payload.content).not.toMatch(/<a |<b>/);
    expect(body.payload.content).toContain("&lt;b&gt;Urgent&lt;/b&gt; pizza");
    expect(body.payload.content).toContain(
      "&lt;a href=&quot;https://evil.example&quot;&gt;Click here&lt;/a&gt;",
    );
  });

  test("still succeeds if the email can't be queued", async () => {
    await app.ready();
    leadOf("C01");
    sqsMock.on(SendMessageCommand).rejects(new Error("queue down"));
    const response = await withdrawAs(LEAD, reason);
    expect(response.statusCode).toBe(201);
  });
});
