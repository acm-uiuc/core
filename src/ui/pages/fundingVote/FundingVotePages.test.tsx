import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OrganizationId } from "@acm-uiuc/js-shared";
import { AppRoles } from "@common/roles";
import { createMockFundingVoteApi } from "./mockApi";
import { FundingVoteListPage } from "./FundingVoteList.page";
import { FundingVoteDetailPage, makeProof } from "./FundingVoteDetail.page";
import { FundingVoteManagePage } from "./FundingVoteManage.page";
import { eligibleOrgsFor, fundingVoteManagerRoles } from "./config";
import { FundingVoteApi } from "./types";

const auth = vi.hoisted(() => ({
  orgRoles: [] as { org: string; role: "LEAD" | "MEMBER" }[],
}));

vi.mock("@ui/components/AuthContext", () => ({
  useAuth: () => ({
    userData: { email: "lead@illinois.edu" },
    orgRoles: auth.orgRoles,
  }),
}));

const guardRoles = vi.hoisted(() => ({ last: null as unknown }));
vi.mock("@ui/components/AuthGuard", () => ({
  AuthGuard: ({
    children,
    resourceDef,
  }: {
    children: React.ReactNode;
    resourceDef: { validRoles: unknown };
  }) => {
    guardRoles.last = resourceDef.validRoles;
    return <>{children}</>;
  },
}));

const navigation = vi.hoisted(() => ({
  mock: null as null | ReturnType<typeof vi.fn>,
}));
vi.mock("react-router-dom", async () => {
  const actual =
    await vi.importActual<typeof import("react-router-dom")>(
      "react-router-dom",
    );
  return {
    ...actual,
    useNavigate: () => navigation.mock!,
  };
});

const ORGS = ["S01", "S02", "S03"] as OrganizationId[];

// Same email as the mocked logged-in user.
const newApi = () =>
  createMockFundingVoteApi({
    storage: null,
    latency: false,
    currentUser: "lead@illinois.edu",
  });

const createVote = (api: FundingVoteApi, title = "Snacks") =>
  api.createVote({
    title,
    amountCents: 45000,
    requestingOrg: "S03" as OrganizationId,
    rule: { numerator: 1, denominator: 2, inclusive: false, zeroPass: false },
    deadline: null,
    organizations: ORGS,
  });

const renderAt = (path: string, api: FundingVoteApi) =>
  render(
    <MantineProvider forceColorScheme="light">
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route
            path="/fundingVote"
            element={<FundingVoteListPage api={api} />}
          />
          <Route
            path="/fundingVote/manage"
            element={<FundingVoteManagePage api={api} />}
          />
          <Route
            path="/fundingVote/:voteId"
            element={<FundingVoteDetailPage api={api} />}
          />
        </Routes>
      </MemoryRouter>
    </MantineProvider>,
  );

beforeEach(() => {
  auth.orgRoles = [];
  navigation.mock = vi.fn();
});

describe("eligibleOrgsFor", () => {
  it("returns the participating orgs the user leads", () => {
    expect(
      eligibleOrgsFor({ organizations: ORGS }, [
        { org: "S02" as OrganizationId, role: "LEAD" },
        { org: "S03" as OrganizationId, role: "MEMBER" },
      ]),
    ).toEqual(["S02"]);
  });
});

describe("Funding vote list", () => {
  it("lists requests and opens one when clicked", async () => {
    const user = userEvent.setup();
    const api = newApi();
    const vote = await createVote(api, "Robot parts");
    renderAt("/fundingVote", api);

    expect(await screen.findByText("Robot parts")).toBeInTheDocument();
    expect(
      screen.getAllByText("Hackathon travel funding").length,
    ).toBeGreaterThan(0);
    const row = screen.getByText("Robot parts").closest("tr")!;
    expect(within(row).getByText("$450")).toBeInTheDocument();
    expect(within(row).getByText("Not voted yet")).toBeInTheDocument();

    await user.click(within(row).getByRole("button", { name: "Vote" }));
    expect(navigation.mock).toHaveBeenCalledTimes(1);
    expect(navigation.mock).toHaveBeenCalledWith(`/fundingVote/${vote.voteId}`);
  });
});

describe("Funding vote detail", () => {
  it("lets a lead vote with one click plus confirmation", async () => {
    const user = userEvent.setup();
    auth.orgRoles = [{ org: "S02", role: "LEAD" }];
    const api = newApi();
    const vote = await createVote(api);
    renderAt(`/fundingVote/${vote.voteId}`, api);

    await user.click(await screen.findByRole("button", { name: "Yes" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Vote Yes");
    expect(dialog).toHaveTextContent("can't change your vote");
    await user.click(
      within(dialog).getByRole("button", { name: "Submit vote" }),
    );

    expect(
      await screen.findByText("Your vote has been recorded"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Download proof of vote" }),
    ).toBeInTheDocument();
    expect(await api.getMyBallots(vote.voteId)).toMatchObject([
      { orgId: "S02" },
    ]);
  });

  it("shows Already voted when another lead of the same org voted", async () => {
    auth.orgRoles = [{ org: "S02", role: "LEAD" }];
    const otherLead = createMockFundingVoteApi({
      storage: null,
      latency: false,
      currentUser: "other-lead@illinois.edu",
    });
    const vote = await createVote(otherLead);
    await otherLead.castBallot(vote.voteId, "S02", "no");
    renderAt(`/fundingVote/${vote.voteId}`, otherLead);

    expect(await screen.findByText("Already voted")).toBeInTheDocument();
    expect(screen.getByText(/other-lead@illinois.edu/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Yes" })).toBeNull();
  });

  it("switches to Already voted if another lead votes first", async () => {
    const user = userEvent.setup();
    auth.orgRoles = [{ org: "S02", role: "LEAD" }];
    const otherLead = createMockFundingVoteApi({
      storage: null,
      latency: false,
      currentUser: "other-lead@illinois.edu",
    });
    const vote = await createVote(otherLead);
    // The other lead's vote lands between page load and our submit.
    const api: FundingVoteApi = {
      ...otherLead,
      castBallot: async (voteId, orgId) => {
        await otherLead.castBallot(voteId, orgId, "no");
        throw new Error("This organization has already voted.");
      },
    };
    renderAt(`/fundingVote/${vote.voteId}`, api);

    await user.click(await screen.findByRole("button", { name: "Yes" }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Submit vote",
      }),
    );
    expect(await screen.findByText("Already voted")).toBeInTheDocument();
    expect(screen.queryByText("Vote not saved")).toBeNull();
  });

  it("shows the result and checks an uploaded proof of vote", async () => {
    const user = userEvent.setup();
    auth.orgRoles = [{ org: "S01", role: "LEAD" }];
    const api = newApi();
    const vote = await createVote(api);
    const ballot = await api.castBallot(vote.voteId, "S01", "yes");
    await api.closeVote(vote.voteId);
    await api.tallyVote(vote.voteId);
    renderAt(`/fundingVote/${vote.voteId}`, api);

    expect(await screen.findByText("Approved")).toBeInTheDocument();
    const proof = makeProof(vote, ballot);
    const file = new File([JSON.stringify(proof)], "proof.json", {
      type: "application/json",
    });
    const input = document.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    await user.upload(input, file);
    expect(
      await screen.findByText("Your vote was counted"),
    ).toBeInTheDocument();
  });

  it("rejects a file that isn't a proof of vote", async () => {
    const user = userEvent.setup();
    const api = newApi();
    const vote = await createVote(api);
    await api.closeVote(vote.voteId);
    await api.tallyVote(vote.voteId);
    renderAt(`/fundingVote/${vote.voteId}`, api);

    await screen.findByText(/Not approved|Approved/);
    const input = document.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    await user.upload(
      input,
      new File(["hello"], "notes.json", { type: "application/json" }),
    );
    expect(
      await screen.findByText(/isn't a proof of vote/),
    ).toBeInTheDocument();
  });
});

describe("Manage funding votes", () => {
  it("is guarded by the manager role once preview mode ends", () => {
    // Preview mode keeps it open; otherwise it requires FUNDING_VOTE_MANAGER.
    expect([[], [AppRoles.FUNDING_VOTE_MANAGER]]).toContainEqual(
      fundingVoteManagerRoles,
    );
  });

  it("ending a vote counts it and publishes the result; no creating", async () => {
    const user = userEvent.setup();
    const api = newApi();
    const vote = await createVote(api, "Robot parts");
    renderAt("/fundingVote/manage", api);
    expect(guardRoles.last).toEqual(fundingVoteManagerRoles);

    const row = (await screen.findByText("Robot parts")).closest("tr")!;
    await user.click(within(row).getByRole("button", { name: "End Voting" }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "End Voting",
      }),
    );
    await waitFor(async () =>
      expect((await api.getVote(vote.voteId)).stage).toBe("tallied"),
    );
    expect(screen.queryByRole("button", { name: /Create/ })).toBeNull();
  });
});
