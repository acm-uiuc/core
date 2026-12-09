import * as z from "zod/v4";
import { OrgUniqueId } from "./generic.js";

export const maxVotingOrganizations = 64;
export const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

export const fundingVoteRule = z
  .object({
    numerator: z.number().int().min(0).max(10_000),
    denominator: z.number().int().min(1).max(10_000),
    inclusive: z.boolean(),
    zeroPass: z.boolean(),
  })
  .refine(({ numerator, denominator }) => numerator <= denominator);

export const fundingVoteCreate = z.object({
  requestId: z.string().min(1).max(128),
  deadline: z.iso.datetime().nullable(),
  rule: fundingVoteRule,
});

export const fundingVoteRegistration = z.object({
  orgId: OrgUniqueId,
  commitment: sha256Hex,
});

export const fundingVoteId = z.object({ voteId: z.uuid() });

export const fundingVoteAuthorityStatus = z
  .object({
    phase: z.enum(["open", "closing", "tallied", "expired"]),
    fingerprint: sha256Hex.nullable(),
    outcome: z.enum(["pass", "fail"]).nullable(),
  })
  .refine(
    ({ phase, fingerprint, outcome }) =>
      (phase === "expired") === (fingerprint === null) &&
      (phase === "tallied") === (outcome !== null),
  );

export type FundingVoteCreate = z.infer<typeof fundingVoteCreate>;
export type FundingVoteRule = z.infer<typeof fundingVoteRule>;
