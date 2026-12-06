import { OrganizationId } from "@acm-uiuc/js-shared";
import { AppRoles, OrgRoleDefinition } from "@common/roles";
import { FundingVote } from "./types";

/**
 * There is no Funding Vote backend yet, so the pages run on sample data stored
 * in the browser. While this is true:
 * - the Manage Funding Votes page is open to every logged-in user, because no
 *   one has the Funding Vote Manager role on QA yet
 * - if you don't lead a participating organization, you vote as the first one
 *
 * Once the backend exists, set this to false and return the real API from
 * `useFundingVoteApi` (useFundingVoteApi.ts).
 */
export const FUNDING_VOTE_PREVIEW_MODE = true;

export const fundingVoteManagerRoles: AppRoles[] = FUNDING_VOTE_PREVIEW_MODE
  ? []
  : [AppRoles.FUNDING_VOTE_MANAGER];

/** Organizations the user can cast a ballot for in this vote. */
export const eligibleOrgsFor = (
  vote: Pick<FundingVote, "organizations">,
  orgRoles: OrgRoleDefinition[],
): OrganizationId[] => {
  const led = new Set(
    orgRoles.filter((r) => r.role === "LEAD").map((r) => r.org),
  );
  const eligible = vote.organizations.filter((org) => led.has(org));
  if (eligible.length === 0 && FUNDING_VOTE_PREVIEW_MODE) {
    return vote.organizations.slice(0, 1);
  }
  return eligible;
};
