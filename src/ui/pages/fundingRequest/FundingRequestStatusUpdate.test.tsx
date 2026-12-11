import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { vi } from "vitest";
import FundingRequestStatusUpdate from "./FundingRequestStatusUpdate";
import {
  FundingRequestDetail,
  FundingRequestStatus,
} from "@common/types/fundingRequest";

const baseRequest: FundingRequestDetail = {
  requestId: "req-1",
  semesterId: "fa26",
  orgId: "C01",
  title: "Hackathon pizza",
  requestedAmountCents: 45000,
  status: FundingRequestStatus.SUBMITTED,
  createdBy: "lead@illinois.edu",
  createdAt: "2026-11-01T15:00:00.000Z",
};

const renderSection = (status: FundingRequestStatus) => {
  const onUpdateStatus = vi.fn().mockResolvedValue(undefined);
  render(
    <MantineProvider
      withGlobalClasses
      withCssVariables
      forceColorScheme="light"
    >
      <FundingRequestStatusUpdate
        request={{ ...baseRequest, status }}
        onUpdateStatus={onUpdateStatus}
      />
    </MantineProvider>,
  );
  return onUpdateStatus;
};

const openStatusPicker = (user: ReturnType<typeof userEvent.setup>) =>
  user.click(screen.getByPlaceholderText("Select new status"));

describe("FundingRequestStatusUpdate", () => {
  it.each([
    [FundingRequestStatus.SUBMITTED, ["Approved", "Denied", "Needs update"]],
    [FundingRequestStatus.NEEDS_UPDATE, ["Approved", "Denied"]],
    [FundingRequestStatus.APPROVED, ["Paid"]],
  ])(
    "from %s, offers only the allowed next statuses",
    async (status, expected) => {
      const user = userEvent.setup();
      renderSection(status);
      await openStatusPicker(user);
      const options = screen
        .getAllByRole("option", { hidden: true })
        .map((o) => o.textContent);
      expect(options).toEqual(expected);
    },
  );

  it.each([FundingRequestStatus.DENIED, FundingRequestStatus.PAID])(
    "shows a finalized message for a %s request",
    (status) => {
      renderSection(status);
      expect(screen.getByText(/has been finalized/)).toBeInTheDocument();
    },
  );

  it("asks for an approved amount only when approving, defaulting to the full amount", async () => {
    const user = userEvent.setup();
    renderSection(FundingRequestStatus.SUBMITTED);
    await openStatusPicker(user);
    await user.click(screen.getByText("Denied"));
    expect(screen.queryByLabelText(/Approved Amount/)).not.toBeInTheDocument();

    await openStatusPicker(user);
    await user.click(screen.getByText("Approved"));
    expect(screen.getByLabelText(/Approved Amount/)).toHaveValue("$450.00");
  });

  it("sends an approval with the amount in cents", async () => {
    const user = userEvent.setup();
    const onUpdateStatus = renderSection(FundingRequestStatus.SUBMITTED);
    await openStatusPicker(user);
    await user.click(screen.getByText("Approved"));
    const amount = screen.getByLabelText(/Approved Amount/);
    await user.clear(amount);
    await user.type(amount, "400.50");
    await user.type(
      screen.getByLabelText(/Status Message/),
      "Approved, minus delivery.",
    );
    await user.click(
      screen.getByRole("button", { name: "Submit Status Update" }),
    );

    await waitFor(() =>
      expect(onUpdateStatus).toHaveBeenCalledWith({
        status: FundingRequestStatus.APPROVED,
        notes: "Approved, minus delivery.",
        approvedAmountCents: 40050,
      }),
    );
  });

  it("won't approve more than was requested", async () => {
    const user = userEvent.setup();
    renderSection(FundingRequestStatus.SUBMITTED);
    await openStatusPicker(user);
    await user.click(screen.getByText("Approved"));
    const amount = screen.getByLabelText(/Approved Amount/);
    await user.clear(amount);
    await user.type(amount, "500");
    await user.type(screen.getByLabelText(/Status Message/), "Approved.");
    expect(
      screen.getByText(/Can't be more than the \$450.00 requested/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Submit Status Update" }),
    ).toBeDisabled();
  });

  it("sends a denial without an amount", async () => {
    const user = userEvent.setup();
    const onUpdateStatus = renderSection(FundingRequestStatus.SUBMITTED);
    await openStatusPicker(user);
    await user.click(screen.getByText("Denied"));
    await user.type(screen.getByLabelText(/Status Message/), "Out of budget.");
    await user.click(
      screen.getByRole("button", { name: "Submit Status Update" }),
    );

    await waitFor(() =>
      expect(onUpdateStatus).toHaveBeenCalledWith({
        status: FundingRequestStatus.DENIED,
        notes: "Out of budget.",
      }),
    );
  });
});
