import { AllOrganizationIdList, OrganizationId } from "@acm-uiuc/js-shared";
import {
  AuditReport,
  AuditStep,
  BallotAcknowledgement,
  BallotChoice,
  CreateVoteInput,
  FundingVote,
  FundingVoteApi,
  MyBallot,
  PassRule,
  PublicRecord,
  VoteOutcome,
} from "./types";

/**
 * In-browser stand-in for the Funding Vote backend.
 *
 * It follows the voting prototype's rules (one immutable ballot per org,
 * missing ballots abstain, Pass/Fail only, signed acknowledgements, audits)
 * but the "cryptography" is plain SHA-256 with a hard-coded key. It provides
 * no security and exists only so the UI can be built and tried before the
 * real API is ready. State is kept in localStorage so it survives a refresh.
 */

const STORAGE_KEY = "fundingVote.mock.v3";
const MOCK_AUTHORITY_KEY = "mock-authority-key-not-secret";
const LATENCY_MS = 250;

interface StoredBallot {
  orgId: OrganizationId;
  choice: BallotChoice;
  receipt: string;
  acknowledgement: BallotAcknowledgement;
  submittedAt: string;
  submittedBy: string;
}

interface StoredVote extends FundingVote {
  ballots: StoredBallot[];
  /** Frozen at close: one receipt per organization (padding for missing ones). */
  board: string[] | null;
}

interface MockState {
  votes: StoredVote[];
}

export interface MockStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

const encoder = new TextEncoder();

export const sha256Hex = async (value: string) => {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
};

/** JSON with sorted keys, so the same object always hashes the same way. */
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
};

const randomHex = (bytes = 16) =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

const HEX_64 = /^[0-9a-f]{64}$/;

const sign = (body: BallotAcknowledgement["body"]) =>
  sha256Hex(`${MOCK_AUTHORITY_KEY}:${canonical(body)}`);

const fingerprintOf = (vote: Omit<FundingVote, "fingerprint" | "stage">) =>
  sha256Hex(
    canonical({
      voteId: vote.voteId,
      title: vote.title,
      description: vote.description,
      amountCents: vote.amountCents,
      requestingOrg: vote.requestingOrg,
      rule: vote.rule,
      deadline: vote.deadline,
      organizations: vote.organizations,
      createdAt: vote.createdAt,
    }),
  );

export const computeOutcome = (
  rule: PassRule,
  choices: BallotChoice[],
): VoteOutcome => {
  const yes = choices.filter((c) => c === "yes").length;
  const no = choices.filter((c) => c === "no").length;
  if (yes + no === 0) {
    return rule.zeroPass ? "pass" : "fail";
  }
  // Compare yes / (yes + no) with numerator / denominator without floats.
  const left = yes * rule.denominator;
  const right = rule.numerator * (yes + no);
  const passed = rule.inclusive ? left >= right : left > right;
  return passed ? "pass" : "fail";
};

const toPublic = ({ ballots, board, ...vote }: StoredVote): FundingVote => vote;

const toMyBallot = ({ choice, ...ballot }: StoredBallot): MyBallot => ballot;

const sampleOrgs = AllOrganizationIdList.filter((id) => id !== "A01").slice(
  0,
  6,
) as OrganizationId[];

const delay = () => new Promise((resolve) => setTimeout(resolve, LATENCY_MS));

const defaultStorage = (): MockStorage | null => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

export const createMockFundingVoteApi = (
  options: {
    storage?: MockStorage | null;
    latency?: boolean;
    currentUser?: string;
  } = {},
): FundingVoteApi => {
  const storage =
    options.storage === undefined ? defaultStorage() : options.storage;
  const latency = options.latency ?? true;
  const currentUser = options.currentUser ?? "you@illinois.edu";
  let state: MockState | null = null;

  const save = () => {
    try {
      storage?.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Storage is best-effort; the in-memory state still works.
    }
  };

  const newVote = async (
    input: CreateVoteInput,
    createdBy: string,
    createdAt = new Date().toISOString(),
  ): Promise<StoredVote> => {
    const base = {
      voteId: randomHex(6),
      title: input.title,
      description: input.description,
      amountCents: input.amountCents,
      requestingOrg: input.requestingOrg,
      rule: input.rule,
      deadline: input.deadline,
      organizations: input.organizations,
      createdAt,
      createdBy,
    };
    return {
      ...base,
      stage: "open",
      fingerprint: await fingerprintOf(base),
      ballots: [],
      board: null,
    };
  };

  const addBallot = async (
    vote: StoredVote,
    orgId: OrganizationId,
    choice: BallotChoice,
    submittedBy: string,
  ) => {
    const receipt = await sha256Hex(
      canonical({
        fingerprint: vote.fingerprint,
        orgId,
        choice,
        nonce: randomHex(),
      }),
    );
    const body = { fingerprint: vote.fingerprint, receipt };
    const ballot: StoredBallot = {
      orgId,
      choice,
      receipt,
      acknowledgement: { body, signature: await sign(body) },
      submittedAt: new Date().toISOString(),
      submittedBy,
    };
    vote.ballots.push(ballot);
    return ballot;
  };

  const freezeBoard = async (vote: StoredVote) => {
    const missing = vote.organizations.length - vote.ballots.length;
    const padding = await Promise.all(
      Array.from({ length: missing }, () => sha256Hex(randomHex())),
    );
    // Sorted, fixed-size, and unlabeled: it doesn't reveal who abstained.
    vote.board = [...vote.ballots.map((b) => b.receipt), ...padding].sort();
    vote.stage = "closed";
  };

  const tally = (vote: StoredVote) => {
    const choices = vote.organizations.map(
      (org) => vote.ballots.find((b) => b.orgId === org)?.choice ?? "abstain",
    );
    vote.outcome = computeOutcome(vote.rule, choices);
    vote.stage = "tallied";
  };

  const seed = async (): Promise<MockState> => {
    const day = 24 * 60 * 60 * 1000;
    const ago = (days: number) =>
      new Date(Date.now() - days * day).toISOString();
    const twoThirds = {
      numerator: 2,
      denominator: 3,
      inclusive: true,
      zeroPass: false,
    };
    const majority = {
      numerator: 1,
      denominator: 2,
      inclusive: false,
      zeroPass: false,
    };
    const make = (
      input: Omit<CreateVoteInput, "organizations">,
      createdDaysAgo: number,
    ) =>
      newVote(
        { ...input, organizations: sampleOrgs },
        "treasurer@illinois.edu",
        ago(createdDaysAgo),
      );
    const finish = async (vote: StoredVote, choices: BallotChoice[]) => {
      for (const [i, choice] of choices.entries()) {
        await addBallot(vote, sampleOrgs[i], choice, "lead@illinois.edu");
      }
      await freezeBoard(vote);
      tally(vote);
      return vote;
    };

    const votes = [
      await make(
        {
          title: "Hackathon travel funding",
          description:
            "Bus travel for 30 members to a regional hackathon in Chicago.",
          amountCents: 120000,
          requestingOrg: sampleOrgs[2],
          rule: twoThirds,
          deadline: new Date(Date.now() + 3 * day).toISOString(),
        },
        1,
      ),
      await make(
        {
          title: "Game night supplies",
          description: "Board games and snacks for a joint game night.",
          amountCents: 25000,
          requestingOrg: sampleOrgs[4],
          rule: majority,
          deadline: new Date(Date.now() + 5 * day).toISOString(),
        },
        2,
      ),
      await finish(
        await make(
          {
            title: "Workshop hardware",
            description:
              "Microcontroller kits for a beginner embedded systems workshop.",
            amountCents: 30000,
            requestingOrg: sampleOrgs[0],
            rule: majority,
            deadline: null,
          },
          10,
        ),
        ["yes", "yes", "no", "abstain"],
      ),
      await finish(
        await make(
          {
            title: "Conference registration",
            description: "Registration for 4 members at a security conference.",
            amountCents: 80000,
            requestingOrg: sampleOrgs[1],
            rule: twoThirds,
            deadline: null,
          },
          14,
        ),
        ["yes", "no", "no", "abstain", "no"],
      ),
    ];
    return { votes };
  };

  const load = async () => {
    if (state) {
      return state;
    }
    try {
      const raw = storage?.getItem(STORAGE_KEY);
      if (raw) {
        state = JSON.parse(raw) as MockState;
      }
    } catch {
      state = null;
    }
    if (!state) {
      state = await seed();
      save();
    }
    // Close any vote whose deadline has passed.
    for (const vote of state.votes) {
      if (
        vote.stage === "open" &&
        vote.deadline &&
        Date.parse(vote.deadline) <= Date.now()
      ) {
        await freezeBoard(vote);
        save();
      }
    }
    return state;
  };

  const find = async (voteId: string) => {
    const vote = (await load()).votes.find((v) => v.voteId === voteId);
    if (!vote) {
      throw new Error("This vote no longer exists.");
    }
    return vote;
  };

  const run = async <T>(fn: () => Promise<T>) => {
    if (latency) {
      await delay();
    }
    return fn();
  };

  return {
    getVote: (voteId) => run(async () => toPublic(await find(voteId))),

    listVotes: () =>
      run(async () =>
        [...(await load()).votes]
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .map(toPublic),
      ),

    // Preview mode: any participating org's ballots are "yours".
    getMyBallots: (voteId) =>
      run(async () => (await find(voteId)).ballots.map(toMyBallot)),

    castBallot: (voteId, orgId, choice) =>
      run(async () => {
        const vote = await find(voteId);
        if (vote.stage !== "open") {
          throw new Error("Voting has closed for this proposal.");
        }
        if (!vote.organizations.includes(orgId)) {
          throw new Error("This organization isn't part of this vote.");
        }
        if (vote.ballots.some((b) => b.orgId === orgId)) {
          throw new Error("This organization has already voted.");
        }
        const ballot = await addBallot(vote, orgId, choice, currentUser);
        save();
        return toMyBallot(ballot);
      }),

    createVote: (input) =>
      run(async () => {
        const s = await load();
        const vote = await newVote(input, currentUser);
        s.votes.push(vote);
        save();
        return toPublic(vote);
      }),

    closeVote: (voteId) =>
      run(async () => {
        const vote = await find(voteId);
        if (vote.stage !== "open") {
          throw new Error("Only an open vote can be closed.");
        }
        await freezeBoard(vote);
        save();
        return toPublic(vote);
      }),

    tallyVote: (voteId) =>
      run(async () => {
        const vote = await find(voteId);
        if (vote.stage !== "closed") {
          throw new Error("Close voting before tallying.");
        }
        tally(vote);
        save();
        return toPublic(vote);
      }),

    getPublicRecord: (voteId) =>
      run(async () => {
        const vote = await find(voteId);
        if (vote.stage !== "tallied" || !vote.board || !vote.outcome) {
          throw new Error("The public record is available after tallying.");
        }
        const record: PublicRecord = {
          election: {
            voteId: vote.voteId,
            title: vote.title,
            amountCents: vote.amountCents,
            requestingOrg: vote.requestingOrg,
            rule: vote.rule,
            deadline: vote.deadline,
            organizations: vote.organizations,
            fingerprint: vote.fingerprint,
          },
          board: vote.board,
          outcome: vote.outcome,
        };
        return record;
      }),

    audit: (voteId, fingerprint, acknowledgement) =>
      run(async () => {
        const vote = await find(voteId);
        if (vote.stage !== "tallied" || !vote.board || !vote.outcome) {
          throw new Error(
            "Verification is available after the result is published.",
          );
        }
        const checkedBallot = Boolean(acknowledgement?.trim());
        const labels = [
          "Election fingerprint",
          "Election metadata",
          "Acknowledgement",
          "Authority signature",
          "Final board",
          "Ballot inclusion",
          "Election result",
        ];
        const ballotSteps = new Set([2, 3, 5]);
        // Steps before `failedAt` are valid, `failedAt` is invalid, the rest are skipped.
        const report = (
          status: AuditReport["status"],
          failedAt: number | null,
        ): AuditReport => ({
          status,
          checkedBallot,
          outcome: failedAt === null ? vote.outcome : undefined,
          steps: labels.map<AuditStep>((label, i) => {
            if (!checkedBallot && ballotSteps.has(i)) {
              return { label, status: "skipped" };
            }
            if (failedAt === null || i < failedAt) {
              return { label, status: "valid" };
            }
            return { label, status: i === failedAt ? "invalid" : "skipped" };
          }),
        });

        if (fingerprint.trim().toLowerCase() !== vote.fingerprint) {
          return report("WRONG_FINGERPRINT", 0);
        }
        if (checkedBallot) {
          let ack: BallotAcknowledgement;
          try {
            ack = JSON.parse(acknowledgement!);
          } catch {
            return report("MALFORMED_ACKNOWLEDGEMENT", 2);
          }
          const wellFormed =
            ack &&
            typeof ack === "object" &&
            Object.keys(ack).sort().join() === "body,signature" &&
            ack.body &&
            typeof ack.body === "object" &&
            Object.keys(ack.body).sort().join() === "fingerprint,receipt" &&
            HEX_64.test(String(ack.body.fingerprint)) &&
            HEX_64.test(String(ack.body.receipt)) &&
            HEX_64.test(String(ack.signature));
          if (!wellFormed) {
            return report("MALFORMED_ACKNOWLEDGEMENT", 2);
          }
          if (ack.body.fingerprint !== vote.fingerprint) {
            return report("WRONG_ELECTION", 2);
          }
          if (ack.signature !== (await sign(ack.body))) {
            return report("INVALID_SIGNATURE", 3);
          }
          if (!vote.board.includes(ack.body.receipt)) {
            return report("BALLOT_MISSING", 5);
          }
        }
        return report("SUCCESS", null);
      }),
  };
};
