import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { AdeError, now } from "../domain";
import { redact } from "../execution/runtime/process";
import type { Database } from "../storage/database";
import {
  minimumScheduleMinutes,
  type Cadence,
  type ScheduleStatus,
  type ScheduleTask,
  type ViberSchedule,
} from "./contracts";
import { scheduledChanges, ScheduledOutputSchema, type ScheduledOutput } from "./output";
import { scheduleTiming, type TriggerInput } from "../tools/scheduling/inputs";
import { nextScheduleRun } from "./time";
import { browserOrigin } from "../tools/computer/urls";
import { TeamStore } from "../teams/store";

interface ScheduleRow extends Omit<ViberSchedule, "task" | "cadence" | "awaiting_approval"> {
  task: string;
  cadence: string;
  profile_id: string;
  team_id: string | null;
  revision: number;
  cursor: string | null;
  claim: string | null;
  last_result: string | null;
  awaiting_approval?: number;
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

type ClaimedSchedule = ScheduleRow & { session_id: string; prior_last_run_at: number | null };

type Targets = Exclude<TriggerInput, { action: "create" }>["targets"];

type ScheduleScope = { profileId: string; sessionId: string; teamId?: string };

const minDelay = minimumScheduleMinutes * 60000;

const runnable = `next_run_at IS NOT NULL AND status IN ('pending','active','retrying')`;

const unfinishedRun = `status IN ('running','awaiting_approval')`;

const scheduleColumns = `*, EXISTS (SELECT 1 FROM viber_schedule_runs
  WHERE id=viber_schedules.claim AND status='awaiting_approval') AS awaiting_approval`;

const terminal = (status: ScheduleStatus) => status === "completed" || status === "cancelled";

const dueSchedules = `FROM viber_schedules WHERE claim IS NULL AND ${runnable}
  AND (? OR json_extract(task,'$.kind')='reminder')
  AND EXISTS (SELECT 1 FROM viber_sessions WHERE profile_id=viber_schedules.profile_id)
  AND NOT EXISTS (SELECT 1 FROM retired_viber_profiles WHERE profile_id=viber_schedules.profile_id)`;

const logError = (context: string, error: unknown) => {
  process.stderr.write(`${context}: ${redact(String(error))}\n`);
};

const applyRunFloor = (cadence: Cadence, at: number, lastRun: number | null, timezone: string) => {
  if (cadence.kind === "once" || lastRun === null || at >= lastRun + minDelay) {
    return at;
  }

  const earliest = lastRun + minDelay;
  return cadence.kind === "clock" ? nextScheduleRun(cadence, earliest - 1, timezone) : earliest;
};

const unpack = (row: ScheduleRow): ViberSchedule => {
  const task = JSON.parse(row.task) as ScheduleTask;
  return {
    id: row.id,
    name: row.name,
    instructions: row.instructions,
    task,
    cadence: JSON.parse(row.cadence) as Cadence,
    timezone: row.timezone,
    error: row.error,
    last_run_at: row.last_run_at,
    next_run_at: row.status === "blocked_sign_in" ? null : row.next_run_at,
    last_result: row.last_result ?? null,
    status: row.status,
    ...(row.claim ? { running: true } : {}),
    ...(row.awaiting_approval ? { awaiting_approval: true } : {}),
  };
};

export class ViberSchedules {
  private inFlight?: {
    id: string;
    profileId: string;
    controller: AbortController;
    done: Promise<void>;
  };

  private timer?: ReturnType<typeof setTimeout>;

  private dispatchRetryAt = 0;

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
      teamId?: string,
      onApproval?: (waiting: boolean) => void,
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

      this.db.run(
        `UPDATE viber_schedule_runs SET status='interrupted',finished_at=?
         WHERE ${unfinishedRun} AND NOT EXISTS (
           SELECT 1 FROM viber_schedules WHERE id=schedule_id AND claim=viber_schedule_runs.id
         )`,
        Date.now(),
      );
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

    this.interruptRun(row.claim);
  };

  private interruptRun = (claim: string | null) => {
    this.db.run(
      `UPDATE viber_schedule_runs SET status='interrupted',finished_at=? WHERE id=? AND ${unfinishedRun}`,
      Date.now(),
      claim,
    );
  };

  stop = () => {
    this.started = false;
    clearTimeout(this.timer);
    this.inFlight?.controller.abort();
  };

  close = async () => {
    this.stop();
    await this.inFlight?.done;
  };

  wake = () => {
    clearTimeout(this.timer);
    if (!this.started || !this.canRun()) {
      return;
    }

    let delay: number;
    try {
      const [row] = this.db.all<{ next_run_at: number }>(
        `SELECT next_run_at ${dueSchedules} ORDER BY next_run_at LIMIT 1`,
        Number(!this.inFlight),
      );

      if (!row) {
        return;
      }

      // Bound the wait so wall-clock changes and waking from sleep get noticed.
      const time = Date.now();
      delay = Math.max(0, Math.min(60000, row.next_run_at - time), this.dispatchRetryAt - time);
    } catch (error) {
      logError("Could not read the next Viber schedule", error);
      this.timer = setTimeout(this.wake, 1000);
      this.timer.unref();
      return;
    }

    this.timer = setTimeout(() => {
      try {
        this.runDue();
      } catch (error) {
        this.dispatchRetryAt = Date.now() + 1000;
        logError("Viber schedules", error);
      } finally {
        this.wake();
      }
    }, delay);

    this.timer.unref();
  };

  list = (profileId: string, teamId?: string | null) =>
    this.db
      .all<ScheduleRow>(
        `SELECT ${scheduleColumns} FROM viber_schedules WHERE profile_id=?
       AND (? OR team_id IS ?)
       AND NOT EXISTS (SELECT 1 FROM retired_viber_profiles WHERE profile_id=?)
       ORDER BY status IN ('completed','cancelled'), name COLLATE NOCASE, rowid`,
        profileId,
        Number(teamId === undefined),
        teamId ?? null,
        profileId,
      )
      .map(unpack);

  activeSignalForProfile = (profileId: string) =>
    this.inFlight?.profileId === profileId ? this.inFlight.controller.signal : undefined;

  teamRunning = (teamId: string, profileId?: string) =>
    this.db.all(
      "SELECT 1 FROM viber_schedules WHERE team_id=? AND claim IS NOT NULL AND (? IS NULL OR profile_id=?)",
      teamId,
      profileId ?? null,
      profileId ?? null,
    ).length > 0;

  abortForProfile = async (profileId: string) => {
    const active = this.inFlight;
    if (active?.profileId !== profileId) {
      return;
    }

    active.controller.abort();
    await active.done;
  };

  cancelForProfile = (profileId: string) => {
    this.db.transaction(() => {
      this.db.run(
        `UPDATE viber_schedule_runs SET status='interrupted',finished_at=?
         WHERE ${unfinishedRun} AND id IN (
           SELECT claim FROM viber_schedules WHERE profile_id=? AND status NOT IN ('completed','cancelled')
         )`,
        Date.now(),
        profileId,
      );

      this.db.run(
        "UPDATE viber_schedules SET status='cancelled',next_run_at=NULL,claim=NULL,revision=revision+1 WHERE profile_id=? AND status NOT IN ('completed','cancelled')",
        profileId,
      );

      this.db.run(
        "DELETE FROM viber_user_actions WHERE schedule_id IN (SELECT id FROM viber_schedules WHERE profile_id=?)",
        profileId,
      );
    });

    const running = this.inFlight;
    if (running?.profileId === profileId) {
      running.controller.abort();
    }
  };

  private select = (profileId: string, targets: Targets, teamId?: string | null) => {
    const schedules = this.list(profileId, teamId);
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

  info = (
    profileId: string,
    action: "list" | "inspect" | "history",
    targets: Targets = "all",
    teamId: string | null = null,
  ) => {
    if (action === "history") {
      const selected = this.select(profileId, targets, teamId);

      return {
        runs: this.db.all(
          `SELECT id,schedule_id,started_at,finished_at,status,result FROM viber_schedule_runs
         WHERE profile_id=? AND schedule_id IN (SELECT value FROM json_each(?))
         ORDER BY started_at DESC,rowid DESC LIMIT 100`,
          profileId,
          JSON.stringify(selected.map(({ id }) => id)),
        ),
      };
    }

    return { schedules: this.select(profileId, targets, teamId) };
  };

  trigger = (scope: ScheduleScope, input: TriggerInput) => {
    const time = Date.now();
    const invalidated: string[] = [];

    const schedules = this.db.transaction(() => {
      const affected =
        input.action === "create"
          ? [this.create(scope, input, time)]
          : this.select(scope.profileId, input.targets, scope.teamId ?? null)
              .filter(
                ({ status }) =>
                  input.action !== "run_now" || input.targets !== "all" || !terminal(status),
              )
              .map((schedule) => this.update(scope.profileId, schedule, input, time, invalidated));

      if (affected.length) {
        this.post(
          scope,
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

    this.interruptChanged(invalidated);
    return { schedules };
  };

  watchGitHubWorkspace = (
    scope: ScheduleScope,
    repository: string,
    minutes: number,
    investigate = false,
  ) => {
    const matches = this.list(scope.profileId, null).find(
      (schedule) =>
        schedule.task.kind === "instruction" &&
        schedule.task.github_workspace_session_id === scope.sessionId &&
        !terminal(schedule.status),
    );

    if (matches) {
      if (investigate && matches.task.kind === "instruction" && !matches.task.github_investigate) {
        this.db.run(
          "UPDATE viber_schedules SET task=?,revision=revision+1 WHERE id=?",
          JSON.stringify({
            ...matches.task,
            github_investigate: true,
          }),
          matches.id,
        );

        this.changed();
        return this.get(scope.profileId, matches.id);
      }

      return matches;
    }

    const schedule = this.db.transaction(() => {
      const saved = this.create(
        scope,
        {
          action: "create",
          name: `GitHub · ${repository}`.slice(0, 100),
          instructions: `Watch this workspace's linked pull request, checks, reviews, mergeability and issues (${scope.sessionId}).`,
          task: "instruction",
          cadence: "interval",
          minutes,
          changes_only: true,
        },
        Date.now(),
      );

      this.db.run(
        "UPDATE viber_schedules SET task=? WHERE id=?",
        JSON.stringify({
          ...saved.task,
          github_workspace_session_id: scope.sessionId,
          ...(investigate ? { github_investigate: true } : {}),
        }),
        saved.id,
      );

      this.post(scope, `**Schedule saved** · ${saved.name}`);
      return this.get(scope.profileId, saved.id);
    });

    this.changed();
    this.wake();
    return schedule;
  };

  remove = (scope: ScheduleScope, targets: Targets) => {
    const deleted = this.db.transaction(() => {
      const schedules = this.select(scope.profileId, targets, scope.teamId ?? null);
      for (const { id } of schedules) {
        this.db.run("DELETE FROM viber_schedules WHERE id=? AND profile_id=?", id, scope.profileId);
      }

      if (schedules.length) {
        this.post(scope, `**Schedules deleted** · ${schedules.map(({ name }) => name).join(", ")}`);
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

    const origins = [
      ...new Set(input.browser_origins?.map(browserOrigin) ?? instruction?.browser_origins),
    ];

    const writable = (input.access ?? instruction?.access) === "workspace-write";

    return {
      kind: "instruction",
      ...(changesOnly ? { changes_only: true } : {}),
      ...(writable ? { access: "workspace-write" } : {}),
      ...(origins.length ? { browser_origins: origins } : {}),
      ...(instruction?.github_workspace_session_id
        ? { github_workspace_session_id: instruction.github_workspace_session_id }
        : {}),
      ...(instruction?.github_investigate ? { github_investigate: true } : {}),
    };
  };

  private create = (
    { profileId, teamId }: ScheduleScope,
    input: Extract<TriggerInput, { action: "create" }>,
    time: number,
  ) => {
    const { cadence, timezone } = scheduleTiming(input, time);
    const task = this.task(input, cadence);
    const instructions = redact(input.instructions);

    const duplicate = this.list(profileId, teamId ?? null).find(
      (schedule) =>
        !terminal(schedule.status) &&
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
      `INSERT INTO viber_schedules(id,profile_id,team_id,name,instructions,task,cadence,timezone,next_run_at,status,cursor)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      id,
      profileId,
      teamId ?? null,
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

  private get = (profileId: string, id: string) => {
    const row = this.db.all<ScheduleRow>(
      `SELECT ${scheduleColumns} FROM viber_schedules WHERE id=? AND profile_id=?`,
      id,
      profileId,
    )[0];

    if (!row) {
      throw new AdeError("schedule_missing", "Schedule not found.");
    }

    return unpack(row);
  };

  private update = (
    profileId: string,
    schedule: ViberSchedule,
    input: Exclude<TriggerInput, { action: "create" }>,
    time: number,
    invalidated?: string[],
  ) => {
    let { name, instructions, cadence, timezone, task, status, error, next_run_at: due } = schedule;
    let reset = false;
    let cursor: string | null = null;
    if (input.action === "update") {
      const timing = scheduleTiming(input, time, schedule);
      ({ cadence, timezone } = timing);
      name = input.name ? redact(input.name) : name;
      instructions = input.instructions ? redact(input.instructions) : instructions;

      task = this.task(input, cadence, task);

      reset =
        instructions !== schedule.instructions ||
        JSON.stringify(task) !== JSON.stringify(schedule.task);

      cursor = this.initialCursor(task, input.initial_result);
      if (cursor !== null && !reset) {
        const [saved] = this.db.all<{ cursor: string | null }>(
          "SELECT cursor FROM viber_schedules WHERE id=? AND profile_id=?",
          schedule.id,
          profileId,
        );

        if (cursor === saved?.cursor) {
          cursor = null;
        }
      }

      const timingChanged =
        timezone !== schedule.timezone ||
        JSON.stringify(cadence) !== JSON.stringify(schedule.cadence);

      if (!reset && !timingChanged && cursor === null) {
        if (name !== schedule.name) {
          this.db.run(
            "UPDATE viber_schedules SET name=? WHERE id=? AND profile_id=?",
            name,
            schedule.id,
            profileId,
          );
        }

        return this.get(profileId, schedule.id);
      }

      if (status === "blocked_sign_in") {
        status = "paused";
        due = null;
        error = "The schedule changed. Resume it to check whether sign-in is still needed.";
      }

      if (timingChanged && !terminal(status) && !["paused", "blocked_sign_in"].includes(status)) {
        status = "active";
        error = null;
        due = nextScheduleRun(cadence, time, timezone);
      }
    } else if (input.action === "pause") {
      if (terminal(status) || status === "paused") {
        return schedule;
      }

      status = "paused";
      due = null;
      error = null;
    } else if (input.action === "resume" || input.action === "run_now") {
      if (status === "cancelled" && input.action === "run_now") {
        throw new AdeError(
          "schedule_state",
          "Cancelled schedules cannot run. Create a new schedule.",
        );
      }

      if (
        input.action === "resume" &&
        (schedule.running || !["paused", "blocked_sign_in", "retrying"].includes(status))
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

    if (schedule.running) {
      const [row] = this.db.all<{ claim: string }>(
        "SELECT claim FROM viber_schedules WHERE id=? AND profile_id=?",
        schedule.id,
        profileId,
      );

      if (!row) {
        throw new AdeError("schedule_missing", "Schedule not found.");
      }

      this.interruptRun(row.claim);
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

    if (schedule.running) {
      invalidated?.push(schedule.id);
    }

    return this.get(profileId, schedule.id);
  };

  resumeAfterAuthentication = (profileId: string, scheduleId: string) => {
    const [schedule] = this.select(profileId, [scheduleId]);
    if (!schedule) {
      throw new AdeError("schedule_missing", "Schedule not found.");
    }

    if (schedule.status !== "blocked_sign_in") {
      throw new AdeError("schedule_state", "This schedule is no longer waiting for sign-in.");
    }

    this.db.transaction(() =>
      this.update(profileId, schedule, { action: "resume", targets: [scheduleId] }, Date.now()),
    );

    this.changed();
    this.wake();
  };

  resolveTeamAuthentication = (teamId: string, scheduleId: string, dismiss: boolean) => {
    const [owner] = this.db.all<{ profile_id: string; session_id: string }>(
      `SELECT s.profile_id,v.id AS session_id FROM viber_schedules s
       JOIN viber_sessions v ON v.profile_id=s.profile_id WHERE s.id=? AND s.team_id=?`,
      scheduleId,
      teamId,
    );

    if (!owner) {
      throw new AdeError("schedule_missing", "This schedule no longer belongs to this team.");
    }

    if (dismiss) {
      this.trigger(
        { teamId, profileId: owner.profile_id, sessionId: owner.session_id },
        { action: "pause", targets: [scheduleId] },
      );
    } else {
      this.resumeAfterAuthentication(owner.profile_id, scheduleId);
    }
  };

  private runDue = () => {
    const due = this.db.all<{ id: string }>(
      `SELECT id ${dueSchedules} AND next_run_at<=? ORDER BY next_run_at,rowid`,
      Number(!this.inFlight),
      Date.now(),
    );

    for (const { id } of due) {
      if (!this.started || !this.canRun()) {
        return;
      }

      try {
        const row = this.claimDue(id);
        if (row) {
          this.startInstruction(row);
        } else if (row === null) {
          this.changed();
        }
      } catch (error) {
        this.dispatchRetryAt = Date.now() + 1000;
        logError("Could not dispatch Viber schedule", error);
      }
    }
  };

  private claimDue = (id: string) => {
    const claim = randomUUID();
    const startedAt = Date.now();

    return this.db.transaction(() => {
      const [candidate] = this.db.all<ScheduleRow & { session_id: string }>(
        `SELECT schedule.*,session.id AS session_id FROM viber_schedules schedule
           JOIN viber_sessions session ON session.profile_id=schedule.profile_id
           WHERE schedule.id=? AND schedule.claim IS NULL AND ${runnable} AND next_run_at<=?
           AND (? OR json_extract(schedule.task,'$.kind')='reminder')
           AND NOT EXISTS (SELECT 1 FROM retired_viber_profiles WHERE profile_id=schedule.profile_id)`,
        id,
        startedAt,
        Number(!this.inFlight),
      );

      if (!candidate || candidate.next_run_at === null) {
        return;
      }

      const { task, cadence, timezone, instructions } = unpack(candidate);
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
        return null;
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

      const row = {
        ...candidate,
        claim,
        last_run_at: startedAt,
        prior_last_run_at: candidate.last_run_at,
      };

      if (task.kind === "reminder") {
        const result: ScheduleOutcome = {
          status: cadence.kind === "once" ? "completed" : "active",
          message: `**Reminder**\n\n${instructions}`,
        };

        if (!this.persistOutcome(row, result, this.nextDue(row, result, startedAt))) {
          throw new Error("Reminder claim changed during delivery.");
        }

        return null;
      }

      return row;
    });
  };

  private startInstruction = (row: ClaimedSchedule) => {
    const controller = new AbortController();

    const done = Promise.resolve()
      .then(() => this.run(row, controller.signal))
      .catch((error: unknown) => logError("Viber schedules", error))
      .finally(() => {
        this.inFlight = undefined;
        this.wake();
      });

    this.inFlight = { id: row.id, profileId: row.profile_id, controller, done };
  };

  private run = async (row: ClaimedSchedule, signal: AbortSignal) => {
    try {
      signal.throwIfAborted();
      this.changed();
      const result = await this.execute(row, unpack(row), signal);
      const due = this.nextDue(row, result, Date.now());

      if (await this.finalize(row, result, due, signal)) {
        this.changed();
      }
    } finally {
      await this.releaseClaim(row);
      if (signal.aborted) {
        this.changed();
      }
    }
  };

  private nextDue = (row: ClaimedSchedule, result: ScheduleOutcome, time: number) => {
    if (result.status === "completed" || result.status === "paused") {
      return null;
    }

    if (result.status === "blocked_sign_in") {
      return row.next_run_at;
    }

    if (result.defer) {
      return time + 1000;
    }

    if (result.status !== "active") {
      return time + minDelay;
    }

    const { cadence, timezone } = unpack(row);
    return applyRunFloor(
      cadence,
      nextScheduleRun(cadence, time, timezone),
      row.last_run_at,
      timezone,
    );
  };

  private releaseClaim = async (row: ClaimedSchedule) => {
    let backoff = 100;
    while (true) {
      let releasedAction: boolean;
      try {
        releasedAction = this.db.transaction(() => {
          this.releaseInterrupted(row);

          return (
            this.db.run(
              `DELETE FROM viber_user_actions WHERE schedule_id=? AND ready=0
             AND NOT EXISTS (SELECT 1 FROM viber_schedules WHERE id=? AND claim IS NOT NULL)`,
              row.id,
              row.id,
            ).changes > 0
          );
        });
      } catch (error) {
        logError("Could not release Viber schedule claim", error);
        if (!this.started) {
          return;
        }

        try {
          this.changed();
        } catch (notificationError) {
          logError("Could not notify listeners about Viber schedule cleanup", notificationError);
        }

        await wait(backoff);
        backoff = Math.min(backoff * 2, 5000);
        continue;
      }

      if (releasedAction) {
        this.changed();
      }

      return;
    }
  };

  private execute = async (
    row: ScheduleRow & { session_id: string },
    schedule: ViberSchedule,
    signal: AbortSignal,
  ): Promise<ScheduleOutcome> => {
    const nextStatus = schedule.cadence.kind === "once" ? "completed" : "active";

    try {
      const changesOnly =
        schedule.task.kind === "instruction" && schedule.task.changes_only === true;

      const result = await this.instruct(
        row.profile_id,
        schedule.task.kind === "instruction" && schedule.task.github_workspace_session_id
          ? schedule.task.github_workspace_session_id
          : row.session_id,
        schedule,
        changesOnly ? row.cursor : null,
        signal,
        row.team_id ?? undefined,
        (waiting) => this.markApproval(row.claim, waiting),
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

      if (error instanceof AdeError && error.kind === "browser_sign_in_unsupported") {
        return this.failedRun(row, "paused", error.message);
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

  private markApproval = (claim: string | null, waiting: boolean) => {
    try {
      this.db.run(
        `UPDATE viber_schedule_runs SET status=? WHERE id=? AND ${unfinishedRun}`,
        waiting ? "awaiting_approval" : "running",
        claim,
      );

      this.changed();
    } catch (error) {
      logError("Could not record the Viber schedule approval state", error);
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
    row: ClaimedSchedule,
    result: ScheduleOutcome,
    due: number | null,
    signal: AbortSignal,
  ) => {
    let backoff = 100;
    while (!signal.aborted) {
      if (this.canRun()) {
        try {
          return this.db.transaction(() => this.persistOutcome(row, result, due));
        } catch (error) {
          logError("Could not finish Viber schedule", error);
        }
      }

      await wait(backoff, undefined, { signal }).catch(() => {});
      backoff = Math.min(backoff * 2, 5000);
    }

    return false;
  };

  private persistOutcome = (row: ClaimedSchedule, result: ScheduleOutcome, due: number | null) => {
    const detail = redact(result.summary ?? result.message ?? result.error ?? "").slice(0, 4000);

    const update = this.db.run(
      `UPDATE viber_schedules SET status=?,next_run_at=?,last_run_at=?,cursor=coalesce(?,cursor),error=?,last_result=coalesce(?,last_result),claim=NULL
       WHERE id=? AND profile_id=? AND claim=? AND revision=? AND cursor IS ? AND next_run_at IS ? AND ${runnable}
       AND NOT EXISTS (SELECT 1 FROM retired_viber_profiles WHERE profile_id=viber_schedules.profile_id)`,
      result.status,
      due,
      result.defer || result.actionId ? row.prior_last_run_at : row.last_run_at,
      result.cursor ?? null,
      result.error ?? null,
      detail || null,
      row.id,
      row.profile_id,
      row.claim,
      row.revision,
      row.cursor,
      row.next_run_at,
    );

    if (!update.changes) {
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
        result.status === "active" ? "completed" : result.status,
        Date.now(),
        detail,
        row.claim,
      );
    }

    if (result.message) {
      this.post(
        { sessionId: row.session_id, profileId: row.profile_id, teamId: row.team_id ?? undefined },
        result.message,
      );
    }

    return true;
  };

  private post = ({ sessionId, profileId, teamId }: ScheduleScope, content: string) => {
    if (teamId) {
      new TeamStore(this.db).postSchedule(teamId, profileId, content);
      return;
    }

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
