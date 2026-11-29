import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

import { AdeError, now } from "../domain";
import { redact } from "../execution/runtime/process";
import type { Database } from "../storage/database";
import type { ViberSessionSendSchema } from "./contracts";
import {
  minimumScheduleMinutes,
  scheduleCadenceLabel,
  scheduleStatusLabel,
  type Cadence,
  type ScheduleConnector,
  type ScheduleStatus,
  type ScheduleTask,
  type ViberSchedule,
} from "./schedule-contracts";
import { scheduledChanges, type ScheduledOutput } from "./scheduled-output";
import type { ScheduleProposal } from "./schedule-operation";
import { requiresGitHub } from "./schedule-routing";
import { nextScheduleRun, scheduleTimezone } from "./schedule-time";
import { scheduleRequestDigest, ViberSessionStore } from "./store";

type SendRequest = z.output<typeof ViberSessionSendSchema>;

interface ScheduleRow extends Omit<ViberSchedule, "task" | "cadence"> {
  task: string;
  cadence: string;
  profile_id: string;
  revision: number;
  cursor: string | null;
  claim: string | null;
}

interface ScheduleOutcome {
  status: ScheduleStatus;
  defer?: true;
  cursor?: string;
  error?: string;
  message?: string;
}

interface ScheduleReply {
  message: string;
  clarify?: boolean;
}

export interface ScheduleSetupIssue {
  status: "blocked_sign_in" | "retrying";
  message: string;
}

const minDelay = minimumScheduleMinutes * 60000;
const runtimeNote = "Runs while the Vibestar engine is running and your device is awake.";

const runnable =
  "next_run_at IS NOT NULL AND status IN ('pending','active','blocked_sign_in','retrying')";

const firstRun = (task: ScheduleTask, cadence: Cadence, time: number, timezone: string) =>
  task.kind === "instruction" && task.changes_only && cadence.kind !== "once"
    ? time
    : nextScheduleRun(cadence, time, timezone);

const applyRunFloor = (cadence: Cadence, at: number, lastRun: number | null, timezone: string) => {
  if (cadence.kind === "once" || lastRun === null || at >= lastRun + minDelay) {
    return at;
  }

  const earliest = lastRun + minDelay;
  return cadence.kind === "clock" ? nextScheduleRun(cadence, earliest - 1, timezone) : earliest;
};

const scheduleTiming = (proposal: ScheduleProposal, time: number, existing?: ViberSchedule) => {
  const timezone = scheduleTimezone(proposal.timezone ?? existing?.timezone);
  const previous = existing?.cadence;

  const hasClockFields = [proposal.hour, proposal.minute, proposal.weekday, proposal.weekdays].some(
    (field) => field !== undefined,
  );

  const timingKinds = [
    proposal.at === undefined ? undefined : "once",
    proposal.minutes === undefined ? undefined : "interval",
    hasClockFields ? "clock" : undefined,
  ].filter((kind) => kind !== undefined);

  const kind = proposal.cadence ?? timingKinds[0];
  if (timingKinds.some((fieldKind) => fieldKind !== kind)) {
    throw new Error("Should this run once or repeat?");
  }

  let cadence = previous;
  switch (kind) {
    case "once": {
      const at =
        proposal.at === undefined && previous?.kind === "once"
          ? previous.at
          : Date.parse(proposal.at ?? "");

      if (
        (proposal.at !== undefined &&
          !z.iso.datetime({ offset: true }).safeParse(proposal.at).success) ||
        !Number.isFinite(at) ||
        at <= time
      ) {
        throw new Error("What future date and time should I use?");
      }

      cadence = { kind: "once", at };
      break;
    }

    case "interval": {
      const minutes =
        proposal.minutes ?? (previous?.kind === "interval" ? previous.minutes : undefined);

      if (
        minutes === undefined ||
        !Number.isInteger(minutes) ||
        minutes < minimumScheduleMinutes ||
        minutes > 525600
      ) {
        throw new Error(
          "What interval should I use? Recurring schedules need at least five minutes between runs.",
        );
      }

      cadence = { kind: "interval", minutes };
      break;
    }

    case "clock": {
      const clock = previous?.kind === "clock" ? previous : undefined;
      const hour = proposal.hour ?? clock?.hour;
      const minute = proposal.minute ?? clock?.minute;

      const weekday =
        proposal.weekday ?? (proposal.weekdays === undefined ? clock?.day : undefined);

      const weekdays =
        proposal.weekdays ?? (proposal.weekday === undefined ? clock?.weekdays : undefined);

      if (
        hour === undefined ||
        !Number.isInteger(hour) ||
        hour < 0 ||
        hour > 23 ||
        minute === undefined ||
        !Number.isInteger(minute) ||
        minute < 0 ||
        minute > 59 ||
        (weekday !== undefined &&
          (!Number.isInteger(weekday) || weekday < 0 || weekday > 6 || weekdays))
      ) {
        throw new Error("What local time and days should I use?");
      }

      cadence = {
        kind: "clock",
        hour,
        minute,
        ...(weekday !== undefined ? { day: weekday } : {}),
        ...(weekdays ? { weekdays: true } : {}),
      };

      break;
    }
  }

  if (!cadence) {
    throw new Error("When should this run?");
  }

  return { cadence, timezone, changed: kind !== undefined || proposal.timezone !== undefined };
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
  next_run_at: row.next_run_at,
  status: row.status,
  ...(row.claim ? { running: true } : {}),
});

const normalizeTarget = (text: string) =>
  text
    .trim()
    .replace(/^(?:the|my)\s+/i, "")
    .replace(/^["“']|["”']$/g, "")
    .toLowerCase();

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
      instructions: string,
      changesOnly: boolean,
      baseline: string | null,
      signal: AbortSignal,
      connector?: ScheduleConnector,
    ) => Promise<ScheduledOutput>,
  ) {}

  start = () => {
    this.db.run(
      `UPDATE viber_schedules SET claim=NULL,
       next_run_at=CASE WHEN json_extract(cadence,'$.kind')<>'once' AND last_run_at IS NOT NULL
         THEN max(next_run_at,last_run_at+?) ELSE next_run_at END
       WHERE claim IS NOT NULL`,
      minDelay,
    );

    const unverified = this.db.all<Pick<ScheduleRow, "id" | "name" | "instructions">>(
      `SELECT id,name,instructions FROM viber_schedules
       WHERE ${runnable} AND json_extract(task,'$.kind')='instruction'
       AND json_extract(task,'$.connector') IS NULL`,
    );

    this.db.transaction(() => {
      for (const { id, name, instructions } of unverified) {
        if (requiresGitHub(`${name}\n${instructions}`)) {
          this.db.run(
            `UPDATE viber_schedules SET task=json_set(task,'$.connector','github'),cursor=NULL,
             status=CASE WHEN status='active' THEN 'pending' ELSE status END WHERE id=?`,
            id,
          );
        }
      }
    });

    this.started = true;
    this.wake();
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

  followsSchedule = (sessionId: string) =>
    this.db
      .all<{ timeline_kind: string | null }>(
        "SELECT timeline_kind FROM viber_messages WHERE session_id=? ORDER BY rowid DESC LIMIT 1",
        sessionId,
      )[0]
      ?.timeline_kind?.startsWith("schedule_") === true;

  clarification = (sessionId: string) => {
    const [row] = this.db.all<{ clarification: string | null }>(
      `SELECT json_extract(configuration,'$.clarification') AS clarification FROM viber_messages
       WHERE session_id=? AND timeline_kind IS NOT 'schedule_notification'
       ORDER BY rowid DESC LIMIT 1`,
      sessionId,
    );

    return row?.clarification
      ? (JSON.parse(row.clarification) as { request: string; question: string })
      : undefined;
  };

  apply = (input: SendRequest, proposal: ScheduleProposal, setupIssue?: ScheduleSetupIssue) => {
    const store = new ViberSessionStore(this.db);
    const previous = store.previous(input);
    if (previous) {
      return previous;
    }

    this.db.transaction(() => {
      store.writableSession(input.session_id, input.profile_id);
      const timestamp = now();
      const content = redact(input.content);
      const reply = this.reply(input.profile_id, proposal, setupIssue);

      this.db.run(
        `INSERT INTO viber_messages(id,session_id,role,content,status,configuration,created_at,effects,timeline_kind)
         VALUES(?,?,'user',?,'completed',?,?,'none','schedule_chat')`,
        input.request_id,
        input.session_id,
        content,
        JSON.stringify({ request_digest: scheduleRequestDigest(input) }),
        timestamp,
      );

      this.post(
        input.session_id,
        reply.message,
        "schedule_chat",
        reply.clarify ? { request: content, question: reply.message } : undefined,
      );

      this.db.run(
        `UPDATE viber_sessions SET updated_at=?,title=CASE
           WHEN NOT EXISTS(SELECT 1 FROM viber_messages WHERE session_id=? AND id<>? AND role='user')
           THEN ? ELSE title END WHERE id=?`,
        timestamp,
        input.session_id,
        input.request_id,
        content.slice(0, 90),
        input.session_id,
      );
    });

    this.changed();
    this.wake();
    return store.previous(input)!;
  };

  private reply = (
    profileId: string,
    proposal: ScheduleProposal,
    setupIssue?: ScheduleSetupIssue,
  ): ScheduleReply => {
    const time = Date.now();
    switch (proposal.action) {
      case "clarify":
        return {
          message: redact(proposal.question?.slice(0, 500) || "What should I schedule?"),
          clarify: true,
        };
      case "create":
        return this.create(profileId, proposal, time, setupIssue);
      case "list": {
        const schedules = this.list(profileId);
        return {
          message: schedules.length
            ? schedules
                .map((schedule) => {
                  const details = [
                    scheduleCadenceLabel(schedule),
                    scheduleStatusLabel[schedule.status],
                    schedule.error,
                    schedule.status !== "blocked_sign_in" && schedule.next_run_at !== null
                      ? `next ${this.formatTime(schedule.next_run_at, schedule.timezone)}`
                      : undefined,
                  ].filter(Boolean);

                  return `- **${schedule.name}** · ${details.join(" · ")} — ${schedule.instructions.slice(0, 300)}`;
                })
                .join("\n")
            : "This Viber has no schedules.",
        };
      }

      default:
        return this.change(profileId, proposal, time, setupIssue);
    }
  };

  private formatTime = (at: number, timezone: string) =>
    new Date(at).toLocaleString(undefined, { timeZone: timezone, timeZoneName: "short" });

  private create = (
    profileId: string,
    proposal: ScheduleProposal,
    time: number,
    setupIssue?: ScheduleSetupIssue,
  ): ScheduleReply => {
    const name = redact(proposal.name?.trim().slice(0, 100) ?? "");
    const instructions = redact(proposal.instructions?.trim().slice(0, 32000) ?? "");
    if (!name || !instructions || !proposal.task) {
      return { message: "What should this schedule do?", clarify: true };
    }

    let timing;
    try {
      timing = scheduleTiming(proposal, time);
    } catch (error) {
      return {
        message:
          error instanceof RangeError
            ? "Which IANA timezone should I use?"
            : (error as Error).message,
        clarify: true,
      };
    }

    const { cadence, timezone } = timing;

    const task: ScheduleTask =
      proposal.task === "instruction"
        ? {
            kind: "instruction",
            ...(proposal.changes_only && cadence.kind !== "once" ? { changes_only: true } : {}),
            ...(proposal.connector ? { connector: proposal.connector } : {}),
          }
        : { kind: "reminder" };

    const duplicate = this.list(profileId).find(
      (schedule) =>
        schedule.status !== "completed" &&
        schedule.status !== "cancelled" &&
        schedule.timezone === timezone &&
        JSON.stringify(schedule.task) === JSON.stringify(task) &&
        JSON.stringify(schedule.cadence) === JSON.stringify(cadence) &&
        schedule.instructions === instructions,
    );

    if (duplicate) {
      return {
        message: `“${duplicate.name}” is already saved for this Viber.${duplicate.error ? ` ${duplicate.error}` : ""}`,
      };
    }

    const dueAt = setupIssue
      ? Math.max(nextScheduleRun(cadence, time, timezone), time + minDelay)
      : firstRun(task, cadence, time, timezone);

    const status = setupIssue?.status ?? (task.kind === "reminder" ? "active" : "pending");

    this.db.run(
      "INSERT INTO viber_schedules(id,profile_id,name,instructions,task,cadence,timezone,next_run_at,status,error) VALUES(?,?,?,?,?,?,?,?,?,?)",
      randomUUID(),
      profileId,
      name,
      instructions,
      JSON.stringify(task),
      JSON.stringify(cadence),
      timezone,
      dueAt,
      status,
      setupIssue?.message ?? null,
    );

    return {
      message: setupIssue
        ? `Saved “${name}.” ${setupIssue.message}`
        : `Saved “${name}.” ${task.kind === "instruction" ? "First run " : "Next run is "}${this.formatTime(dueAt, timezone)}. ${runtimeNote}`,
    };
  };

  private change = (
    profileId: string,
    proposal: ScheduleProposal,
    time: number,
    setupIssue?: ScheduleSetupIssue,
  ): ScheduleReply => {
    const target = proposal.target?.trim() ?? "";

    const schedules = this.list(profileId).filter(
      ({ status }) => status !== "completed" && status !== "cancelled",
    );

    const lowerTarget = target.toLowerCase();
    const exact = schedules.filter(({ id, name }) => id === target || name === target);

    const exactInsensitive = exact.length
      ? exact
      : schedules.filter(
          ({ id, name }) => id.toLowerCase() === lowerTarget || name.toLowerCase() === lowerTarget,
        );

    const normalized = normalizeTarget(target);

    const matches = exactInsensitive.length
      ? exactInsensitive
      : schedules.filter(
          ({ id, name }) => id.toLowerCase() === normalized || normalizeTarget(name) === normalized,
        );

    if (matches.length !== 1) {
      const choices = (matches.length ? matches : schedules).map(({ id, name }) => {
        const ambiguous = schedules.some(
          (other) => other.id !== id && normalizeTarget(other.name) === normalizeTarget(name),
        );

        return ambiguous ? `${name} (${id})` : name;
      });

      return choices.length
        ? {
            message: `Which schedule? ${choices.map((choice) => `“${choice}”`).join(", ")}.`,
            clarify: true,
          }
        : { message: "This Viber has no schedules to change." };
    }

    const schedule = matches[0];
    let {
      cadence,
      task,
      timezone,
      instructions,
      name,
      next_run_at: dueAt,
      status,
      error,
    } = schedule;
    switch (proposal.action) {
      case "pause":
        status = "paused";
        dueAt = null;
        error = null;
        break;
      case "cancel":
        status = "cancelled";
        dueAt = null;
        error = null;
        break;
      case "resume": {
        if (status !== "paused" && status !== "blocked_sign_in") {
          return { message: `“${name}” is ${scheduleStatusLabel[status].toLowerCase()}.` };
        }

        status = task.kind === "instruction" ? "pending" : "active";

        dueAt =
          schedule.last_run_at === null
            ? firstRun(task, cadence, time, timezone)
            : nextScheduleRun(cadence, time, timezone);

        error = null;
        break;
      }

      case "edit": {
        let timing;
        try {
          timing = scheduleTiming(proposal, time, schedule);
        } catch (timingError) {
          return {
            message:
              timingError instanceof RangeError
                ? "Which IANA timezone should I use?"
                : (timingError as Error).message,
            clarify: true,
          };
        }

        if (
          !proposal.name &&
          !proposal.instructions &&
          !timing.changed &&
          proposal.changes_only === undefined
        ) {
          return { message: `What should I change about “${name}”?`, clarify: true };
        }

        ({ cadence, timezone } = timing);

        const connector =
          proposal.connector ??
          (task.kind === "instruction" && !proposal.instructions ? task.connector : undefined);

        const nextTask: ScheduleTask =
          task.kind === "instruction"
            ? {
                kind: "instruction",
                ...(cadence.kind !== "once" && (proposal.changes_only ?? task.changes_only)
                  ? { changes_only: true }
                  : {}),
                ...(connector ? { connector } : {}),
              }
            : task;

        const monitoringChanged =
          task.kind === "instruction" &&
          nextTask.kind === "instruction" &&
          (task.changes_only !== nextTask.changes_only || task.connector !== nextTask.connector);

        task = nextTask;

        name = redact(proposal.name?.trim().slice(0, 100) || name);

        const nextInstructions = redact(
          proposal.instructions?.trim().slice(0, 32000) || instructions,
        );

        const instructionsChanged = nextInstructions !== instructions;
        instructions = nextInstructions;
        if (dueAt !== null && (timing.changed || monitoringChanged || instructionsChanged)) {
          dueAt =
            schedule.last_run_at === null
              ? firstRun(task, cadence, time, timezone)
              : nextScheduleRun(cadence, time, timezone);

          status =
            setupIssue?.status ??
            (status === "blocked_sign_in" && !instructionsChanged
              ? status
              : task.kind === "instruction"
                ? "pending"
                : "active");

          error = setupIssue?.message ?? (status === "blocked_sign_in" ? error : null);
          if (setupIssue) {
            dueAt = Math.max(dueAt, time + minDelay);
          }
        }

        break;
      }

      default:
        throw new Error("Unsupported schedule operation.");
    }

    if (dueAt !== null) {
      dueAt = applyRunFloor(cadence, dueAt, schedule.last_run_at, timezone);
    }

    if (this.inFlight?.id === schedule.id) {
      this.inFlight.controller.abort();
    }

    this.db.run(
      `UPDATE viber_schedules SET name=?,instructions=?,task=?,cadence=?,timezone=?,next_run_at=?,status=?,error=?,cursor=CASE WHEN instructions<>? OR task<>? THEN NULL ELSE cursor END,claim=NULL,revision=revision+1
       WHERE id=? AND profile_id=?`,
      name,
      instructions,
      JSON.stringify(task),
      JSON.stringify(cadence),
      timezone,
      dueAt,
      status,
      error,
      instructions,
      JSON.stringify(task),
      schedule.id,
      profileId,
    );

    return {
      message: `“${name}” is ${proposal.action === "edit" ? "updated" : scheduleStatusLabel[status].toLowerCase()}.${error ? ` ${error}` : ""}`,
    };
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
          : result.defer
            ? time + 250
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
        if (controller.signal.aborted) {
          const { cadence, timezone } = unpack(row);

          this.db.run(
            "UPDATE viber_schedules SET claim=NULL,next_run_at=? WHERE id=? AND claim=?",
            applyRunFloor(cadence, row.next_run_at!, row.last_run_at, timezone),
            row.id,
            row.claim,
          );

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
        schedule.instructions,
        changesOnly,
        changesOnly ? row.cursor : null,
        signal,
        schedule.task.connector,
      );

      if (result.outcome === "observed") {
        if (changesOnly && !result.observations.some(({ value }) => value !== null)) {
          return this.failedRun(row, "retrying", "The Viber could not verify any observations.");
        }

        return changesOnly
          ? { status: nextStatus, ...scheduledChanges(result, row.cursor) }
          : { status: nextStatus, message: result.summary };
      }

      const status = {
        access_required: "blocked_sign_in",
        target_missing: "paused",
        temporary_failure: "retrying",
      } as const;

      return this.failedRun(row, status[result.outcome], result.summary);
    } catch (error) {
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
      message:
        row.status !== status && (status !== "retrying" || row.status === "pending")
          ? `“${row.name}” · ${error}`
          : undefined,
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
              `UPDATE viber_schedules SET status=?,next_run_at=?,last_run_at=?,cursor=coalesce(?,cursor),error=?,claim=NULL
              WHERE id=? AND profile_id=? AND claim=? AND revision=? AND cursor IS ? AND next_run_at IS ? AND ${runnable}
              AND NOT EXISTS (SELECT 1 FROM retired_viber_profiles WHERE profile_id=viber_schedules.profile_id)`,
              result.status,
              due,
              result.defer ? row.prior_last_run_at : row.last_run_at,
              result.cursor ?? null,
              result.error ?? null,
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

            if (result.message) {
              this.post(row.session_id, result.message, "schedule_notification");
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

  private post = (
    sessionId: string,
    content: string,
    kind: "schedule_chat" | "schedule_notification",
    clarification?: { request: string; question: string },
  ) => {
    this.db.run(
      `INSERT INTO viber_messages(id,session_id,role,content,status,configuration,created_at,effects,timeline_kind)
       VALUES(?,?,'assistant',?,'completed',?,?,'none',?)`,
      randomUUID(),
      sessionId,
      redact(content),
      clarification ? JSON.stringify({ clarification }) : null,
      now(),
      kind,
    );
  };
}
