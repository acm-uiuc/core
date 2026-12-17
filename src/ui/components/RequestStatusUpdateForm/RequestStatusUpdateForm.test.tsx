import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { vi } from "vitest";
import { RequestStatusUpdateForm } from "./index";

const options = [
  { value: "approved", label: "Approved" },
  { value: "denied", label: "Denied" },
];

const renderForm = (
  props: Partial<React.ComponentProps<typeof RequestStatusUpdateForm>> = {},
) => {
  const onSubmit = vi.fn().mockResolvedValue(undefined);
  render(
    <MantineProvider
      withGlobalClasses
      withCssVariables
      forceColorScheme="light"
    >
      <RequestStatusUpdateForm
        statusOptions={options}
        onSubmit={onSubmit}
        {...props}
      />
    </MantineProvider>,
  );
  return { onSubmit: (props.onSubmit as typeof onSubmit) ?? onSubmit };
};

const submitButton = () =>
  screen.getByRole("button", { name: "Submit Status Update" });

describe("RequestStatusUpdateForm", () => {
  it("can't submit until a status and a message are given", async () => {
    const user = userEvent.setup();
    renderForm();
    expect(submitButton()).toBeDisabled();

    await user.click(screen.getByPlaceholderText("Select new status"));
    await user.click(screen.getByText("Denied"));
    expect(submitButton()).toBeDisabled();

    await user.type(screen.getByLabelText(/Status Message/), "   ");
    expect(submitButton()).toBeDisabled();
  });

  it("submits the chosen status and trimmed message, then clears the form", async () => {
    const user = userEvent.setup();
    const { onSubmit } = renderForm();
    await user.click(screen.getByPlaceholderText("Select new status"));
    await user.click(screen.getByText("Denied"));
    await user.type(
      screen.getByLabelText(/Status Message/),
      "  Out of budget. ",
    );
    await user.click(submitButton());

    expect(onSubmit).toHaveBeenCalledWith({
      status: "denied",
      notes: "Out of budget.",
    });
    await waitFor(() =>
      expect(screen.queryByLabelText(/Status Message/)).not.toBeInTheDocument(),
    );
  });

  it("keeps what was typed when saving fails", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn().mockRejectedValue(new Error("nope"));
    renderForm({ onSubmit });
    await user.click(screen.getByPlaceholderText("Select new status"));
    await user.click(screen.getByText("Denied"));
    await user.type(screen.getByLabelText(/Status Message/), "Out of budget.");
    await user.click(submitButton());

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(screen.getByLabelText(/Status Message/)).toHaveValue(
      "Out of budget.",
    );
    expect(submitButton()).toBeEnabled();
  });

  it("shows extra fields for the chosen status and respects their validity", async () => {
    const user = userEvent.setup();
    renderForm({
      renderExtraFields: (status) =>
        status === "approved" ? <div>Amount field</div> : null,
      extraFieldsValid: (status) => status !== "approved",
    });
    await user.click(screen.getByPlaceholderText("Select new status"));
    await user.click(screen.getByText("Approved"));
    expect(screen.getByText("Amount field")).toBeInTheDocument();
    await user.type(screen.getByLabelText(/Status Message/), "Approved.");
    expect(submitButton()).toBeDisabled();
  });

  it("says the request is finalized when there are no next statuses", () => {
    renderForm({ statusOptions: [], finalizedMessage: "All done." });
    expect(screen.getByText("All done.")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Submit Status Update" }),
    ).not.toBeInTheDocument();
  });
});
