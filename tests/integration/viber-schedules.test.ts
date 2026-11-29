import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Engine } from "../../apps/core/execution/engine";
import { CodexProvider } from "../../apps/core/execution/providers/codex";
import type { AgentRunRequest } from "../../apps/core/execution/providers/contracts";
import { Rpc } from "../../apps/core/rpc";
import type { ViberMessage, ViberSession } from "../../apps/core/vibers/contracts";
import type { ViberSchedule } from "../../apps/core/vibers/schedule-contracts";
import { TriggerInput } from "../../apps/core/tools/scheduling/inputs";
import { createTestProfiles, testProfileIds } from "../helpers/viber-fixtures";
import { detectFixtureProvider } from "../helpers/fixtures";

const profileId = testProfileIds.implementer;
const selection = { provider: "codex", model: "next-model", effort: "high" } as const;
const at = () => new Date(Date.now() + 3600_000).toISOString();

const reminder = (name: string) => ({
  action: "create",
  name,
  instructions: name,
  task: "reminder",
  cadence: "once",
  at: at(),
  timezone: "America/New_York",
});

const observation = (value: string) => ({
  outcome: "observed",
  summary: "Checked the target.",
  observations: [{ key: "condition", value, notice: "The condition changed." }],
});

const monitor = (name: string) => ({
  action: "create",
  name,
  instructions: "Check the target",
  task: "instruction",
  changes_only: true,
  cadence: "interval",
  minutes: 5,
  initial_result: observation("initial"),
});

type Call = { name: string; arguments: unknown };

const call = (name: string, args: unknown = {}): Call => ({ name, arguments: args });

class ScheduleProvider extends CodexProvider {
  detect = detectFixtureProvider;

  calls: AgentRunRequest[] = [];

  script = (_request: AgentRunRequest): Call[] => [];

  invocation = (request: AgentRunRequest) => {
    this.calls.push(request);
    const script = this.script(request);
    return {
      program: process.execPath,
      args: [
        "-e",
        `
      const { request } = require("node:http");
      const read = (payload) => new Promise((resolve, reject) => {
        const operation = request({socketPath: ${JSON.stringify(request.nativeTools?.args[1])}, method: "POST", path: "/"}, response => {
          let text = "";
          response.on("data", chunk => { text += chunk; });
          response.on("end", () => resolve(JSON.parse(text)));
        });
        operation.on("error", reject);
        operation.end(JSON.stringify(payload));
      });
      const run = async () => {
        const log = (data) => console.log(JSON.stringify(data));
        log({ type: "thread.started", thread_id: ${JSON.stringify(request.conversation?.threadId ?? request.runId)} });
        const results = [];
        for (const entry of ${JSON.stringify(script)}) {
          if (entry.arguments?.targets === "$listed") {
            entry.arguments.targets = results.at(-1).result.schedules.map(({ id }) => id);
          }
          results.push(await read(entry));
        }
        if (!${JSON.stringify(!!request.background)}) {
          log({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(results) } });
        }
        log({ type: "turn.completed" });
      };
      run().catch(() => { process.exitCode = 1; });
      `,
      ],
      input: "",
    };
  };
}

let directory: string;
let engine: Engine;
let rpc: Rpc;
let provider: ScheduleProvider;
let session: ViberSession;

const open = async () => {
  engine = await Engine.create(directory, () => provider);
  rpc = new Rpc(engine);
};

const close = async () => {
  await rpc.close();
  await engine.close();
};

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "vibestar-schedules-"));
  provider = new ScheduleProvider();
  await open();
  createTestProfiles(engine.db);

  session = engine.viberSessions.store.create({
    profile_id: profileId,
    request_id: randomUUID(),
    selection,
  });
});

afterEach(async () => {
  await close();
  await rm(directory, { recursive: true, force: true });
});

const send = (content: string) =>
  engine.viberSessions.send({
    session_id: session.id,
    profile_id: profileId,
    request_id: randomUUID(),
    content,
    history_ids: [],
  });

const messages = () => engine.viberSessions.detail(session.id, profileId).messages;

const completed = (message: ViberMessage) =>
  expect.poll(() => messages().find(({ id }) => id === message.id)?.status).toBe("completed");

const scope = () => ({ profileId, sessionId: session.id });

const list = () =>
  rpc.call("viber.schedule.list", { profile_id: profileId }) as Promise<ViberSchedule[]>;

const create = (input: unknown) =>
  engine.schedules.trigger(scope(), TriggerInput.parse(input)).schedules[0];

const due = (id: string) => {
  const time = Date.now();

  engine.db.run(
    "UPDATE viber_schedules SET next_run_at=?,last_run_at=? WHERE id=?",
    time - 1,
    time - 300001,
    id,
  );

  engine.schedules.wake();
};

it("loads the skill, schedules, handles contextual updates and deletes both from normal resumed conversation", async () => {
  provider.script = () => [
    call("read_skill", { name: "scheduling" }),
    call("trigger", reminder("Send the demo")),
    call("trigger", reminder("Review the agenda")),
  ];

  await completed(send("Remind me to send the demo and review the agenda."));
  expect(provider.calls).toHaveLength(1);
  expect(provider.calls[0].prompt).toContain("Remind me");
  expect(provider.calls[0].systemInstructions).toContain("Built-in skill: scheduling");
  expect(messages().some(({ content }) => content.includes("Use the user's timezone"))).toBe(true);
  expect((await list()).map(({ name }) => name)).toEqual(["Review the agenda", "Send the demo"]);

  provider.script = () => [
    call("trigger_info", { action: "list" }),
    call("trigger", { action: "update", targets: "$listed", cadence: "interval", minutes: 60 }),
  ];

  await completed(send("Change both to hourly."));
  expect(provider.calls[1].conversation?.threadId).toBeTruthy();

  expect(
    (await list()).every(({ cadence }) => cadence.kind === "interval" && cadence.minutes === 60),
  ).toBe(true);

  provider.script = () => [
    call("trigger_info", { action: "list" }),
    call("delete_trigger", { targets: "$listed" }),
  ];

  await completed(send("Delete both."));
  expect(await list()).toEqual([]);
  expect(engine.db.all("SELECT * FROM viber_schedules")).toEqual([]);
});

it("rejects cross-Viber IDs atomically and limits all to the caller's Viber", async () => {
  const current = create(reminder("Current"));

  const foreign = engine.viberSessions.store.create({
    profile_id: testProfileIds.reviewer,
    request_id: randomUUID(),
    selection,
  });

  const other = engine.schedules.trigger(
    { profileId: foreign.profile_id, sessionId: foreign.id },
    TriggerInput.parse(reminder("Foreign")),
  ).schedules[0];

  expect(() => engine.schedules.remove(scope(), [current.id, other.id])).toThrow("does not belong");
  expect(await list()).toHaveLength(1);
  engine.schedules.remove(scope(), "all");
  expect(engine.schedules.list(foreign.profile_id)).toEqual([other]);
});

it("delivers reminders without AI and persists run history", async () => {
  const schedule = create(reminder("Send the demo"));
  due(schedule.id);
  await expect.poll(async () => (await list())[0].status).toBe("completed");
  expect(provider.calls).toHaveLength(0);
  expect(messages().filter(({ content }) => content.startsWith("**Reminder**"))).toHaveLength(1);

  expect(engine.schedules.info(profileId, "history", [schedule.id])).toMatchObject({
    runs: [{ status: "completed", result: expect.stringContaining("Send the demo") }],
  });
});

it("keeps an initial observation and notifies only once for a verified change", async () => {
  const schedule = create(monitor("Watch the condition"));
  provider.script = () => [call("save_scheduled_result", observation("changed"))];
  for (let run = 1; run <= 2; run++) {
    due(schedule.id);

    await expect
      .poll(
        () =>
          engine.db.all<{ status: string }>(
            "SELECT status FROM viber_schedule_runs WHERE status='completed'",
          ).length,
      )
      .toBe(run);
  }

  expect(
    provider.calls.map(({ access, background, sharedComputer }) => [
      access,
      background,
      sharedComputer,
    ]),
  ).toEqual([
    ["read-only", true, false],
    ["read-only", true, false],
  ]);

  expect(messages().filter(({ content }) => content === "The condition changed.")).toHaveLength(1);
  expect((await list())[0].last_result).toBe("Checked the target.");
});

it("pauses a crashed one-time instruction and keeps the recurring interval floor", async () => {
  const once = create({ ...reminder("Check once"), task: "instruction" });
  const recurring = create(monitor("Recurring"));
  const time = Date.now();
  for (const schedule of [once, recurring]) {
    const claim = randomUUID();

    engine.db.run(
      "UPDATE viber_schedules SET claim=?,last_run_at=? WHERE id=?",
      claim,
      time,
      schedule.id,
    );

    engine.db.run(
      "INSERT INTO viber_schedule_runs(id,schedule_id,profile_id,started_at,status) VALUES(?,?,?,?,'running')",
      claim,
      schedule.id,
      profileId,
      time,
    );
  }

  await close();
  await open();
  const rows = await list();

  expect(rows.find(({ id }) => id === once.id)).toMatchObject({
    status: "paused",
    next_run_at: null,
  });

  expect(rows.find(({ id }) => id === recurring.id)?.next_run_at).toBeGreaterThanOrEqual(
    time + 300000,
  );

  expect(
    engine.db
      .all<{ status: string }>("SELECT status FROM viber_schedule_runs")
      .map(({ status }) => status),
  ).toEqual(["interrupted", "interrupted"]);

  expect(provider.calls).toHaveLength(0);
});

it("waits on a real runtime authentication event and verifies again after user resume", async () => {
  let signedIn = false;

  const browser = vi.spyOn(engine.computers, "runBrowser").mockImplementation(async ([action]) =>
    action === "close"
      ? ""
      : JSON.stringify({
          id: "abcd",
          url: signedIn ? "https://example.com/target" : "https://example.com/login",
          title: "",
          text: signedIn ? "Content is available" : "",
          authentication_required: !signedIn,
          links: [],
        }),
  );

  const schedule = create(monitor("Check after sign-in"));

  provider.script = (request) =>
    request.background
      ? [call("save_scheduled_result", observation("changed"))]
      : [
          call("computer_browser", { action: "open", url: "https://example.com/login" }),
          call("request_user_action", { action: "authenticate" }),
          call("computer_browser", { action: "inspect" }),
        ];

  const message = send("Investigate the account.");

  await expect
    .poll(() => engine.viberSessions.detail(session.id, profileId).user_actions.length)
    .toBe(1);

  expect(messages().find(({ id }) => id === message.id)?.status).toBe("pending");
  const [action] = engine.viberSessions.detail(session.id, profileId).user_actions;
  due(schedule.id);
  await expect.poll(async () => (await list())[0].next_run_at).toBeGreaterThan(Date.now());
  expect(provider.calls).toHaveLength(1);
  signedIn = true;

  await rpc.call("viber.userAction.resolve", {
    profile_id: profileId,
    session_id: session.id,
    action_id: action.id,
  });

  await completed(message);
  expect(browser.mock.calls.map(([args]) => args[0])).toEqual(["open", "inspect", "close"]);
  expect(messages().some(({ content }) => content.includes("Content is available"))).toBe(true);

  await expect
    .poll(async () => (await list())[0].last_result, { timeout: 3000 })
    .toBe("Checked the target.");
});

it("persists and releases scheduled sign-in, without crossing browser origins", async () => {
  const schedule = create({ ...monitor("Sign in"), browser_origins: ["https://example.com"] });
  let signedIn = false;

  const browser = vi.spyOn(engine.computers, "runBrowser").mockImplementation(async ([action]) =>
    action === "close"
      ? ""
      : JSON.stringify({
          id: "abcd",
          url: signedIn ? "https://example.com/target" : "https://example.com/login",
          title: "",
          text: "",
          authentication_required: !signedIn,
          links: [],
        }),
  );

  provider.script = () => [
    call("computer_browser", { action: "open", url: "https://elsewhere.example.org" }),
    call("computer_browser", { action: "open", url: "https://example.com/target" }),
    signedIn
      ? call("save_scheduled_result", observation("verified"))
      : call("request_user_action", { action: "authenticate" }),
  ];

  due(schedule.id);
  await expect.poll(async () => (await list())[0]?.status).toBe("blocked_sign_in");
  expect((await list())[0].next_run_at).toBeNull();
  expect(browser.mock.calls).toHaveLength(1);
  const [action] = engine.viberSessions.detail(session.id, profileId).user_actions;
  expect(action.hostname).toBe("example.com");
  expect(provider.calls).toHaveLength(1);
  signedIn = true;

  await rpc.call("viber.userAction.resolve", {
    profile_id: profileId,
    session_id: session.id,
    action_id: action.id,
  });

  await expect.poll(async () => (await list())[0].last_result).toBe("Checked the target.");
  expect(provider.calls).toHaveLength(2);
});

it("keeps a reminder claim and retries atomic finalization after a failed notification insert", async () => {
  const schedule = create(reminder("Notify exactly once"));

  engine.db.run(`CREATE TEMP TRIGGER fail_schedule_notice
    BEFORE INSERT ON viber_messages WHEN NEW.timeline_kind='schedule_notification'
    BEGIN SELECT raise(ABORT, 'Test error'); END`);

  try {
    due(schedule.id);
    await expect.poll(async () => (await list())[0].running).toBe(true);
    expect(messages().filter(({ content }) => content.startsWith("**Reminder**"))).toHaveLength(0);

    expect(engine.schedules.info(profileId, "history", [schedule.id])).toMatchObject({
      runs: [{ status: "running", finished_at: null }],
    });
  } finally {
    engine.db.run("DROP TRIGGER fail_schedule_notice");
  }

  await expect.poll(async () => (await list())[0].status).toBe("completed");
  expect(messages().filter(({ content }) => content.startsWith("**Reminder**"))).toHaveLength(1);
});

it("enforces the recurring interval floor for run now and validates clock schedules", () => {
  expect(TriggerInput.safeParse({ ...monitor("Too often"), minutes: 4 }).success).toBe(false);
  expect(() => create({ ...reminder("Bad timezone"), timezone: "Unknown/Nowhere" })).toThrow();
  const recurring = create(monitor("Repeat"));
  const time = Date.now();
  engine.db.run("UPDATE viber_schedules SET last_run_at=? WHERE id=?", time, recurring.id);
  const updated = engine.schedules.trigger(scope(), { action: "run_now", targets: [recurring.id] });
  expect(updated.schedules[0].next_run_at).toBe(time + 300000);

  const daily = create({
    ...monitor("Clock"),
    cadence: "clock",
    minutes: undefined,
    hour: 14,
    minute: 30,
    timezone: "America/New_York",
    weekday: 1,
  });

  expect(daily.cadence).toEqual({ kind: "clock", hour: 14, minute: 30, day: 1 });
  const next = new Date(daily.next_run_at!);

  expect(
    next.toLocaleString("en-US", {
      timeZone: daily.timezone,
      weekday: "long",
      hour: "numeric",
      minute: "numeric",
    }),
  ).toContain("Monday");
});

it("carries forward legacy viber_pr_watches and old github rows without reviving cancelled watches", async () => {
  const pull = "https://github.com/owner/example/pull/10";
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
    status: "active",
    task: { kind: "instruction", changes_only: true },
  });

  expect(rows.find(({ id }) => id === cancelled)).toMatchObject({
    status: "cancelled",
    next_run_at: null,
  });

  expect(rows.find(({ id }) => id === oldGithub)).toMatchObject({
    status: "blocked_sign_in",
    instructions: `Watch PR #10\nTarget: ${pull}\nOnly notify for newly requested reviews.`,
    task: { kind: "instruction", changes_only: true },
    error: "Sign in on Shared Computer before resuming.",
  });

  expect(engine.db.all("SELECT cursor FROM viber_schedules WHERE id=?", oldGithub)).toEqual([
    { cursor: null },
  ]);

  expect(messages().find(({ id }) => id === transcript)).toMatchObject({ local_schedule: true });
});
