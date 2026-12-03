import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { MantineProvider } from "@mantine/core";
import { vi } from "vitest";
import { AxiosError, AxiosHeaders } from "axios";
import { UserResolverProvider } from "@ui/components/NameOptionalCard";
import { ViewFundingRequestPage } from "./ViewFundingRequest.page";
import { FundingRequestStatus } from "@common/types/fundingRequest";

const mockGet = vi.fn();
vi.mock("@ui/util/api", () => ({
  useApi: () => ({ get: mockGet }),
}));
vi.mock("@ui/components/AuthGuard", () => ({
  AuthGuard: ({ children }: { children: React.ReactNode }) => <>{children}</>,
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
    await waitFor(() => expect(mockGet).toHaveBeenCalled());
    expect(
      screen.getByRole("link", { name: /All funding requests/ }),
    ).toHaveAttribute("href", "/fundingRequests");
  });
});
