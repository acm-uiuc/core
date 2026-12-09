import { AppRoles } from "@common/roles";

export const fundingVoteEnabled =
  import.meta.env.DEV || import.meta.env.VITE_FUNDING_VOTE_ENABLED === "true";

export const fundingVoteManagerRoles = [AppRoles.FUNDING_VOTE_MANAGER];
