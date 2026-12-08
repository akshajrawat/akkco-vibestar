// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { defaultSettings, now, type Repository } from "../../../apps/core/domain";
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
  expect(screen.queryByRole("region", { name: /Local repositories/ })).toBeNull();
  expect(screen.queryByRole("region", { name: /Docker workspaces/ })).toBeNull();
  expect(screen.getByRole("button", { name: "Add repository" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Sync GitHub repositories" }));
  await screen.findByText("fixture/new-project");

  expect(screen.queryByText("fixture/old-project")).toBeNull();
  expect(rpc.mock.calls.map(([method]) => method)).toEqual(["github.catalog", "github.sync"]);

  view.rerender(<RepositoryPage snapshot={{ ...snapshot, github: undefined }} refresh={refresh} />);
  expect(screen.queryByText("fixture/new-project")).toBeNull();
});

it("groups repositories into Local repositories, Docker workspaces, and GitHub repositories", async () => {
  const localRepo: Repository = {
    id: crypto.randomUUID(),
    owner: "fixture",
    name: "local-app",
    upstream_url: "",
    origin_url: null,
    base_branch: "main",
    source: "imported",
    connected: true,
    path: "/fixture/local-app",
    last_fetched: null,
    created_at: now(),
  };

  const managedRepo: Repository = {
    id: crypto.randomUUID(),
    owner: "fixture",
    name: "docker-app",
    upstream_url: "https://github.com/fixture/docker-app.git",
    origin_url: null,
    base_branch: "main",
    source: "managed",
    connected: true,
    path: "/fixture/docker-app",
    last_fetched: null,
    created_at: now(),
  };

  const snapshot: Snapshot = {
    repositories: [localRepo, managedRepo],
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
      return [
        {
          id: 42,
          full_name: "fixture/github-app",
          default_branch: "main",
          description: null,
          private: true,
        },
      ];
    }

    throw new Error(`Unexpected request ${method}`);
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  render(<RepositoryPage snapshot={snapshot} refresh={vi.fn(async () => {})} />);

  await screen.findByText("fixture/github-app");

  const localSection = screen.getByRole("region", { name: /Local repositories/ });
  const dockerSection = screen.getByRole("region", { name: /Docker workspaces/ });
  const githubSection = screen.getByRole("region", { name: /GitHub repositories/ });

  expect(within(localSection).getByText("fixture/local-app", { selector: "strong" })).toBeTruthy();
  expect(within(localSection).queryByText("fixture/docker-app")).toBeNull();
  expect(within(localSection).queryByText("fixture/github-app")).toBeNull();

  expect(
    within(dockerSection).getByText("fixture/docker-app", { selector: "strong" }),
  ).toBeTruthy();

  expect(within(dockerSection).queryByText("fixture/local-app")).toBeNull();
  expect(within(dockerSection).queryByText("fixture/github-app")).toBeNull();

  expect(within(githubSection).getByText("fixture/github-app")).toBeTruthy();
  expect(within(githubSection).queryByText("fixture/local-app")).toBeNull();
  expect(within(githubSection).queryByText("fixture/docker-app")).toBeNull();

  fireEvent.change(screen.getByRole("textbox", { name: "Search repositories" }), {
    target: { value: "unmatched" },
  });

  expect(screen.queryByRole("region", { name: /Local repositories/ })).toBeNull();
  expect(screen.queryByRole("region", { name: /Docker workspaces/ })).toBeNull();

  expect(screen.getByRole("status").textContent).toBe(
    "No repositories or workspaces match your search.",
  );
});
