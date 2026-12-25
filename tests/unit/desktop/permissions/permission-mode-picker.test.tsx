// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";

import {
  permissionModeLabels,
  permissionModes,
} from "../../../../apps/core/execution/permissions/contracts";
import { PermissionModePicker } from "../../../../apps/desktop/features/permissions/PermissionModePicker";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("opens a menu with all 4 permission modes, descriptions, check mark, and flagged Full access", () => {
  const onChange = vi.fn();
  render(<PermissionModePicker value="edits" onChange={onChange} />);

  const trigger = screen.getByRole("button", { name: "Permissions" });
  expect(trigger.textContent).toContain(permissionModeLabels.edits.label);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");

  fireEvent.click(trigger);

  const menu = screen.getByRole("menu", { name: "Permissions" });
  const items = within(menu).getAllByRole("menuitemradio");
  expect(items).toHaveLength(permissionModes.length);

  for (const mode of permissionModes) {
    const info = permissionModeLabels[mode];
    expect(menu.textContent).toContain(info.label);
    expect(menu.textContent).toContain(info.description);
  }

  const currentItem = within(menu).getByRole("menuitemradio", {
    name: new RegExp(permissionModeLabels.edits.label),
  });

  expect(currentItem.getAttribute("aria-checked")).toBe("true");
  expect(currentItem.querySelector("svg")).toBeTruthy();

  const fullItem = within(menu).getByRole("menuitemradio", {
    name: new RegExp(permissionModeLabels.full.label),
  });

  expect(fullItem.textContent).toContain("Unrestricted");
  expect(fullItem.getAttribute("aria-checked")).toBe("false");

  fireEvent.click(fullItem);
  expect(onChange).toHaveBeenCalledExactlyOnceWith("full");
  expect(screen.queryByRole("menu", { name: "Permissions" })).toBeNull();
});

it("supports keyboard navigation and Escape dismissal", () => {
  const onChange = vi.fn();
  render(<PermissionModePicker value="supervised" onChange={onChange} />);

  const trigger = screen.getByRole("button", { name: "Permissions" });
  fireEvent.keyDown(trigger, { key: "ArrowDown" });

  const menu = screen.getByRole("menu", { name: "Permissions" });
  fireEvent.keyDown(menu, { key: "Escape" });
  expect(screen.queryByRole("menu", { name: "Permissions" })).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it("flags Full access on the trigger pill and honors disabled state with tooltip", () => {
  render(
    <PermissionModePicker
      value="full"
      onChange={vi.fn()}
      disabled
      disabledReason="Permissions can’t be changed while a turn is in progress."
    />,
  );

  const trigger = screen.getByRole("button", { name: "Permissions" });
  expect((trigger as HTMLButtonElement).disabled).toBe(true);
  expect(trigger.className).toContain("text-accent-amber");

  expect(trigger.parentElement?.getAttribute("title")).toBe(
    "Permissions can’t be changed while a turn is in progress.",
  );

  fireEvent.click(trigger);
  expect(screen.queryByRole("menu", { name: "Permissions" })).toBeNull();
});

it("cycles focus across all modes with arrow/Home/End keys, dismisses on Tab/outside click, and closes when disabled", () => {
  const onChange = vi.fn();

  const { rerender } = render(<PermissionModePicker value="supervised" onChange={onChange} />);

  const trigger = screen.getByRole("button", { name: "Permissions" });
  fireEvent.keyDown(trigger, { key: "ArrowDown" });

  const menu = screen.getByRole("menu", { name: "Permissions" });
  const items = within(menu).getAllByRole("menuitemradio");
  expect(document.activeElement).toBe(items[0]);

  fireEvent.keyDown(menu, { key: "ArrowDown" });
  expect(document.activeElement).toBe(items[1]);

  fireEvent.keyDown(menu, { key: "End" });
  expect(document.activeElement).toBe(items[3]);

  fireEvent.keyDown(menu, { key: "ArrowDown" });
  expect(document.activeElement).toBe(items[0]);

  fireEvent.keyDown(menu, { key: "ArrowUp" });
  expect(document.activeElement).toBe(items[3]);

  fireEvent.keyDown(menu, { key: "Home" });
  expect(document.activeElement).toBe(items[0]);

  // Dismiss on Tab without restoring focus
  fireEvent.keyDown(menu, { key: "Tab" });
  expect(screen.queryByRole("menu", { name: "Permissions" })).toBeNull();

  // Dismiss on outside pointerdown
  fireEvent.click(trigger);
  expect(screen.getByRole("menu", { name: "Permissions" })).toBeTruthy();
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole("menu", { name: "Permissions" })).toBeNull();

  // Becoming disabled while open closes the menu
  fireEvent.click(trigger);
  expect(screen.getByRole("menu", { name: "Permissions" })).toBeTruthy();
  rerender(<PermissionModePicker value="supervised" onChange={onChange} disabled />);
  expect(screen.queryByRole("menu", { name: "Permissions" })).toBeNull();

  // Re-enabling does not reopen the menu that was closed while disabled
  rerender(<PermissionModePicker value="supervised" onChange={onChange} />);
  expect(screen.queryByRole("menu", { name: "Permissions" })).toBeNull();
  expect(onChange).not.toHaveBeenCalled();
});
