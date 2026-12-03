import React, { useEffect } from "react";
import { render, screen, act } from "@testing-library/react";
import { vi } from "vitest";
import { MantineProvider } from "@mantine/core";
import userEvent from "@testing-library/user-event";
import { useNavigate } from "react-router-dom";
import NewFundingRequest, {
  buildFundingRequestEditPayload,
  buildFundingRequestPayload,
} from "./NewFundingRequest";
import {
  fundingRequestCreateSchema,
  FundingRequestDetail,
  fundingRequestEditSchema,
  FundingRequestStatus,
} from "@common/types/fundingRequest";

vi.mock("@ui/components/ManageableOrgsSelector", () => ({
  ManageableOrgsSelector: ({
    label,
    value,
    disabled,
    showAllOrgs,
    onOrgsLoaded,
  }: any) => {
    useEffect(() => {
      onOrgsLoaded?.(["C01"]);
    }, []);
    return (
      <div>
        <span>{label}</span>
        <input
          data-testid="org-selector"
          data-show-all-orgs={showAllOrgs ? "true" : "false"}
          value={value ?? ""}
          disabled={disabled}
          readOnly
        />
      </div>
    );
  },
}));

const existing: FundingRequestDetail = {
  requestId: "req-1",
  semesterId: "fa26",
  orgId: "C01",
  title: "Hackathon pizza",
  description: "Pizza for 60 attendees at the fall hackathon.",
  requestedAmountCents: 45000,
  status: FundingRequestStatus.SUBMITTED,
  createdBy: "lead@illinois.edu",
  createdAt: "2026-10-20T12:00:00.000Z",
  updatedAt: "2026-10-20T12:00:00.000Z",
};

const renderComponent = async (createFundingRequest = vi.fn()) => {
  await act(async () => {
    render(
      <MantineProvider forceColorScheme="light">
        <NewFundingRequest createFundingRequest={createFundingRequest} />
      </MantineProvider>,
    );
  });
  return createFundingRequest;
};

describe("NewFundingRequest", () => {
  it("shows the request fields", async () => {
    await renderComponent();
    for (const label of [
      "Semester",
      "Organization",
      "Title",
      "Description",
      "Amount (USD)",
    ]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
  });

  it("does not submit an empty form", async () => {
    const create = await renderComponent();
    await userEvent.click(screen.getByText("Submit request"));
    expect(create).not.toHaveBeenCalled();
  });

  it("opens the new request's page after it's created", async () => {
    const navigate = vi.fn();
    vi.mocked(useNavigate).mockReturnValue(navigate);
    const create = await renderComponent(
      vi.fn().mockResolvedValue({ id: "req-1", status: "submitted" }),
    );
    await userEvent.type(
      screen.getByPlaceholderText("Hackathon pizza"),
      "Pizza",
    );
    await userEvent.type(
      screen.getByLabelText(/Description/),
      "Pizza for the fall hackathon.",
    );
    await userEvent.type(screen.getByLabelText(/Amount/), "45");
    await userEvent.click(screen.getByText("Submit request"));
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: "C01", requestedAmountCents: 4500 }),
    );
    expect(navigate).toHaveBeenCalledWith("/fundingRequests/req-1", {
      state: { justCreated: true },
    });
  });

  it("shows what's wrong under each field", async () => {
    await renderComponent();
    await userEvent.type(screen.getByPlaceholderText("Hackathon pizza"), "P");
    await userEvent.click(screen.getByText("Submit request"));
    expect(
      await screen.findByText("Title must have at least 2 characters"),
    ).toBeVisible();
    expect(
      screen.getByText("Description must have at least 10 characters"),
    ).toBeVisible();
    expect(screen.getByText("Amount must be greater than $0")).toBeVisible();
  });

  it("builds a valid payload with the amount in cents", () => {
    const payload = buildFundingRequestPayload({
      semesterId: "fa26",
      orgId: "C01",
      title: " Hackathon pizza ",
      description: "Pizza for 60 attendees at the fall hackathon.",
      amountDollars: 450.1,
    });
    expect(payload).toEqual({
      semesterId: "fa26",
      orgId: "C01",
      title: "Hackathon pizza",
      description: "Pizza for 60 attendees at the fall hackathon.",
      requestedAmountCents: 45010,
    });
    expect(fundingRequestCreateSchema.safeParse(payload).success).toBe(true);
  });
});

describe("NewFundingRequest in edit mode", () => {
  const renderEdit = async (editFundingRequest = vi.fn()) => {
    await act(async () => {
      render(
        <MantineProvider forceColorScheme="light">
          <NewFundingRequest
            initialValues={existing}
            editFundingRequest={editFundingRequest}
          />
        </MantineProvider>,
      );
    });
    return editFundingRequest;
  };

  it("fills in the request and locks semester and org", async () => {
    await renderEdit();
    expect(screen.getByDisplayValue("Hackathon pizza")).toBeVisible();
    expect(screen.getByDisplayValue("$450.00")).toBeVisible();
    const org = screen.getByTestId("org-selector");
    expect(org).toHaveValue("C01");
    expect(org).toBeDisabled();
    expect(org).toHaveAttribute("data-show-all-orgs", "true");
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
  });

  it("still shows the semester of a request from an earlier semester", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-08-20T12:00:00.000Z"));
    try {
      await renderEdit();
      expect(screen.getByDisplayValue("Fall 2026")).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("limits the reason to the 500 characters the API accepts", async () => {
    await renderEdit();
    expect(screen.getByLabelText(/Reason for edit/)).toHaveAttribute(
      "maxLength",
      "500",
    );
  });

  it("does not save without a reason", async () => {
    const edit = await renderEdit();
    await userEvent.type(screen.getByDisplayValue("Hackathon pizza"), "!");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(edit).not.toHaveBeenCalled();
  });

  it("saves only the changed fields with the reason", async () => {
    const edit = await renderEdit(vi.fn().mockResolvedValue(undefined));
    await userEvent.type(
      screen.getByDisplayValue("Hackathon pizza"),
      " and drinks",
    );
    await userEvent.type(
      screen.getByLabelText(/Reason for edit/),
      "Added drinks.",
    );
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(edit).toHaveBeenCalledWith({
      title: "Hackathon pizza and drinks",
      reason: "Added drinks.",
    });
  });
});

describe("buildFundingRequestEditPayload", () => {
  it("sends only changed fields, with the amount in cents", () => {
    const payload = buildFundingRequestEditPayload(
      existing,
      {
        semesterId: "fa26",
        orgId: "C01",
        title: " Hackathon pizza ",
        description: "Pizza and drinks for 80 attendees at the hackathon.",
        amountDollars: 520.1,
      },
      " More people signed up. ",
    );
    expect(payload).toEqual({
      description: "Pizza and drinks for 80 attendees at the hackathon.",
      requestedAmountCents: 52010,
      reason: "More people signed up.",
    });
    expect(fundingRequestEditSchema.safeParse(payload).success).toBe(true);
  });
});
