import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  hasPendingBallot,
  localBallots,
  preloadBallot,
  prepareCredential,
  recoverBallot,
  submitBallot,
  verifyFundingVote,
  verifyFundingVoteFiles,
} from "../../ui/pages/fundingVote/ballotClient.ts";

const testDirectory = await mkdtemp(
  path.join(os.tmpdir(), "funding-vote-browser-"),
);
const root = fileURLToPath(new URL("../", import.meta.url));
const wasmPath = process.env.VOTE_TEST_WASM;
const nativeBinary =
  process.env.FUNDING_VOTE_NATIVE_BINARY ??
  path.join(root, "build/voting-core");
const localAuthorityUrl = "http://127.0.0.1:8790/";
const liveAuthorityUrl = process.env.VOTE_TEST_AUTHORITY_URL;
const queueUrl = process.env.VOTE_TEST_QUEUE_URL;
const simulatedStorage = "https://voting-files.example.test";
const useSimulatedStorage = process.env.VOTE_TEST_MOCK_S3 === "true";
let lostAcknowledgement;
let submittedBallots = 0;
let provingKeyRequests = 0;
let corruptProvingKey = false;
let failEngineLoad = false;
let corruptEngine = false;

const wasm = wasmPath ? await readFile(wasmPath) : null;
const wasmDigest = wasm && createHash("sha256").update(wasm).digest();
const wasmAsset = wasmDigest && {
  url: `/funding-vote/voting_engine-${wasmDigest.toString("hex")}.wasm`,
  integrity: `sha256-${wasmDigest.toString("base64")}`,
};
globalThis.__FUNDING_VOTE_WASM_ASSET__ = wasmAsset;

function run(command, args, input, env = process.env) {
  const result = spawnSync(command, args, {
    cwd: root,
    env,
    input: JSON.stringify(input),
    encoding: "utf8",
    maxBuffer: 12_000_000,
  });
  if (result.status !== 0) {
    throw new Error(
      result.stderr || result.error?.message || command + " failed",
    );
  }
  return result.stdout;
}

function dispatch(request) {
  return JSON.parse(
    run(
      process.env.VOTE_TEST_PYTHON ?? "python3",
      ["tests/browser_driver.py"],
      request,
      {
        ...process.env,
        CARGO_NET_OFFLINE: "true",
        FUNDING_VOTE_NATIVE_BINARY: nativeBinary,
        VOTE_LOCAL_DATA: testDirectory,
      },
    ),
  );
}

function lifecycle(command) {
  if (!liveAuthorityUrl) {
    dispatch({ command });
    return;
  }
  assert.ok(
    queueUrl,
    "VOTE_TEST_QUEUE_URL is required for a deployed authority",
  );
  run(
    "aws",
    [
      "sqs",
      "send-message",
      "--queue-url",
      queueUrl,
      "--message-body",
      JSON.stringify(command),
    ],
    null,
  );
}

const hostFetch = globalThis.fetch;
globalThis.fetch = async (address, options = {}) => {
  if (address === wasmAsset?.url) {
    assert.equal(options.mode, "same-origin");
    assert.equal(options.integrity, wasmAsset.integrity);
    if (failEngineLoad) {
      failEngineLoad = false;
      return new Response(null, { status: 503 });
    }
    const bytes = corruptEngine ? Buffer.from("invalid Wasm bytes") : wasm;
    // Exercise fetch's actual integrity check with no server or network access.
    return hostFetch(
      `data:application/wasm;base64,${bytes.toString("base64")}`,
      {
        integrity: options.integrity,
      },
    );
  }
  const url = new URL(address);
  if (
    url.origin !== simulatedStorage &&
    /^\/elections\/[^/]+\/files\/authorization\.pk$/.test(url.pathname)
  ) {
    provingKeyRequests++;
  }
  if (options.method === "POST") {
    submittedBallots++;
    assert.equal(options.credentials, "omit");
    assert.equal(options.referrerPolicy, "no-referrer");
    assert.equal(new Headers(options.headers).has("Authorization"), false);
  }
  if (liveAuthorityUrl) {
    return hostFetch(address, options);
  }
  if (useSimulatedStorage && url.origin === simulatedStorage) {
    assert.equal(options.credentials, "omit");
    assert.equal(options.referrerPolicy, "no-referrer");
    assert.equal(options.redirect, "error");
  } else {
    assert.equal(url.origin, new URL(localAuthorityUrl).origin);
    if (useSimulatedStorage && url.pathname.includes("/files/")) {
      assert.equal(url.searchParams.get("direct"), "1");
      return new Response(
        JSON.stringify({ url: `${simulatedStorage}${url.pathname}` }),
        {
          headers: {
            "Content-Type": "application/vnd.acm.funding-vote-link+json",
          },
        },
      );
    }
  }
  const [status, headers, body] = dispatch({
    method: options.method ?? "GET",
    path: url.pathname + url.search,
    body: options.body,
  });
  const bytes = Buffer.from(body, "base64");
  if (corruptProvingKey && url.pathname.endsWith("/authorization.pk")) {
    bytes[0] ^= 1;
  }
  const response = new Response(bytes, {
    status,
    headers,
  });
  if (options.method === "POST" && status === 200 && !lostAcknowledgement) {
    lostAcknowledgement = await response.json();
    throw new Error("Receipt response was lost");
  }
  return response;
};

const stored = new Map();
const browserKeys = new Map();
const keyDatabase = {
  close() {},
  transaction() {
    const transaction = {
      objectStore: () => ({
        get(key) {
          const request = {};
          queueMicrotask(() => {
            request.result = browserKeys.get(key);
            request.onsuccess();
          });
          return request;
        },
        add(value, key) {
          assert.equal(browserKeys.has(key), false);
          browserKeys.set(key, structuredClone(value));
          queueMicrotask(() => transaction.oncomplete());
        },
      }),
    };
    return transaction;
  },
};
Object.defineProperty(globalThis, "indexedDB", {
  value: {
    open() {
      const request = { result: keyDatabase };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  },
});
Object.defineProperty(globalThis, "localStorage", {
  value: {
    getItem: (key) => stored.get(key) ?? null,
    setItem: (key, value) => stored.set(key, value),
  },
});
Object.defineProperty(globalThis, "navigator", {
  value: { locks: { request: async (_key, work) => work() } },
});

globalThis.Worker = class {
  constructor(url) {
    if (wasmPath) {
      globalThis.self = { postMessage: (data) => this.onmessage({ data }) };
      this.ready = import(url.href);
    }
  }

  async postMessage(data) {
    try {
      if (this.ready) {
        await this.ready;
        await self.onmessage({ data });
      } else {
        let input = data.input;
        if (data.provingKey) {
          input = {
            ...input,
            proving_key: Buffer.from(data.provingKey).toString("hex"),
          };
          if (input.op === "authorize") {
            // The native test shim uses a fresh process for each operation.
            delete input.key_sha256;
          }
        }
        const outcome = JSON.parse(run(nativeBinary, [], input));
        this.onmessage({ data: { id: data.id, value: outcome } });
      }
    } catch (error) {
      this.onmessage({ data: { id: data.id, error: error.message } });
    }
  }
};

async function status(id, phase) {
  const url = new URL(`elections/${id}`, liveAuthorityUrl ?? localAuthorityUrl);
  for (let attempt = 0; attempt < 90; attempt++) {
    const response = await fetch(url);
    if (response.ok) {
      const state = await response.json();
      if (state.phase === phase) {
        return state;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`The election never reached ${phase}.`);
}

try {
  const voteId = randomUUID();
  const authorityId = randomUUID();
  const org = "tester:browser-test@illinois.edu";
  const legacyVoteId = randomUUID();
  const legacyOrg = "S01";
  const legacyKey = `acm-funding-vote-v5:${legacyVoteId}:credential:${legacyOrg}`;
  const legacyCommitment = "f0".repeat(32);
  stored.set(
    legacyKey,
    JSON.stringify({
      secret: "01".repeat(32),
      organization: legacyOrg,
      commitment: legacyCommitment,
    }),
  );
  assert.equal(
    await prepareCredential(legacyVoteId, legacyOrg),
    legacyCommitment,
  );
  assert.deepEqual(
    new Set(Object.keys(JSON.parse(stored.get(legacyKey)))),
    new Set(["ciphertext", "iv"]),
  );
  if (wasmPath) {
    failEngineLoad = true;
    await assert.rejects(
      prepareCredential(authorityId, org),
      /engine could not be loaded/,
    );
    corruptEngine = true;
    await assert.rejects(
      prepareCredential(authorityId, org),
      /engine could not be loaded/,
    );
    corruptEngine = false;
  }
  const commitment = await prepareCredential(authorityId, org);
  assert.equal(await prepareCredential(authorityId, org), commitment);
  const savedWallet = JSON.parse(
    stored.get(`acm-funding-vote-v5:${authorityId}:credential:${org}`),
  );
  assert.deepEqual(
    new Set(Object.keys(savedWallet)),
    new Set(["ciphertext", "iv"]),
  );
  assert.equal([...browserKeys.values()][0].extractable, false);
  const binding = "f1".repeat(32);
  const request = {
    title: "Browser interoperability test",
    roster_size: 3,
    commitments: [commitment],
    deadline: null,
    rule: {
      numerator: 1,
      denominator: 2,
      inclusive: false,
      zero_pass: false,
    },
    binding,
  };
  lifecycle({ action: "prepare", id: authorityId, request });

  const open = await status(authorityId, "open");
  if (!liveAuthorityUrl) {
    const oldCommitment = await prepareCredential(voteId, org);
    assert.notEqual(oldCommitment, commitment);
    lifecycle({
      action: "prepare",
      id: voteId,
      request: { ...request, commitments: [oldCommitment] },
    });
    lifecycle({ action: "close", id: voteId });
    await status(voteId, "tallied");
    assert.equal(
      (await status(authorityId, "open")).fingerprint,
      open.fingerprint,
    );
  }
  const vote = {
    voteId,
    authorityId,
    fingerprint: open.fingerprint,
    authorityUrl: liveAuthorityUrl ?? localAuthorityUrl,
    proposalBinding: binding,
  };
  await assert.rejects(recoverBallot(vote, org), /no saved ballot/);
  await preloadBallot(vote, "S01");
  assert.equal(provingKeyRequests, 0);
  if (!liveAuthorityUrl) {
    corruptProvingKey = true;
    await assert.rejects(preloadBallot(vote, org), /wrong proving key/);
    corruptProvingKey = false;
  }
  const previousRequests = provingKeyRequests;
  await Promise.all([preloadBallot(vote, org), preloadBallot(vote, org)]);
  assert.equal(provingKeyRequests, previousRequests + 1);
  assert.equal(submittedBallots, 0);

  let expectedAcknowledgement;
  if (liveAuthorityUrl) {
    const ballot = await submitBallot(vote, org, "yes");
    expectedAcknowledgement = ballot.acknowledgement;
  } else {
    await assert.rejects(submitBallot(vote, org, "yes"), /response was lost/);
    assert.equal(localBallots(authorityId, [org]).length, 0);
    assert.equal(hasPendingBallot(vote, org), true);
    assert.equal(
      hasPendingBallot({ ...vote, authorityId: undefined }, org),
      false,
    );
    expectedAcknowledgement = lostAcknowledgement;
  }
  assert.equal(provingKeyRequests, previousRequests + 1);
  assert.equal(submittedBallots, 1);
  await assert.rejects(
    preloadBallot({ ...vote, proposalBinding: "b2".repeat(32) }, org),
    /does not match its saved fingerprint or configuration/,
  );
  const savedBallot = JSON.parse(
    stored.get(`acm-funding-vote-v5:${authorityId}:packet:${org}`),
  );
  assert.deepEqual(
    new Set(Object.keys(savedBallot.choice)),
    new Set(["ciphertext", "iv"]),
  );
  await assert.rejects(submitBallot(vote, org, "no"), /exact ballot/);

  lifecycle({ action: "close", id: authorityId });
  const tallied = await status(authorityId, "tallied");
  assert.equal(tallied.outcome, "pass");
  const ballot = await recoverBallot(vote, org);
  assert.deepEqual(ballot.acknowledgement, expectedAcknowledgement);
  assert.equal(localBallots(authorityId, [org])[0].receipt, ballot.receipt);
  const receipt = JSON.stringify(ballot.acknowledgement);
  const report = await verifyFundingVote(vote, vote.fingerprint, receipt);
  assert.equal(report.status, "SUCCESS");
  assert.equal(report.outcome, "pass");
  assert.equal(report.checkedBallot, true);
  assert.equal(
    (await verifyFundingVote(vote, "00".repeat(32), receipt)).status,
    "WRONG_FINGERPRINT",
  );

  if (!liveAuthorityUrl) {
    const files = [
      "election.json",
      "board.json",
      "capsule.bin",
      "result.json",
    ].map((name) => {
      const [status, , body] = dispatch({
        method: "GET",
        path: `/elections/${authorityId}/files/${name}`,
      });
      assert.equal(status, 200);
      const filename = name === "board.json" ? "board (1).json" : name;
      return new File([Buffer.from(body, "base64")], filename);
    });
    const fetchRecord = globalThis.fetch;
    globalThis.fetch = () =>
      assert.fail("Local file verification requested a URL.");
    try {
      const local = await verifyFundingVoteFiles(vote, vote.fingerprint, files);
      assert.equal(local.status, "SUCCESS");
      assert.equal(local.checkedBallot, false);
      assert.deepEqual(local.resultComparison, {
        published: "pass",
        recomputed: "pass",
      });
      await assert.rejects(
        verifyFundingVoteFiles(vote, vote.fingerprint, files.slice(1)),
        /Select one copy each/,
      );
      assert.equal(
        (await verifyFundingVoteFiles(vote, "00".repeat(32), files)).status,
        "WRONG_FINGERPRINT",
      );
      const invalidBoard = await verifyFundingVoteFiles(
        vote,
        vote.fingerprint,
        [files[0], new File(["{}"], "board.json"), ...files.slice(2)],
      );
      assert.equal(invalidBoard.status, "INVALID_ELECTION_RECORD");
      assert.equal(invalidBoard.resultComparison, undefined);
      const publishedResult = JSON.parse(await files[3].text());
      publishedResult.passed = false;
      const mismatch = await verifyFundingVoteFiles(vote, vote.fingerprint, [
        ...files.slice(0, 3),
        new File([JSON.stringify(publishedResult)], "result.json"),
      ]);
      assert.equal(mismatch.status, "INVALID_ELECTION_RECORD");
      assert.deepEqual(mismatch.resultComparison, {
        published: "fail",
        recomputed: "pass",
      });
      console.log("Verified downloaded voting files without network access.");
    } finally {
      globalThis.fetch = fetchRecord;
    }
  }

  console.log(
    `Verified browser ballot and independent result using ${wasmPath ? "the Wasm engine" : "the native engine"} and ${liveAuthorityUrl ? "AWS QA" : "the local authority"}.`,
  );
} finally {
  await rm(testDirectory, { recursive: true, force: true });
}
