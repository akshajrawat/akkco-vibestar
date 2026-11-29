import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { AdeError, now } from "../../domain";
import { redact } from "../../execution/runtime/process";
import type { Database } from "../../storage/database";
import {
  minimumScheduleMinutes,
  type Cadence,
  type ScheduleStatus,
  type ScheduleTask,
  type ViberSchedule,
} from "../../vibers/schedule-contracts";
import {
  scheduledChanges,
  ScheduledOutputSchema,
  type ScheduledOutput,
} from "../../vibers/scheduled-output";
import { scheduleTiming, type TriggerInput } from "../../tools/scheduling/inputs";
import { nextScheduleRun } from "../../vibers/schedule-time";
import { browserOrigin } from "../../tools/computer/urls";

interface ScheduleRow extends Omit<ViberSchedule, "task" | "cadence"> {
  task: string;
  cadence: string;
  profile_id: string;
  revision: number;
  cursor: string | null;
  claim: string | null;
  last_result: string | null;
}

interface ScheduleOutcome {
  status: ScheduleStatus;
  defer?: true;
  cursor?: string;
  error?: string;
  message?: string;
  summary?: string;
  actionId?: string;
}

type Targets = Exclude<TriggerInput, { action: "create" }>["targets"];

type Scope = { profileId: string; sessionId: string };

const minDelay = minimumScheduleMinutes * 60000;
const runnable = "next_run_at IS NOT NULL AND status IN ('pending','active','retrying')";

const applyRunFloor = (cadence: Cadence, at: number, lastRun: number | null, timezone: string) => {
  if (cadence.kind === "once" || lastRun === null || at >= lastRun + minDelay) {
    return at;
  }

  const earliest = lastRun + minDelay;
  return cadence.kind === "clock" ? nextScheduleRun(cadence, earliest - 1, timezone) : earliest;
};

const unpack = (row: ScheduleRow): ViberSchedule => ({
  id: row.id,
  name: row.name,
  instructions: row.instructions,
  task: JSON.parse(row.task) as ScheduleTask,
  cadence: JSON.parse(row.cadence) as Cadence,
  timezone: row.timezone,
  error: row.error,
  last_run_at: row.last_run_at,
  next_run_at: row.status === "blocked_sign_in" ? null : row.next_run_at,
  last_result: row.last_result ?? null,
  status: row.status,
  ...(row.claim ? { running: true } : {}),
});

export class ViberSchedules {
  private inFlight?: {
    id: string;
    profileId: string;
    controller: AbortController;
    done: Promise<void>;
  };

  private timer?: ReturnType<typeof setTimeout>;

  private running?: Promise<void>;

  private started = false;

  constructor(
    private readonly db: Database,
    private readonly canRun: () => boolean,
    private readonly changed: () => void,
    private readonly instruct: (
      profileId: string,
      sessionId: string,
      schedule: ViberSchedule,
      baseline: string | null,
      signal: AbortSignal,
    ) => Promise<ScheduledOutput>,
  ) {}

  start = () => {
    this.db.transaction(() => {
      const interrupted = this.db.all<ScheduleRow>(
        "SELECT * FROM viber_schedules WHERE claim IS NOT NULL",
      );

      for (const row of interrupted) {
        this.releaseInterrupted(row);
      }
    });

    this.started = true;
    this.wake();
  };

  private releaseInterrupted = (row: ScheduleRow) => {
    const { task, cadence, timezone } = unpack(row);
    const interrupted = task.kind === "instruction";
    const once = cadence.kind === "once";

    this.db.run(
      "UPDATE viber_schedules SET claim=NULL,status=?,next_run_at=?,error=? WHERE id=? AND claim=?",
      interrupted ? (once ? "paused" : "retrying") : row.status,
      interrupted
        ? once
          ? null
          : nextScheduleRun(cadence, Date.now(), timezone)
        : row.next_run_at,
      interrupted ? "The previous execution was interrupted." : row.error,
      row.id,
      row.claim,
    );

    this.db.run(
      "UPDATE viber_schedule_runs SET status='interrupted',finished_at=? WHERE id=? AND status='running'",
      Date.now(),
      row.claim,
    );
  };

  stop = () => {
    this.started = false;
    clearTimeout(this.timer);
    this.inFlight?.controller.abort();
  };

  close = async () => {
    this.stop();
    await this.running;
  };

  wake = () => {
    clearTimeout(this.timer);
    if (!this.started || this.running || !this.canRun()) {
      return;
    }

    const [row] = this.db.all<{ next_run_at: number }>(
      `SELECT next_run_at FROM viber_schedules WHERE claim IS NULL AND ${runnable}
       AND EXISTS (SELECT 1 FROM viber_sessions WHERE profile_id=viber_schedules.profile_id)
       AND NOT EXISTS (SELECT 1 FROM retired_viber_profiles WHERE profile_id=viber_schedules.profile_id)
       ORDER BY next_run_at LIMIT 1`,
    );

    if (row) {
      // Bound the wait so wall-clock changes and waking from sleep get noticed.
      const delay = Math.max(0, Math.min(60000, row.next_run_at - Date.now()));

      this.timer = setTimeout(() => {
        this.running = this.runDue()
          .catch((error: unknown) => {
            process.stderr.write(`Viber schedules: ${redact(String(error))}\n`);
          })
          .finally(() => {
            this.running = undefined;
            this.wake();
          });
      }, delay);

      this.timer.unref();
    }
  };

  list = (profileId: string) =>
    this.db
      .all<ScheduleRow>(
        `SELECT * FROM viber_schedules WHERE profile_id=?
       AND NOT EXISTS (SELECT 1 FROM retired_viber_profiles WHERE profile_id=?)
       ORDER BY status IN ('completed','cancelled'), name COLLATE NOCASE, rowid`,
        profileId,
        profileId,
      )
      .map(unpack);

  abortForProfile = async (profileId: string) => {
    const active = this.inFlight;
    if (active?.profileId !== profileId) {
      return;
    }

    active.controller.abort();
    await active.done;
  };

  cancelForProfile = (profileId: string) => {
    const running = this.inFlight;
    if (running?.profileId === profileId) {
      running.controller.abort();
    }

    this.db.run(
      "UPDATE viber_schedules SET status='cancelled',next_run_at=NULL,claim=NULL,revision=revision+1 WHERE profile_id=? AND status NOT IN ('completed','cancelled')",
      profileId,
    );
  };

  private select = (profileId: string, targets: Targets) => {
    const schedules = this.list(profileId);
    if (targets === "all") {
      return schedules;
    }

    return [...new Set(targets)].map((id) => {
      const schedule = schedules.find((entry) => entry.id === id);
      if (!schedule) {
        throw new AdeError(
          "schedule_missing",
          "A selected schedule does not belong to this Viber.",
        );
      }

      return schedule;
    });
  };

  info = (profileId: string, action: "list" | "inspect" | "history", targets: Targets = "all") => {
    if (action === "history") {
      if (targets !== "all") {
        this.select(profileId, targets);
      }

      return {
        runs: this.db.all(
          `SELECT id,schedule_id,started_at,finished_at,status,result FROM viber_schedule_runs
         WHERE profile_id=? AND (?='all' OR schedule_id IN (SELECT value FROM json_each(?)))
         ORDER BY started_at DESC,rowid DESC LIMIT 100`,
          profileId,
          targets === "all" ? "all" : "selected",
          JSON.stringify(targets),
        ),
      };
    }

    return { schedules: this.select(profileId, targets) };
  };

  trigger = (scope: Scope, input: TriggerInput) => {
    const time = Date.now();

    const schedules = this.db.transaction(() => {
      const affected =
        input.action === "create"
          ? [this.create(scope.profileId, input, time)]
          : this.select(scope.profileId, input.targets).map((schedule) =>
              this.update(scope.profileId, schedule, input, time),
            );

      if (affected.length) {
        this.post(
          scope.sessionId,
          affected
            .map(
              ({ name, id }) =>
                `**Schedule ${input.action === "create" ? "saved" : input.action === "run_now" ? "queued" : "updated"}** · ${name} (${id})`,
            )
            .join("\n\n"),
        );
      }

      return affected;
    });

    this.interruptChanged(schedules.map(({ id }) => id));
    return { schedules };
  };

  remove = (scope: Scope, targets: Targets) => {
    const deleted = this.db.transaction(() => {
      const schedules = this.select(scope.profileId, targets);
      for (const { id } of schedules) {
        this.db.run("DELETE FROM viber_schedules WHERE id=? AND profile_id=?", id, scope.profileId);
      }

      if (schedules.length) {
        this.post(
          scope.sessionId,
          `**Schedules deleted** · ${schedules.map(({ name }) => name).join(", ")}`,
        );
      }

      return schedules.map(({ id, name }) => ({ id, name }));
    });

    this.interruptChanged(deleted.map(({ id }) => id));
    return { deleted };
  };

  private interruptChanged = (ids: string[]) => {
    if (this.inFlight && ids.includes(this.inFlight.id)) {
      this.inFlight.controller.abort();
    }

    this.changed();
    this.wake();
  };

  private task = (
    input: Extract<TriggerInput, { action: "create" | "update" }>,
    cadence: Cadence,
    previous?: ScheduleTask,
  ): ScheduleTask => {
    if ((input.task ?? previous?.kind) === "reminder") {
      return { kind: "reminder" };
    }

    const instruction = previous?.kind === "instruction" ? previous : undefined;

    const changesOnly =
      cadence.kind !== "once" && (input.changes_only ?? instruction?.changes_only);

    const origins = input.browser_origins?.map(browserOrigin) ?? instruction?.browser_origins;
    return {
      kind: "instruction",
      ...(changesOnly ? { changes_only: true } : {}),
      ...(origins?.length ? { browser_origins: [...new Set(origins)] } : {}),
    };
  };

  private create = (
    profileId: string,
    input: Extract<TriggerInput, { action: "create" }>,
    time: number,
  ) => {
    const { cadence, timezone } = scheduleTiming(input, time);
    const task = this.task(input, cadence);
    const instructions = redact(input.instructions);

    const duplicate = this.list(profileId).find(
      (schedule) =>
        !["completed", "cancelled"].includes(schedule.status) &&
        schedule.timezone === timezone &&
        schedule.instructions === instructions &&
        JSON.stringify(schedule.task) === JSON.stringify(task) &&
        JSON.stringify(schedule.cadence) === JSON.stringify(cadence),
    );

    if (duplicate) {
      return duplicate;
    }

    const id = randomUUID();
    const cursor = this.initialCursor(task, input.initial_result);

    this.db.run(
      `INSERT INTO viber_schedules(id,profile_id,name,instructions,task,cadence,timezone,next_run_at,status,cursor)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
      id,
      profileId,
      redact(input.name),
      instructions,
      JSON.stringify(task),
      JSON.stringify(cadence),
      timezone,
      nextScheduleRun(cadence, time, timezone),
      "active",
      cursor,
    );

    return this.get(profileId, id);
  };

  private initialCursor = (task: ScheduleTask, result: unknown) =>
    result && task.kind === "instruction" && task.changes_only
      ? (scheduledChanges(ScheduledOutputSchema.parse(result), null).cursor ?? null)
      : null;

  private get = (profileId: string, id: string) =>
    unpack(
      this.db.all<ScheduleRow>(
        "SELECT * FROM viber_schedules WHERE id=? AND profile_id=?",
        id,
        profileId,
      )[0],
    );

  private update = (
    profileId: string,
    schedule: ViberSchedule,
    input: Exclude<TriggerInput, { action: "create" }>,
    time: number,
  ) => {
    let { name, instructions, cadence, timezone, task, status, error, next_run_at: due } = schedule;
    let reset = false;
    let cursor: string | null = null;
    if (input.action === "update") {
      const timing = scheduleTiming(input, time, schedule);
      ({ cadence, timezone } = timing);
      task = this.task(input, cadence, task);
      name = input.name ? redact(input.name) : name;
      instructions = input.instructions ? redact(input.instructions) : instructions;

      reset =
        instructions !== schedule.instructions ||
        JSON.stringify(task) !== JSON.stringify(schedule.task);

      cursor = this.initialCursor(task, input.initial_result);
      if (status === "blocked_sign_in") {
        due = schedule.last_run_at ?? time;
      }

      if (timing.changed && !["paused", "blocked_sign_in"].includes(status)) {
        status = "active";
        error = null;
        due = nextScheduleRun(cadence, time, timezone);
      }
    } else if (input.action === "pause") {
      if (status === "completed" || status === "cancelled") {
        return schedule;
      }

      status = "paused";
      due = null;
      error = null;
    } else if (input.action === "resume" || input.action === "run_now") {
      if (
        input.action === "resume" &&
        !["paused", "blocked_sign_in", "retrying"].includes(status)
      ) {
        return schedule;
      }

      due =
        input.action === "run_now" || status === "blocked_sign_in"
          ? time
          : nextScheduleRun(cadence, time, timezone);

      status = "active";
      error = null;
    }

    if (due !== null && status !== "blocked_sign_in") {
      due =
        input.action === "run_now" || schedule.status === "blocked_sign_in"
          ? Math.max(due, cadence.kind === "once" ? due : (schedule.last_run_at ?? 0) + minDelay)
          : applyRunFloor(cadence, due, schedule.last_run_at, timezone);
    }

    this.db.run(
      `UPDATE viber_schedules SET name=?,instructions=?,task=?,cadence=?,timezone=?,next_run_at=?,
       status=?,error=?,cursor=CASE WHEN ? THEN ? ELSE coalesce(?,cursor) END,claim=NULL,revision=revision+1
       WHERE id=? AND profile_id=?`,
      name,
      instructions,
      JSON.stringify(task),
      JSON.stringify(cadence),
      timezone,
      due,
      status,
      error,
      Number(reset),
      cursor,
      cursor,
      schedule.id,
      profileId,
    );

    if (status !== "blocked_sign_in") {
      this.db.run("DELETE FROM viber_user_actions WHERE schedule_id=?", schedule.id);
    }

    return this.get(profileId, schedule.id);
  };

  resumeAfterAuthentication = (profileId: string, scheduleId: string) => {
    const schedule = this.select(profileId, [scheduleId])[0];
    if (schedule.status !== "blocked_sign_in") {
      throw new AdeError("schedule_state", "This schedule is no longer waiting for sign-in.");
    }

    this.db.transaction(() =>
      this.update(profileId, schedule, { action: "resume", targets: [scheduleId] }, Date.now()),
    );

    this.changed();
    this.wake();
  };

  private runDue = async () => {
    const due = this.db.all<{ id: string }>(
      `SELECT id FROM viber_schedules WHERE claim IS NULL AND ${runnable} AND next_run_at<=?
       AND EXISTS (SELECT 1 FROM viber_sessions WHERE profile_id=viber_schedules.profile_id)
       AND NOT EXISTS (SELECT 1 FROM retired_viber_profiles WHERE profile_id=viber_schedules.profile_id)
       ORDER BY next_run_at,rowid`,
      Date.now(),
    );

    for (const { id } of due) {
      if (!this.started || !this.canRun()) {
        return;
      }

      const claim = randomUUID();
      const startedAt = Date.now();

      const row = this.db.transaction(() => {
        const [candidate] = this.db.all<ScheduleRow & { session_id: string }>(
          `SELECT schedule.*,session.id AS session_id FROM viber_schedules schedule
           JOIN viber_sessions session ON session.profile_id=schedule.profile_id
           WHERE schedule.id=? AND schedule.claim IS NULL AND ${runnable} AND next_run_at<=?
           AND NOT EXISTS (SELECT 1 FROM retired_viber_profiles WHERE profile_id=schedule.profile_id)`,
          id,
          startedAt,
        );

        if (!candidate || candidate.next_run_at === null) {
          return;
        }

        const { cadence, timezone } = unpack(candidate);
        if (
          cadence.kind !== "once" &&
          candidate.last_run_at !== null &&
          startedAt < candidate.last_run_at + minDelay
        ) {
          const deferred = applyRunFloor(
            cadence,
            candidate.next_run_at,
            candidate.last_run_at,
            timezone,
          );

          this.db.run("UPDATE viber_schedules SET next_run_at=? WHERE id=?", deferred, id);
          this.changed();
          return;
        }

        this.db.run(
          "UPDATE viber_schedules SET claim=?,last_run_at=? WHERE id=?",
          claim,
          startedAt,
          id,
        );

        this.db.run(
          "INSERT INTO viber_schedule_runs(id,schedule_id,profile_id,started_at,status) VALUES(?,?,?,?,'running')",
          claim,
          id,
          candidate.profile_id,
          startedAt,
        );

        return {
          ...candidate,
          claim,
          last_run_at: startedAt,
          prior_last_run_at: candidate.last_run_at,
        };
      });

      if (row) {
        await this.run(row);
      }
    }
  };

  private run = async (
    row: ScheduleRow & { session_id: string; prior_last_run_at: number | null },
  ) => {
    const controller = new AbortController();
    let finish!: () => void;

    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });

    this.inFlight = { id: row.id, profileId: row.profile_id, controller, done };
    try {
      this.changed();
      const schedule = unpack(row);
      const result = await this.execute(row, schedule, controller.signal);
      const time = Date.now();

      const due =
        result.status === "completed" || result.status === "paused"
          ? null
          : result.status === "blocked_sign_in"
            ? row.next_run_at
            : result.defer
              ? time + 1000
              : result.status === "active"
                ? applyRunFloor(
                    schedule.cadence,
                    nextScheduleRun(schedule.cadence, time, schedule.timezone),
                    row.last_run_at,
                    schedule.timezone,
                  )
                : time + minDelay;

      if (await this.finalize(row, result, due, controller.signal)) {
        this.changed();
      }
    } finally {
      this.inFlight = undefined;
      try {
        this.db.transaction(() => {
          this.releaseInterrupted(row);
          this.db.run("DELETE FROM viber_user_actions WHERE schedule_id=? AND ready=0", row.id);
        });

        if (controller.signal.aborted) {
          this.changed();
        }
      } finally {
        finish();
      }
    }
  };

  private execute = async (
    row: ScheduleRow & { session_id: string },
    schedule: ViberSchedule,
    signal: AbortSignal,
  ): Promise<ScheduleOutcome> => {
    const nextStatus = schedule.cadence.kind === "once" ? "completed" : "active";
    if (schedule.task.kind === "reminder") {
      return { status: nextStatus, message: `**Reminder**\n\n${schedule.instructions}` };
    }

    try {
      const changesOnly = schedule.task.changes_only === true;

      const result = await this.instruct(
        row.profile_id,
        row.session_id,
        schedule,
        changesOnly ? row.cursor : null,
        signal,
      );

      if (result.outcome === "observed") {
        if (changesOnly && !result.observations.some(({ value }) => value !== null)) {
          return this.failedRun(row, "retrying", "The Viber could not verify any observations.");
        }

        return changesOnly
          ? { status: nextStatus, ...scheduledChanges(result, row.cursor), summary: result.summary }
          : { status: nextStatus, message: result.summary, summary: result.summary };
      }

      const status = {
        access_required: "blocked_sign_in",
        target_missing: "paused",
        temporary_failure: "retrying",
      } as const;

      return this.failedRun(row, status[result.outcome], result.summary);
    } catch (error) {
      if (error instanceof AdeError && error.kind === "user_action") {
        return {
          status: "blocked_sign_in",
          error: "Sign in on Shared Computer to continue.",
          actionId: error.message,
        };
      }

      if (error instanceof AdeError && error.kind === "busy") {
        return { status: row.status, error: row.error ?? undefined, defer: true };
      }

      return this.failedRun(
        row,
        error instanceof AdeError && error.kind === "authentication"
          ? "blocked_sign_in"
          : "retrying",
        error instanceof Error ? error.message : String(error),
      );
    }
  };

  private failedRun = (
    row: ScheduleRow,
    status: "blocked_sign_in" | "paused" | "retrying",
    detail: string,
  ): ScheduleOutcome => {
    const error = redact(detail).slice(0, 500);
    return {
      status,
      error,
      message: row.status !== status ? `“${row.name}” · ${error}` : undefined,
    };
  };

  private finalize = async (
    row: ScheduleRow & { session_id: string; prior_last_run_at: number | null },
    result: ScheduleOutcome,
    due: number | null,
    signal: AbortSignal,
  ) => {
    let backoff = 100;
    while (!signal.aborted) {
      if (this.canRun()) {
        try {
          return this.db.transaction(() => {
            const update = this.db.run(
              `UPDATE viber_schedules SET status=?,next_run_at=?,last_run_at=?,cursor=coalesce(?,cursor),error=?,last_result=coalesce(?,last_result),claim=NULL
              WHERE id=? AND profile_id=? AND claim=? AND revision=? AND cursor IS ? AND next_run_at IS ? AND ${runnable}
              AND NOT EXISTS (SELECT 1 FROM retired_viber_profiles WHERE profile_id=viber_schedules.profile_id)`,
              result.status,
              due,
              result.defer || result.actionId ? row.prior_last_run_at : row.last_run_at,
              result.cursor ?? null,
              result.error ?? null,
              redact(result.summary ?? result.message ?? result.error ?? "").slice(0, 4000) || null,
              row.id,
              row.profile_id,
              row.claim,
              row.revision,
              row.cursor,
              row.next_run_at,
            );

            if (!update.changes) {
              this.db.run(
                "UPDATE viber_schedules SET claim=NULL WHERE id=? AND claim=?",
                row.id,
                row.claim,
              );

              return false;
            }

            if (result.actionId) {
              this.db.run(
                "UPDATE viber_user_actions SET ready=1 WHERE id=? AND schedule_id=?",
                result.actionId,
                row.id,
              );
            }

            if (result.defer) {
              this.db.run("DELETE FROM viber_schedule_runs WHERE id=?", row.claim);
            } else {
              this.db.run(
                "UPDATE viber_schedule_runs SET status=?,finished_at=?,result=? WHERE id=?",
                result.error ? result.status : "completed",
                Date.now(),
                redact(result.summary ?? result.message ?? result.error ?? "").slice(0, 4000),
                row.claim,
              );
            }

            if (result.message) {
              this.post(row.session_id, result.message);
            }

            return true;
          });
        } catch (error) {
          process.stderr.write(`Could not finish Viber schedule: ${redact(String(error))}\n`);
        }
      }

      await delay(backoff, undefined, { signal }).catch(() => {});
      backoff = Math.min(backoff * 2, 5000);
    }

    return false;
  };

  private post = (sessionId: string, content: string) => {
    this.db.run(
      `INSERT INTO viber_messages(id,session_id,role,content,status,created_at,effects,timeline_kind)
       VALUES(?,?,'assistant',?,'completed',?,'none','schedule_notification')`,
      randomUUID(),
      sessionId,
      redact(content),
      now(),
    );
  };
}
