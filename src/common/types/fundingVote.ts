import * as z from "zod/v4";
import { OrgUniqueId } from "./generic.js";

export const maxVotingOrganizations = 64;
export const fundingVoteTesterPrefix = "tester:";
export const fundingVoteTesterId = z.templateLiteral([
  fundingVoteTesterPrefix,
  z.email(),
]);
export const fundingVoteOrganizationId = z.union([
  OrgUniqueId,
  fundingVoteTesterId,
]);

export const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

const bls12381ScalarModulus =
  "73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001";

export const fundingVoteCommitment = sha256Hex.refine((commitment) => {
  // Arkworks encodes scalars in little-endian byte order. Fixed-width
  // big-endian hex strings compare in numeric order.
  const bigEndian = commitment.match(/../g)?.reverse().join("");
  return bigEndian !== undefined && bigEndian < bls12381ScalarModulus;
}, "Invalid voting credential.");

export const fundingVoteRule = z
  .object({
    numerator: z.number().int().min(0).max(10_000),
    denominator: z.number().int().min(1).max(10_000),
    inclusive: z.boolean(),
    zeroPass: z.boolean(),
  })
  .refine(({ numerator, denominator }) => numerator <= denominator);

export const fundingVoteCreate = z.object({
  voteId: z.uuidv4().optional(),
  title: z
    .string()
    .trim()
    .min(1, "Enter a vote title.")
    .refine(
      (title) => title.isWellFormed() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(title),
      "Enter a single-line vote title.",
    )
    .refine(
      (title) => new TextEncoder().encode(title).length <= 256,
      "Vote title must be at most 256 UTF-8 bytes.",
    ),
  description: z
    .string()
    .trim()
    .refine(
      (description) =>
        description.isWellFormed() &&
        new TextEncoder().encode(description).length <= 4096,
      "Description must be valid text and at most 4,096 UTF-8 bytes.",
    )
    .optional(),
  organizations: z
    .array(fundingVoteOrganizationId)
    .min(1, "Select at least one participating organization.")
    .max(maxVotingOrganizations)
    .refine(
      (organizations) => new Set(organizations).size === organizations.length,
      "Select each organization only once.",
    ),
  deadline: z.iso.datetime().nullable(),
  rule: fundingVoteRule,
});

export const fundingVoteRegistration = z.object({
  orgId: fundingVoteOrganizationId,
  commitment: fundingVoteCommitment,
  authorityId: z.uuidv4().optional(),
});

export const fundingVoteId = z.object({ voteId: z.uuid() });

export const fundingVoteAuthorityStatus = z
  .object({
    phase: z.enum(["open", "closing", "tallied", "expired"]),
    fingerprint: sha256Hex.nullable(),
    outcome: z.enum(["pass", "fail"]).nullable(),
    closed_at: z.iso.datetime().optional(),
  })
  .refine(
    ({ phase, fingerprint, outcome }) =>
      (phase === "expired") === (fingerprint === null) &&
      (phase === "tallied") === (outcome !== null),
  );

export type FundingVoteOrganizationId = z.infer<
  typeof fundingVoteOrganizationId
>;

export interface FundingVoteOrganizationOption {
  orgId: FundingVoteOrganizationId;
  canRepresent: boolean;
}

export type FundingVoteCreate = z.infer<typeof fundingVoteCreate>;
export type FundingVoteRule = z.infer<typeof fundingVoteRule>;
