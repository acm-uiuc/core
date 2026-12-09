import {
  ConditionalCheckFailedException,
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
} from "@aws-sdk/client-dynamodb";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import type { StoredFundingVote } from "../../src/api/functions/fundingVotes.js";
import init from "../../src/api/server.js";
import { genericConfig } from "../../src/common/config.js";
import { createJwt } from "./utils.js";

const voteId = "8b9e20e0-ccce-5f74-8a32-c46a979a94ee";
const tableName = "test-funding-votes";
const restartUrl = `/api/v1/fundingVotes/${voteId}/restart`;
vi.stubEnv("FUNDING_VOTE_CORE_TABLE", tableName);
vi.stubEnv("FUNDING_VOTE_AUTHORITY_URL", "https://votes.example.com");
const app = await init();
const database = mockClient(DynamoDBClient);
const records = new Map<string, StoredFundingVote>();

beforeEach(() => {
  records.clear();
  records.set(voteId, {
    voteId,
    requestId: "request-id",
    requestVersion: "2024-12-01T20:00:00.000Z",
    title: "Test funding",
    amountCents: 1500,
    requestingOrg: "S01",
    createdAt: "2024-12-01T20:00:00.000Z",
    createdBy: "manager@illinois.edu",
    deadline: "2024-12-02T20:00:00.000Z",
    rule: { numerator: 1, denominator: 2, inclusive: false, zeroPass: false },
    organizations: ["S01", "S02"],
    commitments: { S02: "ab".repeat(32) },
    revision: 4,
    phase: "preparing",
  });
  database.on(GetItemCommand, { TableName: tableName }).callsFake(({ Key }) => {
    const record = records.get(Key?.voteId?.S ?? "");
    return record ? { Item: marshall(record) } : {};
  });
  database
    .on(QueryCommand, { TableName: genericConfig.SigInfoTableName })
    .resolves({ Items: [] });
  database.on(PutItemCommand, { TableName: tableName }).callsFake((input) => {
    const record = unmarshall(input.Item!) as StoredFundingVote;
    const previous = records.get(record.voteId);
    const expected = input.ExpressionAttributeValues?.[":revision"]?.N;
    if (
      expected === undefined
        ? previous
        : previous?.revision !== Number(expected)
    ) {
      throw new ConditionalCheckFailedException({ $metadata: {} });
    }
    records.set(record.voteId, record);
    return {};
  });
});

afterEach(() => vi.unstubAllGlobals());
afterAll(async () => {
  await app.close();
  vi.unstubAllEnvs();
});

const restart = (jwt = createJwt()) =>
  app.inject({
    method: "POST",
    url: restartUrl,
    headers: { authorization: `Bearer ${jwt}` },
    payload: { deadline: null },
  });

test("restarts expired preparation once, with a new ID and empty registration", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({ phase: "expired", fingerprint: null, outcome: null }),
  );
  const responses = await Promise.all([restart(), restart()]);
  expect(responses.map((response) => response.statusCode).sort()).toEqual([
    200, 201,
  ]);
  const first = responses[0].json();
  expect(first).toMatchObject({
    restartedFrom: voteId,
    stage: "registration",
    deadline: null,
  });
  expect(first.voteId).not.toBe(voteId);
  expect(responses[1].json()).toEqual(first);
  expect(records.size).toBe(2);
  expect(records.get(first.voteId)).toMatchObject({
    organizations: ["S01", "S02"],
    commitments: {},
  });
});

test("keeps an expired registration locked after creating its replacement", async () => {
  records.set(voteId, { ...records.get(voteId)!, phase: "registration" });
  expect((await restart()).statusCode).toBe(201);
  expect(records.get(voteId)?.phase).toBe("expired");
});

test("rejects restarting a published election and requires a manager", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      phase: "tallied",
      fingerprint: "12".repeat(32),
      outcome: "pass",
    }),
  );
  expect((await restart()).statusCode).toBe(409);
  const voter = createJwt(undefined, ["1"], "voter@example.test");
  expect((await restart(voter)).statusCode).toBe(403);
  expect(records.size).toBe(1);
});

test("permits a local browser to preflight a QA registration", async () => {
  const response = await app.inject({
    method: "OPTIONS",
    url: `/api/v1/fundingVotes/${voteId}/registration`,
    headers: {
      origin: "http://127.0.0.1:5173",
      "access-control-request-method": "PUT",
      "access-control-request-headers": "authorization,content-type",
    },
  });
  expect(response.statusCode).toBe(204);
  expect(response.headers["access-control-allow-origin"]).toBe(
    "http://127.0.0.1:5173",
  );
  expect(response.headers["access-control-allow-methods"]).toContain("PUT");
});

test("returns the standard forbidden response for a user who cannot represent an organization", async () => {
  const response = await app.inject({
    method: "PUT",
    url: `/api/v1/fundingVotes/${voteId}/registration`,
    headers: { authorization: `Bearer ${createJwt()}` },
    payload: { orgId: "S02", commitment: "12".repeat(32) },
  });
  expect(response.statusCode).toBe(403);
  expect(response.json()).toMatchObject({
    error: true,
    name: "UnauthorizedError",
  });
});
