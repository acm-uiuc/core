import { OrganizationId } from "@acm-uiuc/js-shared";

/**
 * Types for the Funding Vote page.
 *
 * These mirror the ACM infra voting prototype: each participating organization
 * casts one immutable Yes / No / Abstain ballot, missing ballots become
 * abstentions, and only a Pass / Fail decision is published. Move these into
 * `@common/types` (as zod schemas) once the backend exists.
 */

export type BallotChoice = "yes" | "no" | "abstain";

/** Voting opens on creation, closes manually or at the deadline, then is tallied. */
export type VoteStage = "open" | "closed" | "tallied";

export type VoteOutcome = "pass" | "fail";

/**
 * Passing rule: the proposal passes when Yes / (Yes + No) meets the threshold.
 * Abstentions are excluded from the ratio.
 */
export interface PassRule {
  numerator: number;
  denominator: number;
  /** true: ratio >= threshold passes. false: ratio must be strictly greater. */
  inclusive: boolean;
  /** Outcome when every organization abstains (Yes + No = 0). */
  zeroPass: boolean;
}

export interface FundingVote {
  voteId: string;
  title: string;
  description?: string;
  /** Amount requested, in cents. */
  amountCents: number;
  /** The organization asking for the money. */
  requestingOrg: OrganizationId;
  stage: VoteStage;
  /** SHA-256 fingerprint of the election definition. Voters save this to verify later. */
  fingerprint: string;
  rule: PassRule;
  /** ISO timestamp when voting closes automatically, or null for manual close only. */
  deadline: string | null;
  createdAt: string;
  createdBy: string;
  organizations: OrganizationId[];
  /** Only set once the vote is tallied. */
  outcome?: VoteOutcome;
}

/** The authority-signed proof that a ballot was accepted. */
export interface BallotAcknowledgement {
  body: {
    fingerprint: string;
    receipt: string;
  };
  signature: string;
}

/**
 * The ballot cast for one of the current user's organizations. Ballots belong
 * to the organization, not the person: if any lead of an org has voted, every
 * lead of that org gets this back and can't vote again.
 */
export interface MyBallot {
  orgId: OrganizationId;
  receipt: string;
  acknowledgement: BallotAcknowledgement;
  submittedAt: string;
  /** Email of the lead who cast the organization's vote. */
  submittedBy: string;
}

export interface CreateVoteInput {
  title: string;
  description?: string;
  /** Amount requested, in cents. */
  amountCents: number;
  /** The organization asking for the money. */
  requestingOrg: OrganizationId;
  rule: PassRule;
  deadline: string | null;
  organizations: OrganizationId[];
}

/** The public files needed to verify a vote independently. */
export interface PublicRecord {
  election: Pick<
    FundingVote,
    | "voteId"
    | "title"
    | "amountCents"
    | "requestingOrg"
    | "rule"
    | "deadline"
    | "organizations"
  > & { fingerprint: string };
  /** Receipts on the final board, sorted. One row per organization. */
  board: string[];
  outcome: VoteOutcome;
}

export type AuditStatus =
  | "SUCCESS"
  | "WRONG_FINGERPRINT"
  | "MALFORMED_ACKNOWLEDGEMENT"
  | "WRONG_ELECTION"
  | "INVALID_SIGNATURE"
  | "BALLOT_MISSING"
  | "INVALID_ELECTION_RECORD";

export type AuditStepStatus = "valid" | "invalid" | "skipped";

export interface AuditStep {
  label: string;
  status: AuditStepStatus;
}

export interface AuditReport {
  status: AuditStatus;
  steps: AuditStep[];
  /** Present when the result itself was verified. */
  outcome?: VoteOutcome;
  /** Whether a ballot acknowledgement was checked. */
  checkedBallot: boolean;
}

export const auditStatusMessages: Record<AuditStatus, string> = {
  SUCCESS: "Everything checks out.",
  WRONG_FINGERPRINT:
    "The fingerprint doesn't match this vote. Check that you pasted the full fingerprint you saved when voting opened.",
  MALFORMED_ACKNOWLEDGEMENT:
    "That isn't a valid acknowledgement. Upload the exact file you downloaded after voting.",
  WRONG_ELECTION: "This acknowledgement is for a different vote.",
  INVALID_SIGNATURE:
    "The acknowledgement wasn't signed by this vote's authority, so it isn't proof your ballot was accepted.",
  BALLOT_MISSING:
    "Your acknowledgement is authentic, but your ballot is missing from the final board. Keep the acknowledgement: it is evidence your ballot was left out. Contact ACM infra.",
  INVALID_ELECTION_RECORD:
    "The published record failed verification. Contact ACM infra.",
};

export interface FundingVoteApi {
  listVotes: () => Promise<FundingVote[]>;
  getVote: (voteId: string) => Promise<FundingVote>;
  /** Ballots cast in this vote by organizations the current user can vote for. */
  getMyBallots: (voteId: string) => Promise<MyBallot[]>;
  castBallot: (
    voteId: string,
    orgId: OrganizationId,
    choice: BallotChoice,
  ) => Promise<MyBallot>;
  createVote: (input: CreateVoteInput) => Promise<FundingVote>;
  closeVote: (voteId: string) => Promise<FundingVote>;
  tallyVote: (voteId: string) => Promise<FundingVote>;
  getPublicRecord: (voteId: string) => Promise<PublicRecord>;
  /** Verify the published result, and optionally that a ballot was counted. */
  audit: (
    voteId: string,
    fingerprint: string,
    acknowledgement?: string,
  ) => Promise<AuditReport>;
}

/**
 * The file a voter downloads after voting. It bundles the election fingerprint
 * (as seen at voting time) with the signed acknowledgement, so verifying later
 * only needs this one file.
 */
export interface ProofOfVote {
  kind: "acm-funding-vote-proof";
  voteId: string;
  title: string;
  orgId: OrganizationId;
  fingerprint: string;
  acknowledgement: BallotAcknowledgement;
}
