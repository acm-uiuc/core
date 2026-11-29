import React from "react";
import { render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { UserResolverProvider } from "@ui/components/NameOptionalCard";
import { RequestHistoryTimeline, RequestHistoryItem } from "./index";

const renderTimeline = (items: RequestHistoryItem[]) =>
  render(
    <MantineProvider
      withGlobalClasses
      withCssVariables
      forceColorScheme="light"
    >
      <UserResolverProvider resolutionDisabled>
        <RequestHistoryTimeline items={items} />
      </UserResolverProvider>
    </MantineProvider>,
  );

describe("RequestHistoryTimeline", () => {
  it("shows each entry's label, notes and extra content in order", () => {
    renderTimeline([
      {
        key: "1",
        label: "Submitted",
        color: "blue",
        icon: null,
        createdBy: "lead@illinois.edu",
        createdAt: "2026-11-01T15:00:00.000Z",
        notes: "Request submitted.",
      },
      {
        key: "2",
        label: "Approved",
        color: "green",
        icon: null,
        notes: "Looks good.",
        extra: <span>Amount: $100.00</span>,
      },
    ]);

    const submitted = screen.getByText("Submitted");
    const approved = screen.getByText("Approved");
    expect(
      submitted.compareDocumentPosition(approved) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByText("Request submitted.")).toBeInTheDocument();
    expect(screen.getByText("Looks good.")).toBeInTheDocument();
    expect(screen.getByText("Amount: $100.00")).toBeInTheDocument();
  });

  it("skips optional parts that are missing", () => {
    renderTimeline([
      { key: "1", label: "Created", color: "black", icon: null },
    ]);
    expect(screen.getByText("Created")).toBeInTheDocument();
    // No timestamp means no relative-time text like "x days ago".
    expect(screen.queryByText(/ago|in /)).not.toBeInTheDocument();
  });
});
