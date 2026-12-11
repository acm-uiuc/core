import React, { useEffect } from "react";
import { render, screen, act } from "@testing-library/react";
import { vi } from "vitest";
import { MantineProvider } from "@mantine/core";
import userEvent from "@testing-library/user-event";
import { useNavigate } from "react-router-dom";
import NewFundingRequest, {
  buildFundingRequestPayload,
} from "./NewFundingRequest";
import { fundingRequestCreateSchema } from "@common/types/fundingRequest";

vi.mock("@ui/components/ManageableOrgsSelector", () => ({
  ManageableOrgsSelector: ({ label, onOrgsLoaded }: any) => {
    useEffect(() => {
      onOrgsLoaded?.(["C01"]);
    }, []);
    return <div>{label}</div>;
  },
}));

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
