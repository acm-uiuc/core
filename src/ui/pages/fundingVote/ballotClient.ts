import type { FundingVoteOrganizationId } from "@common/types/fundingVote";
import type {
  AuditReport,
  AuditStatus,
  BallotAcknowledgement,
  BallotChoice,
  FundingVote,
  MyBallot,
  VoteOutcome,
} from "./types";

type ProofInput = Record<string, unknown>;
type Ballot = {
  nullifier: string;
  c1: string;
  c2: string;
  authorization_proof: string;
};
type Opening = { ballot: Ballot; code: number; randomness: string };
type Row = Ballot & {
  slot: number;
  input_labels: string[];
  encoding_proof: string;
};
type Manifest = {
  protocol: string;
  scheme: string;
  spec: { credentials: string[] };
  slots: unknown[];
  authority: { signing_key: string; intake_key: string };
  capsule_sha256: string;
  capsule_bytes: number;
  pad_sha256: string;
  proposal_sha256?: string;
  proving_key_sha256: { authorization: string };
  authorization_vk: string;
  encoding_vk: string;
  default_authorization_commitment: string;
};
type Board = {
  fingerprint: string;
  phase: "open" | "closed";
  rows: Row[];
  snapshot: string;
  pad: string;
  signature: string;
};
type Pending = {
  choice: EncryptedValue | BallotChoice;
  packet: { receipt: string; fingerprint: string };
};
type Credential = { secret: string; organization: string; commitment: string };
type EncryptedValue = { iv: string; ciphertext: string };

const values = { yes: 1, no: 2, abstain: 3 };
const maxProvingKeyBytes = 8_000_000;
const maxElectionBytes = 1_000_000;
const awardMethod = "verified-uniform-release-v5";
const downloadLinkType = "application/vnd.acm.funding-vote-link+json";
const suite = "acm-sealed-rsa3072-oaep-sha256-aes256gcm-v1";
const signatureDomain = "ACM-VOTING-V4-SIGN\0";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const protocolFiles = [
  "election.json",
  "capsule.bin",
  "board.json",
  "result.json",
] as const;
type ReadPublicFile = (
  name: (typeof protocolFiles)[number],
) => Promise<ArrayBuffer>;
const isHex = (value: unknown, bytes: number): value is string =>
  typeof value === "string" &&
  value.length === bytes * 2 &&
  /^[0-9a-f]+$/.test(value);

const bytes = (value: string) => {
  if (!isHex(value, value.length / 2) || value.length % 2) {
    throw new Error("Invalid hexadecimal voting data.");
  }
  return Uint8Array.from(value.match(/../g) ?? [], (pair) =>
    Number.parseInt(pair, 16),
  );
};
const hex = (value: ArrayBuffer | Uint8Array) =>
  Array.from(
    value instanceof ArrayBuffer ? new Uint8Array(value) : value,
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");

// Match the protocol's ordinal ordering, regardless of the browser's locale.
function compareKeys(first: string, second: string) {
  return first < second ? -1 : Number(first > second);
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort(compareKeys)
      .map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
const digest = async (data: Uint8Array<ArrayBuffer>) =>
  hex(await crypto.subtle.digest("SHA-256", data));
const jsonHash = (value: unknown) => digest(encoder.encode(canonical(value)));

let worker: Worker | undefined;
let nextRequest = 0;
const tasks = new Map<
  number,
  { resolve: (out: unknown) => void; reject: (err: Error) => void }
>();

function execute<T>(input: ProofInput, provingKey?: ArrayBuffer): Promise<T> {
  if (!worker) {
    worker = new Worker(new URL("./crypto.worker.ts", import.meta.url), {
      type: "module",
    });
    worker.onmessage = ({
      data,
    }: MessageEvent<{ id: number; value?: unknown; error?: string }>) => {
      const task = tasks.get(data.id);
      tasks.delete(data.id);
      if (data.error) {
        task?.reject(new Error(data.error));
      } else {
        task?.resolve(data.value);
      }
    };
    worker.onerror = () => {
      for (const task of tasks.values()) {
        task.reject(new Error("The voting proof engine stopped."));
      }
      tasks.clear();
      worker?.terminate();
      worker = undefined;
    };
  }
  const id = ++nextRequest;
  return new Promise((resolve, reject) => {
    tasks.set(id, { resolve: (value) => resolve(value as T), reject });
    worker?.postMessage({ id, input, provingKey });
  });
}

const storage = (
  authorityId: string,
  kind: string,
  org: FundingVoteOrganizationId,
) => `acm-funding-vote-v5:${authorityId}:${kind}:${org}`;
export const ballotAuthorityId = (vote: FundingVote) =>
  vote.authorityId ?? vote.voteId;
const read = <T>(key: string): T | undefined => {
  const value = localStorage.getItem(key);
  return value === null ? undefined : (JSON.parse(value) as T);
};
const write = (key: string, value: unknown) =>
  localStorage.setItem(key, JSON.stringify(value));

const ballotKeyStore = "keys";
const ballotKeyId = "local-ballot-key";

async function openBallotKeyStore() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("acm-funding-vote", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(ballotKeyStore);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function getBallotKey() {
  return navigator.locks.request(ballotKeyId, async () => {
    const db = await openBallotKeyStore();
    try {
      const storedKey = await new Promise<CryptoKey | undefined>(
        (resolve, reject) => {
          const request = db
            .transaction(ballotKeyStore)
            .objectStore(ballotKeyStore)
            .get(ballotKeyId);
          request.onsuccess = () =>
            resolve(request.result as CryptoKey | undefined);
          request.onerror = () => reject(request.error);
        },
      );
      if (storedKey) {
        return storedKey;
      }
      const newKey = await crypto.subtle.generateKey(
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
      await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction(ballotKeyStore, "readwrite");
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error);
        transaction.objectStore(ballotKeyStore).add(newKey, ballotKeyId);
      });
      return newKey;
    } finally {
      db.close();
    }
  });
}

async function encryptLocalValue(
  key: string,
  value: unknown,
): Promise<EncryptedValue> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(key) },
    await getBallotKey(),
    encoder.encode(JSON.stringify(value)),
  );
  return { iv: hex(iv), ciphertext: hex(ciphertext) };
}

async function decryptLocalValue<T>(
  key: string,
  value: EncryptedValue,
): Promise<T> {
  const plaintext = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: bytes(value.iv),
      additionalData: encoder.encode(key),
    },
    await getBallotKey(),
    bytes(value.ciphertext),
  );
  return JSON.parse(decoder.decode(plaintext)) as T;
}

async function readCredential(key: string) {
  const stored = read<Credential | EncryptedValue>(key);
  if (!stored) {
    return undefined;
  }
  if ("ciphertext" in stored) {
    return decryptLocalValue<Credential>(key, stored);
  }
  // Upgrade an existing registration without changing its public commitment.
  write(key, await encryptLocalValue(key, stored));
  return stored;
}

async function readPendingBallot(key: string) {
  const pending = read<Pending>(key);
  if (pending && typeof pending.choice === "string") {
    pending.choice = await encryptLocalValue(key, pending.choice);
    write(key, pending);
  }
  return pending;
}

export async function prepareCredential(
  authorityId: string,
  org: FundingVoteOrganizationId,
) {
  const key = storage(authorityId, "credential", org);
  return navigator.locks.request(key, async () => {
    const previous = await readCredential(key);
    if (previous) {
      return previous.commitment;
    }
    const { wallet, credential } = await execute<{
      wallet: { secret: string };
      credential: string;
    }>({ op: "credential" });
    const encrypted = await encryptLocalValue(key, {
      secret: wallet.secret,
      organization: org,
      commitment: credential,
    });
    write(key, encrypted);
    return credential;
  });
}

export const localBallots = (
  authorityId: string,
  organizations: FundingVoteOrganizationId[],
) =>
  organizations.flatMap((org) => {
    const ballot = read<MyBallot>(storage(authorityId, "receipt", org));
    return ballot ? [ballot] : [];
  });

export function hasPendingBallot(
  vote: FundingVote,
  org: FundingVoteOrganizationId,
) {
  try {
    const pending = read<Pending>(
      storage(ballotAuthorityId(vote), "packet", org),
    );
    return pending?.packet?.fingerprint === vote.fingerprint;
  } catch {
    return false;
  }
}

function endpoint(vote: FundingVote, path: string) {
  const authorityId = ballotAuthorityId(vote);
  if (!vote.authorityUrl || !/^[0-9a-f-]{36}$/.test(authorityId)) {
    throw new Error("Voting service is unavailable.");
  }
  const origin = new URL(vote.authorityUrl);
  if (
    origin.protocol !== "https:" &&
    !["localhost", "127.0.0.1"].includes(origin.hostname)
  ) {
    throw new Error("Invalid voting service address.");
  }
  return new URL(
    `elections/${authorityId}/${path}`,
    vote.authorityUrl.replace(/\/?$/, "/"),
  );
}

async function anonymousRequest(
  vote: FundingVote,
  path: string,
  body?: unknown,
) {
  const response = await fetch(endpoint(vote, path), {
    method: body === undefined ? "GET" : "POST",
    headers:
      body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "omit",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(
      response.status === 409
        ? "This ballot could not be accepted or voting has closed."
        : "The voting service could not complete the request.",
    );
  }
  return response;
}

async function readFile(response: Response, maxBytes?: number) {
  if (maxBytes === undefined || !response.body) {
    return response.arrayBuffer();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      size += value.length;
      if (size > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new Error("The voting file is too large.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.length;
  }
  return data.buffer;
}

async function file(vote: FundingVote, name: string, maxBytes?: number) {
  const response = await anonymousRequest(vote, `files/${name}?direct=1`);
  if (response.headers.get("Content-Type") !== downloadLinkType) {
    return readFile(response, maxBytes);
  }

  // A separate request preserves the portal origin for S3's CORS check.
  const { url } = (await response.json()) as { url: string };
  const download = new URL(url);
  if (
    download.protocol !== "https:" ||
    download.username ||
    download.password
  ) {
    throw new Error("Invalid voting file address.");
  }
  const fileResponse = await fetch(download, {
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!fileResponse.ok) {
    throw new Error("Could not download the voting file.");
  }
  return readFile(fileResponse, maxBytes);
}
const parseFile = <T>(value: ArrayBuffer): T =>
  JSON.parse(decoder.decode(value)) as T;

async function verifySignature(
  keyHex: string,
  signature: string,
  body: unknown,
) {
  if (!isHex(keyHex, 32) || !isHex(signature, 64)) {
    return false;
  }
  const key = await crypto.subtle.importKey(
    "raw",
    bytes(keyHex),
    "Ed25519",
    false,
    ["verify"],
  );
  return crypto.subtle.verify(
    "Ed25519",
    key,
    bytes(signature),
    encoder.encode(signatureDomain + canonical(body)),
  );
}

const receipt = (fingerprint: string, ballot: Ballot) =>
  jsonHash([
    "ACM-V4-RECEIPT",
    fingerprint,
    ballot.nullifier,
    ballot.c1,
    ballot.c2,
  ]);

const engineContext = (manifest: Manifest) => ({
  spec: manifest.spec,
  authorization_vk: manifest.authorization_vk,
  encoding_vk: manifest.encoding_vk,
  default_authorization_commitment: manifest.default_authorization_commitment,
});

async function manifestAt(
  vote: FundingVote,
  fingerprint: string,
  readPublicFile: ReadPublicFile = (name) => file(vote, name),
) {
  if (!isHex(fingerprint, 32)) {
    throw new Error("A saved election fingerprint is required.");
  }
  const manifest = parseFile<Manifest>(await readPublicFile("election.json"));
  if (
    (await jsonHash(manifest)) !== fingerprint ||
    manifest.protocol !== "acm-voting-private-participation-v5" ||
    manifest.scheme !== "bhr12-four-row-hmac-sha256-255-v1" ||
    (vote.proposalBinding !== undefined &&
      manifest.proposal_sha256 !== vote.proposalBinding) ||
    !Number.isInteger(manifest.capsule_bytes) ||
    manifest.capsule_bytes < 1 ||
    manifest.capsule_bytes > 3_000_000 ||
    !Array.isArray(manifest.slots) ||
    manifest.slots.length < 1 ||
    manifest.slots.length > 64 ||
    manifest.slots.length !== manifest.spec.credentials.length
  ) {
    throw new Error(
      "The election does not match its saved fingerprint or configuration.",
    );
  }
  return manifest;
}

type PreparedAuthorization = { manifest: Manifest; provingKey: ArrayBuffer };
let preparedAuthorization:
  | { id: string; result: Promise<PreparedAuthorization> }
  | undefined;

function prepareAuthorization(vote: FundingVote) {
  const id = JSON.stringify([
    vote.authorityUrl,
    ballotAuthorityId(vote),
    vote.fingerprint,
    vote.proposalBinding,
  ]);
  if (preparedAuthorization?.id === id) {
    return preparedAuthorization.result;
  }
  const result: Promise<PreparedAuthorization> = (async () => {
    const manifest = await manifestAt(vote, vote.fingerprint, (name) =>
      file(vote, name, maxElectionBytes),
    );
    const hash = manifest.proving_key_sha256?.authorization;
    if (!isHex(hash, 32)) {
      throw new Error("The election does not have a valid proving-key digest.");
    }
    const provingKey = await file(vote, "authorization.pk", maxProvingKeyBytes);
    await execute(
      { op: "prepare_authorization_key", key_sha256: hash },
      provingKey,
    );
    return { manifest, provingKey };
  })().catch((error) => {
    if (preparedAuthorization?.result === result) {
      preparedAuthorization = undefined;
    }
    throw error;
  });
  preparedAuthorization = { id, result };
  return result;
}

export async function preloadBallot(
  vote: FundingVote,
  org: FundingVoteOrganizationId,
) {
  if (
    localStorage.getItem(
      storage(ballotAuthorityId(vote), "credential", org),
    ) !== null
  ) {
    await prepareAuthorization(vote);
  }
}

async function seal(manifest: Manifest, fingerprint: string, opening: Opening) {
  const id = await receipt(fingerprint, opening.ballot);
  const rsa = await crypto.subtle.importKey(
    "spki",
    bytes(manifest.authority.intake_key),
    {
      name: "RSA-OAEP",
      hash: "SHA-256",
    },
    false,
    ["encrypt"],
  );
  const aes = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt"],
  );
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const header = {
    fingerprint,
    suite,
    nonce: hex(nonce),
    receipt: id,
    wrapped_key: hex(
      await crypto.subtle.encrypt(
        {
          name: "RSA-OAEP",
          label: encoder.encode(canonical([suite, fingerprint, id])),
        },
        rsa,
        await crypto.subtle.exportKey("raw", aes),
      ),
    ),
  };
  const ciphertext = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: nonce,
      additionalData: encoder.encode(canonical(header)),
      tagLength: 128,
    },
    aes,
    encoder.encode(canonical({ fingerprint, ballot: opening })),
  );
  return { ...header, ciphertext: hex(ciphertext) };
}

export async function submitBallot(
  vote: FundingVote,
  org: FundingVoteOrganizationId,
  choice: BallotChoice,
) {
  const authorityId = ballotAuthorityId(vote);
  const key = storage(authorityId, "packet", org);
  return navigator.locks.request(key, async () => {
    const rootFingerprint = vote.fingerprint;
    const existing = await readPendingBallot(key);
    if (existing) {
      if (
        existing.packet.fingerprint !== rootFingerprint ||
        typeof existing.choice === "string" ||
        (await decryptLocalValue<BallotChoice>(key, existing.choice)) !== choice
      ) {
        throw new Error(
          "Retry the exact ballot already prepared on this device.",
        );
      }
      return submitPendingBallot(
        vote,
        org,
        existing,
        await manifestAt(vote, rootFingerprint),
      );
    }

    const wallet = await readCredential(
      storage(authorityId, "credential", org),
    );
    const authorization = wallet && (await prepareAuthorization(vote));
    if (
      !wallet ||
      !authorization ||
      !authorization.manifest.spec.credentials.includes(wallet.commitment)
    ) {
      throw new Error(
        "This device does not hold the registered voting credential.",
      );
    }
    const { manifest, provingKey } = authorization;
    const opening = await execute<Opening>(
      {
        op: "authorize",
        ...engineContext(manifest),
        wallet: { organization: wallet.organization, secret: wallet.secret },
        code: values[choice],
        key_sha256: manifest.proving_key_sha256.authorization,
      },
      provingKey,
    );
    const pending = {
      choice: await encryptLocalValue(key, choice),
      packet: await seal(manifest, rootFingerprint, opening),
    };
    write(key, pending);
    return submitPendingBallot(vote, org, pending, manifest);
  });
}

export async function recoverBallot(
  vote: FundingVote,
  org: FundingVoteOrganizationId,
) {
  const key = storage(ballotAuthorityId(vote), "packet", org);
  return navigator.locks.request(key, async () => {
    const pending = await readPendingBallot(key);
    if (!pending || pending.packet.fingerprint !== vote.fingerprint) {
      throw new Error("This device has no saved ballot for this vote.");
    }
    const manifest = await manifestAt(vote, vote.fingerprint);
    return submitPendingBallot(vote, org, pending, manifest);
  });
}

async function submitPendingBallot(
  vote: FundingVote,
  org: FundingVoteOrganizationId,
  pending: Pending,
  manifest: Manifest,
) {
  const acknowledged = await anonymousRequest(vote, "ballots", pending.packet);
  const ack = (await acknowledged.json()) as BallotAcknowledgement;
  if (
    ack.body.fingerprint !== vote.fingerprint ||
    ack.body.receipt !== pending.packet.receipt ||
    !(await verifySignature(
      manifest.authority.signing_key,
      ack.signature,
      ack.body,
    ))
  ) {
    throw new Error("The acceptance acknowledgement is invalid.");
  }
  const ballot: MyBallot = {
    orgId: org,
    receipt: ack.body.receipt,
    acknowledgement: ack,
    submittedAt: new Date().toISOString(),
  };
  write(storage(ballotAuthorityId(vote), "receipt", org), ballot);
  return ballot;
}

export async function verifyFundingVote(
  vote: FundingVote,
  fingerprint: string,
  acknowledgement?: string,
) {
  return verifyPublicRecord(
    vote,
    fingerprint,
    (name) => file(vote, name),
    acknowledgement,
  );
}

export async function verifyFundingVoteFiles(
  vote: FundingVote,
  fingerprint: string,
  files: File[],
): Promise<AuditReport> {
  const selected = new Map(
    files.map((file) => [
      // Browsers may append a number when downloading the same filename again.
      file.name.replace(/ \(\d+\)(?=\.(?:json|bin)$)/, ""),
      file,
    ]),
  );
  if (
    files.length !== protocolFiles.length ||
    protocolFiles.some((name) => !selected.has(name))
  ) {
    throw new Error(
      "Select one copy each of election.json, board.json, capsule.bin, and result.json.",
    );
  }
  // The largest valid record encodes a capsule pad of at most 3 MB as hex.
  if (files.some((file) => file.size > 8_000_000)) {
    throw new Error("A public record file is too large.");
  }
  return verifyPublicRecord(vote, fingerprint, (name) =>
    selected.get(name)!.arrayBuffer(),
  );
}

async function verifyPublicRecord(
  vote: FundingVote,
  fingerprint: string,
  readPublicFile: ReadPublicFile,
  acknowledgement?: string,
): Promise<AuditReport> {
  const steps: AuditReport["steps"] = [];
  let resultComparison: AuditReport["resultComparison"];
  const report = (status: AuditStatus, outcome?: VoteOutcome): AuditReport => ({
    status,
    steps,
    outcome,
    resultComparison,
    checkedBallot: Boolean(acknowledgement),
  });
  if (vote.fingerprint !== fingerprint) {
    return report("WRONG_FINGERPRINT");
  }
  try {
    const manifest = await manifestAt(vote, fingerprint, readPublicFile);
    steps.push({ label: "Election fingerprint and proposal", status: "valid" });
    const [boardFile, capsuleFile, resultFile] = await Promise.all([
      readPublicFile("board.json"),
      readPublicFile("capsule.bin"),
      readPublicFile("result.json"),
    ]);
    const board = parseFile<Board>(boardFile);
    const { signature, ...body } = board;
    const { snapshot, ...snapshotBody } = body;
    if (
      board.fingerprint !== fingerprint ||
      board.phase !== "closed" ||
      !Array.isArray(board.rows) ||
      board.rows.length !== manifest.slots.length ||
      board.rows.some(
        (row, index) => row.slot !== index || !isHex(row.nullifier, 32),
      ) ||
      new Set(board.rows.map((row) => row.nullifier)).size !==
        board.rows.length ||
      !(await verifySignature(
        manifest.authority.signing_key,
        signature,
        body,
      )) ||
      (await jsonHash(snapshotBody)) !== snapshot ||
      !isHex(board.pad, manifest.capsule_bytes)
    ) {
      return report("INVALID_ELECTION_RECORD");
    }
    const capsule = new Uint8Array(capsuleFile);
    const pad = bytes(board.pad);
    if (
      capsule.length !== manifest.capsule_bytes ||
      (await digest(capsule)) !== manifest.capsule_sha256 ||
      (await digest(pad)) !== manifest.pad_sha256
    ) {
      return report("INVALID_ELECTION_RECORD");
    }
    const { valid } = await execute<{ valid: boolean }>({
      op: "verify",
      ...engineContext(manifest),
      slots: manifest.slots,
      rows: board.rows,
    });
    if (!valid) {
      return report("INVALID_ELECTION_RECORD");
    }
    steps.push({ label: "Frozen board and ballot proofs", status: "valid" });
    const circuit = JSON.parse(
      decoder.decode(capsule.map((value, i) => value ^ pad[i])),
    );
    const { passed } = await execute<{ passed: boolean }>({
      op: "evaluate",
      spec: manifest.spec,
      circuit,
      labels: board.rows.flatMap((row) => row.input_labels),
    });
    const published = parseFile<{
      fingerprint: string;
      snapshot: string;
      method: string;
      passed: boolean;
    }>(resultFile);
    if (
      published.fingerprint !== fingerprint ||
      published.snapshot !== snapshot ||
      published.method !== awardMethod ||
      typeof published.passed !== "boolean"
    ) {
      return report("INVALID_ELECTION_RECORD");
    }
    resultComparison = {
      published: published.passed ? "pass" : "fail",
      recomputed: passed ? "pass" : "fail",
    };
    steps.push({
      label: "Election result independently recomputed",
      status: "valid",
    });
    if (published.passed !== passed) {
      return report("INVALID_ELECTION_RECORD");
    }
    if (acknowledgement) {
      let ack: BallotAcknowledgement;
      try {
        ack = JSON.parse(acknowledgement) as BallotAcknowledgement;
        if (
          !isHex(ack?.body?.fingerprint, 32) ||
          !isHex(ack.body.receipt, 32) ||
          !isHex(ack.signature, 64)
        ) {
          return report("MALFORMED_ACKNOWLEDGEMENT");
        }
      } catch {
        return report("MALFORMED_ACKNOWLEDGEMENT");
      }
      if (ack.body.fingerprint !== fingerprint) {
        return report("WRONG_ELECTION");
      }
      if (
        !(await verifySignature(
          manifest.authority.signing_key,
          ack.signature,
          ack.body,
        ))
      ) {
        return report("INVALID_SIGNATURE");
      }
      const receipts = await Promise.all(
        board.rows.map((row) => receipt(fingerprint, row)),
      );
      if (!receipts.includes(ack.body.receipt)) {
        return report("BALLOT_MISSING");
      }
      steps.push({
        label: "Signed acknowledgement and ballot inclusion",
        status: "valid",
      });
    }
    return report("SUCCESS", passed ? "pass" : "fail");
  } catch {
    return report("INVALID_ELECTION_RECORD");
  }
}

export async function downloadFundingVote(vote: FundingVote) {
  const files = await Promise.all(
    protocolFiles.map(async (name) => ({ name, data: await file(vote, name) })),
  );
  for (const { name, data } of files) {
    const url = URL.createObjectURL(new Blob([data]));
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
