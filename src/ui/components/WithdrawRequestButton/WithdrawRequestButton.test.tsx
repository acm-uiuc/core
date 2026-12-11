import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { vi } from "vitest";
import { WithdrawRequestButton } from "./index";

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

const renderButton = (onWithdraw = vi.fn().mockResolvedValue(undefined)) => {
  render(
    <MantineProvider
      withGlobalClasses
      withCssVariables
      forceColorScheme="light"
    >
      <WithdrawRequestButton
        onWithdraw={onWithdraw}
        requestNoun="funding request"
      />
    </MantineProvider>,
  );
  return onWithdraw;
};

const openDialog = (user: ReturnType<typeof userEvent.setup>) =>
  user.click(screen.getByRole("button", { name: "Withdraw funding request" }));

describe("WithdrawRequestButton", () => {
  it("asks for confirmation before withdrawing", async () => {
    const user = userEvent.setup();
    const onWithdraw = renderButton();
    expect(screen.queryByRole("dialog")).toBeNull();
    await openDialog(user);
    expect(screen.getByRole("dialog")).toBeVisible();
    expect(screen.getByText("Withdraw this funding request?")).toBeVisible();
    expect(onWithdraw).not.toHaveBeenCalled();
  });

  it("requires a reason", async () => {
    const user = userEvent.setup();
    renderButton();
    await openDialog(user);
    const confirm = screen.getByRole("button", { name: "Withdraw" });
    expect(confirm).toBeDisabled();
    await user.type(screen.getByLabelText(/Reason for withdrawing/), "   ");
    expect(confirm).toBeDisabled();
  });

  it("withdraws with the trimmed reason and closes", async () => {
    const user = userEvent.setup();
    const onWithdraw = renderButton();
    await openDialog(user);
    await user.type(
      screen.getByLabelText(/Reason for withdrawing/),
      "  The event was canceled. ",
    );
    await user.click(screen.getByRole("button", { name: "Withdraw" }));
    expect(onWithdraw).toHaveBeenCalledWith("The event was canceled.");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("stays open with the reason if withdrawing fails", async () => {
    const user = userEvent.setup();
    const onWithdraw = renderButton(vi.fn().mockRejectedValue(new Error("no")));
    await openDialog(user);
    await user.type(
      screen.getByLabelText(/Reason for withdrawing/),
      "The event was canceled.",
    );
    await user.click(screen.getByRole("button", { name: "Withdraw" }));
    await waitFor(() => expect(onWithdraw).toHaveBeenCalled());
    expect(screen.getByRole("dialog")).toBeVisible();
    expect(screen.getByLabelText(/Reason for withdrawing/)).toHaveValue(
      "The event was canceled.",
    );
  });

  it("cancel closes without withdrawing and clears the reason", async () => {
    const user = userEvent.setup();
    const onWithdraw = renderButton();
    await openDialog(user);
    await user.type(screen.getByLabelText(/Reason for withdrawing/), "Oops");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onWithdraw).not.toHaveBeenCalled();
    await openDialog(user);
    expect(screen.getByLabelText(/Reason for withdrawing/)).toHaveValue("");
  });
});
