import { describe, expect, it } from "vitest";
import { OrganizationId } from "@acm-uiuc/js-shared";
import { computeOutcome, createMockFundingVoteApi } from "./mockApi";
import { PassRule } from "./types";

const twoThirds: PassRule = {
  numerator: 2,
  denominator: 3,
  inclusive: true,
  zeroPass: false,
};

const newApi = () =>
  createMockFundingVoteApi({ storage: null, latency: false });

const createVote = async (
  api: ReturnType<typeof newApi>,
  orgs = ["A01", "S01", "S02"] as OrganizationId[],
) =>
  api.createVote({
    title: "Test vote",
    amountCents: 10000,
    requestingOrg: "S03",
    rule: twoThirds,
    deadline: null,
    organizations: orgs,
  });

describe("computeOutcome", () => {
  it("excludes abstentions from the ratio", () => {
    expect(
      computeOutcome(twoThirds, ["yes", "yes", "no", "abstain", "abstain"]),
    ).toBe("pass");
  });

  it("respects inclusive vs strict thresholds", () => {
    const half = { numerator: 1, denominator: 2, zeroPass: false };
    expect(computeOutcome({ ...half, inclusive: true }, ["yes", "no"])).toBe(
      "pass",
    );
    expect(computeOutcome({ ...half, inclusive: false }, ["yes", "no"])).toBe(
      "fail",
    );
  });

  it("uses the all-abstain rule when nobody votes yes or no", () => {
    expect(computeOutcome(twoThirds, ["abstain"])).toBe("fail");
    expect(computeOutcome({ ...twoThirds, zeroPass: true }, [])).toBe("pass");
  });
});

describe("mock funding vote API", () => {
  it("seeds sample votes on first load", async () => {
    const votes = await newApi().listVotes();
    expect(votes.map((v) => v.stage).sort()).toEqual([
      "open",
      "open",
      "tallied",
      "tallied",
    ]);
  });

  it("runs a full vote and verifies a counted ballot", async () => {
    const api = newApi();
    const vote = await createVote(api);
    expect(vote.stage).toBe("open");
    expect(vote.fingerprint).toMatch(/^[0-9a-f]{64}$/);

    const ballot = await api.castBallot(vote.voteId, "S01", "yes");
    await expect(api.castBallot(vote.voteId, "S01", "no")).rejects.toThrow(
      "already voted",
    );
    await expect(api.audit(vote.voteId, vote.fingerprint)).rejects.toThrow(
      "after the result is published",
    );

    await api.closeVote(vote.voteId);
    await expect(api.castBallot(vote.voteId, "S02", "no")).rejects.toThrow(
      "closed",
    );
    const tallied = await api.tallyVote(vote.voteId);
    expect(tallied.outcome).toBe("pass");

    const record = await api.getPublicRecord(vote.voteId);
    expect(record.board).toHaveLength(3);
    expect(record.board).toContain(ballot.receipt);

    const report = await api.audit(
      vote.voteId,
      vote.fingerprint,
      JSON.stringify(ballot.acknowledgement),
    );
    expect(report.status).toBe("SUCCESS");
    expect(report.outcome).toBe("pass");
    expect(report.steps.every((s) => s.status === "valid")).toBe(true);
  });

  it("verifies the result alone when no acknowledgement is given", async () => {
    const api = newApi();
    const vote = await createVote(api);
    await api.closeVote(vote.voteId);
    await api.tallyVote(vote.voteId);
    const report = await api.audit(vote.voteId, vote.fingerprint, "");
    expect(report.status).toBe("SUCCESS");
    expect(report.checkedBallot).toBe(false);
    expect(
      report.steps.filter((s) => s.status === "skipped").map((s) => s.label),
    ).toEqual(["Acknowledgement", "Authority signature", "Ballot inclusion"]);
  });

  it("reports each audit failure", async () => {
    const api = newApi();
    const vote = await createVote(api);
    const ballot = await api.castBallot(vote.voteId, "S01", "no");
    await api.closeVote(vote.voteId);
    await api.tallyVote(vote.voteId);
    const ack = ballot.acknowledgement;
    const audit = (fp: string, value?: unknown) =>
      api
        .audit(
          vote.voteId,
          fp,
          typeof value === "string" ? value : JSON.stringify(value),
        )
        .then((r) => r.status);

    expect(await audit("0".repeat(64))).toBe("WRONG_FINGERPRINT");
    expect(await audit(vote.fingerprint, "not json")).toBe(
      "MALFORMED_ACKNOWLEDGEMENT",
    );
    expect(await audit(vote.fingerprint, { body: ack.body })).toBe(
      "MALFORMED_ACKNOWLEDGEMENT",
    );
    expect(
      await audit(vote.fingerprint, {
        ...ack,
        body: { ...ack.body, fingerprint: "0".repeat(64) },
      }),
    ).toBe("WRONG_ELECTION");
    expect(
      await audit(vote.fingerprint, { ...ack, signature: "0".repeat(64) }),
    ).toBe("INVALID_SIGNATURE");
  });

  it("persists state through the provided storage", async () => {
    const data = new Map<string, string>();
    const storage = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
    };
    const first = createMockFundingVoteApi({ storage, latency: false });
    const vote = await createVote(first);
    const second = createMockFundingVoteApi({ storage, latency: false });
    expect((await second.listVotes()).map((v) => v.voteId)).toContain(
      vote.voteId,
    );
  });
});
