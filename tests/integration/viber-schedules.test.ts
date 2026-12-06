import { randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import BetterSqlite3 from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Engine } from "../../apps/core/execution/engine";
import { CodexProvider } from "../../apps/core/execution/providers/codex/codex";
import type { AgentRunRequest } from "../../apps/core/execution/providers/contracts";
import { Rpc } from "../../apps/core/rpc";
import { VIBESTAR_DB_NAME } from "../../apps/core/storage/contracts";
import type { ViberMessage, ViberSession } from "../../apps/core/vibers/contracts";
import type { ViberSchedule } from "../../apps/core/vibers/schedule-contracts";
import { TriggerInput } from "../../apps/core/tools/scheduling/inputs";
import { scheduleEvidenceTools } from "../../apps/core/tools/scheduling/evidence";
import { createTestProfiles, testProfileIds } from "../helpers/viber-fixtures";
import { detectFixtureProvider } from "../helpers/fixtures";
import {
  mention,
  responses,
  saveTeam,
  sendTeamMessage,
  waitForResponses,
  waitForTeam,
} from "../helpers/teams";

const profileId = testProfileIds.implementer;
const selection = { provider: "codex", model: "next-model", effort: "high" } as const;
const browserOrigin = "https://example.com";
const browserTarget = `${browserOrigin}/target`;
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
  instructions: `Target URL: ${browserTarget}`,
  browser_origins: [browserOrigin],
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

  wait = false;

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
        if (${this.wait}) { setInterval(() => {}, 1000); return; }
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

const create = (input: unknown) => {
  const schedule = engine.schedules.trigger(scope(), TriggerInput.parse(input)).schedules[0];
  return schedule.browser_approval_revision === undefined
    ? schedule
    : engine.schedules.approveBrowser(profileId, schedule.id, schedule.browser_approval_revision);
};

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

const signInPending = async (name: string, activate?: () => Promise<void>) => {
  vi.spyOn(engine.computers, "runBrowser").mockImplementation(async ([action]) => {
    if (action === "close") {
      return "";
    }

    if (action === "activate") {
      await activate?.();
      return "";
    }

    return JSON.stringify({
      id: "abcd",
      url: `${browserOrigin}/login`,
      title: "",
      text: "",
      authentication_required: true,
      verified: false,
      links: [],
    });
  });

  const schedule = create(monitor(name));

  provider.script = () => [
    call("computer_browser", { action: "open", url: browserTarget }),
    call("request_user_action", { action: "authenticate" }),
  ];

  due(schedule.id);
  await expect.poll(async () => (await list())[0]?.status).toBe("blocked_sign_in");

  const [action] = engine.viberSessions.detail(session.id, profileId).user_actions;
  expect(action).toBeDefined();

  return { schedule, action };
};

const userAction = (method: "takeControl" | "resolve", actionId: string) =>
  rpc.call(`viber.userAction.${method}`, {
    profile_id: profileId,
    session_id: session.id,
    action_id: actionId,
  });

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

it("creates, approves and resumes a team watch and posts its change in the team chat", async () => {
  const team = await saveTeam(rpc);
  const personal = create(reminder("Personal reminder"));
  let signedIn = true;

  const files = join(engine.root, "shared-computer", "files");
  await mkdir(files, { recursive: true });
  vi.spyOn(engine.computers, "available").mockReturnValue(true);

  vi.spyOn(engine.computers, "withTurn").mockImplementation(async (_readOnly, _signal, run) =>
    run({ files }),
  );

  vi.spyOn(engine.computers, "runBrowser").mockImplementation(async ([action]) =>
    action === "close" || action === "activate"
      ? ""
      : JSON.stringify({
          id: "abcd",
          url: signedIn ? browserTarget : `${browserOrigin}/login`,
          title: "",
          text: signedIn ? "Verified content" : "",
          authentication_required: !signedIn,
          verified: signedIn,
          links: [],
        }),
  );

  provider.script = () => [
    call("computer_browser", { action: "open", url: browserTarget }),
    call("trigger", monitor("Watch the team target")),
    call("read_conversation_history"),
  ];

  const content = "@Implementer watch the target.";

  await sendTeamMessage(rpc, team.id, {
    content,
    mentions: [mention(content, "Implementer", profileId)],
  });

  await waitForTeam(rpc, team.id, (detail) =>
    detail.messages.some(({ content }) => content.startsWith("**Schedule saved**")),
  );

  const setup = await waitForResponses(rpc, team.id, 1);
  const reply = responses(setup).find(({ run_id }) => run_id)!;

  expect(JSON.parse(reply.content)[2]).toMatchObject({
    ok: true,
    result: { items: [{ role: "user", status: "completed" }] },
  });

  const teamList = () =>
    rpc.call("viber.schedule.list", { profile_id: profileId, team_id: team.id }) as Promise<
      ViberSchedule[]
    >;

  const [schedule] = await teamList();

  expect(schedule).toMatchObject({
    name: "Watch the team target",
    task: { browser_approval_required: true },
  });

  expect(await list()).toEqual([personal]);
  expect(() => engine.schedules.remove(scope(), [schedule.id])).toThrow("does not belong");

  await rpc.call("viber.schedule.approveBrowser", {
    profile_id: profileId,
    schedule_id: schedule.id,
    revision: schedule.browser_approval_revision,
  });

  signedIn = false;

  provider.script = () => [
    call("computer_browser", { action: "open", url: browserTarget }),
    signedIn
      ? call("save_scheduled_result", observation("changed"))
      : call("request_user_action", { action: "authenticate" }),
  ];

  due(schedule.id);

  const waiting = await waitForTeam(rpc, team.id, (detail) => Boolean(detail.user_actions?.length));
  const [action] = waiting.user_actions!;
  expect(action.hostname).toBe("example.com");
  expect(engine.viberSessions.detail(session.id, profileId).user_actions).toEqual([]);
  const teamAction = { team_id: team.id, action_id: action.id };
  await rpc.call("viber.team.userAction.takeControl", teamAction);

  signedIn = true;
  await rpc.call("viber.team.userAction.resolve", { ...teamAction, dismiss: false });

  const delivered = await waitForTeam(rpc, team.id, (detail) =>
    detail.messages.some(({ content }) => content === "The condition changed."),
  );

  expect(delivered.user_actions).toBeUndefined();
  expect(messages().some(({ content }) => content === "The condition changed.")).toBe(false);

  expect(provider.calls.at(-1)).toMatchObject({
    access: "read-only",
    background: true,
    cwd: engine.teams.store.workspace(team.id, profileId).worktree_path,
  });
});

it("runs a Team member's first schedule before their first chat reply", async () => {
  const team = await saveTeam(rpc);
  expect(engine.teams.store.workspace(team.id, profileId).worktree_path).toBe("");

  const [schedule] = engine.schedules.trigger(
    { ...scope(), teamId: team.id },
    TriggerInput.parse({
      ...reminder("First team check"),
      task: "instruction",
      instructions: "Report that the team workspace is ready.",
    }),
  ).schedules;

  provider.script = () => [
    call("save_scheduled_result", {
      outcome: "observed",
      summary: "The workspace is ready.",
      observations: [],
    }),
  ];

  due(schedule.id);

  await waitForTeam(rpc, team.id, ({ messages }) =>
    messages.some(({ content }) => content.includes("The workspace is ready.")),
  );

  const workspace = engine.teams.store.workspace(team.id, profileId);
  expect(workspace.worktree_path).not.toBe("");
  await expect(engine.git.assertOwnedTask(workspace)).resolves.toBe(workspace.worktree_path);
  expect(provider.calls).toHaveLength(1);

  expect(provider.calls[0]).toMatchObject({
    access: "read-only",
    background: true,
    cwd: workspace.worktree_path,
  });
});

it("keeps an initial observation and notifies only once for a verified change", async () => {
  const schedule = create(monitor("Watch the condition"));

  vi.spyOn(engine.computers, "runBrowser").mockImplementation(async ([action]) =>
    action === "close"
      ? ""
      : JSON.stringify({
          id: "abcd",
          url: browserTarget,
          title: "",
          text: "The observed condition changed.",
          authentication_required: false,
          verified: true,
          links: [],
        }),
  );

  provider.script = () => [
    call("computer_browser", { action: "open", url: browserTarget }),
    call("save_scheduled_result", observation("changed")),
  ];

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

    expect(messages().filter(({ content }) => content === "The condition changed.")).toHaveLength(
      1,
    );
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

  expect((await list())[0].last_result).toBe("Checked the target.");
});

it("rejects an unrelated same-origin read as evidence for a new or scheduled baseline", async () => {
  const wrongPage = `${browserOrigin}/another-target`;
  const input = monitor("Verify this target");

  vi.spyOn(engine.computers, "runBrowser").mockImplementation(async ([action]) =>
    action === "close"
      ? ""
      : JSON.stringify({
          id: "abcd",
          url: wrongPage,
          title: "",
          text: "Another target",
          authentication_required: false,
          verified: true,
          links: [],
        }),
  );

  provider.script = () => [
    call("computer_browser", { action: "open", url: wrongPage }),
    call("trigger", input),
  ];

  await completed(send("Start monitoring this target."));
  expect(await list()).toEqual([]);

  expect(messages().some(({ content }) => content.includes("Verify each saved target URL"))).toBe(
    true,
  );

  const schedule = create({ ...input, initial_result: undefined });

  provider.script = () => [
    call("computer_browser", { action: "open", url: wrongPage }),
    call("save_scheduled_result", observation("unknown")),
  ];

  due(schedule.id);
  await expect.poll(async () => (await list())[0].status).toBe("retrying");

  expect(engine.db.all("SELECT cursor FROM viber_schedules WHERE id=?", schedule.id)).toEqual([
    { cursor: null },
  ]);
});

it("rejects malformed UTF-8 without recording file evidence", async () => {
  await completed(send("Prepare the workspace."));
  const workspace = engine.viberSessions.store.workspace(session.id);
  const path = join(workspace.worktree_path, "target.txt");
  const evidence = scheduleEvidenceTools(engine, workspace);
  const signal = new AbortController().signal;

  await writeFile(path, Buffer.from([0xc3, 0x28]));

  await expect(evidence.tool.run({ path: "target.txt" }, signal)).rejects.toMatchObject({
    kind: "unverified",
  });

  expect(evidence.files.size).toBe(0);

  await writeFile(path, "Verified café");

  await expect(evidence.tool.run({ path: "target.txt" }, signal)).resolves.toMatchObject({
    text: "Verified café",
  });

  expect(evidence.files.has("target.txt")).toBe(true);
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
          url: signedIn ? browserTarget : `${browserOrigin}/login`,
          title: "",
          text: signedIn ? "Content is available" : "",
          authentication_required: !signedIn,
          verified: signedIn,
          links: [],
        }),
  );

  const schedule = create(monitor("Check after sign-in"));

  provider.script = (request) =>
    request.background
      ? [
          call("computer_browser", { action: "open", url: browserTarget }),
          call("save_scheduled_result", observation("changed")),
        ]
      : [
          call("computer_browser", { action: "open", url: `${browserOrigin}/login` }),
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

  expect(browser.mock.calls.slice(0, 3).map(([args]) => args[0])).toEqual([
    "open",
    "inspect",
    "close",
  ]);

  expect(messages().some(({ content }) => content.includes("Content is available"))).toBe(true);

  await expect
    .poll(async () => (await list())[0].last_result, { timeout: 3000 })
    .toBe("Checked the target.");

  expect(browser.mock.calls[3][0]).toEqual(["open", "", browserTarget, browserOrigin]);
});

it("persists and releases scheduled sign-in, without crossing browser origins", async () => {
  const schedule = create(monitor("Sign in"));
  let signedIn = false;

  const browser = vi.spyOn(engine.computers, "runBrowser").mockImplementation(async ([action]) =>
    action === "close"
      ? ""
      : JSON.stringify({
          id: "abcd",
          url: signedIn ? browserTarget : `${browserOrigin}/login`,
          title: "",
          text: signedIn ? "Verified content" : "",
          authentication_required: !signedIn,
          verified: signedIn,
          links: [],
        }),
  );

  provider.script = () => [
    call("computer_browser", { action: "open", url: "https://elsewhere.example.org" }),
    call("computer_browser", { action: "open", url: browserTarget }),
    signedIn
      ? call("save_scheduled_result", observation("verified"))
      : call("request_user_action", { action: "authenticate" }),
  ];

  due(schedule.id);
  await expect.poll(async () => (await list())[0]?.status).toBe("blocked_sign_in");
  expect((await list())[0].next_run_at).toBeNull();

  expect(browser.mock.calls.map(([args]) => args)).toEqual([
    ["open", "", browserTarget, browserOrigin],
  ]);

  const [action] = engine.viberSessions.detail(session.id, profileId).user_actions;
  expect(action.hostname).toBe("example.com");
  expect(provider.calls).toHaveLength(1);

  await rpc.call("viber.userAction.takeControl", {
    profile_id: profileId,
    session_id: session.id,
    action_id: action.id,
  });

  signedIn = true;

  await rpc.call("viber.userAction.resolve", {
    profile_id: profileId,
    session_id: session.id,
    action_id: action.id,
  });

  await expect.poll(async () => (await list())[0].last_result).toBe("Checked the target.");
  expect(provider.calls).toHaveLength(2);

  expect(browser.mock.calls.map(([args]) => args)).toEqual([
    ["open", "", browserTarget, browserOrigin],
    ["activate", "abcd", browserTarget, browserOrigin],
    ["open", "abcd", browserTarget, browserOrigin],
    ["close", "abcd", ""],
  ]);
});

it("invalidates a pending sign-in when the schedule is actually edited", async () => {
  const { schedule, action } = await signInPending("Edit during sign-in");

  const [edited] = engine.schedules.trigger(
    scope(),
    TriggerInput.parse({
      action: "update",
      targets: [schedule.id],
      instructions: "Check the updated target.",
    }),
  ).schedules;

  expect(edited).toMatchObject({
    status: "paused",
    next_run_at: null,
    error: "Approve browser origins in the Computer panel.",
  });

  expect(engine.viberSessions.detail(session.id, profileId).user_actions).toEqual([]);

  expect(() => engine.schedules.resumeAfterAuthentication(profileId, schedule.id)).toThrow(
    "no longer waiting for sign-in",
  );

  await expect(userAction("takeControl", action.id)).rejects.toThrow("no longer pending");
  await expect(userAction("resolve", action.id)).rejects.toThrow("no longer pending");
});

it("rechecks persisted revision and browser approval before takeover or resume", async () => {
  const { schedule, action } = await signInPending("Revise during sign-in");

  const [approval] = engine.db.all<{ revision: number; task: string }>(
    "SELECT revision,task FROM viber_schedules WHERE id=?",
    schedule.id,
  );

  engine.db.run("UPDATE viber_schedules SET revision=revision+1 WHERE id=?", schedule.id);

  await expect(userAction("takeControl", action.id)).rejects.toThrow("Request sign-in again");
  await expect(userAction("resolve", action.id)).rejects.toThrow("Request sign-in again");

  engine.db.run(
    `UPDATE viber_schedules SET revision=?,
      task=json_set(task,'$.browser_approval_required',json('true')) WHERE id=?`,
    approval.revision,
    schedule.id,
  );

  await expect(userAction("takeControl", action.id)).rejects.toThrow("Request sign-in again");
  await expect(userAction("resolve", action.id)).rejects.toThrow("Request sign-in again");
});

it("rechecks the approval after an in-flight takeover opens the sign-in page", async () => {
  let start = () => {};

  let finish = () => {};

  const started = new Promise<void>((resolve) => {
    start = resolve;
  });

  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });

  const { schedule, action } = await signInPending("In-flight sign-in", () => {
    start();
    return gate;
  });

  const takeover = userAction("takeControl", action.id);
  try {
    await Promise.race([
      started,
      takeover.then(() => {
        throw new Error("Takeover finished before browser activation.");
      }),
    ]);

    engine.db.run("UPDATE viber_schedules SET revision=revision+1 WHERE id=?", schedule.id);
  } finally {
    finish();
    await takeover.catch(() => {});
  }

  await expect(takeover).rejects.toThrow("Request sign-in again");
});

it.each([false, true])(
  "reclaims a resumed sign-in tab only at the saved revision (edited: %s)",
  async (edited) => {
    const { schedule, action } = await signInPending("Resume after sign-in");
    await userAction("takeControl", action.id);
    await userAction("resolve", action.id);

    engine.schedules.trigger(
      scope(),
      TriggerInput.parse({
        action: "update",
        targets: [schedule.id],
        ...(edited
          ? { instructions: `Target URL: ${browserOrigin}/new` }
          : { name: "Renamed check" }),
      }),
    );

    const retained = engine.viberSessions.userActions.reclaim(schedule.id, true);
    expect(retained).toEqual(edited ? undefined : { tab: "abcd", signInOrigin: browserOrigin });
    if (edited) {
      expect(engine.computers.runBrowser).toHaveBeenCalledWith(
        ["close", "abcd", ""],
        expect.any(AbortSignal),
        false,
        expect.any(Function),
      );
    }
  },
);

it("keeps an admitted Shared Computer send queued through scheduled sign-in", async () => {
  const { action } = await signInPending("Sign in before dispatch");

  const other = engine.viberSessions.store.create({
    profile_id: testProfileIds.reviewer,
    request_id: randomUUID(),
    selection,
  });

  const turn = vi.spyOn(engine.computers, "withTurn").mockRejectedValue(new Error("Test turn"));
  const release = engine.computers.reserve();
  try {
    engine.viberSessions.send({
      session_id: other.id,
      profile_id: other.profile_id,
      request_id: randomUUID(),
      content: "Use Shared Computer",
      history_ids: [],
      shared_computer: true,
    });

    await userAction("takeControl", action.id);
  } finally {
    release();
  }

  expect(engine.computers.busy()).toBe(false);
  expect(engine.viberSessions.detail(other.id, other.profile_id).queued).toBe(true);
  expect(turn).not.toHaveBeenCalled();

  await rpc.call("viber.userAction.resolve", {
    profile_id: profileId,
    session_id: session.id,
    action_id: action.id,
    dismiss: true,
  });

  await expect.poll(() => turn.mock.calls.length).toBe(1);
  expect(engine.viberSessions.detail(other.id, other.profile_id).queued).toBe(false);
});

it("rolls back a reminder occurrence and retries delivery after a failed notification insert", async () => {
  const schedule = create(reminder("Notify exactly once"));
  const writes = vi.spyOn(engine.db, "run");

  engine.db.run(`CREATE TEMP TRIGGER fail_schedule_notice
    BEFORE INSERT ON viber_messages WHEN NEW.timeline_kind='schedule_notification'
    BEGIN SELECT raise(ABORT, 'Test error'); END`);

  try {
    due(schedule.id);

    await expect
      .poll(() =>
        writes.mock.calls.some(
          ([, , , content]) => content === "**Reminder**\n\nNotify exactly once",
        ),
      )
      .toBe(true);

    expect((await list())[0]).toMatchObject({ status: "active" });
    expect((await list())[0].running).toBeUndefined();
    expect(messages().filter(({ content }) => content.startsWith("**Reminder**"))).toHaveLength(0);
    expect(engine.schedules.info(profileId, "history", [schedule.id])).toEqual({ runs: [] });
  } finally {
    engine.db.run("DROP TRIGGER fail_schedule_notice");
  }

  await expect.poll(async () => (await list())[0].status).toBe("completed");
  expect(messages().filter(({ content }) => content.startsWith("**Reminder**"))).toHaveLength(1);

  expect(engine.schedules.info(profileId, "history", [schedule.id])).toMatchObject({
    runs: [{ status: "completed" }],
  });
});

it("delivers a due reminder while the original instruction run is retrying finalization", async () => {
  const input = TriggerInput.parse({ ...reminder("Check once"), task: "instruction" });
  const instruction = create(input);
  const notice = create(reminder("Deliver on time"));
  const writes = vi.spyOn(engine.db, "run");
  const summary = "Checked the target.";
  provider.script = () => [call("save_scheduled_result", observation("checked"))];

  const runs = () =>
    engine.db.all<{ id: string; status: string }>(
      "SELECT id,status FROM viber_schedule_runs WHERE schedule_id=?",
      instruction.id,
    );

  engine.db.run(`CREATE TEMP TRIGGER fail_instruction_notice
    BEFORE INSERT ON viber_messages WHEN NEW.content='Checked the target.'
    BEGIN SELECT raise(ABORT, 'Test error'); END`);

  let runId: string;
  try {
    due(instruction.id);

    await expect
      .poll(() => writes.mock.calls.some(([, , , content]) => content === summary))
      .toBe(true);

    [{ id: runId }] = runs();

    const duplicate = create(input);
    expect(duplicate.id).toBe(instruction.id);
    engine.schedules.trigger(scope(), { action: "resume", targets: [instruction.id] });

    const [renamed] = engine.schedules.trigger(
      scope(),
      TriggerInput.parse({ action: "update", targets: [instruction.id], name: "Renamed check" }),
    ).schedules;

    expect(renamed).toMatchObject({
      name: "Renamed check",
      next_run_at: duplicate.next_run_at,
      running: true,
    });

    due(notice.id);

    await expect
      .poll(() => messages().filter(({ content }) => content === "**Reminder**\n\nDeliver on time"))
      .toHaveLength(1);

    expect(runs()).toEqual([{ id: runId, status: "running" }]);
    expect(messages().filter(({ content }) => content === summary)).toHaveLength(0);
  } finally {
    engine.db.run("DROP TRIGGER fail_instruction_notice");
  }

  await expect.poll(runs).toEqual([{ id: runId, status: "completed" }]);
  expect(provider.calls).toHaveLength(1);
  expect(messages().filter(({ content }) => content === summary)).toHaveLength(1);
  const afterBulkRun = engine.schedules.trigger(scope(), { action: "run_now", targets: "all" });
  expect(afterBulkRun.schedules).toEqual([]);
});

it("requires user approval on creation and when the schedule's browser scope changes", async () => {
  const [schedule] = engine.schedules.trigger(
    scope(),
    TriggerInput.parse(monitor("Pending browser access")),
  ).schedules;

  const approve = (revision: number) =>
    rpc.call("viber.schedule.approveBrowser", {
      profile_id: profileId,
      schedule_id: schedule.id,
      revision,
    });

  const edit = (instructions: string) =>
    engine.schedules.trigger(
      scope(),
      TriggerInput.parse({ action: "update", targets: [schedule.id], instructions }),
    ).schedules[0];

  expect(schedule.task).toMatchObject({
    browser_approval_required: true,
    browser_origins: [browserOrigin],
  });

  expect(() =>
    engine.schedules.trigger(scope(), { action: "run_now", targets: [schedule.id] }),
  ).toThrow("Approve browser origins");

  const changed = edit(`Target URL: ${browserOrigin}/changed`);

  await expect(approve(schedule.browser_approval_revision!)).rejects.toThrow(
    "approval request changed",
  );

  await expect(approve(changed.browser_approval_revision!)).resolves.toMatchObject({
    task: { browser_origins: [browserOrigin] },
    error: null,
  });

  expect(edit(`Target URL: ${browserOrigin}/another`).task).toMatchObject({
    browser_approval_required: true,
  });
});

it("keeps an unapproved migrated schedule visible until the user approves GitHub", async () => {
  const schedule = create(monitor("Needs browser approval"));
  const notice = create(reminder("Independent reminder"));

  engine.db.run(
    `UPDATE viber_schedules SET task=json_set(json_remove(task,'$.browser_origins'),
      '$.browser_approval_required',json('true')) WHERE id=?`,
    schedule.id,
  );

  const trigger = (input: { action: string; browser_origins?: string[] }) =>
    engine.schedules.trigger(scope(), TriggerInput.parse({ ...input, targets: [schedule.id] }));

  due(schedule.id);
  due(notice.id);

  await expect
    .poll(() => engine.schedules.list(profileId).find(({ id }) => id === notice.id)?.status)
    .toBe("completed");

  expect(provider.calls).toHaveLength(0);

  expect(trigger({ action: "update", browser_origins: [] }).schedules[0]).toMatchObject({
    status: "active",
    task: { browser_approval_required: true },
  });

  expect(() => trigger({ action: "resume" })).toThrow("Approve browser origins");
  expect(() => trigger({ action: "run_now" })).toThrow("Approve browser origins");

  const [attempted] = trigger({
    action: "update",
    browser_origins: ["https://example.com"],
  }).schedules;

  expect(attempted.task).toMatchObject({ browser_approval_required: true });
  expect(() => trigger({ action: "run_now" })).toThrow("Approve browser origins");

  const approved = (await rpc.call("viber.schedule.approveBrowser", {
    profile_id: profileId,
    schedule_id: schedule.id,
    revision: attempted.browser_approval_revision,
  })) as ViberSchedule;

  expect(approved.status).toBe("active");

  expect(approved.task).toEqual({
    kind: "instruction",
    changes_only: true,
    browser_origins: ["https://github.com"],
  });

  expect(trigger({ action: "run_now" }).schedules[0].status).toBe("active");
});

it("keeps the current claim when a running retry receives Resume again", () => {
  const schedule = create(monitor("Retry in progress"));
  const claim = randomUUID();

  engine.db.run(
    "UPDATE viber_schedules SET status='retrying',claim=? WHERE id=?",
    claim,
    schedule.id,
  );

  const [before] = engine.db.all(
    "SELECT claim,revision,next_run_at FROM viber_schedules WHERE id=?",
    schedule.id,
  );

  const result = engine.schedules.trigger(scope(), { action: "resume", targets: [schedule.id] });

  expect(result.schedules[0]).toMatchObject({ running: true, status: "retrying" });

  expect(
    engine.db.all("SELECT claim,revision,next_run_at FROM viber_schedules WHERE id=?", schedule.id),
  ).toEqual([before]);
});

it("checks maintenance admission before aborting and retries release of the original claim", async () => {
  const schedule = create({ ...reminder("Check once"), task: "instruction" });
  provider.wait = true;

  due(schedule.id);
  await expect.poll(() => provider.calls.length).toBe(1);
  const signal = engine.schedules.activeSignalForProfile(profileId)!;

  const runs = () =>
    engine.db.all<{ id: string; status: string }>(
      "SELECT id,status FROM viber_schedule_runs WHERE schedule_id=?",
      schedule.id,
    );

  const [{ id: runId }] = runs();
  expect(engine.isActive(`viber:${session.id}`)).toBe(true);

  const unblock = engine.trackActivity(
    { id: "other-run", kind: "viber", label: "Another Viber is running", stoppable: true },
    async () => {},
  );

  try {
    await expect(
      rpc.call("profile.delete", { profile_id: profileId, confirmed: true }),
    ).rejects.toThrow("Storage cleanup is waiting");

    expect(signal.aborted).toBe(false);
    expect(runs()).toEqual([{ id: runId, status: "running" }]);
  } finally {
    unblock();
  }

  const writes = vi.spyOn(engine.db, "run");

  const cleanup = vi.fn(async () => {
    throw new Error("Cleanup failed");
  });

  engine.db.run(`CREATE TEMP TRIGGER fail_claim_release
    BEFORE UPDATE OF claim ON viber_schedules WHEN OLD.claim IS NOT NULL AND NEW.claim IS NULL
    BEGIN SELECT raise(ABORT, 'Test error'); END`);

  const maintenance = expect(
    engine.withProfileStorageMaintenance(profileId, cleanup),
  ).rejects.toThrow("Cleanup failed");

  try {
    await expect
      .poll(() =>
        writes.mock.calls.some(([, , , , id, claim]) => id === schedule.id && claim === runId),
      )
      .toBe(true);

    expect(signal.aborted).toBe(true);
    expect(cleanup).toHaveBeenCalledTimes(0);
    expect(runs()).toEqual([{ id: runId, status: "running" }]);
  } finally {
    engine.db.run("DROP TRIGGER fail_claim_release");
    await maintenance;
  }

  expect((await list())[0]).toMatchObject({ status: "paused" });
  expect(runs()).toEqual([{ id: runId, status: "interrupted" }]);
  expect(cleanup).toHaveBeenCalledTimes(1);
});

it("rearms after a failed due-time read and records an empty failure as retrying", async () => {
  const schedule = create(monitor("Retry the check"));

  provider.script = () => [
    call("save_scheduled_result", { outcome: "temporary_failure", summary: "", observations: [] }),
  ];

  const all = engine.db.all;
  let failures = 0;

  vi.spyOn(engine.db, "all").mockImplementation((sql, ...params) => {
    if (sql.startsWith("SELECT next_run_at FROM viber_schedules") && failures < 2) {
      failures++;
      throw new Error("Temporary read failure");
    }

    return all(sql, ...params);
  });

  due(schedule.id);

  await expect
    .poll(() => engine.schedules.info(profileId, "history").runs, { timeout: 4000 })
    .toMatchObject([{ schedule_id: schedule.id, status: "retrying" }]);

  expect(failures).toBe(2);
});

it("keeps timing edits on terminal schedules and rejects running a cancelled schedule", () => {
  const finished = create(reminder("Already delivered"));
  const cancelled = create(reminder("Cancelled reminder"));

  engine.db.run(
    "UPDATE viber_schedules SET status=CASE WHEN id=? THEN 'completed' ELSE 'cancelled' END,next_run_at=NULL",
    finished.id,
  );

  const edited = engine.schedules.trigger(
    scope(),
    TriggerInput.parse({ action: "update", targets: "all", cadence: "interval", minutes: 10 }),
  );

  expect(edited.schedules).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: finished.id, status: "completed", next_run_at: null }),
      expect.objectContaining({ id: cancelled.id, status: "cancelled", next_run_at: null }),
    ]),
  );

  expect(() =>
    engine.schedules.trigger(scope(), { action: "run_now", targets: [cancelled.id] }),
  ).toThrow("Cancelled schedules cannot run");
});

it("atomically interrupts the exact run when a schedule is paused or cancelled", async () => {
  const paused = create({ ...reminder("Pause current check"), task: "instruction" });
  const cancelled = create({ ...reminder("Cancel current check"), task: "instruction" });
  provider.wait = true;

  const history = () =>
    engine.db.all<{ id: string; status: string; finished_at: number | null }>(
      "SELECT id,status,finished_at FROM viber_schedule_runs ORDER BY rowid DESC",
    );

  due(paused.id);
  await expect.poll(() => provider.calls.length).toBe(1);
  const [first] = history();
  engine.schedules.trigger(scope(), { action: "pause", targets: [paused.id] });

  expect(history()).toMatchObject([
    { ...first, status: "interrupted", finished_at: expect.any(Number) },
  ]);

  expect(
    engine.schedules.list(profileId).find(({ id }) => id === paused.id)?.running,
  ).toBeUndefined();

  await expect
    .poll(() => engine.schedules.activeSignalForProfile(profileId), { timeout: 8000 })
    .toBeUndefined();

  due(cancelled.id);
  await expect.poll(() => provider.calls.length).toBe(2);
  const [second] = history();
  engine.schedules.cancelForProfile(profileId);

  expect(history()[0]).toMatchObject({
    ...second,
    status: "interrupted",
    finished_at: expect.any(Number),
  });

  expect(
    engine.schedules
      .list(profileId)
      .every(({ status, running }) => status === "cancelled" && !running),
  ).toBe(true);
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
  const approvedGithub = randomUUID();
  const transcript = randomUUID();

  const sealedRequest = {
    session_id: session.id,
    profile_id: profileId,
    request_id: randomUUID(),
    content: "A sealed message before migration.",
    history_ids: [],
  };

  await completed(engine.viberSessions.send(sealedRequest));

  expect(
    engine.db.all(
      "SELECT json_type(configuration,'$.sealed') AS sealed FROM viber_messages WHERE id=?",
      sealedRequest.request_id,
    ),
  ).toEqual([{ sealed: "text" }]);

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

  engine.db.run(
    "INSERT INTO viber_schedules(id,profile_id,name,instructions,task,cadence,timezone,status) VALUES(?,?,?,?,?,?,?,?)",
    approvedGithub,
    profileId,
    "Previously approved GitHub watch",
    "Watch PR #10",
    JSON.stringify({
      kind: "github",
      repository: "owner/example",
      browser_origins: ["https://github.com/", "https://unrelated.example.org"],
    }),
    JSON.stringify({ kind: "interval", minutes: 5 }),
    "UTC",
    "paused",
  );

  engine.db.run(
    `INSERT INTO viber_messages(id,session_id,role,content,status,configuration,created_at,effects)
      VALUES(?,?,'assistant','Archived schedule notice','completed','{"kind":"pr_watch"}',?,'none')`,
    transcript,
    session.id,
    new Date().toISOString(),
  );

  const databasePath = join(directory, "state", VIBESTAR_DB_NAME);
  const key = await readFile(`${databasePath}.viber-key`);
  const watches = engine.db.all("SELECT * FROM viber_pr_watches ORDER BY id");

  const [github] = engine.db.all(
    "SELECT task,cursor,status FROM viber_schedules WHERE id=?",
    oldGithub,
  );

  await close();
  const legacy = new BetterSqlite3(databasePath, { fileMustExist: true });
  try {
    legacy.pragma("wal_autocheckpoint = 0");

    legacy
      .prepare("INSERT OR REPLACE INTO settings VALUES('github_schedule_account','owner')")
      .run();

    legacy.prepare("DELETE FROM settings WHERE key='schedule_browser_grants_v1'").run();

    expect((await readFile(`${databasePath}-wal`)).length).toBeGreaterThan(0);

    legacy.exec(`CREATE TRIGGER fail_legacy_conversion BEFORE DELETE ON settings
      WHEN OLD.key='github_schedule_account' BEGIN SELECT raise(ABORT, 'Test conversion failure'); END`);

    try {
      await expect(open()).rejects.toThrow("Test conversion failure");

      expect(
        (await readdir(join(directory, "state"))).filter((name) =>
          name.includes("before-generic-schedules"),
        ),
      ).toEqual([`${VIBESTAR_DB_NAME}.before-generic-schedules`]);
    } finally {
      legacy.exec("DROP TRIGGER fail_legacy_conversion");
    }

    await open();
  } finally {
    legacy.close();
  }

  expect(engine.db.all("SELECT name FROM sqlite_schema WHERE name='viber_pr_watches'")).toEqual([]);
  expect(engine.db.all("SELECT key FROM settings WHERE key='github_schedule_account'")).toEqual([]);

  expect(
    engine.db.all("SELECT name FROM pragma_table_info('viber_schedules') WHERE name='account'"),
  ).toEqual([]);

  const rows = await list();

  expect(rows.find(({ id }) => id === approvedGithub)).toMatchObject({
    status: "paused",
    instructions: "Watch PR #10\nTarget URL: https://github.com/owner/example",
    task: {
      kind: "instruction",
      changes_only: true,
      browser_origins: ["https://github.com"],
      browser_approval_required: true,
    },
  });

  expect(rows.find(({ id }) => id === active)).toMatchObject({
    status: "active",
    task: { kind: "instruction", changes_only: true, browser_approval_required: true },
  });

  expect(rows.find(({ id }) => id === cancelled)).toMatchObject({
    status: "cancelled",
    next_run_at: null,
    task: { kind: "instruction", changes_only: true, browser_approval_required: true },
  });

  expect(rows.find(({ id }) => id === oldGithub)).toMatchObject({
    status: "blocked_sign_in",
    instructions: `Watch PR #10\nTarget URL: ${pull}\nOnly notify for newly requested reviews.`,
    task: { kind: "instruction", changes_only: true, browser_approval_required: true },
    error: "Approve the GitHub browser origin before resuming.",
  });

  expect(engine.db.all("SELECT cursor FROM viber_schedules WHERE id=?", oldGithub)).toEqual([
    { cursor: null },
  ]);

  expect(messages().find(({ id }) => id === transcript)).toMatchObject({ local_schedule: true });

  const stateDirectory = join(directory, "state");
  const backupPrefix = `${VIBESTAR_DB_NAME}.before-generic-schedules`;

  const backups = async () =>
    (await readdir(stateDirectory)).filter((name) => name.startsWith(backupPrefix));

  expect(await backups()).toHaveLength(1);
  const [backupName] = await backups();
  const backupPath = join(stateDirectory, backupName);

  const backup = new BetterSqlite3(backupPath, { readonly: true, fileMustExist: true });
  try {
    expect(backup.prepare("SELECT * FROM viber_pr_watches ORDER BY id").all()).toEqual(watches);

    expect(
      backup.prepare("SELECT task,cursor,status FROM viber_schedules WHERE id=?").get(oldGithub),
    ).toEqual(github);

    expect(
      backup.prepare("SELECT value FROM settings WHERE key='github_schedule_account'").get(),
    ).toEqual({ value: "owner" });

    expect(
      backup
        .prepare("SELECT name FROM pragma_table_info('viber_schedules') WHERE name='account'")
        .get(),
    ).toBeTruthy();

    expect(
      backup
        .prepare("SELECT name FROM pragma_table_info('viber_messages') WHERE name='timeline_kind'")
        .get(),
    ).toBeFalsy();

    expect(backup.pragma("user_version", { simple: true })).toBe(0);
  } finally {
    backup.close();
  }

  const backupBytes = await readFile(backupPath);

  await close();
  await open();

  expect(await backups()).toEqual([backupName]);
  expect(await readFile(backupPath)).toEqual(backupBytes);
  expect(await readFile(`${databasePath}.viber-key`)).toEqual(key);

  const restoreRoot = join(directory, "restored");
  const restoreDirectory = join(restoreRoot, "state");
  await mkdir(restoreDirectory, { recursive: true, mode: 0o700 });
  const restoredDatabase = join(restoreDirectory, VIBESTAR_DB_NAME);
  const restoredKey = `${restoredDatabase}.viber-key`;
  await copyFile(backupPath, restoredDatabase);
  await copyFile(`${databasePath}.viber-key`, restoredKey);
  await chmod(restoredKey, 0o600);

  const restoreFixture = new BetterSqlite3(restoredDatabase, { fileMustExist: true });
  try {
    restoreFixture.exec("DROP TRIGGER fail_legacy_conversion");
  } finally {
    restoreFixture.close();
  }

  const restored = await Engine.create(restoreRoot);
  try {
    expect(restored.db.all("SELECT name FROM sqlite_schema WHERE name='viber_pr_watches'")).toEqual(
      [],
    );

    expect(
      restored.db
        .all<{ name: string }>("PRAGMA table_info(viber_schedules)")
        .map(({ name }) => name),
    ).not.toContain("account");

    expect(
      restored.db.all("SELECT value FROM settings WHERE key='github_schedule_account'"),
    ).toEqual([]);

    const restoredRows = restored.schedules.list(profileId);

    expect(restoredRows.find(({ id }) => id === active)).toMatchObject({
      status: "active",
      task: { kind: "instruction", changes_only: true, browser_approval_required: true },
    });

    expect(restoredRows.find(({ id }) => id === oldGithub)).toMatchObject({
      status: "blocked_sign_in",
      instructions: `Watch PR #10\nTarget URL: ${pull}\nOnly notify for newly requested reviews.`,
      error: "Approve the GitHub browser origin before resuming.",
    });

    expect(await readFile(restoredKey)).toEqual(key);

    expect(restored.viberSessions.send(sealedRequest)).toMatchObject({
      id: sealedRequest.request_id,
      content: sealedRequest.content,
      status: "completed",
    });
  } finally {
    await restored.close();
  }
});
