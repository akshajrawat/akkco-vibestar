// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { defaultSettings } from "../../../apps/core/domain";
import { RepositoryPage } from "../../../apps/desktop/features/repositories/RepositoryPage";
import type { Snapshot } from "../../../apps/desktop/lib/types";

afterEach(cleanup);

it("uses the cached catalog on open and displays the repositories returned by Sync GitHub", async () => {
  const project = {
    id: 1,
    full_name: "fixture/old-project",
    default_branch: "main",
    description: null,
    private: true,
  };

  const snapshot: Snapshot = {
    repositories: [],
    settings: defaultSettings,
    root: "/fixture",
    github: {
      status: {
        installed: true,
        connected: true,
        username: "fixture",
        version: "fixture",
        error: null,
      },
      clones: [],
      phase: null,
      last_sync: null,
      error: null,
    },
  };

  const rpc = vi.fn(async (method: string) => {
    if (method === "github.catalog") {
      return [project];
    }

    if (method === "github.sync") {
      return {
        ...snapshot.github,
        repositories: [{ ...project, full_name: "fixture/new-project" }],
      };
    }

    throw new Error(`Unexpected request ${method}`);
  });

  const refresh = vi.fn(async () => {});
  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  const view = render(<RepositoryPage snapshot={snapshot} refresh={refresh} />);
  await screen.findByText("fixture/old-project");

  fireEvent.click(screen.getByRole("button", { name: "Sync GitHub repositories" }));
  await screen.findByText("fixture/new-project");

  expect(screen.queryByText("fixture/old-project")).toBeNull();
  expect(rpc.mock.calls.map(([method]) => method)).toEqual(["github.catalog", "github.sync"]);

  view.rerender(<RepositoryPage snapshot={{ ...snapshot, github: undefined }} refresh={refresh} />);
  expect(screen.queryByText("fixture/new-project")).toBeNull();
});
