import { useMemo } from "react";
import type { FundingVoteOrganizationOption } from "@common/types/fundingVote";
import { isAxiosError } from "axios";
import { useApi } from "@ui/util/api";
import { FundingVote, FundingVoteApi } from "./types";
import {
  downloadFundingVote,
  hasPendingBallot,
  localBallots,
  preloadBallot,
  prepareCredential,
  recoverBallot,
  submitBallot,
  verifyFundingVote,
} from "./ballotClient";

const base = "/api/v1/fundingVotes";

export const useFundingVoteApi = (): FundingVoteApi => {
  const core = useApi("core");
  return useMemo(() => {
    const getVote = async (id: string) =>
      (await core.get<FundingVote>(`${base}/${id}`)).data;
    return {
      getVote,
      listVotes: async () => {
        try {
          return (await core.get<FundingVote[]>(base)).data;
        } catch (error) {
          if (
            isAxiosError(error) &&
            [404, 503].includes(error.response?.status ?? 0)
          ) {
            throw new Error(
              "Funding votes are unavailable in this environment.",
            );
          }
          throw error;
        }
      },
      listEligibleOrganizations: async () =>
        (
          await core.get<FundingVoteOrganizationOption[]>(
            `${base}/eligible-organizations`,
          )
        ).data,
      getMyBallots: async (vote) =>
        localBallots(vote.voteId, vote.organizations),
      hasPendingBallot,
      preloadBallot,
      recoverBallot: async (id, org) => recoverBallot(await getVote(id), org),
      castBallot: async (id, org, choice) =>
        submitBallot(await getVote(id), org, choice),
      register: async (id, orgId) => {
        const commitment = await prepareCredential(id, orgId);
        return (
          await core.put<FundingVote>(`${base}/${id}/registration`, {
            orgId,
            commitment,
          })
        ).data;
      },
      resetRegistration: async (id, orgId) =>
        (await core.delete<FundingVote>(`${base}/${id}/registration/${orgId}`))
          .data,
      createVote: async (input) =>
        (await core.post<FundingVote>(base, input)).data,
      openVote: async (id) =>
        (await core.post<FundingVote>(`${base}/${id}/open`)).data,
      restartVote: async (id, deadline) =>
        (await core.post<FundingVote>(`${base}/${id}/restart`, { deadline }))
          .data,
      closeVote: async (id) =>
        (await core.post<FundingVote>(`${base}/${id}/close`)).data,
      downloadPublicRecord: async (id) =>
        downloadFundingVote(await getVote(id)),
      audit: async (id, fingerprint, acknowledgement) =>
        verifyFundingVote(await getVote(id), fingerprint, acknowledgement),
    } satisfies FundingVoteApi;
  }, [core]);
};
