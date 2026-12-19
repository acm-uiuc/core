import React from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { vi } from "vitest";
import { EditDiffDetails, formatDiffValue } from "./index";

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

const renderDetails = (props: React.ComponentProps<typeof EditDiffDetails>) =>
  render(
    <MantineProvider forceColorScheme="light">
      <EditDiffDetails {...props} />
    </MantineProvider>,
  );

describe("EditDiffDetails", () => {
  it("shows each changed field's old and new value once opened", async () => {
    renderDetails({
      diff: { title: { old: "Pizza", new: "Pizza and drinks" } },
      fieldLabels: { title: "Title" },
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    await userEvent.click(screen.getByText("More details"));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("Edit details");
    expect(dialog).toHaveTextContent("Title:");
    expect(dialog).toHaveTextContent("Pizza and drinks");
  });

  it("uses the page's own formatting when given", async () => {
    renderDetails({
      diff: { amount: { old: 100, new: 250 } },
      fieldLabels: { amount: "Amount" },
      formatValue: (_field, value) => `$${value}`,
    });
    await userEvent.click(screen.getByText("More details"));
    expect(screen.getByRole("dialog")).toHaveTextContent("$250");
  });
});

describe("formatDiffValue", () => {
  it("formats empty values, booleans and dates for reading", () => {
    expect(formatDiffValue(null)).toBe("(not set)");
    expect(formatDiffValue("")).toBe("(not set)");
    expect(formatDiffValue(true)).toBe("Yes");
    expect(formatDiffValue(12)).toBe("12");
    expect(formatDiffValue("2026-11-01T15:00:00.000Z")).toContain("2026");
    expect(formatDiffValue("plain text")).toBe("plain text");
  });
});
