import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Database } from "../../storage/database";
import { AdeError, now } from "../../domain";
import type { NativeTool } from "../transport";
import type { BrowserLease } from "../computer/browser";
import type { UserAction } from "../../computers/contracts";

interface ScheduleApproval {
  revision: number;
  task: string;
}

type ActionScope = string | { teamId: string };

export class UserActions {
  private readonly waiting = new Map<string, (dismiss: boolean) => void>();

  private readonly leases = new Map<
    string,
    { browser: BrowserLease; scheduleId?: string; approval?: ScheduleApproval }
  >();

  private readonly resumed = new Map<string, { browser: BrowserLease; revision: number }>();

  private readonly teamActions = new Map<string, { teamId: string; action: UserAction }>();

  private readonly discard = new Set<string>();

  private readonly closing = new Set<BrowserLease["close"]>();

  private cleanup?: Promise<void>;

  private cleanupTimer?: ReturnType<typeof setTimeout>;

  private cleanupDelay = 1000;

  private cleanupAfter = 0;

  private closed = false;

  private takeover?: string;

  private activation?: { id: string; controller: AbortController };

  private desktopInUse = false;

  private readonly desktopWaiters = new Set<() => void>();

  constructor(
    private readonly db: Database,
    private readonly changed: () => void,
    private readonly wakeQueue = () => {},
  ) {
    this.db.run("DELETE FROM viber_user_actions");
  }

  list = (sessionId: string) => {
    this.reconcile();
    return this.db
      .all<UserAction>(
        `SELECT a.id,a.hostname,a.created_at FROM viber_user_actions a
         LEFT JOIN viber_schedules s ON a.schedule_id=s.id
         WHERE a.session_id=? AND a.ready=1 AND a.resolved=0 AND s.team_id IS NULL ORDER BY a.rowid`,
        sessionId,
      )
      .flatMap((action) => {
        const lease = this.leases.get(action.id)?.browser;
        return lease ? [{ ...action, initiating_hostname: lease.initiatingHostname }] : [];
      });
  };

  listTeam = (teamId: string) => [
    ...[...this.teamActions.values()]
      .filter(({ teamId: owner, action }) => owner === teamId && this.waiting.has(action.id))
      .map(({ action }) => action),
    ...this.db
      .all<UserAction>(
        `SELECT a.id,a.hostname,a.created_at FROM viber_user_actions a
       JOIN viber_schedules s ON a.schedule_id=s.id
       WHERE s.team_id=? AND a.ready=1 AND a.resolved=0 ORDER BY a.rowid`,
        teamId,
      )
      .flatMap((action) => {
        const lease = this.leases.get(action.id)?.browser;
        return lease ? [{ ...action, initiating_hostname: lease.initiatingHostname }] : [];
      }),
  ];

  reconcile = () => {
    for (const id of this.discard) {
      try {
        this.db.run("DELETE FROM viber_user_actions WHERE id=?", id);
        this.discard.delete(id);
      } catch {
        // The in-memory waiter owns the gate. Retry stale row cleanup on the next operation.
      }
    }

    try {
      if (this.activation && !this.canProceed(this.activation.id)) {
        this.activation.controller.abort();
      }

      for (const [id, { browser, scheduleId }] of this.leases) {
        if (scheduleId && !this.db.all("SELECT 1 FROM viber_user_actions WHERE id=?", id).length) {
          this.release(id, browser);
        }
      }

      for (const [scheduleId, { browser, revision }] of this.resumed) {
        if (!this.matchesResumedSchedule(scheduleId, revision)) {
          this.resumed.delete(scheduleId);
          this.closing.add(browser.close);
        }
      }
    } catch {
      // Missing rows can be confirmed once storage is readable again.
    }

    this.closeReleased();
  };

  private closeReleased = (immediate = false) => {
    if (this.cleanup || !this.closing.size || (this.closed && !immediate)) {
      return;
    }

    const now = Date.now();
    if (!immediate && now < this.cleanupAfter) {
      this.scheduleClose(this.cleanupAfter - now);
      return;
    }

    clearTimeout(this.cleanupTimer);
    this.cleanupTimer = undefined;
    let failed = false;

    this.cleanup = (async () => {
      for (const close of [...this.closing]) {
        try {
          await close(AbortSignal.timeout(12000));
          this.closing.delete(close);
        } catch {
          failed = true;
          // Keep ownership until the computer is available and the tab closes.
        }
      }
    })().finally(() => {
      this.cleanup = undefined;
      if (this.closed || !this.closing.size) {
        this.cleanupDelay = 1000;
        this.cleanupAfter = 0;
        return;
      }

      this.cleanupAfter = Date.now() + this.cleanupDelay;
      this.scheduleClose(this.cleanupDelay);
      if (failed) {
        this.cleanupDelay = Math.min(this.cleanupDelay * 2, 60000);
      }
    });
  };

  private scheduleClose = (delay: number) => {
    clearTimeout(this.cleanupTimer);

    this.cleanupTimer = setTimeout(() => {
      this.cleanupTimer = undefined;
      this.closeReleased();
    }, delay);

    this.cleanupTimer.unref();
  };

  retryClose = (close: BrowserLease["close"]) => {
    this.closing.add(close);
    this.closeReleased();
  };

  private rememberTab = (tab: string) => {
    this.db.run("INSERT OR IGNORE INTO viber_sign_in_tabs(tab) VALUES(?)", tab);
  };

  forgetTab = (tab: string) => {
    this.db.run("DELETE FROM viber_sign_in_tabs WHERE tab=?", tab);
  };

  recoverTabs = (close: (tab: string, signal: AbortSignal) => Promise<unknown>) => {
    for (const { tab } of this.db.all<{ tab: string }>("SELECT tab FROM viber_sign_in_tabs")) {
      this.retryClose(async (signal) => {
        await close(tab, signal);
        this.forgetTab(tab);
      });
    }
  };

  private release = (id: string, browser: BrowserLease) => {
    this.leases.delete(id);
    if (this.activation?.id === id) {
      this.activation.controller.abort();
    }

    if (this.takeover === id) {
      this.takeover = undefined;
      this.wakeQueue();
    }

    browser.resume();
    this.retryClose(browser.close);
    this.desktopChanged();
  };

  private waitForDesktopChange = (signal: AbortSignal) => {
    signal.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      const wake = () => {
        this.desktopWaiters.delete(wake);
        signal.removeEventListener("abort", abort);
        resolve();
      };

      const abort = () => {
        this.desktopWaiters.delete(wake);
        reject(signal.reason);
      };

      this.desktopWaiters.add(wake);
      signal.addEventListener("abort", abort, { once: true });
    });
  };

  private desktopChanged = () => {
    for (const wake of this.desktopWaiters) {
      wake();
    }
  };

  // Guest commands and service requests can affect the foreground tab; scoped browser tools do not use this gate.
  withDesktopAccess = async (signal: AbortSignal, run: () => Promise<void>) => {
    while (this.desktopInUse || this.active()) {
      await this.waitForDesktopChange(signal);
    }

    signal.throwIfAborted();
    this.desktopInUse = true;
    try {
      await run();
    } finally {
      this.desktopInUse = false;
      this.desktopChanged();
    }
  };

  private scheduleApproval = (id: string) =>
    this.db.all<ScheduleApproval>("SELECT revision,task FROM viber_schedules WHERE id=?", id)[0];

  private canProceed = (id: string, requireComputer = true) => {
    const lease = this.leases.get(id);
    if (!lease || (requireComputer && !this.db.settings().allow_viber_communication)) {
      return false;
    }

    if (!lease.scheduleId) {
      return true;
    }

    const [schedule] = this.db.all<ScheduleApproval>(
      `SELECT s.revision,s.task FROM viber_schedules s JOIN viber_user_actions a
       ON a.schedule_id=s.id WHERE a.id=? AND s.id=? AND a.ready=1 AND a.resolved=0
       AND s.status='blocked_sign_in' AND json_type(s.task,'$.browser_origins')='array'
       AND json_array_length(s.task,'$.browser_origins')>0`,
      id,
      lease.scheduleId,
    );

    return Boolean(
      schedule &&
      schedule.revision === lease.approval?.revision &&
      schedule.task === lease.approval.task,
    );
  };

  canActivate = () =>
    Boolean(
      this.activation &&
      !this.activation.controller.signal.aborted &&
      this.canProceed(this.activation.id),
    );

  private assertCanProceed = (id: string, requireComputer = true) => {
    if (!this.canProceed(id, requireComputer)) {
      throw new AdeError(
        "user_action",
        "The schedule or Shared Computer permission changed. Request sign-in again.",
      );
    }
  };

  close = async () => {
    this.closed = true;
    clearTimeout(this.cleanupTimer);
    for (const [id, { browser }] of this.leases) {
      this.release(id, browser);
    }

    for (const { browser } of this.resumed.values()) {
      this.closing.add(browser.close);
    }

    this.resumed.clear();
    await this.cleanup;
    this.closeReleased(true);
    await this.cleanup;
    this.closeReleased(true);
    await this.cleanup;
    if (this.closing.size) {
      process.stderr.write(
        `Unable to close ${this.closing.size} Shared Computer browser tab(s).\n`,
      );
    }
  };

  private matchesResumedSchedule = (scheduleId: string, revision: number) =>
    this.db.all(
      "SELECT 1 FROM viber_schedules WHERE id=? AND revision=? AND status IN ('active','retrying')",
      scheduleId,
      revision,
    ).length > 0;

  reclaim = (scheduleId: string, allowed: boolean) => {
    const lease = this.resumed.get(scheduleId);
    if (!lease) {
      return;
    }

    const reuse = allowed && this.matchesResumedSchedule(scheduleId, lease.revision);
    this.resumed.delete(scheduleId);
    if (!reuse) {
      this.retryClose(lease.browser.close);
      return;
    }

    return { tab: lease.browser.tab, signInOrigin: lease.browser.signInOrigin() };
  };

  browserAction = (
    scope: ActionScope,
    browser: { takeover: () => BrowserLease },
    scheduleId?: string,
    suspend?: (id: string) => void,
  ): NativeTool => ({
    name: "request_user_action",
    description:
      "Pause for human sign-in on an already open Shared Computer page. The user signs in on the computer and resumes from the chat card. Never request or accept credentials.",
    input: z.strictObject({ action: z.literal("authenticate") }),
    run: async (_input, signal) => {
      signal.throwIfAborted();
      while (!scheduleId && this.active()) {
        if (typeof scope === "string" && this.list(scope).length) {
          throw new AdeError("busy", "Another sign-in request is using Shared Computer.");
        }

        await this.waitForDesktopChange(signal);
      }

      signal.throwIfAborted();
      const approval = scheduleId ? this.scheduleApproval(scheduleId) : undefined;
      const lease = browser.takeover();
      const id = randomUUID();
      let suspended = false;
      let continueBrowser = false;
      this.leases.set(id, { browser: lease, scheduleId, approval });
      try {
        this.rememberTab(lease.tab);

        if (typeof scope === "string") {
          this.db.run(
            "INSERT INTO viber_user_actions(id,session_id,schedule_id,hostname,created_at,ready) VALUES(?,?,?,?,?,?)",
            id,
            scope,
            scheduleId ?? null,
            lease.hostname,
            now(),
            scheduleId ? 0 : 1,
          );
        } else {
          this.teamActions.set(id, {
            teamId: scope.teamId,
            action: {
              id,
              hostname: lease.hostname,
              initiating_hostname: lease.initiatingHostname,
              created_at: now(),
            },
          });
        }

        if (scheduleId) {
          suspend?.(id);
          suspended = true;
          return { status: "waiting_for_authentication" };
        }

        const resumed = new Promise<boolean>((resolve, reject) => {
          const abort = () => {
            this.waiting.delete(id);
            reject(signal.reason);
          };

          this.waiting.set(id, (dismiss) => {
            signal.removeEventListener("abort", abort);
            resolve(dismiss);
          });

          signal.addEventListener("abort", abort, { once: true });
        });

        this.changed();
        if (await resumed) {
          return {
            status: "cancelled",
            next: "The user dismissed the sign-in request. Stop this activity.",
          };
        }

        continueBrowser = true;
        return {
          status: "user_resumed",
          next: "Inspect the page and verify access before continuing the original request.",
        };
      } finally {
        if (!suspended) {
          this.waiting.delete(id);
          if (continueBrowser) {
            this.leases.delete(id);
            if (this.takeover === id) {
              this.takeover = undefined;
            }

            lease.resume();
          } else {
            this.release(id, lease);
          }

          if (typeof scope === "string") {
            this.discard.add(id);
          } else {
            this.teamActions.delete(id);
          }

          this.reconcile();
          this.desktopChanged();
          this.wakeQueue();
          this.changed();
        }
      }
    },
  });

  private pending = (scope: ActionScope, id: string) => {
    const action =
      typeof scope === "string"
        ? this.db.all<{ schedule_id: string | null }>(
            `SELECT a.schedule_id FROM viber_user_actions a LEFT JOIN viber_schedules s ON a.schedule_id=s.id
             WHERE a.id=? AND a.session_id=? AND a.ready=1 AND a.resolved=0 AND s.team_id IS NULL`,
            id,
            scope,
          )[0]
        : this.teamActions.get(id)?.teamId === scope.teamId && this.waiting.has(id)
          ? { schedule_id: null }
          : this.db.all<{ schedule_id: string }>(
              `SELECT a.schedule_id FROM viber_user_actions a JOIN viber_schedules s ON a.schedule_id=s.id
               WHERE a.id=? AND s.team_id=? AND a.ready=1 AND a.resolved=0`,
              id,
              scope.teamId,
            )[0];

    const lease = this.leases.get(id);
    if (!action || !lease || action.schedule_id !== (lease.scheduleId ?? null)) {
      throw new AdeError("user_action", "This sign-in request is no longer pending.");
    }

    return action;
  };

  takeControl = async (scope: ActionScope, id: string) => {
    if (this.active(id)) {
      throw new AdeError("busy", "Another sign-in request is using Shared Computer.");
    }

    this.pending(scope, id);
    this.assertCanProceed(id);
    if (this.activation?.id === id) {
      throw new AdeError("busy", "Wait for Shared Computer to open the sign-in page.");
    }

    if (this.takeover === id) {
      return;
    }

    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]);
    this.activation = { id, controller };
    try {
      while (this.desktopInUse) {
        await this.waitForDesktopChange(signal);
      }

      signal.throwIfAborted();
      this.assertCanProceed(id);

      await this.leases.get(id)!.browser.activate(signal, () => {
        this.assertCanProceed(id);
        this.takeover = id;
      });
    } finally {
      if (this.activation?.controller === controller) {
        this.activation = undefined;
        this.desktopChanged();
        this.wakeQueue();
      }
    }
  };

  resolve = (
    scope: ActionScope,
    id: string,
    dismiss: boolean,
    finish?: (scheduleId: string) => void,
  ) => {
    const action = this.pending(scope, id);
    if (!dismiss && this.activation?.id === id) {
      throw new AdeError("busy", "Wait for Shared Computer to open the sign-in page.");
    }

    this.assertCanProceed(id, !dismiss);

    if (action.schedule_id) {
      if (!finish) {
        throw new AdeError("user_action", "The schedule sign-in request needs a session.");
      }

      const lease = this.leases.get(id)!;
      const { browser } = lease;
      this.leases.delete(id);
      if (!dismiss && lease.approval) {
        // Resuming increments the revision before notifying synchronous listeners.
        this.resumed.set(action.schedule_id, { browser, revision: lease.approval.revision + 1 });
      }

      try {
        finish(action.schedule_id);
      } catch (error) {
        this.leases.set(id, lease);
        this.resumed.delete(action.schedule_id);
        throw error;
      }

      if (dismiss) {
        this.release(id, browser);
      } else {
        browser.resume();
      }
    } else {
      const continueTurn = this.waiting.get(id);
      if (!continueTurn) {
        throw new AdeError("user_action", "The conversation is no longer waiting for sign-in.");
      }

      this.waiting.delete(id);
      continueTurn(dismiss);
    }

    if (action.schedule_id && this.takeover === id) {
      this.takeover = undefined;
    }

    this.desktopChanged();
    this.wakeQueue();
    this.changed();
  };

  active = (except = "") => {
    this.reconcile();
    return this.hasActive(except);
  };

  hasActive = (except = "") =>
    (this.activation !== undefined && this.activation.id !== except) ||
    [...this.leases].some(
      ([id, { scheduleId }]) => id !== except && (!scheduleId || id === this.takeover),
    );
}
