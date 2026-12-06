// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  collapsedSidebarWidth,
  NavigationSidebar,
} from "../../../../apps/desktop/app/NavigationSidebar";
import type { AgentProfile } from "../../../../apps/core/vibers/contracts";
import type { TeamSummary } from "../../../../apps/core/teams/contracts";
import { testProfileIds, viberProfile } from "../../../helpers/viber-fixtures";

beforeEach(() => {
  localStorage.clear();
});

afterEach(cleanup);

const builder: AgentProfile = { ...viberProfile, id: testProfileIds.implementer, name: "Builder" };
const reviewer: AgentProfile = { ...viberProfile, id: testProfileIds.reviewer, name: "Reviewer" };

const team = (
  id: string,
  name: string,
  description = "",
  latest: { content: string; created_at: string } | null = null,
): TeamSummary => ({
  id,
  name,
  description,
  logo: null,
  chief_id: null,
  created_at: "2026-01-01T09:00:00.000Z",
  updated_at: "2026-01-02T09:00:00.000Z",
  participants: [{ profile_id: builder.id, name: builder.name }],
  latest_message: latest ? { ...latest, profile_id: builder.id } : null,
});

const design = team("0b5d6f7a-3f0a-4a3f-8a4e-1c2d3e4f5a6b", "Design Team", "Product design", {
  content: "Kickoff notes",
  created_at: "2026-01-02T11:30:00.000Z",
});

const engineering = team("1c6e7a8b-4a1b-4b4a-9b5f-2d3e4f5a6b7c", "Engineering Team", "Platform");

const Harness = ({
  teams,
  collapsed = false,
  selectedTeam,
  onSelectTeam = vi.fn(),
}: {
  teams: TeamSummary[];
  collapsed?: boolean;
  selectedTeam?: string;
  onSelectTeam?: (selected: TeamSummary) => void;
}) => {
  const [selected, setSelected] = useState(selectedTeam ?? "");

  return (
    <NavigationSidebar
      collapsed={collapsed}
      width={collapsed ? collapsedSidebarWidth : 310}
      snapshot={null}
      profiles={[builder, reviewer]}
      previews={[]}
      teams={teams}
      selectedTeam={selected}
      selectTeam={(next) => {
        setSelected(next.id);
        onSelectTeam(next);
      }}
      profilesError=""
      createViber={vi.fn()}
      selectViber={vi.fn()}
      openTool={vi.fn()}
      toggleSidebar={vi.fn()}
    />
  );
};

it("searches Vibers and Teams together and opens a team from its section", () => {
  const selectTeam = vi.fn();

  render(<Harness teams={[design, engineering]} onSelectTeam={selectTeam} />);

  const teamsSection = screen.getByRole("region", { name: "Teams" });
  expect(within(teamsSection).getByText("Design Team")).not.toBeNull();
  expect(within(teamsSection).getByText("Kickoff notes")).not.toBeNull();
  expect(within(teamsSection).getByText("Platform")).not.toBeNull();

  const search = screen.getByRole("searchbox", { name: "Search vibers" });
  fireEvent.change(search, { target: { value: "design" } });

  expect(within(teamsSection).getByText("Design Team")).not.toBeNull();
  expect(within(teamsSection).queryByText("Engineering Team")).toBeNull();
  expect(screen.queryByText("Builder")).toBeNull();

  fireEvent.click(within(teamsSection).getByRole("button", { name: /Design Team/ }));

  expect(selectTeam).toHaveBeenCalledWith(design);

  expect(
    within(teamsSection)
      .getByRole("button", { name: /Design Team/ })
      .getAttribute("aria-current"),
  ).toBe("page");

  fireEvent.change(search, { target: { value: "missing" } });

  expect(screen.getByText("No matching teams")).not.toBeNull();
  expect(screen.getByText("No matching vibers")).not.toBeNull();
});

it("persists the collapsible Teams section, expands it for search and leaves Vibers alone", () => {
  localStorage.setItem("vibestar.sidebar.teamsCollapsed", "true");
  const { unmount } = render(<Harness teams={[design]} />);

  const teamsHeader = screen.getByRole("button", { name: /Teams/ });
  const teamsList = document.getElementById("sidebar-teams-list")!;
  expect(teamsHeader.getAttribute("aria-expanded")).toBe("false");
  expect(teamsList.hidden).toBe(true);

  const vibersHeader = screen.getByRole("button", { name: /Vibers/ });
  expect(vibersHeader.getAttribute("aria-expanded")).toBe("true");

  const search = screen.getByRole("searchbox", { name: "Search vibers" });
  fireEvent.change(search, { target: { value: "design" } });
  expect(teamsHeader.getAttribute("aria-expanded")).toBe("true");
  expect(teamsList.hidden).toBe(false);
  fireEvent.change(search, { target: { value: "" } });
  expect(teamsHeader.getAttribute("aria-expanded")).toBe("false");

  fireEvent.click(teamsHeader);
  expect(teamsHeader.getAttribute("aria-expanded")).toBe("true");
  expect(localStorage.getItem("vibestar.sidebar.teamsCollapsed")).toBe("false");

  fireEvent.click(teamsHeader);
  expect(teamsHeader.getAttribute("aria-expanded")).toBe("false");
  expect(localStorage.getItem("vibestar.sidebar.teamsCollapsed")).toBe("true");

  unmount();
  render(<Harness teams={[design]} />);

  expect(screen.getByRole("button", { name: /Teams/ }).getAttribute("aria-expanded")).toBe("false");
});

it("keeps a team reachable from the collapsed rail", () => {
  const selectTeam = vi.fn();

  render(<Harness teams={[design]} collapsed onSelectTeam={selectTeam} />);

  const entry = screen.getByRole("button", { name: "Team Design Team" });
  expect(entry.getAttribute("title")).toContain("Design Team");
  expect(entry.getAttribute("title")).toContain("Kickoff notes");

  fireEvent.click(entry);
  expect(selectTeam).toHaveBeenCalledWith(design);
});
