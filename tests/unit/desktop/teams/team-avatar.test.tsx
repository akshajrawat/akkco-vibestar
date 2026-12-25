// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";

import type { AgentProfile } from "../../../../apps/core/vibers/contracts";
import { TeamAvatar } from "../../../../apps/desktop/features/teams/TeamAvatar";
import { testProfileIds, viberProfile } from "../../../helpers/viber-fixtures";
import { defined } from "../../../helpers/defined";

afterEach(cleanup);

const profiles: AgentProfile[] = [
  { ...viberProfile, id: testProfileIds.implementer, name: "Implementer" },
  { ...viberProfile, id: testProfileIds.reviewer, name: "Reviewer" },
  { ...viberProfile, id: testProfileIds.planner, name: "Planner" },
  { ...viberProfile, id: "e1bc5ab8-3a96-4d53-96c5-3103cf484599", name: "Observer" },
];

const team = (members: AgentProfile[], logo: string | null = null) => ({
  name: "Team",
  logo,
  participants: members.map((profile) => ({ profile_id: profile.id, name: profile.name })),
});

const faces = (container: HTMLElement) => container.querySelectorAll("svg.viber-avatar").length;

it("falls back to a users icon without exposing an unnamed decoration", () => {
  const { container } = render(<TeamAvatar team={team([])} profiles={profiles} />);
  const avatar = container.querySelector(".team-avatar")!;

  expect(avatar.getAttribute("aria-hidden")).toBe("true");
  expect(avatar.querySelector(".team-avatar-empty")).not.toBeNull();
  expect(avatar.querySelector("img")).toBeNull();
  expect(faces(container)).toBe(0);
});

it("exposes an accessible name when labelled", () => {
  render(
    <TeamAvatar
      team={team(profiles.slice(0, 2))}
      profiles={profiles}
      label="Engineering team"
      className="sidebar-team"
    />,
  );

  const avatar = screen.getByRole("img", { name: "Engineering team" });

  expect(avatar.classList.contains("sidebar-team")).toBe(true);
  expect(avatar.getAttribute("aria-hidden")).toBeNull();
  expect(faces(avatar)).toBe(2);
});

it("prefers the team logo over member faces", () => {
  const logo = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";

  const { container } = render(
    <TeamAvatar team={team(profiles.slice(0, 2), logo)} profiles={profiles} />,
  );

  expect(container.querySelector("img.team-avatar-logo")?.getAttribute("src")).toBe(logo);
  expect(faces(container)).toBe(0);
});

it.each([
  { count: 1, selector: ".team-avatar-single", overflow: null },
  { count: 2, selector: ".team-avatar-pair", overflow: null },
  { count: 3, selector: ".team-avatar-triangle", overflow: null },
  { count: 4, selector: ".team-avatar-triangle", overflow: "+1" },
])("renders $count members with $selector", ({ count, selector, overflow }) => {
  const { container } = render(
    <TeamAvatar team={team(profiles.slice(0, count))} profiles={profiles} />,
  );

  const avatar = container.querySelector(".team-avatar")!;

  expect(avatar.querySelector(selector)).not.toBeNull();
  expect(faces(container)).toBe(Math.min(count, 3));
  expect(avatar.querySelector(".team-avatar-overflow")?.textContent ?? null).toBe(overflow);
});

it("ignores participants that no longer resolve to a profile", () => {
  const { container } = render(
    <TeamAvatar
      team={{
        name: "Team",
        logo: null,
        participants: [
          { profile_id: defined(profiles[0], "first profile").id, name: "Implementer" },
          { profile_id: "missing-profile", name: "Retired" },
        ],
      }}
      profiles={profiles}
    />,
  );

  expect(faces(container)).toBe(1);
  expect(container.querySelector(".team-avatar-overflow")).toBeNull();
});
