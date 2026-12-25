import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { Database } from "../../../apps/core/storage/database";
import type { BrowserLease } from "../../../apps/core/tools/computer/browser";
import { UserActions } from "../../../apps/core/tools/user-actions/service";
import { ViberSessionStore } from "../../../apps/core/vibers/store";
import { defined } from "../../helpers/defined";
import { createTestProfiles, testProfileIds } from "../../helpers/viber-fixtures";

it("recovers persisted sign-in tabs and keeps their records until closure succeeds", async () => {
  const db = await Database.open(":memory:");
  db.run("INSERT INTO viber_sign_in_tabs(tab) VALUES(?)", "abcd");
  const actions = new UserActions(db, () => {});

  const close = vi
    .fn()
    .mockRejectedValueOnce(new Error("Computer is unavailable"))
    .mockResolvedValue(undefined);

  try {
    actions.recoverTabs(close);
    expect(close).toHaveBeenCalledWith("abcd", expect.any(AbortSignal));
    expect(db.all("SELECT tab FROM viber_sign_in_tabs")).toEqual([{ tab: "abcd" }]);

    await actions.close();
    expect(close).toHaveBeenCalledTimes(2);
    expect(db.all("SELECT tab FROM viber_sign_in_tabs")).toEqual([]);
  } finally {
    await actions.close();
    db.close();
  }
});

it("releases a stopped foreground handoff even when its row and tab cleanup fail once", async () => {
  const db = await Database.open(":memory:");
  createTestProfiles(db);
  const store = new ViberSessionStore(db);

  const session = store.create({
    profile_id: testProfileIds.implementer,
    request_id: randomUUID(),
    selection: { provider: "codex", model: "fixture-model", effort: "high" },
  });

  const actions = new UserActions(db, () => {});
  try {
    const browser: BrowserLease = {
      hostname: "site.example.org",
      initiatingHostname: "site.example.org",
      signInOrigin: () => undefined,
      tab: "abcd",
      resume: vi.fn(),
      activate: vi.fn().mockResolvedValue(undefined),
      close: vi
        .fn()
        .mockRejectedValueOnce(new Error("Temporary tab cleanup error"))
        .mockResolvedValue(undefined),
    };

    const takeover = vi.fn(() => browser);
    const tool = actions.browserAction(session.id, { takeover });
    const controller = new AbortController();
    const first = tool.run({}, controller.signal);
    expect(actions.list(session.id)).toHaveLength(1);

    await expect(tool.run({}, new AbortController().signal)).rejects.toThrow(
      "Another sign-in request",
    );

    expect(takeover).toHaveBeenCalledTimes(1);

    db.run(`CREATE TRIGGER reject_action_deletion BEFORE DELETE ON viber_user_actions
      BEGIN SELECT RAISE(ABORT, 'Temporary row cleanup error'); END`);

    const stopped = expect(first).rejects.toThrow("stopped");
    controller.abort(new Error("stopped"));
    await stopped;
    expect(browser.resume).toHaveBeenCalled();
    expect(actions.active()).toBe(false);
    expect(actions.list(session.id)).toEqual([]);
    expect(db.all("SELECT id FROM viber_user_actions")).toHaveLength(1);

    db.run("DROP TRIGGER reject_action_deletion");
    await actions.close();
    actions.reconcile();
    expect(browser.close).toHaveBeenCalledTimes(2);
    expect(db.all("SELECT id FROM viber_user_actions")).toEqual([]);
  } finally {
    await actions.close();
    db.close();
  }
});

it("backs off failed tab closes without probing on routine reconciliation", async () => {
  const db = await Database.open(":memory:");
  const actions = new UserActions(db, () => {});
  const times: number[] = [];

  try {
    vi.useFakeTimers();

    actions.retryClose(async () => {
      times.push(Date.now());
      throw new Error("Shared Computer is stopped");
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(times).toHaveLength(1);
    const first = defined(times[0], "first attempt time");

    actions.reconcile();
    actions.reconcile();
    await vi.advanceTimersByTimeAsync(500);
    expect(times).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(500);
    expect(times).toHaveLength(2);
    const second = defined(times[1], "second attempt time");
    expect(second - first).toBeGreaterThanOrEqual(1000);

    actions.reconcile();
    await vi.advanceTimersByTimeAsync(1500);
    expect(times).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(500);
    expect(times).toHaveLength(3);
    const third = defined(times[2], "third attempt time");
    expect(third - second).toBeGreaterThanOrEqual(2000);
  } finally {
    await actions.close();
    vi.useRealTimers();
    db.close();
  }
});

it("keeps the close cooldown when another tab starts closing", async () => {
  const db = await Database.open(":memory:");
  const actions = new UserActions(db, () => {});
  const attempts: string[] = [];

  try {
    vi.useFakeTimers();

    actions.retryClose(async () => {
      attempts.push("first");
      throw new Error("Shared Computer is stopped");
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toEqual(["first"]);

    actions.retryClose(async () => {
      attempts.push("second");
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toEqual(["first"]);

    await vi.advanceTimersByTimeAsync(1000);
    expect(attempts).toEqual(["first", "first", "second"]);
  } finally {
    await actions.close();
    vi.useRealTimers();
    db.close();
  }
});

it("serializes owned tab closes and retries an unavailable tab at shutdown", async () => {
  const db = await Database.open(":memory:");
  const actions = new UserActions(db, () => {});
  const attempts: string[] = [];
  let active = 0;
  let peak = 0;

  const close = (id: string) => async () => {
    attempts.push(id);
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    if (id === "first" && attempts.length === 1) {
      throw new Error("Shared Computer is busy");
    }
  };

  try {
    actions.retryClose(close("first"));
    actions.retryClose(close("second"));
    actions.retryClose(close("third"));
    await actions.close();
    expect(attempts).toEqual(["first", "first", "second", "third"]);
    expect(peak).toBe(1);
  } finally {
    await actions.close();
    db.close();
  }
});
