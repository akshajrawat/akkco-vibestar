import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Database } from "../../storage/database";
import { AdeError, now } from "../../domain";
import type { NativeTool } from "../transport";

export interface UserAction {
  id: string;
  hostname: string;
  created_at: string;
}

export class UserActions {
  private readonly waiting = new Map<string, (dismiss: boolean) => void>();

  private takeover?: string;

  constructor(
    private readonly db: Database,
    private readonly changed: () => void,
  ) {
    this.db.run("DELETE FROM viber_user_actions WHERE schedule_id IS NULL OR ready=0");
  }

  list = (sessionId: string) =>
    this.db.all<UserAction>(
      "SELECT id,hostname,created_at FROM viber_user_actions WHERE session_id=? AND ready=1 AND resolved=0 ORDER BY rowid",
      sessionId,
    );

  browserAction = (
    sessionId: string,
    browser: { takeover: () => string; resume: () => void },
    scheduleId?: string,
    suspend?: (id: string) => void,
  ): NativeTool => ({
    name: "request_user_action",
    description:
      "Pause for human sign-in on an already open Shared Computer page. The user signs in on the computer and resumes from the chat card. Never request or accept credentials.",
    input: z.strictObject({ action: z.literal("authenticate") }),
    run: async (_input, signal) => {
      signal.throwIfAborted();
      const hostname = browser.takeover();
      const id = randomUUID();
      try {
        this.db.run(
          "INSERT INTO viber_user_actions(id,session_id,schedule_id,hostname,created_at,ready) VALUES(?,?,?,?,?,?)",
          id,
          sessionId,
          scheduleId ?? null,
          hostname,
          now(),
          scheduleId ? 0 : 1,
        );

        if (scheduleId) {
          suspend?.(id);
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

        return {
          status: "user_resumed",
          next: "Inspect the page and verify access before continuing the original request.",
        };
      } finally {
        if (!scheduleId) {
          this.db.run("DELETE FROM viber_user_actions WHERE id=?", id);
          browser.resume();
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

    if (!action) {
      throw new AdeError("user_action", "This sign-in request is no longer pending.");
    }

    return action;
  };

  takeControl = (sessionId: string, id: string) => {
    this.pending(sessionId, id);
    if (this.active(id)) {
      throw new AdeError("busy", "Another sign-in request is using Shared Computer.");
    }

    this.takeover = id;
  };

  resolve = (
    sessionId: string,
    id: string,
    dismiss: boolean,
    finish: (scheduleId: string) => void,
  ) => {
    const action = this.pending(sessionId, id);
    if (action.schedule_id) {
      finish(action.schedule_id);
    } else {
      const continueTurn = this.waiting.get(id);
      if (!continueTurn) {
        throw new AdeError("user_action", "The conversation is no longer waiting for sign-in.");
      }

      this.waiting.delete(id);
      continueTurn(dismiss);
    }

    if (this.takeover === id) {
      this.takeover = undefined;
    }

    this.db.run("UPDATE viber_user_actions SET resolved=1 WHERE id=?", id);
    this.changed();
  };

  active = (except = "") =>
    this.db.all(
      `SELECT 1 FROM viber_user_actions AS action
       JOIN viber_sessions AS session ON session.id=action.session_id
       WHERE action.resolved=0 AND action.id<>? AND (action.schedule_id IS NULL OR action.id=?) AND NOT EXISTS (
         SELECT 1 FROM retired_viber_profiles WHERE profile_id=session.profile_id
       ) LIMIT 1`,
      except,
      this.takeover ?? "",
    ).length > 0;
}
