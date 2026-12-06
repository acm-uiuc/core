import React from "react";
import { render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import { AuthGuard } from "./index";

vi.mock("@ui/util/api", () => ({
  useApi: () => ({ get: vi.fn() }),
}));

describe("AuthGuard", () => {
  it("renders children instead of the skeleton when no roles are required", async () => {
    render(
      <MantineProvider>
        <AuthGuard
          resourceDef={{ service: "core", validRoles: [] }}
          isAppShell={false}
          loadingSkeleton={<div>loading</div>}
        >
          <div>open to everyone</div>
        </AuthGuard>
      </MantineProvider>,
    );
    expect(await screen.findByText("open to everyone")).toBeInTheDocument();
    expect(screen.queryByText("loading")).not.toBeInTheDocument();
  });
});
