import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { Engine } from "../../apps/core/execution/engine";
import { CodexProvider } from "../../apps/core/execution/providers/codex";
import type { AgentRunRequest } from "../../apps/core/execution/providers/contracts";
import { execute } from "../../apps/core/execution/runtime/process";
import { sandboxInvocation } from "../../apps/core/execution/runtime/sandbox";
import { GitHubClient } from "../../apps/core/github/client";
import { openGitHubReadTool } from "../../apps/core/github/read-tool";
import { Rpc } from "../../apps/core/rpc";
import type { ViberMessage, ViberSession } from "../../apps/core/vibers/contracts";
import type { ScheduleProposal } from "../../apps/core/vibers/schedule-operation";
import type { ScheduledOutput } from "../../apps/core/vibers/scheduled-output";
import type { ViberSchedule } from "../../apps/core/vibers/schedule-contracts";
import { createTestProfiles, testProfileIds } from "../helpers/viber-fixtures";
import { detectFixtureProvider } from "../helpers/fixtures";

const profileId = testProfileIds.implementer;
const selection = { provider: "codex", model: "next-model", effort: "high" } as const;
const monitor = "Keep an eye on my PRs and tell me when a reviewer asks for changes";
const remind = "Remind me tomorrow at 9 to send the demo";
const pull = "https://github.com/owner/example/pull/10";

const tomorrow = () => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + 1);
  date.setUTCHours(9, 0, 0, 0);
  return date.toISOString();
};

const monitorProposal = (
  name = "Review updates",
  instructions = monitor,
  cadence: Partial<ScheduleProposal> = { cadence: "interval", minutes: 5 },
): ScheduleProposal => ({
  action: "create",
  name,
  instructions,
  task: "instruction",
  changes_only: true,
  ...cadence,
});

class ScheduleProvider extends CodexProvider {
  detect = detectFixtureProvider;

  calls: AgentRunRequest[] = [];

  readGitHub = true;

  scheduledOutput: ScheduledOutput | (() => ScheduledOutput) = {
    outcome: "observed",
    summary: "Checked PRs.",
    observations: [{ key: `${pull}#review`, value: "APPROVED", notice: "" }],
  };

  proposals = new Map<string, ScheduleProposal | (() => ScheduleProposal)>([
    [monitor, monitorProposal()],
    [
      remind,
      () => ({
        action: "create",
        name: "Send the demo",
        instructions: "Send the demo",
        task: "reminder",
        cadence: "once",
        at: tomorrow(),
        timezone: "UTC",
      }),
    ],
    ["What schedules are running?", { action: "list" }],
    ["Monitor this PR", monitorProposal("owner/example #10", `Monitor ${pull}`)],
    ["Cancel PR 10", { action: "cancel", target: "owner/example #10" }],
  ]);

  invocation = (request: AgentRunRequest) => {
    this.calls.push(request);

    const prompt = request.interpretSchedule
      ? (JSON.parse(request.prompt.split("\n").at(-1)!) as { message: string })
      : undefined;

    const proposal = prompt ? this.proposals.get(prompt.message) : undefined;

    const scheduled =
      typeof this.scheduledOutput === "function" ? this.scheduledOutput() : this.scheduledOutput;

    const reply = prompt
      ? JSON.stringify(
          typeof proposal === "function" ? proposal() : (proposal ?? { action: "chat" }),
        )
      : request.conversation
        ? "Foreground answer"
        : JSON.stringify(scheduled);

    const events = [
      { type: "thread.started", thread_id: request.conversation?.threadId ?? request.runId },
      { type: "item.completed", item: { type: "agent_message", text: reply } },
      { type: "turn.completed" },
    ]
      .map((event) => `console.log(${JSON.stringify(JSON.stringify(event))})`)
      .join(";");

    const socket = this.readGitHub && request.readTool?.args[1];

    const read = socket
      ? `const req = require("node:http").request({
          socketPath: ${JSON.stringify(socket)}, method: "POST", path: "/"
        }, (response) => {
          response.resume();
          response.on("end", () => { ${events} });
        });
        req.end(JSON.stringify({ path: "/search/issues?q=is%3Apr" }));`
      : events;

    return {
      program: process.execPath,
      input: "",
      args: ["-e", read],
    };
  };
}

class FixtureGitHub extends GitHubClient {
  connected = true;

  installed = true;

  responses = new Map<string, unknown | (() => unknown)>();

  detect = async () => ({
    installed: this.installed,
    version: this.installed ? "fixture" : "",
    connected: this.connected,
    username: this.connected ? "owner" : null,
    error: null,
  });

  api = async <T>(endpoint: string): Promise<T> => {
    const entry = this.responses.get(endpoint);
    if (typeof entry === "function") {
      return (entry as () => T)();
    }

    if (entry !== undefined) {
      return entry as T;
    }

    return { login: "owner" } as T;
  };
}

let directory: string;
let engine: Engine;
let rpc: Rpc;
let provider: ScheduleProvider;
let github: FixtureGitHub;
let session: ViberSession;

const open = async () => {
  engine = await Engine.create(directory, () => provider, undefined, github);
  rpc = new Rpc(engine);
};

const close = async () => {
  await rpc.close();
  await engine.close();
};

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "vibestar-schedules-"));
  provider = new ScheduleProvider();
  github = new FixtureGitHub(directory);
  await open();
  createTestProfiles(engine.db);

  session = (await rpc.call("viber.session.create", {
    profile_id: profileId,
    request_id: randomUUID(),
    selection,
  })) as ViberSession;
});

afterEach(async () => {
  await close();
  await rm(directory, { recursive: true, force: true });
});

const request = (content: string) => ({
  session_id: session.id,
  profile_id: profileId,
  request_id: randomUUID(),
  content,
  history_ids: [],
});

const send = (content: string) =>
  rpc.call("viber.session.send", request(content)) as Promise<ViberMessage>;

const list = () =>
  rpc.call("viber.schedule.list", { profile_id: profileId }) as Promise<ViberSchedule[]>;

const messages = () => engine.viberSessions.store.detail(session.id, profileId).messages;

const notices = () =>
  messages().filter(
    ({ role, local_schedule, content }) =>
      role === "assistant" &&
      local_schedule &&
      !content.startsWith("Saved “") &&
      !content.startsWith("Which schedule") &&
      !content.startsWith("- **") &&
      content !== "Archived schedule notice",
  );

const due = (id: string) => {
  const ready = Date.now() - 10;

  engine.db.run(
    "UPDATE viber_schedules SET next_run_at=?,last_run_at=min(last_run_at,?) WHERE id=?",
    ready,
    ready - 5 * 60_000,
    id,
  );

  engine.schedules.wake();
};

const next = (id: string) =>
  expect
    .poll(() => engine.schedules.list(profileId).find((row) => row.id === id)?.next_run_at ?? 0)
    .toBeGreaterThan(Date.now());

it("shows a saved PR watch as blocked when signed out and answers from the Viber's actual schedules", async () => {
  github.connected = false;
  await send(monitor);
  const [watch] = await list();

  expect(watch).toMatchObject({
    status: "blocked_sign_in",
    last_run_at: null,
    error: expect.stringContaining("Providers → GitHub"),
  });

  expect(messages().at(-1)?.content).toContain("Connect GitHub");
  expect(provider.calls.filter(({ interpretSchedule }) => !interpretSchedule)).toHaveLength(0);

  await send("What the heck are you watching?");
  expect(messages().at(-1)?.content).toContain("Needs access");
  expect(messages().at(-1)?.content).toContain(monitor);
  expect(await list()).toHaveLength(1);
  expect(provider.calls).toHaveLength(1);

  github.connected = true;
  due(watch.id);
  await expect.poll(async () => (await list())[0].status).toBe("active");
  expect(notices()).toEqual([]);
});

it("does not activate a GitHub routine when the model reports success without reading GitHub data", async () => {
  provider.readGitHub = false;
  await send(monitor);
  await expect.poll(async () => (await list())[0].status).toBe("retrying");
  const [watch] = await list();
  expect(watch.error).toContain("did not verify any GitHub data");

  expect(engine.db.all("SELECT cursor FROM viber_schedules WHERE id=?", watch.id)).toEqual([
    { cursor: null },
  ]);

  expect(notices()).toHaveLength(1);
  expect(notices()[0].content).toContain("did not verify any GitHub data");
});

it("runs both PR and non-GitHub instructions through the same runner and delivers reminders without AI", async () => {
  const input = request(monitor);

  const [first, retry] = await Promise.all([
    rpc.call("viber.session.send", input),
    rpc.call("viber.session.send", input),
  ]);

  expect(first).toEqual(retry);
  expect(provider.calls.filter(({ interpretSchedule }) => interpretSchedule)).toHaveLength(1);

  await expect(
    rpc.call("viber.session.send", { ...input, shared_computer: true }),
  ).rejects.toMatchObject({ kind: "request_conflict" });

  await send(remind);
  const [review, reminder] = await list();
  expect(review.task).toEqual({ kind: "instruction", changes_only: true, connector: "github" });

  expect(reminder).toMatchObject({
    name: "Send the demo",
    task: { kind: "reminder" },
    timezone: "UTC",
  });

  expect(reminder.next_run_at).toBe(Date.parse(tomorrow()));

  // First scheduled run establishes a silent baseline through the generic runner with readTool attached.
  await expect.poll(() => provider.calls.some((call) => !call.interpretSchedule)).toBe(true);
  await next(review.id);
  expect(notices()).toHaveLength(0);
  const scheduledCall = provider.calls.find((call) => !call.interpretSchedule);
  expect(scheduledCall).toMatchObject({ access: "read-only" });
  expect(scheduledCall?.readTool?.command).toBe("node");
  expect(scheduledCall?.conversation).toBeUndefined();

  // Changes on subsequent runs emit notices; unchanged runs stay silent.
  provider.scheduledOutput = {
    outcome: "observed",
    summary: "Reviewer requested changes.",
    observations: [
      {
        key: `${pull}#review`,
        value: "CHANGES_REQUESTED",
        notice: `**[PR #10](${pull})**: Changes requested by reviewer.`,
      },
    ],
  };

  due(review.id);
  await next(review.id);
  expect(notices()).toHaveLength(1);
  expect(notices()[0].content).toContain("Changes requested by reviewer");

  due(review.id);
  await next(review.id);
  expect(notices()).toHaveLength(1);

  const readNotes = "Schedule a one-time summary of the release notes";

  provider.proposals.set(readNotes, {
    action: "create",
    name: "Summarize release notes",
    task: "instruction",
    instructions: "Summarize RELEASE.md",
    cadence: "once",
    at: tomorrow(),
  });

  await send(readNotes);
  const notes = (await list()).find(({ name }) => name === "Summarize release notes")!;

  provider.scheduledOutput = {
    outcome: "observed",
    summary: "Release notes summary.",
    observations: [],
  };

  due(notes.id);
  await expect.poll(() => notices().at(-1)?.content).toBe("Release notes summary.");

  expect(provider.calls.at(-1)).toMatchObject({
    access: "read-only",
    readTool: { command: "node" },
    conversation: undefined,
  });

  expect(provider.calls.at(-1)?.prompt).toContain("Summarize RELEASE.md");

  // Reminder executes directly on the same scheduler without invoking the AI provider, and deduplicates across restart.
  const callsBeforeReminder = provider.calls.length;

  engine.db.run(
    "UPDATE viber_schedules SET claim='interrupted',next_run_at=? WHERE id=?",
    Date.now() - 10,
    reminder.id,
  );

  await close();
  await open();
  await expect.poll(() => notices().length).toBe(3);
  expect(notices().at(-1)?.content).toBe("**Reminder**\n\nSend the demo");
  expect(provider.calls).toHaveLength(callsBeforeReminder);
  expect((await list()).find(({ id }) => id === reminder.id)?.status).toBe("completed");
  expect(await rpc.call("viber.session.send", input)).toEqual(first);

  await close();
  await open();
  expect(notices()).toHaveLength(3);

  expect(await rpc.call("viber.schedule.list", { profile_id: testProfileIds.reviewer })).toEqual(
    [],
  );
});

it("preserves silent missing-field baselines, review-request updates, mergeability across UNKNOWN, and non-repeating alerts", async () => {
  await send(monitor);
  const [review] = await list();
  await next(review.id);
  expect(notices()).toHaveLength(0);

  // Adding a new observation key (missing from old baseline) stays silent on its first appearance.
  provider.scheduledOutput = {
    outcome: "observed",
    summary: "Observed review requests and mergeability.",
    observations: [
      { key: `${pull}#review`, value: "REVIEW_REQUIRED", notice: "Review required" },
      { key: `${pull}#requested_reviewers`, value: "alice", notice: "Review requested from alice" },
      { key: `${pull}#mergeable`, value: "CONFLICTING", notice: "Merge conflict" },
    ],
  };

  // Update review first while introducing requested_reviewers and mergeable as new fields.
  due(review.id);
  await next(review.id);
  expect(notices().map((entry) => entry.content)).toEqual(["Review required"]);

  // New review request while reviewDecision stays REVIEW_REQUIRED notifies, while unchanged keys stay silent.
  // Mergeable transitions CONFLICTING -> null (UNKNOWN) -> MERGEABLE without losing the last definite state.
  provider.scheduledOutput = {
    outcome: "observed",
    summary: "Bob requested for review; mergeable unknown.",
    observations: [
      { key: `${pull}#review`, value: "REVIEW_REQUIRED", notice: "Review required" },
      {
        key: `${pull}#requested_reviewers`,
        value: "alice,bob",
        notice: "New review requested from bob",
      },
      { key: `${pull}#mergeable`, value: null, notice: "Merge status unknown" },
    ],
  };

  due(review.id);
  await next(review.id);

  expect(notices().map((entry) => entry.content)).toEqual([
    "Review required",
    "New review requested from bob",
  ]);

  provider.scheduledOutput = {
    outcome: "observed",
    summary: "Merge conflict resolved.",
    observations: [
      { key: `${pull}#review`, value: "REVIEW_REQUIRED", notice: "Review required" },
      {
        key: `${pull}#requested_reviewers`,
        value: "alice,bob",
        notice: "New review requested from bob",
      },
      { key: `${pull}#mergeable`, value: "MERGEABLE", notice: "Merge conflict resolved" },
    ],
  };

  due(review.id);
  await next(review.id);

  expect(notices().map((entry) => entry.content)).toEqual([
    "Review required",
    "New review requested from bob",
    "Merge conflict resolved",
  ]);

  provider.scheduledOutput = {
    outcome: "observed",
    summary: "Changes requested.",
    observations: [
      { key: `${pull}#review`, value: "CHANGES_REQUESTED", notice: "Changes requested" },
    ],
  };

  due(review.id);
  await next(review.id);

  provider.scheduledOutput = {
    outcome: "observed",
    summary: "Changes request cleared. Reviewers unchanged.",
    observations: [
      { key: `${pull}#review`, value: "APPROVED", notice: "Changes request cleared" },
      {
        key: `${pull}#requested_reviewers`,
        value: "alice,bob",
        notice: "New review requested from bob",
      },
    ],
  };

  due(review.id);
  await next(review.id);

  expect(notices().map((entry) => entry.content)).toEqual([
    "Review required",
    "New review requested from bob",
    "Merge conflict resolved",
    "Changes requested",
    "Changes request cleared",
  ]);
});

it.each(["cancel", "retire", "shutdown"] as const)(
  "invalidates an in-flight scheduled run on %s",
  async (action) => {
    let release!: () => void;

    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const started: AbortSignal[] = [];

    const invoke = provider.invocation;

    provider.invocation = (run) => {
      if (!run.interpretSchedule && !run.conversation) {
        started.push(run.signal!);
        run.signal?.addEventListener("abort", () => release(), { once: true });
        return {
          program: process.execPath,
          input: "",
          args: ["-e", "setInterval(()=>{},1000)"],
        };
      }

      return invoke(run);
    };

    try {
      await send("Monitor this PR");
      await expect.poll(() => started.length).toBe(1);

      if (action === "shutdown") {
        const closed = vi.fn();
        const closing = engine.close().then(closed);
        expect(started[0].aborted).toBe(true);
        expect(closed).not.toHaveBeenCalled();
        release();
        await closing;
        await rpc.close();
        await open();
        expect(notices()).toHaveLength(0);
      } else {
        if (action === "cancel") {
          await send("Cancel PR 10");
          expect((await list())[0].status).toBe("cancelled");
        } else {
          await rpc.call("profile.delete", { profile_id: profileId, confirmed: true });
          expect(await list()).toEqual([]);
        }

        expect(started[0].aborted).toBe(true);
        await gate;
        await engine.schedules.close();

        expect(engine.db.all("SELECT status,cursor FROM viber_schedules")).toEqual([
          { status: "cancelled", cursor: null },
        ]);
      }
    } finally {
      release();
    }
  },
);

it("stops cleanly during schedule interpretation without creating a schedule or starting a provider turn", async () => {
  await close();
  let releaseInterpreter!: (proposal: ScheduleProposal) => void;
  let interpreterSignal!: AbortSignal;

  engine = await Engine.create(
    directory,
    () => provider,
    undefined,
    github,
    (_input, signal) => {
      interpreterSignal = signal;
      return new Promise<ScheduleProposal>((resolve, reject) => {
        releaseInterpreter = resolve;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  );

  rpc = new Rpc(engine);

  const pendingSend = expect(rpc.call("viber.session.send", request(remind))).rejects.toMatchObject(
    {
      kind: "cancelled",
    },
  );

  await expect.poll(() => Boolean(interpreterSignal)).toBe(true);

  const detailWhileInterpreting = await rpc.call("viber.session.detail", {
    session_id: session.id,
    profile_id: profileId,
  });

  expect((detailWhileInterpreting as { messages: ViberMessage[] }).messages).toHaveLength(1);
  expect(messages()).toEqual([]);

  await rpc.call("viber.session.cancel", { session_id: session.id, profile_id: profileId });
  await pendingSend;
  expect(interpreterSignal.aborted).toBe(true);
  expect(await list()).toEqual([]);
  expect(messages()).toEqual([]);
  expect(provider.calls).toHaveLength(0);
  releaseInterpreter({ action: "chat" });
});

it("matches exact schedule IDs or names before shorthand and asks when ambiguous", async () => {
  provider.proposals.set("Create daily check", monitorProposal("Daily check", "Check daily PRs"));

  provider.proposals.set(
    "Create my daily check",
    monitorProposal("My daily check", "Check personal PRs"),
  );

  provider.proposals.set("Cancel exact", { action: "cancel", target: "my daily check" });
  provider.proposals.set("Schedule weekly sync A", monitorProposal("Weekly sync", "Sync A"));
  provider.proposals.set("Schedule weekly sync B", monitorProposal("The weekly sync", "Sync B"));
  provider.proposals.set("Cancel shorthand", { action: "cancel", target: "my weekly sync" });

  await send("Create daily check");
  await send("Create my daily check");
  await send("Cancel exact");

  const afterExact = await list();
  expect(afterExact.find(({ name }) => name === "My daily check")?.status).toBe("cancelled");

  expect(["pending", "active"]).toContain(
    afterExact.find(({ name }) => name === "Daily check")?.status,
  );

  await send("Schedule weekly sync A");
  await send("Schedule weekly sync B");
  await send("Cancel shorthand");
  expect(messages().at(-1)?.content).toMatch(/Which schedule\?/);

  expect(
    (await list())
      .filter(({ name }) => name.toLowerCase().includes("weekly sync"))
      .every(({ status }) => status === "active" || status === "pending"),
  ).toBe(true);

  const weekly = (await list()).find(({ name }) => name === "Weekly sync")!;

  provider.proposals.set("Could you please cancel this one?", {
    action: "cancel",
    target: weekly.id,
  });

  await send("Could you please cancel this one?");
  expect((await list()).find(({ id }) => id === weekly.id)?.status).toBe("cancelled");
});

it("enforces the five-minute floor after edit, pause/resume, and retry without delaying initial runs", async () => {
  // Initial recurring clock changes_only schedule starts immediately when last_run_at is null.
  provider.proposals.set(
    "Watch daily at 9",
    monitorProposal("Daily PR watch", "Check PRs daily", {
      cadence: "clock",
      hour: 9,
      minute: 0,
    }),
  );

  await send("Watch daily at 9");
  const [created] = await list();
  await next(created.id);
  expect(provider.calls.some((call) => !call.interpretSchedule)).toBe(true);

  // Pause & resume when last_run_at IS NULL does not add an artificial 5-minute delay.
  provider.proposals.set("Schedule fresh watch", monitorProposal("Fresh watch", "Check fresh PRs"));

  await send("Schedule fresh watch");
  const fresh = (await list()).find(({ name }) => name === "Fresh watch")!;
  engine.db.run("UPDATE viber_schedules SET last_run_at=NULL WHERE id=?", fresh.id);
  provider.proposals.set("Pause fresh", { action: "pause", target: fresh.id });
  provider.proposals.set("Resume fresh", { action: "resume", target: fresh.id });
  await send("Pause fresh");
  const resumeAt = Date.now();
  await send("Resume fresh");
  const resumedFresh = (await list()).find(({ id }) => id === fresh.id)!;
  expect(resumedFresh.status).toBe("pending");
  expect(resumedFresh.next_run_at!).toBeLessThan(resumeAt + 10_000);

  // Wait for fresh to run once (so last_run_at is set), then verify pause/resume & edit enforce >= 5 min floor.
  await next(fresh.id);
  const lastRunAt = (await list()).find(({ id }) => id === fresh.id)!.last_run_at!;
  expect(lastRunAt).toBeGreaterThan(0);

  await send("Pause fresh");
  await send("Resume fresh");
  const resumedRan = (await list()).find(({ id }) => id === fresh.id)!;
  expect(resumedRan.next_run_at!).toBeGreaterThanOrEqual(lastRunAt + 5 * 60_000);

  const soon = new Date(lastRunAt + 2 * 60_000);
  soon.setUTCSeconds(0, 0);

  provider.proposals.set("Edit fresh to a new time", {
    action: "edit",
    target: fresh.id,
    cadence: "clock",
    hour: soon.getUTCHours(),
    minute: soon.getUTCMinutes(),
    timezone: "UTC",
  });

  await send("Edit fresh to a new time");
  const edited = (await list()).find(({ id }) => id === fresh.id)!;
  const nextClockDay = soon.getTime() + 24 * 60 * 60_000;
  expect(edited.next_run_at).toBe(nextClockDay);

  await send("Pause fresh");
  await send("Resume fresh");
  expect((await list()).find(({ id }) => id === fresh.id)?.next_run_at).toBe(nextClockDay);

  // Retry after failure also enforces >= 5 min floor.
  provider.scheduledOutput = {
    outcome: "temporary_failure",
    summary: "Temporary network error",
    observations: [],
  };

  due(fresh.id);

  await expect
    .poll(() => engine.schedules.list(profileId).find(({ id }) => id === fresh.id)?.status)
    .toBe("retrying");

  const retried = (await list()).find(({ id }) => id === fresh.id)!;
  expect(retried.next_run_at!).toBeGreaterThanOrEqual(retried.last_run_at! + 5 * 60_000);

  // Editing instructions on a retrying schedule queues verification of the updated task.
  provider.proposals.set("Edit fresh instructions", {
    action: "edit",
    target: fresh.id,
    instructions: "Check updated PRs",
  });

  await send("Edit fresh instructions");

  expect((await list()).find(({ id }) => id === fresh.id)).toMatchObject({
    instructions: "Check updated PRs",
    status: "pending",
    error: null,
  });
});

it.each([false, true])(
  "recovers a failed SQLite finalization while its claim is valid (cancel during backoff: %s)",
  async (cancel) => {
    await send(monitor);
    const [review] = await list();
    await next(review.id);

    provider.scheduledOutput = {
      outcome: "observed",
      summary: "Changes requested.",
      observations: [
        {
          key: `${pull}#review`,
          value: "CHANGES_REQUESTED",
          notice: "Changes requested on PR #10",
        },
      ],
    };

    engine.db.run(`CREATE TEMP TRIGGER fail_schedule_notice
    BEFORE INSERT ON viber_messages WHEN NEW.timeline_kind='schedule_notification'
    BEGIN SELECT RAISE(ABORT,'simulated notice insert failure'); END`);

    const writes = vi.spyOn(engine.db, "run");

    const callsBeforeRun = provider.calls.length;
    due(review.id);

    await expect
      .poll(
        () =>
          writes.mock.calls.filter(
            ([sql, ...args]) =>
              sql.includes("INSERT INTO viber_messages") && args.includes("schedule_notification"),
          ).length,
      )
      .toBeGreaterThanOrEqual(2);

    expect(notices()).toEqual([]);

    expect(
      engine.db.all<{ claim: string | null }>(
        "SELECT claim FROM viber_schedules WHERE id=?",
        review.id,
      )[0].claim,
    ).not.toBeNull();

    if (cancel) {
      provider.proposals.set("Cancel review updates", { action: "cancel", target: review.id });
      await send("Cancel review updates");
    }

    engine.db.run("DROP TRIGGER fail_schedule_notice");

    if (cancel) {
      await engine.schedules.close();
      expect((await list())[0]).toMatchObject({ status: "cancelled", next_run_at: null });

      expect(messages().some(({ content }) => content === "Changes requested on PR #10")).toBe(
        false,
      );

      expect(provider.calls.filter(({ interpretSchedule }) => !interpretSchedule)).toHaveLength(2);
    } else {
      await expect.poll(() => notices().length, { timeout: 5000 }).toBe(1);
      expect(provider.calls).toHaveLength(callsBeforeRun + 1);
      expect(notices()[0].content).toBe("Changes requested on PR #10");
      await next(review.id);
    }
  },
);

it("maps access_required and target_missing to blocked_sign_in and paused, and isolates scheduled runs", async () => {
  provider.scheduledOutput = {
    outcome: "access_required",
    summary: "Connect GitHub in Providers → GitHub.",
    observations: [],
  };

  await send(monitor);
  const [review] = await list();

  await expect
    .poll(() => engine.schedules.list(profileId).find(({ id }) => id === review.id)?.status)
    .toBe("blocked_sign_in");

  expect((await list())[0].error).toContain("Providers → GitHub");

  provider.scheduledOutput = {
    outcome: "target_missing",
    summary: "Pull request was not found.",
    observations: [],
  };

  due(review.id);

  await expect
    .poll(() => engine.schedules.list(profileId).find(({ id }) => id === review.id)?.status)
    .toBe("paused");

  provider.proposals.set("Summarize my workspace tomorrow", () => ({
    action: "create",
    name: "Workspace summary",
    instructions: "Summarize files",
    task: "instruction",
    cadence: "once",
    at: tomorrow(),
  }));

  await send("Summarize my workspace tomorrow");
  const general = (await list()).find(({ name }) => name === "Workspace summary")!;
  provider.scheduledOutput = { outcome: "observed", summary: "Scheduled answer", observations: [] };
  due(general.id);
  await expect.poll(() => messages().at(-1)?.content).toBe("Scheduled answer");

  expect(provider.calls.at(-1)).toMatchObject({
    access: "read-only",
    config: { output: "custom" },
  });

  expect(provider.calls.at(-1)?.conversation).toBeUndefined();
  expect(engine.viberSessions.store.session(session.id, profileId).thread).toBeNull();
});

it("enforces read-only github_read paths and error classification inside the bwrap sandbox", async () => {
  const workspace = await engine.viberSessions.prepareWorkspace(session.id, profileId);
  const assignment = engine.viberSessions.store.workspace(session.id);

  github.responses.set("user", { login: "owner" });

  github.responses.set("repos/owner/example/commits/abc123/check-runs", {
    total_count: 1,
    check_runs: [{ name: "ci", conclusion: "success" }],
  });

  github.responses.set("repos/owner/missing/pulls/10", () => {
    throw new Error("HTTP 404: Not Found");
  });

  github.responses.set("search/issues?q=repo%3Aowner%2Fprivate", () => {
    throw new Error("HTTP 422: Validation Failed");
  });

  github.responses.set("repos/owner/auth/pulls/1", () => {
    throw new Error("HTTP 401: Bad credentials");
  });

  github.responses.set("repos/owner/example/pulls/10/requested_reviewers", {
    users: [{ login: "alice" }],
    teams: [],
  });

  github.responses.set("repos/owner/example/pulls/11", () => {
    throw new Error("HTTP 503: Service Unavailable");
  });

  const controller = new AbortController();
  const nestedRoot = join(engine.root, "cache", "data-".repeat(30));
  await mkdir(join(nestedRoot, "cache"), { recursive: true });
  const tool = await openGitHubReadTool(nestedRoot, github, controller.signal);
  try {
    const script = `
      const { spawn } = require("node:child_process");
      const { readFileSync } = require("node:fs");
      const config = JSON.parse(readFileSync(require("node:os").homedir() + "/.gemini/config/mcp_config.json", "utf8"));
      require("node:assert/strict").deepEqual(config.mcpServers, { vibestar: ${JSON.stringify(tool.server)} });
      const child = spawn(process.execPath, ${JSON.stringify(tool.server.args)}, { stdio: ["pipe", "pipe", "pipe"] });
      const results = {};
      let buf = "";
      child.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const parts = buf.split("\\n");
        buf = parts.pop();
        for (const line of parts) {
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.id >= 2) results[msg.id] = JSON.parse(msg.result.content[0].text);
          if (Object.keys(results).length === 9) {
            console.log(JSON.stringify(results));
            child.kill();
          }
        }
      });
      const call = (id, path) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "github_read", arguments: { path } } }) + "\\n";
      child.stdin.write(call(2, "/user"));
      child.stdin.write(call(3, "/repos/owner/example/commits/abc123/check-runs"));
      child.stdin.write(call(4, "/repos/owner/../secret/pulls/1"));
      child.stdin.write(call(5, "/repos/owner/missing/pulls/10"));
      child.stdin.write(call(6, "/search/issues?q=repo%3Aowner%2Fprivate"));
      child.stdin.write(call(7, "/repos/owner/auth/pulls/1"));
      child.stdin.write(call(8, "/repos/owner/example/pulls/10/requested_reviewers"));
      child.stdin.write(call(9, "/repos/owner/example/pulls/11"));
      child.stdin.write(call(10, "repos/owner/example/pulls/11"));
    `;

    const invocation = await sandboxInvocation(
      engine.root,
      engine.db,
      assignment,
      { program: process.execPath, args: ["-e", script] },
      true,
      undefined,
      "antigravity",
      workspace,
      [],
      session.id,
      undefined,
      tool,
    );

    const output = await execute({ ...invocation, cwd: workspace });
    expect(output.code, output.stderr).toBe(0);
    const parsed = JSON.parse(output.stdout.trim());
    expect(parsed["2"]).toEqual({ outcome: "observed", data: { login: "owner" } });
    expect(parsed["3"]).toMatchObject({ outcome: "observed", data: { total_count: 1 } });
    expect(parsed["4"]).toMatchObject({ outcome: "unsupported" });
    expect(parsed["5"]).toMatchObject({ outcome: "target_missing" });
    expect(parsed["6"]).toMatchObject({ outcome: "unsupported" });
    expect(parsed["7"]).toMatchObject({ outcome: "access_required" });

    expect(parsed["8"]).toMatchObject({
      outcome: "observed",
      data: { users: [{ login: "alice" }] },
    });

    expect(parsed["9"]).toMatchObject({ outcome: "temporary_failure" });
    expect(parsed["10"]).toMatchObject({ outcome: "unsupported" });
  } finally {
    await tool.close();
  }
});

it("excludes schedule timeline entries from history, handoff and Continue", async () => {
  const scope = { session_id: session.id, profile_id: profileId };

  const stopped = engine.viberSessions.store.capture({
    ...request("Continue this work"),
    selection,
  });

  const stoppedId = stopped.request.request_id;
  engine.viberSessions.store.finish(stoppedId, "cancelled");
  const local = await send(remind);
  await send("What schedules are running?");
  const reminder = (await list())[0];
  due(reminder.id);
  await expect.poll(() => notices().length).toBe(1);
  const notice = notices()[0];

  for (const historyId of [local.id, notice.id]) {
    expect(() =>
      engine.viberSessions.store.capture({
        ...request("Use selected context"),
        history_ids: [historyId],
        selection,
        new_thread: true,
      }),
    ).toThrow("Select completed messages");
  }

  const continuation = engine.viberSessions.store.capture({
    ...request("Continue where you left off."),
    ...scope,
    continue_message_id: stoppedId,
  });

  expect(continuation.originalPrompt).toBe("Continue this work");
  expect(continuation.prompt).not.toContain(remind);
  expect(continuation.prompt).not.toContain(notice.content);
  engine.viberSessions.store.finish(continuation.request.request_id, "cancelled");

  const handoff = engine.viberSessions.store.continuationPreparation({
    ...scope,
    continue_message_id: continuation.request.request_id,
    selection: { provider: "antigravity", model: "next-model", effort: "high" },
  });

  expect(handoff?.context).toContain("Continue this work");
  expect(handoff?.context).not.toContain(remind);
  expect(handoff?.context).not.toContain(notice.content);
});

it("validates, edits, pauses, and resumes cadence through typed chat operations", async () => {
  provider.proposals.set("Every minute", { ...monitorProposal(), minutes: 1 });
  await send("Every minute");
  expect(await list()).toEqual([]);
  expect(messages().at(-1)?.content).toContain("at least five minutes");

  await send(remind);
  const [saved] = await list();
  provider.proposals.set("Pause my reminder", { action: "pause", target: saved.id });
  await send("Pause my reminder");
  expect((await list())[0]).toMatchObject({ status: "paused", next_run_at: null });

  provider.proposals.set("Move it to 5 every weekday", {
    action: "edit",
    target: saved.id,
    cadence: "clock",
    hour: 17,
    minute: 0,
    weekdays: true,
    timezone: "America/New_York",
  });

  await send("Move it to 5 every weekday");

  expect((await list())[0]).toMatchObject({
    status: "paused",
    next_run_at: null,
    timezone: "America/New_York",
    cadence: { kind: "clock", hour: 17, minute: 0, weekdays: true },
  });

  provider.proposals.set("Resume the demo reminder", { action: "resume", target: saved.id });
  await send("Resume the demo reminder");
  expect((await list())[0].status).toBe("active");
  await next(saved.id);

  const retryAt = Date.now() + 5 * 60_000;

  engine.db.run(
    "UPDATE viber_schedules SET status='retrying',next_run_at=?,error='Temporary failure' WHERE id=?",
    retryAt,
    saved.id,
  );

  provider.proposals.set("Make it every 45 minutes", {
    action: "edit",
    target: saved.id,
    minutes: 45,
  });

  await send("Make it every 45 minutes");
  const [edited] = await list();

  expect(edited).toMatchObject({
    cadence: { kind: "interval", minutes: 45 },
    status: "active",
    error: null,
  });

  expect(edited.next_run_at).toBeGreaterThan(retryAt);
});

it("carries forward legacy viber_pr_watches and old github rows without reviving cancelled watches", async () => {
  const active = randomUUID();
  const cancelled = randomUUID();
  const oldGithub = randomUUID();
  const transcript = randomUUID();

  engine.db.run("ALTER TABLE viber_messages DROP COLUMN timeline_kind");
  engine.db.run("ALTER TABLE viber_schedules ADD COLUMN account TEXT");

  engine.db.run(`CREATE TABLE viber_pr_watches (
    id TEXT, session_id TEXT, owner TEXT, repo TEXT, pull_number INTEGER,
    url TEXT, status TEXT, cursor TEXT, last_checked_at TEXT
  )`);

  for (const [id, status] of [
    [active, "active"],
    [cancelled, "cancelled"],
  ]) {
    engine.db.run(
      "INSERT INTO viber_pr_watches VALUES(?,?,?,?,?,?,?,?,?)",
      id,
      session.id,
      "owner",
      "example",
      10,
      pull,
      status,
      JSON.stringify({ state: "OPEN" }),
      new Date().toISOString(),
    );
  }

  engine.db.run(
    "INSERT INTO viber_schedules(id,profile_id,name,instructions,task,cadence,timezone,next_run_at,status,cursor) VALUES(?,?,?,?,?,?,?,?,?,?)",
    oldGithub,
    profileId,
    "Old GitHub watch",
    "Watch PR #10",
    JSON.stringify({ kind: "github", pull, events: "review_requested" }),
    JSON.stringify({ kind: "interval", minutes: 5 }),
    "UTC",
    Date.now() + 60_000,
    "blocked_sign_in",
    JSON.stringify({ pull: { state: "OPEN" } }),
  );

  engine.db.run("INSERT OR REPLACE INTO settings VALUES('github_schedule_account','owner')");

  engine.db.run(
    `INSERT INTO viber_messages(id,session_id,role,content,status,configuration,created_at,effects)
      VALUES(?,?,'assistant','Archived schedule notice','completed','{"kind":"pr_watch"}',?,'none')`,
    transcript,
    session.id,
    new Date().toISOString(),
  );

  await close();
  await open();

  expect(engine.db.all("SELECT name FROM sqlite_schema WHERE name='viber_pr_watches'")).toEqual([]);
  expect(engine.db.all("SELECT key FROM settings WHERE key='github_schedule_account'")).toEqual([]);

  expect(
    engine.db.all("SELECT name FROM pragma_table_info('viber_schedules') WHERE name='account'"),
  ).toEqual([]);

  const rows = await list();

  expect(rows.find(({ id }) => id === active)).toMatchObject({
    status: "pending",
    task: { kind: "instruction", changes_only: true, connector: "github" },
  });

  expect(rows.find(({ id }) => id === cancelled)).toMatchObject({
    status: "cancelled",
    next_run_at: null,
  });

  expect(rows.find(({ id }) => id === oldGithub)).toMatchObject({
    status: "blocked_sign_in",
    instructions: `Watch PR #10\nTarget: ${pull}\nOnly notify for newly requested reviews.`,
    task: { kind: "instruction", changes_only: true },
    error: "The next check needs access through Providers.",
  });

  expect(engine.db.all("SELECT cursor FROM viber_schedules WHERE id=?", oldGithub)).toEqual([
    { cursor: null },
  ]);

  expect(messages().find(({ id }) => id === transcript)).toMatchObject({ local_schedule: true });
  due(active);
  await next(active);
  expect(notices()).toHaveLength(0);
});

it("accepts a chat while the only execution slot is occupied and skips schedule interpretation for ordinary chat", async () => {
  engine.db.saveSettings({ ...engine.db.settings(), concurrency: 1 });

  const other = (await rpc.call("viber.session.create", {
    profile_id: testProfileIds.reviewer,
    request_id: randomUUID(),
    selection,
  })) as ViberSession;

  const invoke = provider.invocation;

  provider.invocation = (run) =>
    run.prompt.includes("Hold this turn")
      ? { program: process.execPath, input: "", args: ["-e", "setInterval(()=>{},1000)"] }
      : invoke(run);

  await rpc.call("viber.session.send", {
    ...request("Hold this turn"),
    profile_id: other.profile_id,
    session_id: other.id,
  });

  await expect.poll(() => engine.isActive(`viber:${other.id}`)).toBe(true);

  const queuedSchedule = expect(send(remind)).rejects.toMatchObject({ kind: "cancelled" });
  await expect.poll(() => engine.viberSessions.detail(session.id, profileId).queued).toBe(true);
  await rpc.call("viber.session.cancel", { profile_id: profileId, session_id: session.id });
  await queuedSchedule;
  expect(await list()).toEqual([]);

  const pending = await send("Hello, how are you?");
  expect(pending.status).toBe("pending");
  expect(engine.viberSessions.detail(session.id, profileId)).toMatchObject({ queued: true });
  expect(provider.calls).toHaveLength(0);

  await rpc.call("viber.session.cancel", { profile_id: other.profile_id, session_id: other.id });
  await expect.poll(() => messages().at(-1)?.content).toBe("Foreground answer");
  expect(provider.calls).toHaveLength(1);
  expect(provider.calls[0].interpretSchedule).toBeUndefined();
});
