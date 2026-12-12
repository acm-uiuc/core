import React from "react";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AxiosError } from "axios";
import { AppRoles } from "@common/roles";
import { FundingVoteListPage } from "./FundingVoteList.page";
import { FundingVoteDetailPage, makeProof } from "./FundingVoteDetail.page";
import { FundingVoteManagePage } from "./FundingVoteManage.page";
import type { FundingVote, MyBallot } from "./types";
import { formatDateTime, orgName } from "./shared";

const core = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
}));
const ballots = vi.hoisted(() => ({
  downloadFundingVote: vi.fn(),
  hasPendingBallot: vi.fn(),
  localBallots: vi.fn(),
  preloadBallot: vi.fn(),
  prepareCredential: vi.fn(),
  recoverBallot: vi.fn(),
  submitBallot: vi.fn(),
  verifyFundingVote: vi.fn(),
  verifyFundingVoteFiles: vi.fn(),
}));
const guard = vi.hoisted(() => ({
  manage: false,
  roles: vi.fn(),
}));

vi.mock("@ui/util/api", () => ({ useApi: () => core }));
vi.mock(import("./ballotClient"), async (importOriginal) => ({
  ...(await importOriginal()),
  ...ballots,
}));
vi.mock("@ui/components/AuthGuard", () => ({
  AuthGuard: ({
    children,
    resourceDef,
  }: {
    children: React.ReactNode;
    resourceDef: { validRoles: AppRoles[] };
  }) => {
    guard.roles(resourceDef.validRoles);
    return resourceDef.validRoles.length === 0 || guard.manage
      ? children
      : null;
  },
}));
vi.unmock("@mantine/hooks");
vi.unmock("react-router-dom");

const base = "/api/v1/fundingVotes";
const tester = "tester:tester@illinois.edu";
const vote: FundingVote = {
  voteId: "9810c3d0-e9c9-5086-8fc9-fff9be376452",
  title: "Robot parts",
  description: "Buy replacement parts for the robotics workshop.",
  scheme: "acm-voting-v5",
  proposalBinding: "ab".repeat(32),
  fingerprint: "ca".repeat(32),
  rule: { numerator: 1, denominator: 2, inclusive: false, zeroPass: false },
  deadline: null,
  organizations: ["S01", "S02", "S03"],
  eligibleOrgs: ["S02"],
  registeredOrgs: ["S02"],
  stage: "open",
  createdAt: "2026-12-08T18:00:00.000Z",
  createdBy: "manager@illinois.edu",
  authorityUrl: "https://votes.example.com",
};
const detailPath = `/fundingVote/${vote.voteId}`;
const apiPath = `${base}/${vote.voteId}`;
const ballot: MyBallot = {
  orgId: "S02",
  receipt: "ab".repeat(32),
  submittedAt: "2026-12-08T18:30:00.000Z",
  acknowledgement: {
    body: { fingerprint: vote.fingerprint, receipt: "ab".repeat(32) },
    signature: "12".repeat(64),
  },
};

const renderAt = (path: string) =>
  render(
    <MantineProvider forceColorScheme="light">
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/fundingVote" element={<FundingVoteListPage />} />
          <Route
            path="/fundingVote/manage"
            element={<FundingVoteManagePage />}
          />
          <Route
            path="/fundingVote/:voteId"
            element={<FundingVoteDetailPage />}
          />
        </Routes>
      </MemoryRouter>
    </MantineProvider>,
  );

beforeEach(() => {
  vi.clearAllMocks();
  guard.manage = false;
  core.get.mockImplementation(async (path: string) => ({
    data:
      path === `${base}/eligible-organizations`
        ? [
            { orgId: "S01", canRepresent: false },
            { orgId: tester, canRepresent: true },
          ]
        : path === base
          ? [vote]
          : vote,
  }));
  ballots.localBallots.mockReturnValue([]);
  ballots.hasPendingBallot.mockReturnValue(false);
  ballots.preloadBallot.mockResolvedValue(undefined);
});

describe("Funding vote list", () => {
  it("loads real records and opens the selected vote", async () => {
    const user = userEvent.setup();
    renderAt("/fundingVote");
    const row = (await screen.findByText(vote.title)).closest("tr")!;
    expect(screen.getByText("Vote Title")).toBeInTheDocument();
    expect(
      within(row).getByText("Missing receipt on this device"),
    ).toBeInTheDocument();
    await user.click(within(row).getByRole("button", { name: "Vote" }));
    expect(
      await screen.findByRole("button", { name: "Yes" }),
    ).toBeInTheDocument();
    expect(core.get).toHaveBeenCalledWith(base);
    expect(screen.getByText(vote.description!)).toBeInTheDocument();
    expect(core.get).toHaveBeenCalledWith(apiPath);
  });

  it("shows that a tallied vote has no receipt saved on this device", async () => {
    core.get.mockResolvedValue({
      data: [{ ...vote, stage: "tallied", outcome: "pass" }],
    });
    renderAt("/fundingVote");

    const row = within((await screen.findByText(vote.title)).closest("tr")!);
    expect(row.getByText("Missing receipt on this device")).toBeVisible();
    expect(row.getByRole("button", { name: "See result" })).toBeEnabled();
  });

  it.each([
    { path: "/fundingVote", action: "Vote" },
    { path: "/fundingVote/manage", action: "End Voting" },
  ])(
    "keeps healthy votes usable when another status fails at $path",
    async ({ path, action }) => {
      guard.manage = true;
      const unavailable = {
        ...vote,
        voteId: "unavailable-vote",
        title: "Workshop materials",
        stage: "unavailable",
        fingerprint: "",
      };
      core.get.mockResolvedValue({ data: [unavailable, vote] });
      renderAt(path);

      const healthyRow = within(
        (await screen.findByText(vote.title)).closest("tr")!,
      );
      expect(healthyRow.getByRole("button", { name: action })).toBeEnabled();
      const failedRow = within(
        (await screen.findByText(unavailable.title)).closest("tr")!,
      );
      expect(failedRow.getByText("Status unavailable")).toBeVisible();
      expect(failedRow.getAllByRole("button")).toEqual([
        failedRow.getByRole("button", { name: "View" }),
      ]);
      expect(
        failedRow.queryByText("Missing receipt on this device"),
      ).toBeNull();
      expect(failedRow.queryByText("When ended by an admin")).toBeNull();
    },
  );

  it.each(["/fundingVote", "/fundingVote/manage"])(
    "shows the actual close time and orders votes by time at %s",
    async (path) => {
      guard.manage = true;
      const earlyClose = "2026-12-10T22:10:00.250Z";
      const expired = "2026-12-10T22:05:00.000Z";
      const scheduledClose = "2026-12-10T22:00:00.000Z";
      const plannedDeadline = "2026-12-10T23:00:00.000Z";
      const entries: Partial<FundingVote>[] = [
        {
          title: "Legacy",
          stage: "tallied",
          outcome: "pass",
          deadline: plannedDeadline,
        },
        {
          title: "Scheduled close",
          stage: "tallied",
          outcome: "pass",
          closedAt: scheduledClose,
          deadline: scheduledClose,
        },
        { title: "Later deadline", deadline: plannedDeadline },
        { title: "No deadline" },
        {
          title: "Upcoming registration",
          stage: "registration",
          deadline: scheduledClose,
        },
        { title: "Expired registration", stage: "expired", deadline: expired },
        {
          title: "Early close",
          stage: "closed",
          closedAt: earlyClose,
          deadline: plannedDeadline,
          eligibleOrgs: [],
        },
        { title: "Soonest deadline", deadline: expired },
      ];
      core.get.mockResolvedValue({
        data: entries.map((entry, i) => ({
          ...vote,
          ...entry,
          voteId: `vote-${i}`,
        })),
      });
      renderAt(path);

      const table = within(await screen.findByRole("table"));
      const titleCells = table
        .getAllByRole("row")
        .slice(1)
        .map((row) => within(row).getAllByRole("cell")[0].textContent);
      expect(titleCells).toEqual(
        [
          "Soonest deadline",
          "Later deadline",
          "No deadline",
          "Upcoming registration",
          "Early close",
          "Expired registration",
          "Scheduled close",
          "Legacy",
        ].map((title) => expect.stringContaining(title)),
      );
      expect(
        table.getByText(`${formatDateTime(earlyClose)} (Closed)`),
      ).toBeVisible();
      expect(
        table.getByText(`${formatDateTime(expired)} (Expired)`),
      ).toBeVisible();
      expect(
        table.getByText(`${formatDateTime(scheduledClose)} (Closed)`),
      ).toBeVisible();
      const legacy = within(table.getByRole("row", { name: /^Legacy/ }));
      expect(legacy.getByText("Closed")).toBeVisible();
      expect(legacy.queryByText(formatDateTime(plannedDeadline))).toBeNull();
    },
  );

  it("keeps the page visible when the Core voting endpoint is unavailable", async () => {
    core.get.mockRejectedValue(
      Object.assign(new AxiosError("Not found"), { response: { status: 404 } }),
    );
    renderAt("/fundingVote");

    expect(
      screen.getByRole("heading", { name: "Funding Votes" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(
        "Funding votes are unavailable in this environment.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Vote" })).toBeNull();
  });
});

describe("Funding vote detail", () => {
  it("does not give voting access based on roster or local ballots", async () => {
    core.get.mockResolvedValue({ data: { ...vote, eligibleOrgs: [] } });
    ballots.localBallots.mockReturnValue([ballot]);
    renderAt(detailPath);
    expect(
      await screen.findByText(/Only leads of participating/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Yes" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Download proof of vote" }),
    ).toBeNull();
    expect(ballots.submitBallot).not.toHaveBeenCalled();
    expect(ballots.preloadBallot).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "existing", authorityId: undefined },
    { kind: "new", authorityId: "621a2418-9ca9-4883-ae74-dc5d8e7232f5" },
  ])(
    "registers the public commitment for a $kind vote",
    async ({ authorityId }) => {
      const user = userEvent.setup();
      const registration = { ...vote, authorityId, stage: "registration" };
      core.get.mockResolvedValue({
        data: { ...registration, registeredOrgs: [] },
      });
      core.put.mockResolvedValue({ data: registration });
      ballots.prepareCredential.mockResolvedValue(vote.proposalBinding);
      renderAt(detailPath);

      await user.click(
        await screen.findByRole("button", { name: "Register this device" }),
      );
      expect(
        await screen.findByRole("button", { name: "Credential registered" }),
      ).toBeDisabled();
      expect(ballots.prepareCredential).toHaveBeenCalledWith(
        authorityId ?? vote.voteId,
        "S02",
      );
      expect(ballots.preloadBallot).not.toHaveBeenCalled();
      expect(core.put).toHaveBeenCalledWith(`${apiPath}/registration`, {
        orgId: "S02",
        commitment: vote.proposalBinding,
        authorityId,
      });
    },
  );

  it("submits through the anonymous ballot client after confirmation", async () => {
    const user = userEvent.setup();
    ballots.submitBallot.mockResolvedValue(ballot);
    renderAt(detailPath);

    await user.click(await screen.findByRole("button", { name: "Yes" }));
    expect(ballots.preloadBallot).toHaveBeenCalledWith(vote, "S02");
    expect(ballots.submitBallot).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Vote Yes");
    await user.click(
      within(dialog).getByRole("button", { name: "Submit vote" }),
    );

    expect(
      await screen.findByText("Your vote has been recorded"),
    ).toBeInTheDocument();
    expect(ballots.submitBallot).toHaveBeenCalledWith(vote, "S02", "yes");
    expect(core.post).not.toHaveBeenCalled();
    expect(makeProof(vote, ballot)).not.toHaveProperty("orgId");
    expect(
      screen.getByRole("button", { name: "Download proof of vote" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Download public record" }),
    ).toBeNull();
  });

  it("rejects a ballot confirmation for a superseded vote", async () => {
    const user = userEvent.setup();
    renderAt(detailPath);
    await user.click(await screen.findByRole("button", { name: "Yes" }));
    core.get.mockResolvedValue({
      data: { ...vote, authorityId: "621a2418-9ca9-4883-ae74-dc5d8e7232f5" },
    });
    const dialog = await screen.findByRole("dialog");
    await user.click(
      within(dialog).getByRole("button", { name: "Submit vote" }),
    );
    expect(
      await screen.findByText(
        "This vote has changed. Refresh the page to continue.",
      ),
    ).toBeVisible();
    expect(ballots.submitBallot).not.toHaveBeenCalled();
  });

  it.each([
    { viewer: "voter", eligible: true, hasReceipt: true },
    { viewer: "eligible nonvoter", eligible: true, hasReceipt: false },
    { viewer: "observer", eligible: false, hasReceipt: false },
  ])(
    "offers a public record after tallying to a $viewer",
    async ({ eligible, hasReceipt }) => {
      const user = userEvent.setup();
      const published = {
        ...vote,
        stage: "tallied",
        outcome: "pass",
        eligibleOrgs: eligible ? vote.eligibleOrgs : [],
      };
      core.get.mockResolvedValue({ data: published });
      ballots.localBallots.mockReturnValue(hasReceipt ? [ballot] : []);
      renderAt(detailPath);

      const downloads = within(
        await screen.findByRole("group", { name: "Vote downloads" }),
      );
      const proof = downloads.queryByRole("button", {
        name: "Download proof of vote",
      });
      if (hasReceipt) {
        expect(proof).toBeVisible();
      } else {
        expect(proof).toBeNull();
      }
      const record = downloads.getByRole("button", {
        name: "Download public record",
      });
      expect(record).toHaveAttribute("data-variant", "default");
      await user.click(record);
      expect(ballots.downloadFundingVote).toHaveBeenCalledExactlyOnceWith(
        published,
      );
    },
  );

  it("checks an uploaded proof with the real verification interface", async () => {
    const user = userEvent.setup();
    const published = { ...vote, stage: "tallied", outcome: "pass" };
    core.get.mockResolvedValue({ data: published });
    ballots.verifyFundingVote.mockResolvedValue({
      status: "SUCCESS",
      steps: [],
      checkedBallot: true,
      outcome: "pass",
    });
    renderAt(detailPath);

    const verification = await screen.findByRole("region", {
      name: "Verify your vote",
    });
    const input =
      verification.querySelector<HTMLInputElement>('input[type="file"]')!;
    const proof = new File(
      [JSON.stringify(makeProof(vote, ballot))],
      "proof.json",
      {
        type: "application/json",
      },
    );
    await user.upload(input, proof);
    expect(
      await within(verification).findByText("Your vote was counted"),
    ).toBeInTheDocument();
    expect(ballots.verifyFundingVote).toHaveBeenCalledWith(
      published,
      vote.fingerprint,
      JSON.stringify(ballot.acknowledgement),
    );
  });

  it("recomputes a downloaded public record in its own section", async () => {
    const user = userEvent.setup();
    const published = { ...vote, stage: "tallied", outcome: "pass" };
    core.get.mockResolvedValue({ data: published });
    ballots.verifyFundingVoteFiles.mockResolvedValue({
      status: "SUCCESS",
      steps: [],
      checkedBallot: false,
      outcome: "pass",
      resultComparison: { published: "pass", recomputed: "pass" },
    });
    renderAt(detailPath);

    const recomputation = await screen.findByRole("region", {
      name: "Recompute the result",
    });
    const card = within(recomputation);
    const recompute = card.getByRole("button", { name: "Recompute result" });
    expect(recompute).toBeDisabled();
    const files = [
      "election.json",
      "board.json",
      "capsule.bin",
      "result.json",
    ].map((name) => new File(["data"], name));
    const input = recomputation.querySelector<HTMLInputElement>(
      'input[type="file"][multiple]',
    )!;
    await user.upload(input, files);
    expect(recompute).toBeDisabled();
    await user.type(
      card.getByRole("textbox", { name: "Saved vote fingerprint" }),
      ` ${vote.fingerprint.toUpperCase()} `,
    );
    await user.click(recompute);

    expect(await card.findByText("Recomputed result")).toBeVisible();
    expect(card.getByText("Published result")).toBeVisible();
    expect(card.getAllByText("Pass", { exact: true })).toHaveLength(2);
    expect(card.getByText("The result is correct")).toBeVisible();
    expect(ballots.verifyFundingVoteFiles).toHaveBeenCalledExactlyOnceWith(
      published,
      vote.fingerprint,
      files,
    );
    expect(ballots.verifyFundingVote).not.toHaveBeenCalled();
  });

  it("keeps the fingerprint-only check in a separate collapsed section", async () => {
    const user = userEvent.setup();
    const published = { ...vote, stage: "tallied", outcome: "fail" };
    core.get.mockResolvedValue({ data: published });
    ballots.verifyFundingVote.mockResolvedValue({
      status: "SUCCESS",
      steps: [],
      checkedBallot: false,
      outcome: "fail",
    });
    renderAt(detailPath);

    const name = "Didn't vote? Verify the result another way";
    const fallback = await screen.findByRole("button", { name });
    expect(fallback).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByRole("textbox", { name: "Vote fingerprint" }),
    ).toBeNull();
    await user.click(fallback);
    const panel = within(await screen.findByRole("region", { name }));
    await user.type(
      await panel.findByRole("textbox", { name: "Vote fingerprint" }),
      vote.fingerprint,
    );
    await user.click(panel.getByRole("button", { name: "Verify result" }));

    expect(await panel.findByText("The result is correct")).toBeVisible();
    expect(
      panel.queryByRole("button", { name: "Download public record" }),
    ).toBeNull();
    expect(ballots.verifyFundingVote).toHaveBeenCalledExactlyOnceWith(
      published,
      vote.fingerprint,
      undefined,
    );
    expect(ballots.verifyFundingVoteFiles).not.toHaveBeenCalled();
  });

  it("recovers a saved ballot receipt after the vote closes", async () => {
    const user = userEvent.setup();
    const closed = { ...vote, stage: "closed" };
    core.get.mockResolvedValue({ data: closed });
    ballots.hasPendingBallot.mockReturnValue(true);
    ballots.recoverBallot.mockResolvedValue(ballot);
    renderAt(detailPath);

    await user.click(
      await screen.findByRole("button", { name: "Recover Vote Receipt" }),
    );
    expect(
      await screen.findByText("Your vote has been recorded"),
    ).toBeInTheDocument();
    expect(ballots.recoverBallot).toHaveBeenCalledExactlyOnceWith(
      closed,
      "S02",
    );
    expect(ballots.preloadBallot).not.toHaveBeenCalled();
    expect(ballots.submitBallot).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Yes" })).toBeNull();
  });
});

describe("Manage funding votes", () => {
  it("clears a refresh error on recovery and keeps a failed action visible", async () => {
    guard.manage = true;
    const user = userEvent.setup();
    core.get.mockRejectedValueOnce(new AxiosError("Rate limit exceeded."));
    const interval = vi.spyOn(globalThis, "setInterval");
    try {
      renderAt("/fundingVote/manage");
      expect(await screen.findByText("Rate limit exceeded.")).toBeVisible();
      const refresh = interval.mock.calls.find(
        ([, delay]) => delay === 10_000,
      )?.[0];
      if (typeof refresh !== "function") {
        throw new Error("Missing management refresh");
      }
      await act(async () => refresh());
      expect(await screen.findByText(vote.title)).toBeVisible();
      expect(screen.queryByText("Rate limit exceeded.")).toBeNull();

      const earlierRefresh = Promise.withResolvers<unknown>();
      core.get.mockReturnValueOnce(earlierRefresh.promise);
      await act(async () => {
        void refresh();
      });
      await act(async () => refresh());
      await act(async () =>
        earlierRefresh.reject(new AxiosError("Rate limit exceeded.")),
      );
      expect(screen.queryByText("Rate limit exceeded.")).toBeNull();

      core.post.mockRejectedValueOnce(new AxiosError("Could not end voting."));
      await user.click(screen.getByRole("button", { name: "End Voting" }));
      await user.click(
        within(await screen.findByRole("dialog")).getByRole("button", {
          name: "End Voting",
        }),
      );
      expect(await screen.findByText("Could not end voting.")).toBeVisible();
      await act(async () => refresh());
      expect(screen.getByText("Could not end voting.")).toBeVisible();
    } finally {
      interval.mockRestore();
    }
  });

  it("requires the funding vote manager role", () => {
    renderAt("/fundingVote/manage");
    expect(guard.roles).toHaveBeenCalledWith([AppRoles.FUNDING_VOTE_MANAGER]);
    expect(
      screen.queryByRole("heading", { name: "Manage Funding Votes" }),
    ).toBeNull();
  });

  it("starts registration with the organizations left in the multiselect", async () => {
    const user = userEvent.setup();
    guard.manage = true;
    core.post.mockResolvedValue({ data: { ...vote, stage: "registration" } });
    renderAt("/fundingVote/manage");

    await user.click(screen.getByRole("button", { name: "Create Vote" }));
    const dialog = within(await screen.findByRole("dialog"));
    const start = dialog.getByRole("button", { name: "Start Registration" });
    const title = dialog.getByRole("textbox", { name: "Vote Title" });
    const description = dialog.getByRole("textbox", {
      name: "Description (optional)",
    });
    expect(start).toBeDisabled();
    await user.click(title);
    await user.paste(" ");
    expect(start).toBeDisabled();
    await user.paste(vote.title);
    expect(start).toBeDisabled();

    const select = dialog.getByRole("combobox", {
      name: "Participating organizations",
    });
    const represented = orgName(tester);
    const other = orgName("S01");
    expect(
      await dialog.findByText(`You can represent: ${represented}`),
    ).toBeVisible();

    await user.click(select);
    await user.paste(other);
    await user.keyboard("{ArrowDown}{Enter}");
    await user.click(select);
    await user.paste("Tester (");
    await user.keyboard("{ArrowDown}{Enter}");
    await user.click(
      await dialog.findByRole("button", { name: `Remove ${other}` }),
    );
    expect(
      dialog.queryByRole("button", { name: `Remove ${other}` }),
    ).toBeNull();
    expect(
      dialog.getByRole("button", { name: `Remove ${represented}` }),
    ).toBeVisible();
    expect(start).toBeEnabled();

    await user.click(description);
    await user.paste(vote.description!);
    await user.click(start);
    expect(core.post).toHaveBeenCalledExactlyOnceWith(base, {
      voteId: expect.any(String),
      title: vote.title,
      description: vote.description,
      organizations: [tester],
      rule: vote.rule,
      deadline: null,
    });
  });

  it("submits one close request and refreshes the server result", async () => {
    const user = userEvent.setup();
    guard.manage = true;
    core.post.mockImplementation(async () => {
      const published = { ...vote, stage: "tallied", outcome: "pass" };
      core.get.mockResolvedValue({ data: [published] });
      return { data: published };
    });
    renderAt("/fundingVote/manage");
    await user.click(await screen.findByRole("button", { name: "End Voting" }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "End Voting",
      }),
    );
    expect(await screen.findByText("Passed")).toBeInTheDocument();
    expect(core.post).toHaveBeenCalledExactlyOnceWith(`${apiPath}/close`);
  });

  it("restarts expired preparation as a fresh registration", async () => {
    const user = userEvent.setup();
    guard.manage = true;
    const expired = { ...vote, stage: "expired", fingerprint: "" };
    const next = {
      ...vote,
      voteId: "new-vote",
      stage: "registration",
      restartedFrom: vote.voteId,
    };
    core.get.mockResolvedValue({ data: [expired] });
    core.post.mockImplementation(async () => {
      core.get.mockResolvedValue({ data: [expired, next] });
      return { data: next };
    });
    renderAt("/fundingVote/manage");

    await user.click(
      await screen.findByRole("button", { name: "Restart Vote" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText(/must register again/)).toBeInTheDocument();
    await user.click(
      dialog.getByRole("button", { name: "Start Registration" }),
    );
    expect(await screen.findByText("Registration")).toBeInTheDocument();
    expect(core.post).toHaveBeenCalledExactlyOnceWith(`${apiPath}/restart`, {
      deadline: null,
    });
    expect(screen.queryByRole("button", { name: "Restart Vote" })).toBeNull();
  });
});
