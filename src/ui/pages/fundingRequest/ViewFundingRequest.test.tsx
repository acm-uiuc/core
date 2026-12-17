import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { MantineProvider } from "@mantine/core";
import { vi } from "vitest";
import { AxiosError, AxiosHeaders } from "axios";
import { UserResolverProvider } from "@ui/components/NameOptionalCard";
import { ViewFundingRequestPage } from "./ViewFundingRequest.page";
import { FundingRequestStatus } from "@common/types/fundingRequest";
import { AppRoles } from "@common/roles";
import { getUserRoles } from "@ui/components/AuthGuard";

const mockGet = vi.fn();
const mockPatch = vi.fn();
const mockPost = vi.fn();
vi.mock("@ui/util/api", () => ({
  useApi: () => ({ get: mockGet, patch: mockPatch, post: mockPost }),
}));

const auth = vi.hoisted(() => ({
  orgRolesFromLogin: [] as { org: string; role: string }[],
  cache: null as { org: string; role: string }[] | null,
}));
vi.mock("@ui/components/AuthGuard", async () => {
  const { useEffect, useState } = await import("react");
  return {
    AuthGuard: ({ children }: { children: React.ReactNode }) => {
      const [ready, setReady] = useState(false);
      useEffect(() => {
        const timer = setTimeout(() => {
          auth.cache = auth.orgRolesFromLogin;
          setReady(true);
        }, 50);
        return () => clearTimeout(timer);
      }, []);
      return ready ? <>{children}</> : null;
    },
    getUserRoles: vi.fn().mockResolvedValue([]),
    getCoreOrgRoles: vi.fn(async () => auth.cache),
  };
});

vi.mock("@ui/components/ManageableOrgsSelector", () => ({
  ManageableOrgsSelector: ({ label, value }: any) => (
    <div>
      {label}: {value}
    </div>
  ),
}));

vi.mock("@mantine/core", async () => {
  const actual = await vi.importActual("@mantine/core");
  return {
    ...actual,
    Modal: ({ children, opened, title }: any) =>
      opened ? (
        <div role="dialog">
          <h2>{title}</h2>
          <div>{children}</div>
        </div>
      ) : null,
  };
});

vi.mock("@mantine/notifications", () => ({
  notifications: { show: vi.fn() },
}));

const requestData = {
  requestId: "req-1",
  semesterId: "fa26",
  orgId: "C01",
  title: "Workshop pizza",
  description: "Pizza for our workshop.",
  requestedAmountCents: 12550,
  status: FundingRequestStatus.SUBMITTED,
  createdBy: "lead@illinois.edu",
  createdAt: "2026-11-01T15:00:00.000Z",
};
const historyData = [
  {
    status: FundingRequestStatus.SUBMITTED,
    createdAt: "2026-11-01T15:00:00.000Z",
    createdBy: "lead@illinois.edu",
    notes: "Request submitted.",
  },
];

const httpError = (status: number) =>
  new AxiosError("failed", String(status), undefined, undefined, {
    status,
    statusText: "",
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: {},
  });

const mockSuccess = () =>
  mockGet.mockImplementation(async (url: string) => ({
    data: url.endsWith("/history") ? historyData : requestData,
  }));

const renderPage = (state?: { justCreated: boolean }) =>
  render(
    <MemoryRouter
      initialEntries={[{ pathname: "/fundingRequests/req-1", state }]}
    >
      <MantineProvider
        withGlobalClasses
        withCssVariables
        forceColorScheme="light"
      >
        <UserResolverProvider resolutionDisabled>
          <Routes>
            <Route
              path="/fundingRequests/:requestId"
              element={<ViewFundingRequestPage />}
            />
          </Routes>
        </UserResolverProvider>
      </MantineProvider>
    </MemoryRouter>,
  );

describe("ViewFundingRequestPage", () => {
  beforeEach(() => {
    mockGet.mockReset();
    auth.orgRolesFromLogin = [];
    auth.cache = null;
  });

  it("loads the request and its history using the ID from the URL", async () => {
    mockSuccess();
    renderPage();

    expect(await screen.findByText("Workshop pizza")).toBeInTheDocument();
    expect(screen.getByText("Request submitted.")).toBeInTheDocument();
    expect(mockGet).toHaveBeenCalledWith("/api/v1/fundingRequests/req-1");
    expect(mockGet).toHaveBeenCalledWith(
      "/api/v1/fundingRequests/req-1/history",
    );
  });

  it("shows 'not found' when the API returns 404", async () => {
    mockGet.mockRejectedValue(httpError(404));
    renderPage();
    expect(
      await screen.findByText("Funding request not found"),
    ).toBeInTheDocument();
    expect(mockGet).toHaveBeenCalledTimes(2);
  });

  it("retries once when a just-created request isn't found yet", async () => {
    mockSuccess();
    mockGet
      .mockRejectedValueOnce(httpError(404))
      .mockRejectedValueOnce(httpError(404));
    renderPage({ justCreated: true });
    expect(
      await screen.findByText("Workshop pizza", {}, { timeout: 3000 }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Funding request not found")).toBeNull();
  });

  it("shows an error for other failures", async () => {
    mockGet.mockRejectedValue(httpError(500));
    renderPage();
    expect(
      await screen.findByText(
        "Could not load this funding request. Please try again later.",
      ),
    ).toBeInTheDocument();
  });

  it("has a link back to the list", async () => {
    mockSuccess();
    renderPage();
    expect(
      await screen.findByRole("link", { name: /All funding requests/ }),
    ).toHaveAttribute("href", "/fundingRequests");
  });
});

describe("ViewFundingRequestPage editing", () => {
  const editHistory = [
    ...historyData,
    {
      status: FundingRequestStatus.EDITED,
      createdAt: "2026-11-02T15:00:00.000Z",
      createdBy: "lead@illinois.edu",
      notes: "Fixed the amount.",
      diff: { requestedAmountCents: { old: 10000, new: 12550 } },
    },
  ];

  const mockData = (overrides: Record<string, unknown> = {}) =>
    mockGet.mockImplementation(async (url: string) => ({
      data: url.endsWith("/history")
        ? editHistory
        : { ...requestData, ...overrides },
    }));

  const leadOf = (org: string) => {
    auth.orgRolesFromLogin = [{ org, role: "LEAD" }];
  };

  beforeEach(() => {
    mockGet.mockReset();
    mockPatch.mockReset();
    auth.orgRolesFromLogin = [];
    auth.cache = null;
    mockData();
  });

  it("lets a lead of the org edit an open request", async () => {
    leadOf("C01");
    renderPage();
    expect(await screen.findByText("This request is editable")).toBeVisible();
    expect(screen.getByDisplayValue("Workshop pizza")).toBeVisible();
    expect(screen.getByLabelText(/Reason for edit/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeVisible();
  });

  it("is read-only for someone who doesn't lead the org", async () => {
    leadOf("S01");
    renderPage();
    expect(await screen.findByText("Pizza for our workshop.")).toBeVisible();
    expect(screen.queryByText("This request is editable")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });

  it("is read-only once the request is approved", async () => {
    leadOf("C01");
    mockData({
      status: FundingRequestStatus.APPROVED,
      approvedAmountCents: 10000,
    });
    renderPage();
    expect(await screen.findByText("$100.00")).toBeVisible();
    expect(screen.queryByText("This request is editable")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });

  it("saves only what changed, with the reason, and reloads the request", async () => {
    leadOf("C01");
    mockPatch.mockResolvedValue({ data: { id: "req-1" } });
    renderPage();
    const title = await screen.findByDisplayValue("Workshop pizza");
    await userEvent.type(title, " and drinks");
    await userEvent.type(
      screen.getByLabelText(/Reason for edit/),
      "Added drinks.",
    );
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() =>
      expect(mockPatch).toHaveBeenCalledWith("/api/v1/fundingRequests/req-1", {
        title: "Workshop pizza and drinks",
        reason: "Added drinks.",
      }),
    );
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(4));
  });

  it("can't save until something changes", async () => {
    leadOf("C01");
    renderPage();
    expect(
      await screen.findByRole("button", { name: "Save changes" }),
    ).toBeDisabled();
  });

  it("keeps the request on screen if the reload after saving fails", async () => {
    leadOf("C01");
    mockPatch.mockResolvedValue({ data: { id: "req-1" } });
    renderPage();
    const title = await screen.findByDisplayValue("Workshop pizza");
    mockGet.mockRejectedValue(httpError(500));
    await userEvent.type(title, " and drinks");
    await userEvent.type(
      screen.getByLabelText(/Reason for edit/),
      "Added drinks.",
    );
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(4));
    expect(
      screen.queryByText(/Could not load this funding request/),
    ).toBeNull();
    expect(screen.getByText("This request is editable")).toBeVisible();
  });

  it("shows the old and new values of an edit", async () => {
    renderPage();
    expect(await screen.findByText("Edited")).toBeVisible();
    expect(screen.getByText("Fixed the amount.")).toBeVisible();
    await userEvent.click(screen.getByText("More details"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Edit details");
    expect(dialog).toHaveTextContent("$100.00");
    expect(dialog).toHaveTextContent("$125.50");
  });
});

describe("ViewFundingRequestPage treasurer view", () => {
  const mockData = (overrides: Record<string, unknown> = {}) =>
    mockGet.mockImplementation(async (url: string) => ({
      data: url.endsWith("/history")
        ? historyData
        : { ...requestData, ...overrides },
    }));

  const asTreasurer = () =>
    vi.mocked(getUserRoles).mockResolvedValue([AppRoles.FUNDING_REQUEST_ADMIN]);

  beforeEach(() => {
    mockGet.mockReset();
    mockPatch.mockReset();
    mockPost.mockReset();
    auth.orgRolesFromLogin = [];
    auth.cache = null;
    vi.mocked(getUserRoles).mockResolvedValue([]);
    mockData();
  });

  afterAll(() => {
    vi.mocked(getUserRoles).mockResolvedValue([]);
  });

  it("shows the treasurer an Update Status section", async () => {
    asTreasurer();
    renderPage();
    expect(await screen.findByText("Update Status")).toBeVisible();
  });

  it("hides Update Status from everyone else, including org leads", async () => {
    auth.orgRolesFromLogin = [{ org: "C01", role: "LEAD" }];
    vi.mocked(getUserRoles).mockResolvedValue([
      AppRoles.FUNDING_REQUEST_VIEW_ALL,
      AppRoles.AT_LEAST_ONE_ORG_MANAGER,
    ]);
    renderPage();
    expect(await screen.findByText("This request is editable")).toBeVisible();
    expect(screen.queryByText("Update Status")).toBeNull();
  });

  it("lets the treasurer edit a request from an org they don't lead", async () => {
    asTreasurer();
    renderPage();
    expect(await screen.findByText("This request is editable")).toBeVisible();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeVisible();
  });

  it("submits a status change and reloads the request", async () => {
    asTreasurer();
    mockPost.mockResolvedValue({ data: { id: "req-1", status: "denied" } });
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Update Status");
    await user.click(screen.getByPlaceholderText("Select new status"));
    await user.click(
      screen.getByRole("option", { name: "Denied", hidden: true }),
    );
    await user.type(screen.getByLabelText(/Status Message/), "Out of budget.");
    await user.click(
      screen.getByRole("button", { name: "Submit Status Update" }),
    );

    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith(
        "/api/v1/fundingRequests/req-1/status",
        { status: FundingRequestStatus.DENIED, notes: "Out of budget." },
      ),
    );
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(4));
  });

  it("keeps the treasurer's message if the status update fails", async () => {
    asTreasurer();
    mockPost.mockRejectedValue(httpError(409));
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Update Status");
    await user.click(screen.getByPlaceholderText("Select new status"));
    await user.click(
      screen.getByRole("option", { name: "Denied", hidden: true }),
    );
    await user.type(screen.getByLabelText(/Status Message/), "Out of budget.");
    await user.click(
      screen.getByRole("button", { name: "Submit Status Update" }),
    );

    await waitFor(() => expect(mockPost).toHaveBeenCalled());
    expect(screen.getByLabelText(/Status Message/)).toHaveValue(
      "Out of budget.",
    );
    expect(mockGet).toHaveBeenCalledTimes(2);
  });

  it("shows a finalized message once a request is paid", async () => {
    asTreasurer();
    mockData({ status: FundingRequestStatus.PAID, approvedAmountCents: 10000 });
    renderPage();
    expect(await screen.findByText(/has been finalized/)).toBeVisible();
  });
});

describe("ViewFundingRequestPage withdrawing", () => {
  const mockData = (overrides: Record<string, unknown> = {}) =>
    mockGet.mockImplementation(async (url: string) => ({
      data: url.endsWith("/history")
        ? historyData
        : { ...requestData, ...overrides },
    }));

  const withdrawButton = () =>
    screen.queryByRole("button", { name: "Withdraw funding request" });

  beforeEach(() => {
    mockGet.mockReset();
    mockPost.mockReset();
    auth.orgRolesFromLogin = [];
    auth.cache = null;
    vi.mocked(getUserRoles).mockResolvedValue([]);
    mockData();
  });

  it("lets a lead of the org withdraw an open request", async () => {
    auth.orgRolesFromLogin = [{ org: "C01", role: "LEAD" }];
    renderPage();
    await screen.findByText("This request is editable");
    expect(withdrawButton()).toBeVisible();
  });

  it("doesn't offer withdraw to someone who doesn't lead the org", async () => {
    auth.orgRolesFromLogin = [{ org: "S01", role: "LEAD" }];
    renderPage();
    await screen.findByText("Pizza for our workshop.");
    expect(withdrawButton()).toBeNull();
  });

  it("doesn't offer withdraw to the treasurer", async () => {
    vi.mocked(getUserRoles).mockResolvedValue([AppRoles.FUNDING_REQUEST_ADMIN]);
    renderPage();
    await screen.findByText("Update Status");
    expect(withdrawButton()).toBeNull();
  });

  it("doesn't offer withdraw once the request is approved", async () => {
    auth.orgRolesFromLogin = [{ org: "C01", role: "LEAD" }];
    mockData({
      status: FundingRequestStatus.APPROVED,
      approvedAmountCents: 10000,
    });
    renderPage();
    await screen.findByText("$100.00");
    expect(withdrawButton()).toBeNull();
  });

  it("withdraws with a reason and reloads the request", async () => {
    auth.orgRolesFromLogin = [{ org: "C01", role: "LEAD" }];
    mockPost.mockResolvedValue({ data: { id: "req-1", status: "withdrawn" } });
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("This request is editable");
    await user.click(withdrawButton()!);
    await user.type(
      screen.getByLabelText(/Reason for withdrawing/),
      "The event was canceled.",
    );
    await user.click(screen.getByRole("button", { name: "Withdraw" }));

    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith(
        "/api/v1/fundingRequests/req-1/withdraw",
        { reason: "The event was canceled." },
      ),
    );
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(4));
  });
});
