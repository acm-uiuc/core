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
import { AvailableSQSFunctions } from "../../src/common/types/sqsMessage.js";
import { AppRoles, allAppRoles } from "../../src/common/roles.js";
import { getUserRoles } from "../../src/api/functions/authorization.js";
import { getUserOrgRoles } from "../../src/api/functions/organizations.js";
import { FundingRequestStatus } from "../../src/common/types/fundingRequest.js";

vi.mock("../../src/api/functions/organizations.js", () => ({
  getUserOrgRoles: vi.fn(),
}));

const ddbMock = mockClient(DynamoDBClient);
const sqsMock = mockClient(SQSClient);
const app = await init();

// Each test user gets its own email so cached roles never leak between tests.
const ADMIN = "funding-admin@acm.illinois.edu";
const LEAD = "funding-lead@acm.illinois.edu";
const TWO_ORG_LEAD = "funding-two-org-lead@acm.illinois.edu";
const NO_ROLES = "funding-no-roles@acm.illinois.edu";
const ALL_ROLES = "funding-all-roles@acm.illinois.edu";
const VIEW_ALL_LEAD = "funding-view-all-lead@acm.illinois.edu";

const rolesByUser: Record<string, AppRoles[]> = {
  [ADMIN]: [AppRoles.FUNDING_REQUEST_VIEW_ALL],
  [LEAD]: [AppRoles.AT_LEAST_ONE_ORG_MANAGER],
  [TWO_ORG_LEAD]: [AppRoles.AT_LEAST_ONE_ORG_MANAGER],
  [NO_ROLES]: [],
  [ALL_ROLES]: [...allAppRoles],
  [VIEW_ALL_LEAD]: [
    AppRoles.FUNDING_REQUEST_VIEW_ALL,
    AppRoles.AT_LEAST_ONE_ORG_MANAGER,
  ],
};

const jwtFor = (email: string) => createJwt(undefined, [], email);

const makeRow = (
  orgId: string,
  requestId: string,
  createdAt: string,
  extra: Record<string, unknown> = {},
) =>
  marshall({
    semesterId: "fa26",
    "orgId#requestId": `${orgId}#${requestId}`,
    requestId,
    orgId,
    title: `Request ${requestId}`,
    requestedAmountCents: 5000,
    currentStatus: FundingRequestStatus.SUBMITTED,
    createdBy: "someone@illinois.edu",
    createdAt,
    ...extra,
  });

const listUrl = "/api/v1/fundingRequests";

describe("GET /api/v1/fundingRequests", () => {
  beforeEach(() => {
    ddbMock.reset();
    vi.mocked(getUserRoles).mockImplementation(
      async (_client, user) => rolesByUser[user as string] ?? [],
    );
    vi.mocked(getUserOrgRoles).mockReset();
  });

  test("rejects requests without a token", async () => {
    await app.ready();
    const response = await supertest(app.server)
      .get(listUrl)
      .query({ semesterId: "fa26" });
    expect(response.statusCode).toBe(401);
  });

  test("rejects users without a funding request role", async () => {
    await app.ready();
    const response = await supertest(app.server)
      .get(listUrl)
      .query({ semesterId: "fa26" })
      .set("authorization", `Bearer ${jwtFor(NO_ROLES)}`);
    expect(response.statusCode).toBe(403);
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
  });

  test("requires a semesterId", async () => {
    await app.ready();
    const response = await supertest(app.server)
      .get(listUrl)
      .set("authorization", `Bearer ${jwtFor(ADMIN)}`);
    expect(response.statusCode).toBe(400);
  });

  test("rejects an invalid semesterId", async () => {
    await app.ready();
    const response = await supertest(app.server)
      .get(listUrl)
      .query({ semesterId: "fall2026" })
      .set("authorization", `Bearer ${jwtFor(ADMIN)}`);
    expect(response.statusCode).toBe(400);
  });

  test("view-all users get every request in the semester, newest first", async () => {
    await app.ready();
    ddbMock.on(QueryCommand).resolves({
      Items: [
        makeRow("C01", "older", "2026-10-01T00:00:00.000Z"),
        makeRow("C02", "newer", "2026-10-20T00:00:00.000Z", {
          approvedAmountCents: 4000,
          currentStatus: FundingRequestStatus.APPROVED,
        }),
      ],
    });
    const response = await supertest(app.server)
      .get(listUrl)
      .query({ semesterId: "fa26" })
      .set("authorization", `Bearer ${jwtFor(ADMIN)}`);

    expect(response.statusCode).toBe(200);
    expect(
      response.body.map((x: { requestId: string }) => x.requestId),
    ).toEqual(["newer", "older"]);
    expect(response.body[0]).toMatchObject({
      orgId: "C02",
      status: FundingRequestStatus.APPROVED,
      approvedAmountCents: 4000,
    });
    expect(response.body[0]).not.toHaveProperty("currentStatus");

    const calls = ddbMock.commandCalls(QueryCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input).toMatchObject({
      TableName: genericConfig.FundingRequestsTableName,
      KeyConditionExpression: "semesterId = :semesterId",
      ExpressionAttributeValues: { ":semesterId": { S: "fa26" } },
    });
    // View-all users never need an org lookup.
    expect(getUserOrgRoles).not.toHaveBeenCalled();
  });

  test("org leads only query the orgs they lead (not orgs they are a member of)", async () => {
    await app.ready();
    vi.mocked(getUserOrgRoles).mockResolvedValue([
      { org: "C01", role: "LEAD" },
      { org: "C02", role: "MEMBER" },
    ]);
    ddbMock.on(QueryCommand).resolves({
      Items: [makeRow("C01", "mine", "2026-10-05T00:00:00.000Z")],
    });
    const response = await supertest(app.server)
      .get(listUrl)
      .query({ semesterId: "fa26" })
      .set("authorization", `Bearer ${jwtFor(LEAD)}`);

    expect(response.statusCode).toBe(200);
    expect(response.body).toHaveLength(1);
    expect(response.body[0].orgId).toBe("C01");

    const calls = ddbMock.commandCalls(QueryCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input).toMatchObject({
      KeyConditionExpression:
        "semesterId = :semesterId AND begins_with(#sortKey, :orgPrefix)",
      ExpressionAttributeValues: {
        ":semesterId": { S: "fa26" },
        ":orgPrefix": { S: "C01#" },
      },
    });
    expect(calls[0].args[0].input.ExpressionAttributeNames?.["#sortKey"]).toBe(
      "orgId#requestId",
    );
  });

  test("leads of several orgs get all of their orgs' requests merged", async () => {
    await app.ready();
    vi.mocked(getUserOrgRoles).mockResolvedValue([
      { org: "C01", role: "LEAD" },
      { org: "C02", role: "LEAD" },
    ]);
    ddbMock
      .on(QueryCommand, {
        ExpressionAttributeValues: {
          ":semesterId": { S: "fa26" },
          ":orgPrefix": { S: "C01#" },
        },
      })
      .resolves({ Items: [makeRow("C01", "a", "2026-10-01T00:00:00.000Z")] })
      .on(QueryCommand, {
        ExpressionAttributeValues: {
          ":semesterId": { S: "fa26" },
          ":orgPrefix": { S: "C02#" },
        },
      })
      .resolves({ Items: [makeRow("C02", "b", "2026-10-02T00:00:00.000Z")] });

    const response = await supertest(app.server)
      .get(listUrl)
      .query({ semesterId: "fa26" })
      .set("authorization", `Bearer ${jwtFor(TWO_ORG_LEAD)}`);

    expect(response.statusCode).toBe(200);
    expect(
      response.body.map((x: { requestId: string }) => x.requestId),
    ).toEqual(["b", "a"]);
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(2);
  });

  test("returns an empty list when the user no longer leads any org", async () => {
    await app.ready();
    vi.mocked(getUserOrgRoles).mockResolvedValue([
      { org: "C01", role: "MEMBER" },
    ]);
    const response = await supertest(app.server)
      .get(listUrl)
      .query({ semesterId: "fa26" })
      .set("authorization", `Bearer ${jwtFor(LEAD)}`);

    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual([]);
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
  });

  test("follows DynamoDB pagination", async () => {
    await app.ready();
    ddbMock
      .on(QueryCommand)
      .resolvesOnce({
        Items: [makeRow("C01", "page1", "2026-10-01T00:00:00.000Z")],
        LastEvaluatedKey: marshall({ semesterId: "fa26" }),
      })
      .resolvesOnce({
        Items: [makeRow("C01", "page2", "2026-10-02T00:00:00.000Z")],
      });
    const response = await supertest(app.server)
      .get(listUrl)
      .query({ semesterId: "fa26" })
      .set("authorization", `Bearer ${jwtFor(ADMIN)}`);

    expect(response.statusCode).toBe(200);
    expect(response.body).toHaveLength(2);
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(2);
  });

  test("returns a server error when DynamoDB fails", async () => {
    await app.ready();
    ddbMock.on(QueryCommand).rejects(new Error("boom"));
    const response = await supertest(app.server)
      .get(listUrl)
      .query({ semesterId: "fa26" })
      .set("authorization", `Bearer ${jwtFor(ADMIN)}`);
    expect(response.statusCode).toBe(500);
  });

  test("users with every app role see every org's requests", async () => {
    await app.ready();
    ddbMock.on(QueryCommand).resolves({
      Items: [makeRow("C01", "req-1", "2026-10-01T00:00:00.000Z")],
    });
    const response = await supertest(app.server)
      .get(listUrl)
      .query({ semesterId: "fa26" })
      .set("authorization", `Bearer ${jwtFor(ALL_ROLES)}`);
    expect(response.statusCode).toBe(200);
    expect(response.body).toHaveLength(1);
    expect(
      ddbMock.commandCalls(QueryCommand)[0].args[0].input
        .KeyConditionExpression,
    ).toBe("semesterId = :semesterId");
    expect(getUserOrgRoles).not.toHaveBeenCalled();
  });
});

const fundingBody = {
  semesterId: "fa26",
  orgId: "C01",
  title: "Hackathon pizza",
  description: "Pizza for 60 attendees at the fall hackathon.",
  requestedAmountCents: 45000,
};

const mainTableColumns = [
  "semesterId",
  "orgId#requestId",
  "requestId",
  "orgId",
  "title",
  "description",
  "requestedAmountCents",
  "currentStatus",
  "createdBy",
  "createdAt",
  "updatedAt",
  "expiresAt",
];

const makeLeadOf = (org: string) => {
  vi.mocked(getUserOrgRoles).mockResolvedValue([
    { org: org as any, role: "LEAD" },
  ]);
};

const sentItems = () => {
  const calls = ddbMock.commandCalls(TransactWriteItemsCommand);
  expect(calls).toHaveLength(1);
  return calls[0].args[0].input.TransactItems!;
};

describe("POST /api/v1/fundingRequests", () => {
  beforeEach(() => {
    ddbMock.reset();
    sqsMock.reset();
    sqsMock.on(SendMessageCommand).resolves({ MessageId: "mocked-message-id" });
    vi.mocked(getUserRoles).mockImplementation(
      async (_client, user) => rolesByUser[user as string] ?? [],
    );
    vi.mocked(getUserOrgRoles).mockReset();
    vi.mocked(getUserOrgRoles).mockResolvedValue([]);
  });

  test("Rejects a request with no token", async () => {
    await app.ready();
    const response = await supertest(app.server)
      .post(listUrl)
      .send(fundingBody);
    expect(response.statusCode).toBe(401);
  });

  test("Rejects a user who does not lead any org", async () => {
    await app.ready();
    const response = await supertest(app.server)
      .post(listUrl)
      .set("authorization", `Bearer ${jwtFor(LEAD)}`)
      .send(fundingBody);
    expect(response.statusCode).toBe(403);
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  test("Rejects a lead creating a request for an org they don't lead", async () => {
    await app.ready();
    makeLeadOf("S01");
    const response = await supertest(app.server)
      .post(listUrl)
      .set("authorization", `Bearer ${jwtFor(LEAD)}`)
      .send(fundingBody);
    expect(response.statusCode).toBe(403);
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);
  });

  test("Rejects a request missing its title", async () => {
    await app.ready();
    makeLeadOf("C01");
    const { title: _title, ...missingTitle } = fundingBody;
    const response = await supertest(app.server)
      .post(listUrl)
      .set("authorization", `Bearer ${jwtFor(LEAD)}`)
      .send(missingTitle);
    expect(response.statusCode).toBe(400);
  });

  test("Rejects a non-integer amount", async () => {
    await app.ready();
    makeLeadOf("C01");
    const response = await supertest(app.server)
      .post(listUrl)
      .set("authorization", `Bearer ${jwtFor(LEAD)}`)
      .send({ ...fundingBody, requestedAmountCents: 12.5 });
    expect(response.statusCode).toBe(400);
  });

  test("Creates a funding request", async () => {
    await app.ready();
    makeLeadOf("C01");
    ddbMock.on(TransactWriteItemsCommand).resolves({});

    const response = await supertest(app.server)
      .post(listUrl)
      .set("authorization", `Bearer ${jwtFor(LEAD)}`)
      .send(fundingBody);

    expect(response.statusCode).toBe(201);
    expect(response.body.status).toBe(FundingRequestStatus.SUBMITTED);
    const requestId = response.body.id;
    expect(requestId).toBeTruthy();

    const items = sentItems();
    const main = items[0].Put!;
    expect(main.TableName).toBe(genericConfig.FundingRequestsTableName);
    const mainRow = unmarshall(main.Item!);
    expect(mainRow).toMatchObject({
      semesterId: "fa26",
      "orgId#requestId": `C01#${requestId}`,
      requestId,
      currentStatus: FundingRequestStatus.SUBMITTED,
      createdBy: LEAD,
      requestedAmountCents: 45000,
    });
    expect(mainRow.expiresAt).toBeGreaterThan(Date.now() / 1000);

    const history = items[1].Put!;
    expect(history.TableName).toBe(
      genericConfig.FundingRequestsStatusTableName,
    );
    expect(unmarshall(history.Item!)).toMatchObject({
      requestId,
      status: FundingRequestStatus.SUBMITTED,
      semesterId: "fa26",
    });
  });

  test("Writes the request, its history and the audit log together", async () => {
    await app.ready();
    makeLeadOf("C01");
    ddbMock.on(TransactWriteItemsCommand).resolves({});

    const response = await supertest(app.server)
      .post(listUrl)
      .set("authorization", `Bearer ${jwtFor(LEAD)}`)
      .send(fundingBody);

    expect(response.statusCode).toBe(201);
    const items = sentItems();
    expect(items).toHaveLength(3);
    expect(items[0].Put!.ConditionExpression).toBe(
      "attribute_not_exists(requestId)",
    );
    expect(items[2].Put!.TableName).toBe(genericConfig.AuditLogTable);
    expect(unmarshall(items[2].Put!.Item!)).toMatchObject({
      module: "fundingRequests",
      actor: LEAD,
      target: `fa26/${response.body.id}`,
    });
  });

  test("Saves exactly the main table's columns, ignoring extra fields", async () => {
    await app.ready();
    makeLeadOf("C01");
    ddbMock.on(TransactWriteItemsCommand).resolves({});

    const response = await supertest(app.server)
      .post(listUrl)
      .set("authorization", `Bearer ${jwtFor(LEAD)}`)
      .send({
        ...fundingBody,
        vendor: "Papa Del's",
        currentStatus: "approved",
        approvedAmountCents: 999999,
      });

    expect(response.statusCode).toBe(201);
    const mainRow = unmarshall(sentItems()[0].Put!.Item!);
    expect(Object.keys(mainRow).sort()).toEqual([...mainTableColumns].sort());
    expect(mainRow.currentStatus).toBe(FundingRequestStatus.SUBMITTED);
  });

  test("A request created here shows up in the list endpoint", async () => {
    await app.ready();
    makeLeadOf("C01");
    ddbMock.on(TransactWriteItemsCommand).resolves({});
    const created = await supertest(app.server)
      .post(listUrl)
      .set("authorization", `Bearer ${jwtFor(LEAD)}`)
      .send(fundingBody);
    expect(created.statusCode).toBe(201);

    const savedRow = sentItems()[0].Put!.Item!;
    ddbMock.on(QueryCommand).resolves({ Items: [savedRow] });
    const listed = await supertest(app.server)
      .get(listUrl)
      .query({ semesterId: "fa26" })
      .set("authorization", `Bearer ${jwtFor(LEAD)}`);

    expect(listed.statusCode).toBe(200);
    expect(listed.body).toHaveLength(1);
    expect(listed.body[0]).toMatchObject({
      requestId: created.body.id,
      orgId: "C01",
      title: "Hackathon pizza",
      requestedAmountCents: 45000,
      status: FundingRequestStatus.SUBMITTED,
    });
  });

  test("Returns 500 when the database write fails", async () => {
    await app.ready();
    makeLeadOf("C01");
    ddbMock.on(TransactWriteItemsCommand).rejects(new Error("ddb down"));

    const response = await supertest(app.server)
      .post(listUrl)
      .set("authorization", `Bearer ${jwtFor(LEAD)}`)
      .send(fundingBody);

    expect(response.statusCode).toBe(500);
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  test("Emails the treasurer about the new request", async () => {
    await app.ready();
    makeLeadOf("C01");
    ddbMock.on(TransactWriteItemsCommand).resolves({});

    const response = await supertest(app.server)
      .post(listUrl)
      .set("authorization", `Bearer ${jwtFor(LEAD)}`)
      .send(fundingBody);

    expect(response.statusCode).toBe(201);
    const calls = sqsMock.commandCalls(SendMessageCommand);
    expect(calls).toHaveLength(1);
    const sent = calls[0].args[0].input;
    expect(sent.MessageGroupId).toBe("fundingRequestNotification");
    const body = JSON.parse(sent.MessageBody!);
    expect(body.function).toBe(AvailableSQSFunctions.EmailNotifications);
    expect(body.payload.to).toEqual([
      notificationRecipients[app.runEnvironment].Treasurer,
    ]);
    expect(body.payload.subject).toBe("New Funding Request");
    expect(body.payload.content).toContain('"Hackathon pizza"');
    expect(body.payload.content).toContain("$450.00");
    expect(body.payload.callToActionButton.url).toContain(
      `/fundingRequests/${response.body.id}`,
    );
  });

  test("Still returns 201 if the email can't be queued", async () => {
    await app.ready();
    makeLeadOf("C01");
    ddbMock.on(TransactWriteItemsCommand).resolves({});
    sqsMock.on(SendMessageCommand).rejects(new Error("sqs down"));

    const response = await supertest(app.server)
      .post(listUrl)
      .set("authorization", `Bearer ${jwtFor(LEAD)}`)
      .send(fundingBody);

    expect(response.statusCode).toBe(201);
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(1);
  });
});

const storedRow = (extra: Record<string, unknown> = {}) =>
  marshall({
    semesterId: "fa26",
    "orgId#requestId": "C01#req-1",
    requestId: "req-1",
    orgId: "C01",
    title: "Hackathon pizza",
    description: "Pizza for 60 attendees at the fall hackathon.",
    requestedAmountCents: 45000,
    currentStatus: FundingRequestStatus.SUBMITTED,
    createdBy: "someone@illinois.edu",
    createdAt: "2026-10-20T12:00:00.000Z",
    updatedAt: "2026-10-20T12:00:00.000Z",
    expiresAt: 1900000000,
    ...extra,
  });

const oneUrl = `${listUrl}/req-1`;

const mockStoredRow = (extra: Record<string, unknown> = {}) => {
  ddbMock
    .on(QueryCommand, { IndexName: "RequestIdIndex" })
    .resolves({ Items: [storedRow(extra)] });
  ddbMock.on(GetItemCommand).resolves({ Item: storedRow(extra) });
};

describe("PATCH /api/v1/fundingRequests/:requestId", () => {
  const editBody = {
    title: "Hackathon pizza and drinks",
    requestedAmountCents: 52000,
    reason: "Added drinks to the order.",
  };

  const patchAs = (user: string, body: Record<string, unknown>) =>
    supertest(app.server)
      .patch(oneUrl)
      .set("authorization", `Bearer ${jwtFor(user)}`)
      .send(body);

  const noWrites = () =>
    expect(ddbMock.commandCalls(TransactWriteItemsCommand)).toHaveLength(0);

  beforeEach(() => {
    ddbMock.reset();
    vi.mocked(getUserRoles).mockImplementation(
      async (_client, user) => rolesByUser[user as string] ?? [],
    );
    vi.mocked(getUserOrgRoles).mockReset();
    vi.mocked(getUserOrgRoles).mockResolvedValue([]);
    mockStoredRow();
    ddbMock.on(TransactWriteItemsCommand).resolves({});
  });

  test("Rejects a request with no token", async () => {
    await app.ready();
    const response = await supertest(app.server).patch(oneUrl).send(editBody);
    expect(response.statusCode).toBe(401);
  });

  test("Rejects a user who does not lead any org", async () => {
    await app.ready();
    const response = await patchAs(NO_ROLES, editBody);
    expect(response.statusCode).toBe(403);
    noWrites();
  });

  test("Rejects a view-all user who is not a lead", async () => {
    await app.ready();
    const response = await patchAs(ADMIN, editBody);
    expect(response.statusCode).toBe(403);
    noWrites();
  });

  test("Hides another org's request behind a 404", async () => {
    await app.ready();
    makeLeadOf("S01");
    const response = await patchAs(LEAD, editBody);
    expect(response.statusCode).toBe(404);
    noWrites();
  });

  test("Returns 404 for a request that does not exist", async () => {
    await app.ready();
    makeLeadOf("C01");
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    const response = await patchAs(LEAD, editBody);
    expect(response.statusCode).toBe(404);
    noWrites();
  });

  test("Returns 404 if the row is gone by the time it is read", async () => {
    await app.ready();
    makeLeadOf("C01");
    ddbMock.on(GetItemCommand).resolves({});
    const response = await patchAs(LEAD, editBody);
    expect(response.statusCode).toBe(404);
    noWrites();
  });

  test("Diffs against the row itself, not the possibly stale index", async () => {
    await app.ready();
    makeLeadOf("C01");
    ddbMock
      .on(QueryCommand, { IndexName: "RequestIdIndex" })
      .resolves({ Items: [storedRow({ title: "Old title" })] });
    ddbMock
      .on(GetItemCommand)
      .resolves({ Item: storedRow({ title: "Hackathon pizza and drinks" }) });
    const response = await patchAs(LEAD, editBody);
    expect(response.statusCode).toBe(200);
    const diff = JSON.parse(unmarshall(sentItems()[1].Put!.Item!).diff);
    expect(Object.keys(diff)).toEqual(["requestedAmountCents"]);
  });

  test("Requires a reason", async () => {
    await app.ready();
    makeLeadOf("C01");
    const response = await patchAs(LEAD, { title: "A new title" });
    expect(response.statusCode).toBe(400);
    noWrites();
  });

  test("Rejects a reason over 500 characters", async () => {
    await app.ready();
    makeLeadOf("C01");
    const response = await patchAs(LEAD, {
      title: "A new title",
      reason: "x".repeat(501),
    });
    expect(response.statusCode).toBe(400);
    noWrites();
  });

  test("Only writes while the request is still editable and unchanged since it was read", async () => {
    await app.ready();
    makeLeadOf("C01");
    await patchAs(LEAD, editBody);
    const update = sentItems()[0].Update!;
    expect(update.ConditionExpression).toBe(
      "attribute_exists(requestId) AND #currentStatus IN (:editable0, :editable1) AND #updatedAt = :readUpdatedAt",
    );
    const values = unmarshall(update.ExpressionAttributeValues!);
    expect([values[":editable0"], values[":editable1"]]).toEqual([
      FundingRequestStatus.SUBMITTED,
      FundingRequestStatus.NEEDS_UPDATE,
    ]);
    expect(values[":readUpdatedAt"]).toBe("2026-10-20T12:00:00.000Z");
  });

  test("Requires at least one field to change", async () => {
    await app.ready();
    makeLeadOf("C01");
    const response = await patchAs(LEAD, { reason: "No fields given." });
    expect(response.statusCode).toBe(400);
    noWrites();
  });

  test("Rejects an edit that changes nothing", async () => {
    await app.ready();
    makeLeadOf("C01");
    const response = await patchAs(LEAD, {
      title: "Hackathon pizza",
      requestedAmountCents: 45000,
      reason: "Same values as before.",
    });
    expect(response.statusCode).toBe(400);
    noWrites();
  });

  test("Rejects invalid field values", async () => {
    await app.ready();
    makeLeadOf("C01");
    const response = await patchAs(LEAD, {
      requestedAmountCents: -5,
      reason: "Negative amount.",
    });
    expect(response.statusCode).toBe(400);
    noWrites();
  });

  test.each([
    FundingRequestStatus.APPROVED,
    FundingRequestStatus.DENIED,
    FundingRequestStatus.PAID,
  ])("Rejects editing a request that is %s", async (status) => {
    await app.ready();
    makeLeadOf("C01");
    mockStoredRow({ currentStatus: status });
    const response = await patchAs(LEAD, editBody);
    expect(response.statusCode).toBe(409);
    noWrites();
  });

  test("Edits a submitted request and records the diff", async () => {
    await app.ready();
    makeLeadOf("C01");

    const response = await patchAs(LEAD, editBody);

    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({ id: "req-1" });

    const items = sentItems();
    expect(items).toHaveLength(3);

    const update = items[0].Update!;
    expect(update.TableName).toBe(genericConfig.FundingRequestsTableName);
    expect(unmarshall(update.Key!)).toEqual({
      semesterId: "fa26",
      "orgId#requestId": "C01#req-1",
    });
    const values = unmarshall(update.ExpressionAttributeValues!);
    expect(Object.values(values)).toEqual(
      expect.arrayContaining(["Hackathon pizza and drinks", 52000]),
    );
    expect(update.UpdateExpression).not.toContain("#currentStatus =");
    expect(Object.values(update.ExpressionAttributeNames!)).toEqual(
      expect.arrayContaining(["title", "requestedAmountCents", "updatedAt"]),
    );
    expect(Object.values(update.ExpressionAttributeNames!)).not.toContain(
      "description",
    );

    const history = items[1].Put!;
    expect(history.TableName).toBe(
      genericConfig.FundingRequestsStatusTableName,
    );
    const historyRow = unmarshall(history.Item!);
    expect(historyRow).toMatchObject({
      requestId: "req-1",
      semesterId: "fa26",
      status: "edited",
      createdBy: LEAD,
      notes: "Added drinks to the order.",
    });
    expect(historyRow.expiresAt).toBe(1900000000);
    expect(historyRow["createdAt#status"]).toMatch(/#edited$/);
    expect(JSON.parse(historyRow.diff)).toEqual({
      title: { old: "Hackathon pizza", new: "Hackathon pizza and drinks" },
      requestedAmountCents: { old: 45000, new: 52000 },
    });
  });

  test("Only writes the fields that actually changed", async () => {
    await app.ready();
    makeLeadOf("C01");
    const response = await patchAs(LEAD, {
      title: "Hackathon pizza",
      description: "Pizza and drinks for 80 attendees at the hackathon.",
      reason: "More people signed up.",
    });
    expect(response.statusCode).toBe(200);
    const items = sentItems();
    expect(
      Object.values(items[0].Update!.ExpressionAttributeNames!),
    ).not.toContain("title");
    const diff = JSON.parse(unmarshall(items[1].Put!.Item!).diff);
    expect(Object.keys(diff)).toEqual(["description"]);
  });

  test("Ignores fields that can't be edited", async () => {
    await app.ready();
    makeLeadOf("C01");
    const response = await patchAs(LEAD, {
      ...editBody,
      orgId: "S01",
      currentStatus: "approved",
      approvedAmountCents: 999999,
    });
    expect(response.statusCode).toBe(200);
    const update = sentItems()[0].Update!;
    const names = Object.values(update.ExpressionAttributeNames!);
    expect(names).not.toContain("orgId");
    expect(names).not.toContain("approvedAmountCents");
    expect(update.UpdateExpression).not.toContain("#currentStatus =");
  });

  test("Editing a needs_update request leaves its status alone", async () => {
    await app.ready();
    makeLeadOf("C01");
    mockStoredRow({ currentStatus: FundingRequestStatus.NEEDS_UPDATE });

    const response = await patchAs(LEAD, editBody);

    expect(response.statusCode).toBe(200);
    const items = sentItems();
    expect(items).toHaveLength(3);
    expect(items[0].Update!.UpdateExpression).not.toContain("#currentStatus =");
    expect(unmarshall(items[1].Put!.Item!).status).toBe("edited");
  });

  test("Rejects a view-all user editing an org they don't lead", async () => {
    await app.ready();
    makeLeadOf("S01");
    const response = await patchAs(VIEW_ALL_LEAD, editBody);
    expect(response.statusCode).toBe(403);
    noWrites();
  });

  test("Returns 409 if the status changes while the edit is saving", async () => {
    await app.ready();
    makeLeadOf("C01");
    ddbMock.on(TransactWriteItemsCommand).rejects(
      new TransactionCanceledException({
        $metadata: {},
        message: "Transaction cancelled",
        CancellationReasons: [
          { Code: "ConditionalCheckFailed" },
          { Code: "None" },
        ],
      }),
    );
    const response = await patchAs(LEAD, editBody);
    expect(response.statusCode).toBe(409);
  });

  test("Returns 500 when the database write fails", async () => {
    await app.ready();
    makeLeadOf("C01");
    ddbMock.on(TransactWriteItemsCommand).rejects(new Error("ddb down"));
    const response = await patchAs(LEAD, editBody);
    expect(response.statusCode).toBe(500);
  });
});
