// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import type { PermissionRequest } from "../../../../apps/core/execution/permissions/contracts";
import { PermissionCard } from "../../../../apps/desktop/features/permissions/PermissionCard";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const baseCommandRequest: PermissionRequest = {
  id: "perm-1",
  session_id: "session-1",
  run_id: "run-1",
  tool: "bash",
  kind: "command",
  command: "npm test -- --run",
  cwd: "/workspace/repo",
  paths: ["/workspace/repo/package.json"],
  summary: "Run unit tests in workspace",
  created_at: "2026-12-11T00:00:00.000Z",
};

it("renders tool, summary, command, paths, cwd, and all allow/deny buttons for a command request", () => {
  render(<PermissionCard request={baseCommandRequest} respond={vi.fn()} />);

  expect(screen.getByRole("region", { name: "Permission request: bash" })).toBeTruthy();
  expect(screen.getByText("bash")).toBeTruthy();
  expect(screen.getByText("Run unit tests in workspace")).toBeTruthy();
  expect(screen.getByText("npm test -- --run")).toBeTruthy();
  expect(screen.getByText("/workspace/repo/package.json")).toBeTruthy();
  expect(screen.getByText("/workspace/repo")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Allow once" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Allow for this session" })).toBeTruthy();

  expect(
    screen.getByRole("button", { name: "Always allow this command in this folder" }),
  ).toBeTruthy();

  expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
});

it("shows safety_floor warning and offers only one-time decisions when safety_floor is set", () => {
  render(
    <PermissionCard
      request={{
        ...baseCommandRequest,
        safety_floor: "Command targets files outside the workspace.",
      }}
      respond={vi.fn()}
    />,
  );

  expect(screen.getByRole("note").textContent).toContain(
    "Command targets files outside the workspace.",
  );

  expect(
    screen.queryByRole("button", { name: "Always allow this command in this folder" }),
  ).toBeNull();

  expect(screen.getByRole("button", { name: "Allow once" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Allow for this session" })).toBeNull();
  expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
});

it("shows truncation notice and offers only Allow once and Deny when command_truncated is set", async () => {
  const respond = vi.fn().mockResolvedValue({ ok: true });

  render(
    <PermissionCard
      request={{
        ...baseCommandRequest,
        id: "perm-truncated",
        command: "x".repeat(32_000),
        command_truncated: true,
      }}
      respond={respond}
    />,
  );

  expect(
    screen.getByText("Command truncated for display. The full command will run if you allow it."),
  ).toBeTruthy();

  expect(screen.queryByRole("button", { name: "Allow for this session" })).toBeNull();

  expect(
    screen.queryByRole("button", { name: "Always allow this command in this folder" }),
  ).toBeNull();

  expect(screen.getByRole("button", { name: "Allow once" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
  await waitFor(() => expect(respond).toHaveBeenCalledWith("allow_once"));
});

it("hides Always allow when there is no command", () => {
  render(
    <PermissionCard
      request={{
        id: "perm-edit",
        session_id: "session-1",
        run_id: "run-1",
        tool: "write_file",
        kind: "edit",
        cwd: "/workspace/repo",
        paths: ["/workspace/repo/src/index.ts"],
        summary: "Write src/index.ts",
        created_at: "2026-12-11T00:00:00.000Z",
      }}
      respond={vi.fn()}
    />,
  );

  expect(screen.getByText("/workspace/repo/src/index.ts")).toBeTruthy();

  expect(
    screen.queryByRole("button", { name: "Always allow this command in this folder" }),
  ).toBeNull();
});

it("dispatches decisions, hides card on success, and keeps card open with alert on error", async () => {
  const respond = vi
    .fn()
    .mockRejectedValueOnce(new Error("Permission expired"))
    .mockResolvedValueOnce({ ok: true });

  render(<PermissionCard request={baseCommandRequest} respond={respond} />);

  fireEvent.click(screen.getByRole("button", { name: "Always allow this command in this folder" }));

  await waitFor(() => expect(respond).toHaveBeenCalledWith("allow_always"));
  expect((await screen.findByRole("alert")).textContent).toContain("Permission expired");
  expect(screen.getByRole("button", { name: "Allow once" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
  await waitFor(() => expect(respond).toHaveBeenCalledWith("allow_once"));

  await waitFor(() =>
    expect(screen.queryByRole("region", { name: "Permission request: bash" })).toBeNull(),
  );
});

it("dispatches allow_session and deny decisions", async () => {
  const respondSession = vi.fn().mockResolvedValue({ ok: true });

  const { unmount } = render(
    <PermissionCard request={baseCommandRequest} respond={respondSession} />,
  );

  fireEvent.click(screen.getByRole("button", { name: "Allow for this session" }));
  await waitFor(() => expect(respondSession).toHaveBeenCalledWith("allow_session"));
  unmount();

  const respondDeny = vi.fn().mockResolvedValue({ ok: true });
  render(<PermissionCard request={baseCommandRequest} respond={respondDeny} />);

  fireEvent.click(screen.getByRole("button", { name: "Deny" }));
  await waitFor(() => expect(respondDeny).toHaveBeenCalledWith("deny"));
});

it("hides Always allow for empty command, hides empty path list, and disables buttons while busy", async () => {
  let resolveDecision!: () => void;

  const respond = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        resolveDecision = resolve;
      }),
  );

  render(
    <PermissionCard
      request={{
        ...baseCommandRequest,
        id: "perm-empty-cmd",
        command: "",
        paths: [],
      }}
      respond={respond}
    />,
  );

  expect(screen.queryByRole("list", { name: "Affected paths" })).toBeNull();

  expect(
    screen.queryByRole("button", { name: "Always allow this command in this folder" }),
  ).toBeNull();

  const allowOnce = screen.getByRole<HTMLButtonElement>("button", { name: "Allow once" });
  const deny = screen.getByRole<HTMLButtonElement>("button", { name: "Deny" });
  fireEvent.click(allowOnce);
  fireEvent.click(allowOnce);
  expect(respond).toHaveBeenCalledTimes(1);
  expect(allowOnce.disabled).toBe(true);
  expect(deny.disabled).toBe(true);

  resolveDecision();

  await waitFor(() =>
    expect(screen.queryByRole("region", { name: "Permission request: bash" })).toBeNull(),
  );
});
