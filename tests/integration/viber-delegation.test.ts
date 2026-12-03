import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import type { ViberDelegation } from "../../apps/core/delegations/contracts";
import type { Engine } from "../../apps/core/execution/engine";
import { CodexProvider } from "../../apps/core/execution/providers/codex/codex";
import type { AgentRunRequest } from "../../apps/core/execution/providers/contracts";
import type { ViberMessage, ViberSession } from "../../apps/core/vibers/contracts";
import { prepareManagedWorkspace } from "../../apps/core/workspace/managed";
import { createFixtureEngine, detectFixtureProvider } from "../helpers/fixtures";
import { testProfileIds } from "../helpers/viber-fixtures";

const source = testProfileIds.implementer;
const target = testProfileIds.reviewer;
const third = testProfileIds.planner;
const selection = { provider: "codex", model: "next-model", effort: "high" } as const;

type Call = { name: string; arguments: unknown };

/** One entry is a tool call; an array of calls is sent concurrently. */
type Step = Call | Call[];

const call = (name: string, args: unknown = {}): Call => ({ name, arguments: args });

const delegate = (args: Record<string, unknown> = {}) =>
  call("delegate_to_viber", { viber_id: target, task: "Review the release notes.", ...args });

/**
 * The parent turn calls Vibestar tools over the native tool socket. A delegated turn has no
 * tools and answers according to `child`, echoing any shared input file.
 */
class DelegationProvider extends CodexProvider {
  detect = detectFixtureProvider;

  readonly parents: AgentRunRequest[] = [];

  readonly children: AgentRunRequest[] = [];

  script: Step[] = [];

  child: "success" | "fail" | "wait" = "success";

  childAborted = false;

  invocation = (request: AgentRunRequest) => {
    const log = `const log = (data) => console.log(JSON.stringify(data));
      log({ type: "thread.started", thread_id: ${JSON.stringify(request.conversation?.threadId ?? request.runId)} });`;

    if (!request.nativeTools) {
      this.children.push(request);

      request.signal?.addEventListener("abort", () => {
        this.childAborted = true;
      });

      return {
        program: process.execPath,
        input: "",
        args: [
          "-e",
          `${log}
          ${
            this.child === "wait"
              ? "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);"
              : this.child === "fail"
                ? "log({ type: 'turn.failed', error: { message: 'Child provider rejected the task.' } }); process.exitCode = 1;"
                : `let shared = "";
                   try { shared = require("node:fs").readFileSync("inputs/notes.txt", "utf8"); } catch {}
                   log({ type: "item.completed", item: { type: "agent_message", text: "Child result. " + shared } });
                   log({ type: "turn.completed" });`
          }`,
        ],
      };
    }

    this.parents.push(request);
    return {
      program: process.execPath,
      input: "",
      args: [
        "-e",
        `
        const { request } = require("node:http");
        const send = (payload) => new Promise((resolve, reject) => {
          const operation = request({ socketPath: ${JSON.stringify(request.nativeTools.args[1])}, method: "POST", path: "/" }, (response) => {
            let text = "";
            response.on("data", (chunk) => { text += chunk; });
            response.on("end", () => resolve(JSON.parse(text)));
          });
          operation.on("error", reject);
          operation.end(JSON.stringify(payload));
        });
        const run = async () => {
          ${log}
          const results = [];
          for (const step of ${JSON.stringify(this.script)}) {
            results.push(Array.isArray(step) ? await Promise.all(step.map(send)) : await send(step));
          }
          log({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(results) } });
          log({ type: "turn.completed" });
        };
        run().catch(() => { process.exitCode = 1; });
        `,
      ],
    };
  };
}

let directory: string;
let engine: Engine;
let provider: DelegationProvider;
let session: ViberSession;

const open = async () => {
  engine = await createFixtureEngine(join(directory, "data"), () => provider);
  for (const id of [source, target, third]) {
    const row = engine.db.all<{ data: string }>(
      "SELECT data FROM agent_profile_revisions WHERE profile_id=? AND revision=1",
      id,
    )[0];

    const profile = JSON.parse(row.data);
    profile.execution = { ...profile.execution, ...selection };

    engine.db.run(
      "UPDATE agent_profile_revisions SET data=? WHERE profile_id=? AND revision=1",
      JSON.stringify(profile),
      id,
    );
  }
};

const createSession = (profileId: string) =>
  engine.viberSessions.store.create({ profile_id: profileId, request_id: randomUUID(), selection });

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "vibestar-delegation-"));
  provider = new DelegationProvider();
  await open();
  session = createSession(source);
});

afterEach(async () => {
  await engine.close();
  await rm(directory, { recursive: true, force: true });
});

const send = (content: string) =>
  engine.viberSessions.send({
    session_id: session.id,
    profile_id: source,
    request_id: randomUUID(),
    content,
    history_ids: [],
  });

const detail = () =>
  engine.viberSessions.detail(session.id, source) as ReturnType<
    Engine["viberSessions"]["detail"]
  > & { delegations: ViberDelegation[] };

const settled = async (message: ViberMessage, status = "completed") => {
  await expect
    .poll(() => detail().messages.find(({ id }) => id === message.id)?.status, { timeout: 15000 })
    .toBe(status);
};

interface Outcome {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: string;
}

/** Tool results the parent turn received, in call order. */
const results = <T = Outcome[]>() => {
  const reply = detail()
    .messages.filter(({ role }) => role === "assistant")
    .at(-1);

  return JSON.parse(reply!.content) as T;
};

const delegationRows = () => engine.db.all<{ id: string }>("SELECT id FROM viber_delegations");

const workspaceRemoved = async (id: string) =>
  expect(stat(join(engine.root, "workspaces", id))).rejects.toMatchObject({ code: "ENOENT" });

it("delegates one bounded task to another Viber and returns its result without a Team", async () => {
  await settled(send("Private planning note: launch codename Bluebird."));

  const workspace = engine.viberSessions.store.workspace(session.id).worktree_path;
  await writeFile(join(workspace, "notes.txt"), "Shared release notes.");

  provider.script = [call("list_vibers"), delegate({ artifacts: ["notes.txt"] })];
  await settled(send("Ask the Reviewer to review the release notes."));

  const [roster, outcome] = results();
  expect(roster.result!.vibers).toHaveLength(2);

  expect(roster.result!.vibers).toEqual(
    expect.arrayContaining([
      { id: third, name: "Planner", description: "", availability: "available" },
      { id: target, name: "Reviewer", description: "", availability: "available" },
    ]),
  );

  expect(outcome.result).toMatchObject({
    viber: "Reviewer",
    status: "completed",
    result: "Child result. Shared release notes.",
    error: null,
  });

  const [delegation] = detail().delegations;

  expect(delegation).toMatchObject({
    id: outcome.result!.delegation_id,
    source_profile_id: source,
    target_profile_id: target,
    target_name: "Reviewer",
    task: "Review the release notes.",
    inputs: ["notes.txt"],
    depth: 1,
    status: "completed",
    result: "Child result. Shared release notes.",
  });

  // The child is accountable through its own run, without a saved thread or Vibestar tools.
  const [child] = provider.children;
  expect(child.nativeTools).toBeUndefined();
  expect(child.conversation?.threadId).toBeUndefined();
  expect(child.prompt).toContain("Review the release notes.");
  expect(child.prompt).toContain("Independently review changes.");
  expect(child.prompt).not.toContain("Bluebird");

  expect(
    engine.db.all("SELECT id,viber_session_id FROM utility_runs WHERE id=?", delegation.run_id),
  ).toEqual([{ id: delegation.run_id, viber_session_id: null }]);

  expect(engine.db.all("SELECT * FROM viber_teams")).toEqual([]);
  expect(engine.db.all("SELECT id FROM viber_sessions WHERE profile_id=?", target)).toEqual([]);
  await workspaceRemoved(delegation.id);
});

it("reports a failed delegated task to the caller exactly once", async () => {
  provider.child = "fail";
  provider.script = [delegate()];
  await settled(send("Ask the Reviewer."));

  const [outcome] = results();
  expect(outcome.result).toMatchObject({ status: "failed", result: null });
  expect(String(outcome.result!.error)).toContain("Child provider rejected the task.");

  const [delegation] = detail().delegations;
  expect(delegation.status).toBe("failed");
  expect(engine.delegations.store.finish(delegation.id, "completed", "Late result.")).toBe(false);

  expect(engine.delegations.store.get(delegation.id)).toMatchObject({
    status: "failed",
    result: null,
  });

  await workspaceRemoved(delegation.id);
});

it("cancels the delegated task when the parent turn is stopped", async () => {
  provider.child = "wait";
  provider.script = [delegate()];
  const message = send("Ask the Reviewer.");

  await expect.poll(() => detail().delegations[0]?.status, { timeout: 15000 }).toBe("running");
  await expect.poll(() => provider.children.length).toBe(1);

  await engine.viberSessions.cancel(session.id, source);
  await settled(message, "cancelled");

  await expect.poll(() => detail().delegations[0]?.status).toBe("cancelled");
  expect(provider.childAborted).toBe(true);
  await expect.poll(() => engine.isActive(`delegation:${target}`)).toBe(false);
  await workspaceRemoved(detail().delegations[0].id);
});

it("runs duplicate dispatches of the same task once and returns the same result", async () => {
  provider.script = [[delegate(), delegate()], delegate()];
  await settled(send("Ask the Reviewer."));

  const [[first, second], third] = results<[Outcome[], Outcome]>();
  expect(provider.children).toHaveLength(1);
  expect(delegationRows()).toHaveLength(1);

  for (const outcome of [first, second, third]) {
    expect(outcome.result).toMatchObject({
      delegation_id: delegationRows()[0].id,
      status: "completed",
      result: "Child result. ",
    });
  }

  // A repeat in the same turn returns the recorded outcome even after the target is deleted.
  const [{ origin_message_id: messageId }] = detail().delegations;
  engine.db.run("INSERT INTO retired_viber_profiles(profile_id) VALUES(?)", target);

  await expect(
    engine.delegations.delegate(
      { sessionId: session.id, profileId: source, messageId },
      { viber_id: target, task: "Review the release notes." },
      AbortSignal.timeout(5000),
    ),
  ).resolves.toMatchObject({ delegation_id: delegationRows()[0].id, status: "completed" });

  expect(provider.children).toHaveLength(1);
});

it("rejects self-targeting, unknown Vibers and unauthorized artifacts without dispatching", async () => {
  const workspace = await engine.viberSessions.prepareWorkspace(session.id, source);
  await mkdir(join(workspace, "config"));
  await writeFile(join(workspace, ".env"), "TOKEN=secret");
  await writeFile(join(workspace, "config", "server.pem"), "key");
  await writeFile(join(directory, "outside.txt"), "outside");

  provider.script = [
    delegate({ viber_id: source }),
    delegate({ viber_id: randomUUID() }),
    delegate({ artifacts: [".env"] }),
    delegate({ artifacts: ["config/server.pem"] }),
    delegate({ artifacts: ["../outside.txt"] }),
    delegate({ artifacts: ["missing.txt"] }),
  ];

  await settled(send("Ask other Vibers."));

  expect(results().map(({ ok, error }) => ({ ok, error }))).toEqual([
    { ok: false, error: "A Viber cannot delegate to itself." },
    { ok: false, error: "That Viber is not available for delegation. Use an ID from list_vibers." },
    { ok: false, error: 'Cannot share ".env": hidden and key files are never shared.' },
    {
      ok: false,
      error: 'Cannot share "config/server.pem": hidden and key files are never shared.',
    },
    {
      ok: false,
      error: `Cannot share "../outside.txt": use a file inside this Viber's workspace.`,
    },
    { ok: false, error: 'Cannot share "missing.txt": use an existing regular file up to 1 MB.' },
  ]);

  // Writable turns refuse links in their workspace, so the link check is exercised directly.
  await rm(join(workspace, ".env"));
  await rm(join(workspace, "config"), { recursive: true });
  await symlink(join(directory, "outside.txt"), join(workspace, "linked.txt"));

  await expect(
    engine.delegations.delegate(
      { sessionId: session.id, profileId: source, messageId: randomUUID() },
      { viber_id: target, task: "Review it.", artifacts: ["linked.txt"] },
      AbortSignal.timeout(5000),
    ),
  ).rejects.toThrow('Cannot share "linked.txt": use an existing regular file up to 1 MB.');

  expect(provider.children).toEqual([]);
  expect(delegationRows()).toEqual([]);
});

it("rejects busy targets and cycles instead of choosing another Viber", async () => {
  const other = createSession(third);

  const insert = (sourceId: string, targetId: string, sessionId: string) =>
    engine.db.run(
      `INSERT INTO viber_delegations(id,origin_session_id,origin_message_id,source_profile_id,target_profile_id,target_name,task,context,depth,fingerprint,status,created_at,updated_at)
       VALUES(?,?,?,?,?,'Earlier target','Earlier task','',1,?,'running',?,?)`,
      randomUUID(),
      sessionId,
      randomUUID(),
      sourceId,
      targetId,
      randomUUID(),
      new Date().toISOString(),
      new Date().toISOString(),
    );

  insert(third, target, other.id);

  provider.script = [call("list_vibers"), delegate(), delegate({ viber_id: third })];
  await settled(send("Ask other Vibers."));

  const [roster, busy, available] = results();

  expect(roster.result!.vibers).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: third, availability: "available" }),
      expect.objectContaining({ id: target, availability: "busy" }),
    ]),
  );

  expect(busy).toEqual({
    ok: false,
    error:
      "Reviewer is busy. Tell the user, or try again after it finishes. No other Viber was chosen.",
  });

  expect(available.ok).toBe(true);
  expect(available.result).toMatchObject({ viber: "Planner", status: "completed" });

  provider.script = [delegate({ task: "Check the plan." })];
  engine.db.run("UPDATE viber_delegations SET status='completed' WHERE source_profile_id=?", third);
  insert(target, source, createSession(target).id);
  await settled(send("Ask the Reviewer."));

  expect(results()[0]).toEqual({
    ok: false,
    error: "Reviewer is waiting on a task from Implementer, so this would create a cycle.",
  });

  expect(provider.children).toHaveLength(1);
});

it("excludes and rejects Vibers whose provider shares credentials with chat history", async () => {
  const row = engine.db.all<{ data: string }>(
    "SELECT data FROM agent_profile_revisions WHERE profile_id=? AND revision=1",
    third,
  )[0];

  const profile = JSON.parse(row.data);
  profile.execution = { ...profile.execution, provider: "opencode", model: "" };

  engine.db.run(
    "UPDATE agent_profile_revisions SET data=? WHERE profile_id=? AND revision=1",
    JSON.stringify(profile),
    third,
  );

  provider.script = [call("list_vibers"), delegate({ viber_id: third })];
  await settled(send("Ask the Planner."));

  const [roster, rejected] = results();
  expect(roster.result!.vibers).toEqual([expect.objectContaining({ id: target })]);

  expect(rejected).toEqual({
    ok: false,
    error:
      "Planner uses a provider that cannot keep a delegated task apart from its private chats.",
  });

  expect(provider.children).toEqual([]);
  expect(delegationRows()).toEqual([]);
});

it("normalizes shared paths and redacts secrets before dispatch", async () => {
  const workspace = await engine.viberSessions.prepareWorkspace(session.id, source);
  await writeFile(join(workspace, "notes.txt"), "Shared release notes.");
  const secret = `sk-${"a".repeat(24)}`;

  provider.script = [
    delegate({ artifacts: ["notes.txt", "./notes.txt"] }),
    delegate({ artifacts: ["notes.txt"], context: `api_key=${secret}` }),
    delegate({ artifacts: ["./notes.txt"], context: `api_key=${secret}` }),
  ];

  await settled(send("Ask the Reviewer."));

  const [colliding, first, second] = results();
  expect(colliding.ok).toBe(false);
  expect(colliding.error).toContain("List each file once");
  expect(second.result!.delegation_id).toBe(first.result!.delegation_id);
  expect(provider.children).toHaveLength(1);
  expect(provider.children[0].prompt).not.toContain(secret);
  expect(provider.children[0].prompt).toContain("api_key=[REDACTED]");
});

it("reports a target busy in a Team and explains a full execution slot", async () => {
  const team = randomUUID();
  const timestamp = new Date().toISOString();

  engine.db.run(
    "INSERT INTO viber_teams(id,name,created_at,updated_at) VALUES(?,'Team',?,?)",
    team,
    timestamp,
    timestamp,
  );

  engine.db.run(
    `INSERT INTO viber_team_messages(id,team_id,profile_id,sender_name,content,status,created_at)
     VALUES(?,?,?,'Reviewer','Working','running',?)`,
    randomUUID(),
    team,
    target,
    timestamp,
  );

  engine.db.saveSettings({ ...engine.db.settings(), concurrency: 1 });
  provider.script = [delegate(), delegate({ viber_id: third })];
  await settled(send("Ask other Vibers."));

  expect(results()).toEqual([
    {
      ok: false,
      error:
        "Reviewer is busy. Tell the user, or try again after it finishes. No other Viber was chosen.",
    },
    {
      ok: false,
      error:
        "No execution slot is free for a delegated task. It needs one besides this chat, so try again later or raise Concurrency in Settings.",
    },
  ]);

  expect(provider.children).toEqual([]);
});

it("caps delegation fan-out for a single parent turn", async () => {
  provider.script = ["One", "Two", "Three", "Four"].map((task) => delegate({ task }));
  await settled(send("Ask the Reviewer four times."));

  const outcomes = results();

  expect(outcomes.slice(0, 3).map(({ result }) => result?.status)).toEqual([
    "completed",
    "completed",
    "completed",
  ]);

  expect(outcomes[3]).toEqual({
    ok: false,
    error: "A single turn can delegate at most 3 tasks. Use the results you have.",
  });

  expect(provider.children).toHaveLength(3);
});

it("restores finished results and marks other unfinished delegations interrupted on restart", async () => {
  provider.script = [delegate(), delegate({ task: "Check the changelog." })];
  await settled(send("Ask the Reviewer."));
  const [finished, unreadable] = detail().delegations;

  // Both runs completed, but the core stopped before the delegations recorded them.
  engine.db.run("UPDATE viber_delegations SET status='running',result=NULL");
  engine.db.run("UPDATE utility_runs SET output='not json' WHERE id=?", unreadable.run_id);

  const id = randomUUID();
  const timestamp = new Date().toISOString();

  const workspace = await prepareManagedWorkspace(engine.root, {
    id,
    repo_id: null,
    workspace_kind: "managed",
    kind: "general",
    goal: "Delegated Viber task",
    branch_name: "",
    base_branch: "",
    base_commit_sha: "",
    worktree_path: "",
    created_at: timestamp,
    updated_at: timestamp,
    status: "not_started",
    stage: 0,
    error: null,
  });

  engine.db.run(
    `INSERT INTO viber_delegations(id,origin_session_id,origin_message_id,source_profile_id,target_profile_id,target_name,task,context,depth,fingerprint,status,workspace,created_at,updated_at)
     VALUES(?,?,?,?,?,'Reviewer','Earlier task','',1,'fingerprint','running',?,?,?)`,
    id,
    session.id,
    randomUUID(),
    source,
    target,
    JSON.stringify(workspace),
    timestamp,
    timestamp,
  );

  await engine.close();
  await open();

  expect(engine.delegations.store.get(id)).toMatchObject({
    status: "interrupted",
    error: "Execution core stopped. The delegated task was not repeated.",
  });

  expect(engine.db.all("SELECT workspace FROM viber_delegations WHERE id=?", id)).toEqual([
    { workspace: null },
  ]);

  expect(engine.delegations.store.get(finished.id)).toMatchObject({
    status: "completed",
    result: "Child result. ",
    error: null,
  });

  expect(engine.delegations.store.get(unreadable.id)).toMatchObject({
    status: "interrupted",
    result: null,
  });

  await workspaceRemoved(id);
  expect(provider.children).toHaveLength(2);
});
