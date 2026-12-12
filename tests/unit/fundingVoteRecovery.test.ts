import {
  ConditionalCheckFailedException,
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
  ScanCommand,
} from "@aws-sdk/client-dynamodb";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { mockClient } from "aws-sdk-client-mock";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  authorityStatus,
  notifyFundingVote,
  saveFundingVote,
  type StoredFundingVote,
} from "../../src/api/functions/fundingVotes.js";
import { isAtLimit } from "../../src/api/functions/rateLimit.js";
import init from "../../src/api/server.js";
import { genericConfig } from "../../src/common/config.js";
import { createJwt } from "./utils.js";

const voteId = "8b9e20e0-ccce-5f74-8a32-c46a979a94ee";
const tableName = "test-funding-votes";
const restartUrl = `/api/v1/fundingVotes/${voteId}/restart`;
// Little-endian encodings immediately below and at the scalar modulus.
const maxCanonicalCommitment =
  "00000000fffffffffe5bfeff02a4bd5305d8a10908d83933487d9d2953a7ed73";
const nonCanonicalCommitment =
  "01000000fffffffffe5bfeff02a4bd5305d8a10908d83933487d9d2953a7ed73";
vi.stubEnv("FUNDING_VOTE_CORE_TABLE", tableName);
vi.stubEnv("FUNDING_VOTE_AUTHORITY_URL", "https://votes.example.com");
const testerEmail = "tester@illinois.edu";
const tester = `tester:${testerEmail}`;
vi.stubEnv("FUNDING_VOTE_TESTER_EMAIL", testerEmail);
const app = await init();
const database = mockClient(DynamoDBClient);
const queue = mockClient(SQSClient);
const records = new Map<string, StoredFundingVote>();
const votingLeads = new Map<string, string>();

beforeEach(() => {
  database.resetHistory();
  records.clear();
  votingLeads.clear();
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
    commitments: { S02: "12".repeat(32) },
    revision: 4,
    phase: "preparing",
  });
  database.on(GetItemCommand, { TableName: tableName }).callsFake(({ Key }) => {
    const record = records.get(Key?.voteId?.S ?? "");
    return record ? { Item: marshall(record) } : {};
  });
  database
    .on(QueryCommand, { TableName: genericConfig.SigInfoTableName })
    .callsFake(({ ExpressionAttributeValues }) => {
      const username = votingLeads.get(
        ExpressionAttributeValues?.[":leadName"]?.S ?? "",
      );
      return { Items: username ? [marshall({ username })] : [] };
    });
  database.on(PutItemCommand, { TableName: tableName }).callsFake((input) => {
    const record = unmarshall(input.Item!) as StoredFundingVote;
    const previous = records.get(record.voteId);
    const expected = input.ExpressionAttributeValues?.[":revision"]?.N;
    const expectedAuthority =
      input.ExpressionAttributeValues?.[":authorityId"]?.S;
    if (
      expected === undefined
        ? previous
        : previous?.revision !== Number(expected) ||
          previous?.authorityId !== expectedAuthority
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
  queue.restore();
  vi.unstubAllEnvs();
});

const createUrl = "/api/v1/fundingVotes";
const defaultRule = {
  numerator: 1,
  denominator: 2,
  inclusive: false,
  zeroPass: false,
};
const create = (payload: object, jwt = createJwt()) =>
  app.inject({
    method: "POST",
    url: createUrl,
    headers: { authorization: `Bearer ${jwt}` },
    payload: {
      rule: defaultRule,
      deadline: null,
      organizations: ["S01"],
      ...payload,
    },
  });

const addVotingLead = (orgId = "S01", username = "voter@illinois.edu") =>
  votingLeads.set(`LEAD#${orgId}`, username);

test("keeps paginated vote history available when one status query fails", async () => {
  const first = records.get(voteId)!;
  const rows = Array.from({ length: 128 }, (_, index) => ({
    ...first,
    voteId: `8b9e20e0-ccce-5f74-8a32-${String(index).padStart(12, "0")}`,
  }));
  const lastKey = { voteId: { S: rows[63].voteId } };
  database
    .on(ScanCommand, { TableName: tableName })
    .callsFake(({ ExclusiveStartKey }) =>
      ExclusiveStartKey
        ? { Items: rows.slice(64).map((row) => marshall(row)) }
        : {
            Items: rows.slice(0, 64).map((row) => marshall(row)),
            LastEvaluatedKey: lastKey,
          },
    );
  const failedId = rows[87].voteId;
  const slowLookup = Promise.withResolvers<void>();
  let pending = 0;
  let peak = 0;
  const fetchStatus = vi.fn(async (url: URL, { signal }: RequestInit) => {
    pending++;
    peak = Math.max(peak, pending);
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (url.pathname.endsWith(rows[0].voteId)) {
      signal?.addEventListener(
        "abort",
        () => slowLookup.reject(signal.reason),
        { once: true },
      );
      await slowLookup.promise;
    }
    if (url.pathname.endsWith(rows[127].voteId)) {
      slowLookup.resolve();
    }
    pending--;
    return url.pathname.endsWith(failedId)
      ? new Response("Internal status error", { status: 503 })
      : Response.json({
          phase: "tallied",
          fingerprint: "ab".repeat(32),
          outcome: "pass",
        });
  });
  vi.stubGlobal("fetch", fetchStatus);
  const response = await app.inject({
    method: "GET",
    url: createUrl,
    headers: { authorization: `Bearer ${createJwt()}` },
  });
  expect(response.statusCode).toBe(200);
  const votes = response.json();
  expect(votes.map(({ voteId }: { voteId: string }) => voteId)).toEqual(
    rows.map((row) => row.voteId),
  );
  expect(
    votes.filter(({ stage }: { stage: string }) => stage === "unavailable"),
  ).toEqual([expect.objectContaining({ voteId: failedId, fingerprint: "" })]);
  expect(votes[0]).toMatchObject({ stage: "tallied", outcome: "pass" });
  expect(votes[87]).not.toHaveProperty("outcome");
  expect(response.body).not.toContain("Internal status error");
  expect(fetchStatus).toHaveBeenCalledTimes(rows.length);
  expect(peak).toBe(8);

  const hidden = await app.inject({
    method: "GET",
    url: createUrl,
    headers: {
      authorization: `Bearer ${createJwt(undefined, ["1"], "voter@illinois.edu")}`,
    },
  });
  expect(hidden.statusCode).toBe(200);
  expect(hidden.json()).toEqual([]);
  expect(fetchStatus).toHaveBeenCalledTimes(rows.length);
});

test("stops starting status lookups after the list timeout", async () => {
  const first = records.get(voteId)!;
  const rows = Array.from({ length: 14 }, (_, index) => ({
    ...first,
    voteId: `8b9e20e0-ccce-5f74-8a32-${String(index).padStart(12, "0")}`,
  }));
  database.on(ScanCommand, { TableName: tableName }).resolves({
    Items: [...rows, { ...first, phase: "registration", deadline: null }].map(
      (row) => marshall(row),
    ),
  });
  const timeout = new AbortController();
  const timeoutSpy = vi
    .spyOn(AbortSignal, "timeout")
    .mockReturnValueOnce(timeout.signal);
  const fetchStatus = vi.fn(
    (_url: URL, init: RequestInit) =>
      new Promise<Response>((_, reject) => {
        const { signal } = init;
        signal?.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      }),
  );
  vi.stubGlobal("fetch", fetchStatus);
  try {
    const pending = app
      .inject({
        method: "GET",
        url: createUrl,
        headers: { authorization: `Bearer ${createJwt()}` },
      })
      .then((response) => response);
    await vi.waitFor(() => expect(fetchStatus).toHaveBeenCalledTimes(8));
    timeout.abort();
    const response = await pending;
    expect(response.statusCode).toBe(200);
    const votes = response.json();
    expect(votes).toHaveLength(rows.length + 1);
    expect(votes.slice(0, rows.length)).toEqual(
      rows.map(({ voteId }) =>
        expect.objectContaining({ voteId, stage: "unavailable" }),
      ),
    );
    expect(votes.at(-1)).toMatchObject({ voteId, stage: "registration" });
    expect(fetchStatus).toHaveBeenCalledTimes(8);
  } finally {
    timeout.abort();
    timeoutSpy.mockRestore();
  }
});

test("shows the test seat to managers and identifies its representative", async () => {
  addVotingLead();
  const getOptions = (jwt: string) =>
    app.inject({
      method: "GET",
      url: `${createUrl}/eligible-organizations`,
      headers: { authorization: `Bearer ${jwt}` },
    });

  const response = await getOptions(createJwt(undefined, ["0"], testerEmail));
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual([
    { orgId: "S01", canRepresent: false },
    { orgId: tester, canRepresent: true },
  ]);
  expect(
    (await getOptions(createJwt(undefined, ["1"], "voter@illinois.edu")))
      .statusCode,
  ).toBe(403);
});

test("requires a nonempty roster of distinct eligible organizations", async () => {
  addVotingLead();
  const title = "Approve workshop budget";
  const responses = await Promise.all([
    create({ title, organizations: undefined }),
    create({ title, organizations: [] }),
    create({ title, organizations: ["S01", "S01"] }),
    create({ title, organizations: ["S01", "S02"] }),
    create({ title, organizations: ["tester:someoneelse@illinois.edu"] }),
  ]);
  expect(responses.map((response) => response.statusCode)).toEqual([
    400, 400, 400, 409, 409,
  ]);
  expect(records.size).toBe(1);
});

test("only the configured tester can register for the test seat when selected", async () => {
  addVotingLead();
  const testVote = await create({
    title: "Test ballot",
    organizations: [tester],
  });
  const orgVote = await create({ title: "Approve workshop budget" });
  expect(testVote.statusCode).toBe(201);
  expect(orgVote.statusCode).toBe(201);
  const register = (
    id: string,
    username: string,
    orgId: string,
    authorityId?: string,
  ) =>
    app.inject({
      method: "PUT",
      url: `${createUrl}/${id}/registration`,
      headers: {
        authorization: `Bearer ${createJwt(undefined, ["1"], username)}`,
      },
      payload: { orgId, commitment: maxCanonicalCommitment, authorityId },
    });

  const testId = testVote.json().voteId;
  expect(
    (await register(testId, "voter@illinois.edu", tester)).statusCode,
  ).toBe(403);
  expect((await register(testId, "voter@illinois.edu", "S01")).statusCode).toBe(
    404,
  );
  expect(
    (await register(orgVote.json().voteId, testerEmail, tester)).statusCode,
  ).toBe(404);
  expect((await register(testId, testerEmail, tester)).statusCode).toBe(409);
  expect(
    (await register(testId, testerEmail, tester, orgVote.json().authorityId))
      .statusCode,
  ).toBe(409);
  const response = await register(
    testId,
    testerEmail,
    tester,
    testVote.json().authorityId,
  );
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({
    organizations: [tester],
    registeredOrgs: [tester],
  });
});

test("stores only canonical voting credentials and keeps registration retries idempotent", async () => {
  addVotingLead();
  const created = await create({ title: "Approve workshop budget" });
  expect(created.statusCode).toBe(201);
  const { voteId: id, authorityId } = created.json();
  database.resetHistory();

  const jwt = createJwt(undefined, ["1"], "voter@illinois.edu");
  const register = (commitment: string) =>
    app.inject({
      method: "PUT",
      url: `${createUrl}/${id}/registration`,
      headers: { authorization: `Bearer ${jwt}` },
      payload: { orgId: "S01", authorityId, commitment },
    });

  expect((await register("invalid")).statusCode).toBe(400);
  expect((await register(nonCanonicalCommitment)).statusCode).toBe(400);
  expect(
    database.commandCalls(PutItemCommand, { TableName: tableName }),
  ).toHaveLength(0);

  expect((await register(maxCanonicalCommitment)).statusCode).toBe(200);
  expect((await register(maxCanonicalCommitment)).statusCode).toBe(200);
  expect(
    database.commandCalls(PutItemCommand, { TableName: tableName }),
  ).toHaveLength(1);
  expect(records.get(id)?.commitments).toEqual({ S01: maxCanonicalCommitment });
});

test("keeps a legacy invalid credential resettable before opening voting", async () => {
  const record = {
    ...records.get(voteId)!,
    phase: "registration" as const,
    deadline: null,
    commitments: { S01: maxCanonicalCommitment, S02: nonCanonicalCommitment },
  };
  records.set(voteId, record);
  const headers = { authorization: `Bearer ${createJwt()}` };
  const open = () =>
    app.inject({ method: "POST", url: `${createUrl}/${voteId}/open`, headers });

  queue.reset();
  queue.on(SendMessageCommand).resolves({});
  const previousQueue = process.env.FUNDING_VOTE_JOBS_QUEUE;
  vi.stubEnv("FUNDING_VOTE_JOBS_QUEUE", "https://queue.example.test/qa");
  vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
  try {
    const rejected = await open();
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json().message).toContain("S02");
    expect(records.get(voteId)).toEqual(record);
    expect(
      database.commandCalls(PutItemCommand, { TableName: tableName }),
    ).toHaveLength(0);
    expect(queue.commandCalls(SendMessageCommand)).toHaveLength(0);

    const reset = await app.inject({
      method: "DELETE",
      url: `${createUrl}/${voteId}/registration/S02`,
      headers,
    });
    expect(reset.statusCode).toBe(200);
    expect((await open()).statusCode).toBe(202);
    expect(records.get(voteId)?.phase).toBe("preparing");
    const jobs = queue.commandCalls(SendMessageCommand);
    expect(jobs).toHaveLength(1);
    expect(JSON.parse(jobs[0].args[0].input.MessageBody!)).toMatchObject({
      action: "prepare",
      request: { commitments: [maxCanonicalCommitment] },
    });
  } finally {
    vi.stubEnv("FUNDING_VOTE_JOBS_QUEUE", previousQueue);
  }
});

test("creates independent votes with a title and optional description", async () => {
  addVotingLead();
  const responses = await Promise.all([
    create({ title: "  Approve workshop budget  " }),
    create({
      title: "Approve workshop budget",
      description: "  Allocate $150 for parts.  ",
    }),
  ]);
  expect(responses.map((response) => response.statusCode)).toEqual([201, 201]);
  const [first, second] = responses.map((response) => response.json());
  expect(first).toMatchObject({
    title: "Approve workshop budget",
    stage: "registration",
    organizations: ["S01"],
  });
  expect(first).not.toHaveProperty("description");
  expect(second).toHaveProperty("description", "Allocate $150 for parts.");
  expect(second.voteId).not.toBe(first.voteId);
  expect(second.proposalBinding).not.toBe(first.proposalBinding);
  expect(records.get(first.voteId)).not.toHaveProperty("requestId");
  expect(records.get(second.voteId)).not.toHaveProperty("requestId");
});

test("creates only one vote when submission is retried with the same ID", async () => {
  addVotingLead();
  addVotingLead("S02");
  const input = {
    voteId: "365ad385-6588-44f8-a9b2-45de4dffd582",
    organizations: ["S01", "S02", tester],
    title: "Approve workshop budget",
    description: "Allocate $150 for parts.",
  };
  const responses = await Promise.all([
    create(input),
    create({
      ...input,
      voteId: input.voteId.toUpperCase(),
      organizations: [tester, "S02", "S01"],
    }),
  ]);
  expect(responses.map((response) => response.statusCode).sort()).toEqual([
    200, 201,
  ]);
  expect(responses[0].json()).toEqual(responses[1].json());
  expect(responses[0].json().organizations).toEqual(["S01", "S02", tester]);
  expect((await create({ ...input, organizations: ["S02"] })).statusCode).toBe(
    409,
  );
  expect(records.size).toBe(2);
});

test("routes delayed jobs and retries to the original authority after reuse of a Core ID", async () => {
  addVotingLead();
  queue.reset();
  queue.on(SendMessageCommand).resolves({});
  const previousQueue = process.env.FUNDING_VOTE_JOBS_QUEUE;
  vi.stubEnv("FUNDING_VOTE_JOBS_QUEUE", "https://queue.example.test/qa");
  const id = "365ad385-6588-44f8-a9b2-45de4dffd582";
  const input = { voteId: id, title: "Approve workshop budget" };
  try {
    expect((await create(input)).statusCode).toBe(201);
    const old = records.get(id)!;
    records.delete(id);
    expect((await create(input)).statusCode).toBe(201);
    const current = records.get(id)!;
    expect(old.authorityId).toBeDefined();
    expect(current.authorityId).toBeDefined();
    expect(old.authorityId).not.toBe(current.authorityId);
    expect(
      await saveFundingVote(new DynamoDBClient({}), { ...old, revision: 1 }, 0),
    ).toBe(false);
    expect(records.get(id)).toEqual(current);
    await notifyFundingVote(old, "prepare");
    await notifyFundingVote(current, "prepare");
    await notifyFundingVote(old, "close");
    await notifyFundingVote(current, "close");
    const jobs = queue
      .commandCalls(SendMessageCommand)
      .map(({ args: [command] }) => JSON.parse(command.input.MessageBody!));
    expect(jobs).toMatchObject([
      { action: "prepare", id: old.authorityId },
      { action: "prepare", id: current.authorityId },
      { action: "close", id: old.authorityId },
      { action: "close", id: current.authorityId },
    ]);
    const fetchStatus = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetchStatus);
    await authorityStatus({ ...current, phase: "preparing" });
    expect(fetchStatus).toHaveBeenCalledWith(
      new URL(`https://votes.example.com/elections/${current.authorityId}`),
      expect.any(Object),
    );
  } finally {
    vi.stubEnv("FUNDING_VOTE_JOBS_QUEUE", previousQueue);
  }
});

test("rejects missing, blank or oversized titles and requires a manager", async () => {
  addVotingLead();
  const responses = await Promise.all([
    create({ requestId: "old-request" }),
    create({ title: "   " }),
    create({ title: "票".repeat(86) }),
    create({ title: "Workshop budget", description: "a".repeat(4097) }),
    create(
      { title: "Workshop budget" },
      createJwt(undefined, ["1"], "voter@example.test"),
    ),
  ]);
  expect(responses.map((response) => response.statusCode)).toEqual([
    400, 400, 400, 400, 403,
  ]);
  expect(records.size).toBe(1);
});

test("preserves the published binding for a legacy vote", async () => {
  const fetchStatus = vi.fn(async () =>
    Response.json({
      phase: "tallied",
      fingerprint: "12".repeat(32),
      outcome: "pass",
    }),
  );
  vi.stubGlobal("fetch", fetchStatus);
  const response = await app.inject({
    method: "GET",
    url: `${createUrl}/${voteId}`,
    headers: { authorization: `Bearer ${createJwt()}` },
  });
  expect(response.statusCode).toBe(200);
  expect(fetchStatus).toHaveBeenCalledWith(
    new URL(`https://votes.example.com/elections/${voteId}`),
    expect.objectContaining({ redirect: "error" }),
  );
  const vote = response.json();
  expect(vote).toMatchObject({
    title: "Test funding",
    stage: "tallied",
    proposalBinding:
      "31f13143af92509bc61eda93aba75cf171b92bf1c91a45e8af3954c62500111c",
  });
  expect(vote).not.toHaveProperty("closedAt");
  for (const field of [
    "requestId",
    "requestVersion",
    "amountCents",
    "requestingOrg",
  ]) {
    expect(vote).not.toHaveProperty(field);
  }
});

test("returns the recorded close time while results are being tallied", async () => {
  const closedAt = "2024-12-02T19:12:00.250Z";
  vi.stubGlobal("fetch", async () =>
    Response.json({
      phase: "closing",
      fingerprint: "12".repeat(32),
      outcome: null,
      closed_at: closedAt,
    }),
  );
  const response = await app.inject({
    method: "GET",
    url: `${createUrl}/${voteId}`,
    headers: { authorization: `Bearer ${createJwt()}` },
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({
    stage: "closed",
    deadline: "2024-12-02T20:00:00.000Z",
    closedAt,
  });
});

test("rejects an invalid stored vote ID before contacting the voting service", async () => {
  const fetchStatus = vi.fn();
  vi.stubGlobal("fetch", fetchStatus);
  await expect(
    authorityStatus({ ...records.get(voteId)!, voteId: "invalid-vote-id" }),
  ).rejects.toThrow();
  expect(fetchStatus).not.toHaveBeenCalled();
});

const restart = (jwt = createJwt()) =>
  app.inject({
    method: "POST",
    url: restartUrl,
    headers: { authorization: `Bearer ${jwt}` },
    payload: { deadline: null },
  });

test.each(["restart", "close"])(
  "rate limits vote %s before accessing the vote",
  async (action) => {
    vi.mocked(isAtLimit).mockResolvedValueOnce({
      limited: true,
      resetTime: Math.floor(Date.now() / 1000) + 30,
      used: 20,
    });
    const response = await app.inject({
      method: "POST",
      url: `${createUrl}/${voteId}/${action}`,
      headers: { authorization: `Bearer ${createJwt()}` },
      ...(action === "restart" && { payload: { deadline: null } }),
    });
    expect(response.statusCode).toBe(429);
    expect(
      database.commandCalls(GetItemCommand, { TableName: tableName }),
    ).toHaveLength(0);
  },
);

test("shares one Redis budget between simultaneous close and restart requests", async () => {
  records.delete(voteId);
  const { isAtLimit: redisRateLimit } = await vi.importActual<
    typeof import("../../src/api/functions/rateLimit.js")
  >("../../src/api/functions/rateLimit.js");
  const jwt = createJwt();
  vi.setSystemTime(new Date());
  try {
    await vi.mocked(isAtLimit).withImplementation(redisRateLimit, async () => {
      const responses = await Promise.all(
        Array.from({ length: 22 }, (_, index) =>
          index % 2 === 0
            ? restart(jwt)
            : app.inject({
                method: "POST",
                url: `${createUrl}/${voteId}/close`,
                headers: { authorization: `Bearer ${jwt}` },
              }),
        ),
      );
      expect(
        responses.filter(({ statusCode }) => statusCode === 404),
      ).toHaveLength(20);
      const limited = responses.filter(({ statusCode }) => statusCode === 429);
      expect(limited).toHaveLength(2);
      for (const response of limited) {
        expect(response.json()).toEqual({
          error: true,
          name: "RateLimitExceededError",
          id: 409,
          message: "Rate limit exceeded.",
        });
        expect(Number(response.headers["retry-after"])).toBeGreaterThan(0);
        expect(response.headers["x-ratelimit-remaining"]).toBe("0");
      }
      expect(
        database.commandCalls(GetItemCommand, { TableName: tableName }),
      ).toHaveLength(20);
    });
  } finally {
    vi.useRealTimers();
  }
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
  expect(records.get(first.voteId)).not.toHaveProperty("requestId");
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
