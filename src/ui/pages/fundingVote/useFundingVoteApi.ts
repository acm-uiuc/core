import { useMemo } from "react";
import { createMockFundingVoteApi } from "./mockApi";
import { FundingVoteApi } from "./types";

/** The Funding Vote API. Returns the in-browser sample data until the backend exists. */
export const useFundingVoteApi = (
  currentUser?: string,
  injected?: FundingVoteApi,
): FundingVoteApi =>
  useMemo(
    () => injected ?? createMockFundingVoteApi({ currentUser }),
    [injected, currentUser],
  );
