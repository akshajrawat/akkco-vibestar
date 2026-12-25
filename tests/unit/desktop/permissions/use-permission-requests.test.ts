// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";

import type { PermissionRequest } from "../../../../apps/core/execution/permissions/contracts";
import { usePermissionRequests } from "../../../../apps/desktop/features/permissions/usePermissionRequests";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const makeRequest = (id: string, sessionId = "session-1"): PermissionRequest => ({
  id,
  session_id: sessionId,
  run_id: "run-1",
  tool: "bash",
  kind: "command",
  command: "npm test",
  cwd: "/workspace",
  paths: [],
  summary: "Run tests",
  created_at: "2026-12-11T00:00:00.000Z",
});

it("loads scoped requests, ignores foreign events, drops stale responses, and clears when disabled", async () => {
  let listener: ((event: { event: string; session_id?: string }) => void) | undefined;
  const unsubscribe = vi.fn();
  let resolveFirst!: (items: PermissionRequest[]) => void;

  const rpc = vi.fn((method: string) => {
    if (method === "viber.permission.list") {
      return new Promise<PermissionRequest[]>((resolve) => {
        resolveFirst = resolve;
      });
    }

    return Promise.resolve({ ok: true });
  });

  vi.stubGlobal("vibestar", {
    rpc,
    subscribe: async (cb: typeof listener) => {
      listener = cb;
      return unsubscribe;
    },
  });

  const onResponded = vi.fn();

  const { result, rerender, unmount } = renderHook(
    ({ enabled, revision }: { enabled: boolean; revision: number }) =>
      usePermissionRequests({
        listMethod: "viber.permission.list",
        respondMethod: "viber.permission.respond",
        scope: { session_id: "session-1" },
        scopeId: "session-1",
        enabled,
        revision,
        onResponded,
      }),
    { initialProps: { enabled: true, revision: 0 } },
  );

  expect(rpc).toHaveBeenCalledWith("viber.permission.list", { session_id: "session-1" });

  // Trigger a second load before the first resolves; stale first response must be discarded
  const firstResolver = resolveFirst;
  rpc.mockResolvedValueOnce([makeRequest("req-fresh")]);

  act(() => {
    listener?.({ event: "permissions.changed", session_id: "session-1" });
  });

  await waitFor(() => expect(result.current.requests.map((r) => r.id)).toEqual(["req-fresh"]));

  await act(async () => {
    firstResolver([makeRequest("req-stale")]);
  });

  expect(result.current.requests.map((r) => r.id)).toEqual(["req-fresh"]);

  // Events for a different session_id do not trigger a reload
  const callCountBefore = rpc.mock.calls.length;

  act(() => {
    listener?.({ event: "permissions.changed", session_id: "other-session" });
  });

  expect(rpc.mock.calls.length).toBe(callCountBefore);

  // Responding removes the request optimistically, reloads, and invokes onResponded
  rpc.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce([]);

  await act(async () => {
    await result.current.respond("req-fresh", "allow_once");
  });

  expect(rpc).toHaveBeenCalledWith("viber.permission.respond", {
    session_id: "session-1",
    request_id: "req-fresh",
    decision: "allow_once",
  });

  expect(onResponded).toHaveBeenCalledTimes(1);
  expect(result.current.requests).toEqual([]);

  // A failed list surfaces an error and keeps the prompts already shown
  rpc.mockResolvedValueOnce([makeRequest("req-2")]);
  rerender({ enabled: true, revision: 1 });
  await waitFor(() => expect(result.current.requests).toHaveLength(1));

  rpc.mockRejectedValueOnce(new Error("Offline"));
  rerender({ enabled: true, revision: 2 });
  await waitFor(() => expect(result.current.error).toContain("Offline"));
  expect(result.current.requests.map((r) => r.id)).toEqual(["req-2"]);

  // The next successful list clears the error
  rpc.mockResolvedValueOnce([makeRequest("req-2")]);
  rerender({ enabled: true, revision: 3 });
  await waitFor(() => expect(result.current.error).toBe(""));

  // Disabling clears requests and errors immediately
  rerender({ enabled: false, revision: 3 });
  expect(result.current.requests).toEqual([]);
  expect(result.current.error).toBe("");

  unmount();
  await waitFor(() => expect(unsubscribe).toHaveBeenCalled());
});

it("supports team scope, reloads on generic changed events, and keeps card when respond fails", async () => {
  let listener: ((event: { event: string; session_id?: string }) => void) | undefined;
  const req = { ...makeRequest("req-team"), team_id: "team-1" };

  const rpc = vi
    .fn()
    .mockResolvedValueOnce([req])
    .mockRejectedValueOnce(new Error("Request expired"))
    .mockResolvedValueOnce([]);

  vi.stubGlobal("vibestar", {
    rpc,
    subscribe: async (cb: typeof listener) => {
      listener = cb;
      return () => {};
    },
  });

  const { result } = renderHook(() =>
    usePermissionRequests({
      listMethod: "viber.team.permission.list",
      respondMethod: "viber.team.permission.respond",
      scope: { team_id: "team-1" },
      scopeId: "team-1",
      enabled: true,
      revision: 0,
    }),
  );

  await waitFor(() => expect(result.current.requests).toHaveLength(1));
  expect(rpc).toHaveBeenCalledWith("viber.team.permission.list", { team_id: "team-1" });

  await expect(result.current.respond("req-team", "allow_once")).rejects.toThrow("Request expired");
  expect(result.current.requests.map((r) => r.id)).toEqual(["req-team"]);

  act(() => {
    listener?.({ event: "changed" });
  });

  await waitFor(() => expect(result.current.requests).toEqual([]));
});
