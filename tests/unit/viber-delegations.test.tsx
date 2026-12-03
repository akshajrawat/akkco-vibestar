// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";

import type { ViberDelegation } from "../../apps/core/delegations/contracts";
import { ViberDelegations } from "../../apps/desktop/features/vibers/ViberDelegations";
import { testProfileIds } from "../helpers/viber-fixtures";

afterEach(cleanup);

const delegation = (overrides: Partial<ViberDelegation>): ViberDelegation => ({
  id: crypto.randomUUID(),
  origin_session_id: crypto.randomUUID(),
  origin_message_id: crypto.randomUUID(),
  source_profile_id: testProfileIds.implementer,
  target_profile_id: testProfileIds.reviewer,
  target_name: "Reviewer",
  task: "Review the release notes.",
  inputs: [],
  depth: 1,
  status: "running",
  run_id: null,
  result: null,
  error: null,
  created_at: "2026-12-03T00:00:00.000Z",
  updated_at: "2026-12-03T00:00:00.000Z",
  ...overrides,
});

it("shows each delegated task with its status, shared files, result and error", () => {
  render(
    <ViberDelegations
      delegations={[
        delegation({ status: "completed", inputs: ["notes.txt"], result: "Looks good." }),
        delegation({ target_name: "Planner", status: "failed", error: "Provider failed." }),
        delegation({ status: "cancelled" }),
      ]}
    />,
  );

  const items = screen.getAllByRole("listitem");

  expect(items.map(({ firstElementChild }) => firstElementChild?.textContent)).toEqual([
    "Delegated to Reviewer · Completed",
    "Delegated to Planner · Failed",
    "Delegated to Reviewer · Cancelled",
  ]);

  expect(screen.getByText("Shared files: notes.txt")).toBeTruthy();
  expect(screen.getByText("Looks good.")).toBeTruthy();
  expect(screen.getByText("Provider failed.")).toBeTruthy();
});

it("renders nothing without delegations", () => {
  const { container } = render(<ViberDelegations delegations={[]} />);
  expect(container.innerHTML).toBe("");
});
