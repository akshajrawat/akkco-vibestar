import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Database } from "../../storage/database";
import { AdeError, now } from "../../domain";
import type { NativeTool } from "../transport";
import type { BrowserLease } from "../computer/browser";

export interface UserAction {
  id: string;
  hostname: string;
  created_at: string;
  initiating_hostname?: string;
}

export class UserActions {
  private readonly waiting = new Map<string, (dismiss: boolean) => void>();

  private readonly leases = new Map<string, { browser: BrowserLease; scheduleId?: string }>();

  private readonly resumed = new Map<string, BrowserLease>();

  private readonly discard = new Set<string>();

  private readonly closing = new Set<BrowserLease["close"]>();

  private cleanup?: Promise<void>;

  private cleanupTimer?: ReturnType<typeof setTimeout>;

  private closed = false;

  private takeover?: string;

  private activation?: { id: string; controller: AbortController };

  constructor(
    private readonly db: Database,
    private readonly changed: () => void,
  ) {
    this.db.run("DELETE FROM viber_user_actions");
  }

  list = (sessionId: string) => {
    this.reconcile();
    return this.db
      .all<UserAction>(
        "SELECT id,hostname,created_at FROM viber_user_actions WHERE session_id=? AND ready=1 AND resolved=0 ORDER BY rowid",
        sessionId,
      )
      .flatMap((action) => {
        const lease = this.leases.get(action.id)?.browser;
        return lease ? [{ ...action, initiating_hostname: lease.initiatingHostname }] : [];
      });
  };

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
      for (const [id, { browser, scheduleId }] of this.leases) {
        if (scheduleId && !this.db.all("SELECT 1 FROM viber_user_actions WHERE id=?", id).length) {
          this.release(id, browser);
        }
      }

      for (const [scheduleId, browser] of this.resumed) {
        if (
          !this.db.all(
            "SELECT 1 FROM viber_schedules WHERE id=? AND status IN ('active','retrying')",
            scheduleId,
          ).length
        ) {
          this.resumed.delete(scheduleId);
          this.closing.add(browser.close);
        }
      }
    } catch {
      // Missing rows can be confirmed once storage is readable again.
    }

    this.closeReleased();
  };

  private closeReleased = () => {
    if (this.cleanup || !this.closing.size) {
      return;
    }

    clearTimeout(this.cleanupTimer);

    this.cleanup = (async () => {
      for (const close of [...this.closing]) {
        try {
          await close(AbortSignal.timeout(12000));
          this.closing.delete(close);
        } catch {
          // Keep ownership until the computer is available and the tab closes.
        }
      }
    })().finally(() => {
      this.cleanup = undefined;
      if (!this.closed && this.closing.size) {
        this.cleanupTimer = setTimeout(this.closeReleased, 1000);
        this.cleanupTimer.unref();
      }
    });
  };

  retryClose = (close: BrowserLease["close"]) => {
    this.closing.add(close);
    this.closeReleased();
  };

  private release = (id: string, browser: BrowserLease) => {
    this.leases.delete(id);
    if (this.activation?.id === id) {
      this.activation.controller.abort();
    }

    if (this.takeover === id) {
      this.takeover = undefined;
      browser.abandon();
      return;
    }

    browser.resume();
    this.retryClose(browser.close);
  };

  close = async () => {
    this.closed = true;
    clearTimeout(this.cleanupTimer);
    for (const [id, { browser }] of this.leases) {
      this.release(id, browser);
    }

    for (const lease of this.resumed.values()) {
      this.closing.add(lease.close);
    }

    this.resumed.clear();
    await this.cleanup;
    this.closeReleased();
    await this.cleanup;
    this.closeReleased();
    await this.cleanup;
    if (this.closing.size) {
      process.stderr.write(
        `Unable to close ${this.closing.size} Shared Computer browser tab(s).\n`,
      );
    }
  };

  reclaim = (scheduleId: string, allowed: boolean) => {
    const lease = this.resumed.get(scheduleId);
    this.resumed.delete(scheduleId);
    if (lease && !allowed) {
      this.retryClose(lease.close);
      return;
    }

    return lease && { tab: lease.tab, signInOrigin: lease.signInOrigin() };
  };

  browserAction = (
    sessionId: string,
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
      if (!scheduleId && this.active()) {
        throw new AdeError("busy", "Another sign-in request is using Shared Computer.");
      }

      const lease = browser.takeover();
      const id = randomUUID();
      let suspended = false;
      let continueBrowser = false;
      this.leases.set(id, { browser: lease, scheduleId });
      try {
        this.db.run(
          "INSERT INTO viber_user_actions(id,session_id,schedule_id,hostname,created_at,ready) VALUES(?,?,?,?,?,?)",
          id,
          sessionId,
          scheduleId ?? null,
          lease.hostname,
          now(),
          scheduleId ? 0 : 1,
        );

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

          this.discard.add(id);
          this.reconcile();
          this.changed();
        }
      }
    },
  });

  private pending = (sessionId: string, id: string) => {
    const [action] = this.db.all<{ schedule_id: string | null }>(
      "SELECT schedule_id FROM viber_user_actions WHERE id=? AND session_id=? AND ready=1 AND resolved=0",
      id,
      sessionId,
    );

    if (!action || !this.leases.has(id)) {
      throw new AdeError("user_action", "This sign-in request is no longer pending.");
    }

    return action;
  };

  takeControl = async (sessionId: string, id: string) => {
    if (this.active(id)) {
      throw new AdeError("busy", "Another sign-in request is using Shared Computer.");
    }

    this.pending(sessionId, id);
    if (this.activation?.id === id) {
      throw new AdeError("busy", "Wait for Shared Computer to open the sign-in page.");
    }

    if (this.takeover === id) {
      return;
    }

    this.takeover = id;
    const controller = new AbortController();
    this.activation = { id, controller };
    try {
      await this.leases
        .get(id)!
        .browser.activate(AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]));
    } catch (error) {
      if (this.takeover === id) {
        this.takeover = undefined;
      }

      throw error;
    } finally {
      if (this.activation?.controller === controller) {
        this.activation = undefined;
      }
    }
  };

  resolve = (
    sessionId: string,
    id: string,
    dismiss: boolean,
    finish: (scheduleId: string) => void,
  ) => {
    const action = this.pending(sessionId, id);
    if (!dismiss && this.activation?.id === id) {
      throw new AdeError("busy", "Wait for Shared Computer to open the sign-in page.");
    }

    if (action.schedule_id) {
      const lease = this.leases.get(id)!;
      const { browser } = lease;
      this.leases.delete(id);
      if (!dismiss) {
        this.resumed.set(action.schedule_id, browser);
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

    this.changed();
  };

  active = (except = "") => {
    this.reconcile();
    return [...this.leases].some(
      ([id, { scheduleId }]) => id !== except && (!scheduleId || id === this.takeover),
    );
  };
}
