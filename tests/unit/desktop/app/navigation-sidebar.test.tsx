// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  collapsedSidebarWidth,
  NavigationSidebar,
} from "../../../../apps/desktop/app/NavigationSidebar";
import type { AgentProfile } from "../../../../apps/core/vibers/contracts";
import type { TeamSummary } from "../../../../apps/core/teams/contracts";
import { testProfileIds, viberProfile } from "../../../helpers/viber-fixtures";
import { defined } from "../../../helpers/defined";

afterEach(cleanup);

it("keeps Vibers and Settings accessible on the rail and restores the expanded search", () => {
  const profiles: AgentProfile[] = [
    { ...viberProfile, id: testProfileIds.implementer, name: "Builder" },
    { ...viberProfile, id: testProfileIds.reviewer, name: "Reviewer" },
  ];

  const openTool = vi.fn();

  const TestSidebar = () => {
    const [collapsed, setCollapsed] = useState(false);
    const [selected, setSelected] = useState(defined(profiles[0], "first profile").id);

    return (
      <NavigationSidebar
        collapsed={collapsed}
        width={collapsed ? collapsedSidebarWidth : 310}
        snapshot={null}
        profiles={profiles}
        previews={[]}
        profilesError=""
        createViber={vi.fn()}
        selectViber={(profile) => setSelected(profile.id)}
        selectedViber={selected}
        openTool={openTool}
        toggleSidebar={() => setCollapsed((current) => !current)}
      />
    );
  };

  render(<TestSidebar />);
  const sidebar = screen.getByRole("complementary", { name: "Workspace navigation" });
  const search = screen.getByRole("searchbox", { name: "Search vibers" });
  fireEvent.change(search, { target: { value: "build" } });
  expect(screen.queryByRole("button", { name: "Reviewer" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
  expect(sidebar.style.width).toBe(`${collapsedSidebarWidth}px`);

  expect(screen.getByRole("button", { name: "Expand sidebar" }).getAttribute("aria-expanded")).toBe(
    "false",
  );

  const reviewer = screen.getByRole("button", { name: "Chat with Reviewer" });
  fireEvent.click(reviewer);
  expect(reviewer.getAttribute("aria-current")).toBe("page");
  fireEvent.click(screen.getByRole("button", { name: "Settings" }));
  expect(openTool).toHaveBeenCalledWith("Settings");

  fireEvent.click(screen.getByRole("button", { name: "Search vibers" }));
  const reopenedSearch = screen.getByRole<HTMLInputElement>("searchbox", { name: "Search vibers" });
  expect(sidebar.style.width).toBe("310px");
  expect(document.activeElement).toBe(reopenedSearch);
  expect(reopenedSearch.value).toBe("build");
  fireEvent.keyDown(reopenedSearch, { key: "Escape" });

  expect(screen.getByRole("button", { name: "Reviewer" }).getAttribute("aria-current")).toBe(
    "page",
  );
});

it("shows a greeting and creation time until the first turn, with pinned avatars below search", () => {
  const atlas = { ...viberProfile, name: "Atlas" };
  const nova = { ...viberProfile, id: testProfileIds.reviewer, name: "Nova" };
  const onViberAction = vi.fn();
  const timestamp = new Date().toISOString();

  render(
    <NavigationSidebar
      collapsed={false}
      width={340}
      snapshot={null}
      profiles={[atlas, nova]}
      previews={[]}
      createdAtByProfile={{ [atlas.id]: timestamp, [nova.id]: timestamp }}
      profilesError=""
      createViber={vi.fn()}
      selectViber={vi.fn()}
      openTool={vi.fn()}
      toggleSidebar={vi.fn()}
      pinnedIds={[nova.id]}
      onViberAction={onViberAction}
    />,
  );

  const pinned = screen.getByRole("group", { name: "Pinned Vibers" });
  expect(pinned.contains(screen.getByRole("button", { name: "Chat with Nova" }))).toBe(true);
  const greeting = screen.getByText("Hello, I’m Atlas. What can I help you with?");
  const row = greeting.closest("button")!;
  expect(row.querySelector("time")?.dateTime).toBe(timestamp);

  for (const [label, action] of [
    ["Pin", "pin"],
    ["Edit", "edit"],
    ["Delete", "delete"],
  ]) {
    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByRole("button", { name: label }));
    expect(onViberAction).toHaveBeenLastCalledWith(action, atlas);
  }

  fireEvent.contextMenu(screen.getByRole("button", { name: "Chat with Nova" }));
  fireEvent.click(screen.getByRole("button", { name: "Unpin" }));
  expect(onViberAction).toHaveBeenLastCalledWith("pin", nova);
});

it("hides an empty Teams section and exposes team actions on right-click", () => {
  const team: TeamSummary = {
    id: "0f1e2d3c-4b5a-4968-8776-655443322110",
    name: "Draft Team",
    description: "",
    logo: null,
    chief_id: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    participants: [],
    latest_message: null,
  };

  const onTeamAction = vi.fn();

  const props = {
    collapsed: false,
    width: 340,
    snapshot: null,
    profiles: [viberProfile],
    previews: [],
    profilesError: "",
    createViber: vi.fn(),
    selectViber: vi.fn(),
    openTool: vi.fn(),
    toggleSidebar: vi.fn(),
    onTeamAction,
  };

  const { rerender } = render(<NavigationSidebar {...props} teams={[]} />);

  expect(screen.queryByText("Teams")).toBeNull();

  rerender(<NavigationSidebar {...props} teams={[team]} />);

  const row = screen.getByText("Draft Team").closest("button")!;

  for (const [label, action] of [
    ["Pin", "pin"],
    ["Edit", "edit"],
    ["Delete", "delete"],
  ]) {
    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByRole("button", { name: label }));
    expect(onTeamAction).toHaveBeenLastCalledWith(action, team);
  }
});

it("shows memory sync progress and the last failure on the sidebar button", () => {
  const sync = vi.fn(async () => {});

  const sidebar = (memory?: Parameters<typeof NavigationSidebar>[0]["memory"]) => (
    <NavigationSidebar
      collapsed={false}
      width={310}
      snapshot={null}
      profiles={[]}
      previews={[]}
      profilesError=""
      createViber={vi.fn()}
      selectViber={vi.fn()}
      openTool={vi.fn()}
      toggleSidebar={vi.fn()}
      memory={memory}
    />
  );

  const status = {
    running: false,
    last_run_at: "2026-12-01T09:30:00.000Z",
    last_error: null,
    next_run_at: null,
    busy: false,
    sync,
  };

  const view = render(sidebar(status));
  const button = screen.getByRole("button", { name: "Sync memory" });
  expect(button.title).toMatch(/^Sync memory · Last synced /);
  expect(button.querySelector(".sidebar-refresh-dot")).toBeNull();
  fireEvent.click(button);
  expect(sync).toHaveBeenCalledOnce();

  view.rerender(sidebar({ ...status, running: true, busy: true }));
  expect(button.getAttribute("aria-busy")).toBe("true");
  expect((button as HTMLButtonElement).disabled).toBe(true);
  expect(button.title).toBe("Syncing memory…");

  view.rerender(sidebar({ ...status, last_error: "Codex is unavailable" }));
  expect(button.title).toBe("Memory sync failed: Codex is unavailable. Click to retry");
  expect(button.querySelector(".sidebar-refresh-dot")).toBeTruthy();

  view.rerender(sidebar(undefined));
  expect(screen.queryByRole("button", { name: "Sync memory" })).toBeNull();
});
