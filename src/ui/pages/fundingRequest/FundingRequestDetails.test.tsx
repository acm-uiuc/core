import React from "react";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { MantineProvider } from "@mantine/core";
import { UserResolverProvider } from "@ui/components/NameOptionalCard";
import FundingRequestDetails from "./FundingRequestDetails";
import {
  FundingRequestDetail,
  FundingRequestHistoryResponse,
  FundingRequestStatus,
} from "@common/types/fundingRequest";

const baseRequest: FundingRequestDetail = {
  requestId: "req-1",
  semesterId: "fa26",
  orgId: "C01",
  title: "Workshop pizza",
  description: "Pizza for our intro workshop.\nAbout 40 people.",
  requestedAmountCents: 12550,
  status: FundingRequestStatus.SUBMITTED,
  createdBy: "lead@illinois.edu",
  createdAt: "2026-11-01T15:00:00.000Z",
  updatedAt: "2026-11-01T15:00:00.000Z",
};

const history: FundingRequestHistoryResponse = [
  {
    status: FundingRequestStatus.SUBMITTED,
    createdAt: "2026-11-01T15:00:00.000Z",
    createdBy: "lead@illinois.edu",
    notes: "Request submitted.",
  },
  {
    status: FundingRequestStatus.APPROVED,
    createdAt: "2026-11-03T15:00:00.000Z",
    createdBy: "treasurer@illinois.edu",
    notes: "Approved, minus delivery fee.",
    amountCents: 10000,
  },
];

const renderDetails = (
  request: FundingRequestDetail,
  entries: FundingRequestHistoryResponse,
) =>
  render(
    <MemoryRouter>
      <MantineProvider
        withGlobalClasses
        withCssVariables
        forceColorScheme="light"
      >
        <UserResolverProvider resolutionDisabled>
          <FundingRequestDetails request={request} history={entries} />
        </UserResolverProvider>
      </MantineProvider>
    </MemoryRouter>,
  );

describe("FundingRequestDetails", () => {
  it("shows the request's details", () => {
    renderDetails(baseRequest, history);
    expect(
      screen.getByRole("heading", { name: "Workshop pizza" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Infrastructure Committee")).toBeInTheDocument();
    expect(screen.getByText("Fall 2026")).toBeInTheDocument();
    expect(screen.getByText("$125.50")).toBeInTheDocument();
    expect(screen.getByText("Not approved yet")).toBeInTheDocument();
    expect(screen.getByText(/About 40 people/)).toBeInTheDocument();
  });

  it("shows the approved amount once it is set", () => {
    renderDetails(
      {
        ...baseRequest,
        status: FundingRequestStatus.APPROVED,
        approvedAmountCents: 10000,
      },
      history,
    );
    expect(screen.getAllByText("$100.00").length).toBeGreaterThan(0);
    expect(screen.queryByText("Not approved yet")).not.toBeInTheDocument();
  });

  it("shows the history, including notes and amounts", () => {
    renderDetails(baseRequest, history);
    expect(screen.getByText("History")).toBeInTheDocument();
    expect(screen.getByText("Request submitted.")).toBeInTheDocument();
    expect(
      screen.getByText("Approved, minus delivery fee."),
    ).toBeInTheDocument();
    expect(screen.getByText("Amount: $100.00")).toBeInTheDocument();
  });

  it("says so when there is no history yet", () => {
    renderDetails(baseRequest, []);
    expect(screen.getByText("No history yet.")).toBeInTheDocument();
  });

  it("only shows 'Last updated' when the request was changed after creation", () => {
    renderDetails(baseRequest, history);
    expect(screen.queryByText("Last updated")).not.toBeInTheDocument();

    renderDetails(
      { ...baseRequest, updatedAt: "2026-11-05T15:00:00.000Z" },
      history,
    );
    expect(screen.getByText("Last updated")).toBeInTheDocument();
  });

  it("handles a request with no description", () => {
    renderDetails({ ...baseRequest, description: undefined }, history);
    expect(screen.getByText("No description provided.")).toBeInTheDocument();
  });
});
