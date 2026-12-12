import type {
  FundingVoteCreate,
  FundingVoteOrganizationOption,
  FundingVoteOrganizationId,
} from "@common/types/fundingVote";

export type BallotChoice = "yes" | "no" | "abstain";

export type VoteStage =
  | "registration"
  | "preparing"
  | "open"
  | "closed"
  | "tallied"
  | "expired"
  | "unavailable";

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
  scheme: "acm-voting-v5";
  proposalBinding: string;
  authorityUrl?: string;
  authorityId?: string;
  eligibleOrgs: FundingVoteOrganizationId[];
  registeredOrgs: FundingVoteOrganizationId[];
  voteId: string;
  restartedFrom?: string;
  title: string;
  description?: string;
  stage: VoteStage;
  /** SHA-256 fingerprint of the election definition. Voters save this to verify later. */
  fingerprint: string;
  rule: PassRule;
  /** ISO timestamp when voting closes automatically, or null for manual close only. */
  deadline: string | null;
  /** Time voting ended, when recorded by the voting authority. */
  closedAt?: string;
  createdAt: string;
  createdBy: string;
  organizations: FundingVoteOrganizationId[];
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

/** A ballot acknowledgement saved on this device for one organization. */
export interface MyBallot {
  orgId: FundingVoteOrganizationId;
  receipt: string;
  acknowledgement: BallotAcknowledgement;
  submittedAt: string;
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
  /** Available after recomputing a result and validating the published result's context. */
  resultComparison?: { published: VoteOutcome; recomputed: VoteOutcome };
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
  listEligibleOrganizations: () => Promise<FundingVoteOrganizationOption[]>;
  register: (
    vote: FundingVote,
    orgId: FundingVoteOrganizationId,
  ) => Promise<FundingVote>;
  createVote: (input: FundingVoteCreate) => Promise<FundingVote>;
  openVote: (voteId: string) => Promise<FundingVote>;
  restartVote: (
    voteId: string,
    deadline: string | null,
  ) => Promise<FundingVote>;
  resetRegistration: (
    voteId: string,
    orgId: FundingVoteOrganizationId,
  ) => Promise<FundingVote>;
  downloadPublicRecord: (voteId: string) => Promise<void>;
  getVote: (voteId: string) => Promise<FundingVote>;
  /** Ballot acknowledgements for this vote saved on this device. */
  getMyBallots: (vote: FundingVote) => Promise<MyBallot[]>;
  hasPendingBallot: (
    vote: FundingVote,
    orgId: FundingVoteOrganizationId,
  ) => boolean;
  preloadBallot: (
    vote: FundingVote,
    org: FundingVoteOrganizationId,
  ) => Promise<void>;
  recoverBallot: (
    vote: FundingVote,
    orgId: FundingVoteOrganizationId,
  ) => Promise<MyBallot>;
  castBallot: (
    vote: FundingVote,
    orgId: FundingVoteOrganizationId,
    choice: BallotChoice,
  ) => Promise<MyBallot>;
  closeVote: (voteId: string) => Promise<FundingVote>;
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
  fingerprint: string;
  acknowledgement: BallotAcknowledgement;
}
