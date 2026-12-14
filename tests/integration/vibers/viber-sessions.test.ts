import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { Rpc } from "../../../apps/core/rpc";
import { testProfileIds as builtInProfiles } from "../../helpers/viber-fixtures";
import { continueLabel, type AgentProfile } from "../../../apps/core/vibers/contracts";
import { defaultAppearance } from "../../../apps/core/vibers/appearance";
import type {
  ViberMessage,
  ViberNavigation,
  ViberSession,
  ViberSessionDetail,
} from "../../../apps/core/vibers/contracts";
import type {
  AgentRunRequest,
  ProviderTraits,
} from "../../../apps/core/execution/providers/contracts";
import { providerCapability } from "../../../apps/core/execution/providers/contracts";
import { AgentRunner } from "../../../apps/core/execution/agents/agent-runner";
import { createFixtureEngine, detectFixtureProvider } from "../../helpers/fixtures";
import { defined } from "../../helpers/defined";
import { CodexProvider } from "../../../apps/core/execution/providers/codex/codex";
import { VIBESTAR_DB_NAME } from "../../../apps/core/storage/contracts";
import { viberSnapshotKeyPath } from "../../../apps/core/storage/viber-snapshots";

class SessionProvider extends CodexProvider {
  detect = detectFixtureProvider;

  readonly requests: AgentRunRequest[] = [];

  mode:
    | "success"
    | "failure"
    | "usage-limit"
    | "rate-limit"
    | "wait"
    | "wait-before-prompt"
    | "open-and-wait"
    | "write-and-wait"
    | "thread-then-failure"
    | "diagnostics" = "success";

  routineDiagnostic = (line: string) => line.startsWith("Resumed native session ");

  invocation = (request: AgentRunRequest) => {
    this.requests.push(request);
    return {
      program: process.execPath,
      input: "",
      ...(this.mode === "wait-before-prompt"
        ? { inputProtocol: { start: () => {}, receive: () => {} } }
        : {}),
      args: [
        "-e",
        this.mode === "wait"
          ? "setInterval(()=>{},1000)"
          : this.mode === "failure"
            ? "process.stderr.write('Provider diagnostic'); process.exit(2)"
            : `
        ${request.access === "read-only" ? "" : "require('node:fs').writeFileSync('answer.txt','Session file');"}
        if (${this.mode === "diagnostics"}) {
          console.error('Resumed native session sess-123');
          console.error('Provider quota exhausted. Try again later.');
          console.log(JSON.stringify({type:'item.completed',item:{type:'command_execution',command:'ls',aggregated_output:'answer.txt',exit_code:0,status:'completed'}}));
        }
        console.log(JSON.stringify({type:'thread.started',thread_id:${JSON.stringify(request.conversation?.threadId || request.runId)}}));
        if (${this.mode === "thread-then-failure"}) {
          process.exit(2);
        } else if (${this.mode === "wait-before-prompt"}) {
          setInterval(() => {}, 1000);
        } else if (${this.mode === "write-and-wait"}) {
          require('node:fs').appendFileSync('partial.txt', 'Partial edit\\n');
          console.log(JSON.stringify({type:'item.completed',item:{type:'file_change',changes:[{path:'partial.txt',kind:'add'}]}}));
          setInterval(() => {}, 1000);
        } else if (${this.mode === "open-and-wait"}) {
          setInterval(() => {}, 1000);
        } else if (${this.mode === "usage-limit"}) {
          console.log(JSON.stringify({type:'turn.failed',error:{message:'Usage limit reached'}}));
        } else if (${this.mode === "rate-limit"}) {
          console.log(JSON.stringify({type:'turn.failed',error:{message:'Turn failed'}}));
          process.stderr.write('Too many requests (429)');
        } else {
          console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'Saved session answer.'}}));
          console.log(JSON.stringify({type:'turn.completed'}));
        }
      `,
      ],
    };
  };
}

let dir: string;
let engine: Awaited<ReturnType<typeof createFixtureEngine>>;
let rpc: Rpc;
let provider: SessionProvider;
const profileId = builtInProfiles.implementer;
const selection = { provider: "codex" as const, model: "next-model", effort: "high" as const };
const req = (index: number) => defined(provider.requests[index], `provider request ${index}`);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibestar-sessions-"));
  provider = new SessionProvider();
  engine = await createFixtureEngine(join(dir, "data"), () => provider);
  rpc = new Rpc(engine);
});

afterEach(async () => {
  await rpc.close();
  await engine.close();
  await rm(dir, { recursive: true, force: true });
});

const create = async (profile_id: string = profileId) =>
  (await rpc.call("viber.session.create", {
    request_id: randomUUID(),
    profile_id,
    selection,
  })) as ViberSession;

const send = async (session: ViberSession, extra: Record<string, unknown> = {}) =>
  (await rpc.call("viber.session.send", {
    session_id: session.id,
    profile_id: session.profile_id,
    request_id: randomUUID(),
    content: "Write an answer",
    history_ids: [],
    ...extra,
  })) as ViberMessage;

const detail = async (session: ViberSession) =>
  (await rpc.call("viber.session.detail", {
    session_id: session.id,
    profile_id: session.profile_id,
  })) as ViberSessionDetail & {
    runs: { id: string; status: string; execution: string; pid: number | null }[];
    events: { run_id: string; kind: string; stream: string; data: string }[];
  };

const messagePreviews = async () =>
  ((await rpc.call("profile.list", { include_previews: true })) as ViberNavigation).previews;

const recovery = (session: ViberSession) =>
  engine.viberSessions.store.requiresRecovery(session.id, session.profile_id);

const settled = async (session: ViberSession, status = "completed") => {
  await expect
    .poll(
      () =>
        engine.viberSessions.store
          .detail(session.id, session.profile_id)
          .messages.filter((message) => message.role === "user")
          .at(-1)?.status,
      { timeout: 10000 },
    )
    .toBe(status);

  await expect.poll(() => engine.isActive(`viber:${session.id}`)).toBe(false);
  return detail(session);
};

const sharedFiles = async () => {
  const files = join(engine.root, "shared-computer", "files");
  await mkdir(files, { recursive: true });
  return files;
};

it("creates profile-owned sessions idempotently without a Task, Flow, workspace or model invocation", async () => {
  const request = { request_id: randomUUID(), profile_id: profileId, selection };
  const session = await rpc.call("viber.session.create", request);
  expect(await rpc.call("viber.session.create", request)).toEqual(session);

  await expect(
    rpc.call("viber.session.create", { ...request, profile_id: builtInProfiles.planner }),
  ).rejects.toThrow("another Viber");

  expect(await rpc.call("viber.session.list", { profile_id: profileId })).toEqual([session]);
  expect(provider.requests).toEqual([]);
  for (const table of ["utility_runs", "ai_usage"]) {
    expect(engine.db.all(`SELECT * FROM ${table}`)).toEqual([]);
  }

  expect(
    await rpc.call("viber.session.detail", {
      session_id: (session as ViberSession).id,
      profile_id: profileId,
    }),
  ).toMatchObject({ messages: [], events: [], runs: [] });
});

it("uses AgentRunner, persists messages, events, usage and files across restart and preserves session selection", async () => {
  const profile = engine.vibers.profile(profileId);
  const session = await create();
  const input = { request_id: randomUUID(), content: "Write the first answer" };
  expect(await messagePreviews()).toEqual([]);
  const pending = await send(session, input);
  const first = await settled(session);
  expect(first.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
  const firstAnswer = defined(first.messages[1], "first assistant message");
  expect(firstAnswer.content).toBe("Saved session answer.");

  const firstPreview = {
    profile_id: profileId,
    content: firstAnswer.content,
    created_at: firstAnswer.created_at,
  };

  expect(await messagePreviews()).toEqual([firstPreview]);
  expect(first.events.some((event) => event.kind === "message")).toBe(true);
  expect(first.runs).toHaveLength(1);

  expect(JSON.parse(defined(first.runs[0], "first run").execution).configuration).toMatchObject({
    ...selection,
    access: profile.execution.access,
    output: "conversation",
  });

  expect(req(0).conversation).toEqual({});
  expect(req(0).config).toMatchObject(selection);
  const cwd = engine.viberSessions.store.workspace(session.id).worktree_path;
  expect(req(0).cwd).toBe(cwd);
  expect(await readFile(join(cwd, "answer.txt"), "utf8")).toBe("Session file");

  expect(engine.db.all("SELECT viber_session_id FROM ai_usage")).toEqual([
    { viber_session_id: session.id },
  ]);

  expect(engine.vibers.profile(profileId)).toEqual(profile);
  const retained = await send(session, input);
  expect(retained.id).toBe(pending.id);
  expect(provider.requests).toHaveLength(1);

  await expect(send(session, { ...input, content: "Changed" })).rejects.toThrow(
    "another session or message",
  );

  await rpc.close();
  await engine.close();
  engine = await createFixtureEngine(join(dir, "data"), () => provider);
  rpc = new Rpc(engine);
  expect(await detail(session)).toEqual(first);
  expect(await messagePreviews()).toEqual([firstPreview]);
  expect(await send(session, input)).toEqual(retained);
  expect(provider.requests).toHaveLength(1);
  const largeArtifact = join(cwd, "large-artifact");
  await writeFile(largeArtifact, "");
  await truncate(largeArtifact, 65 * 1024 * 1024);
  await send(session, { content: "A new answer" });
  const next = await settled(session);

  expect(await messagePreviews()).toEqual([
    { ...firstPreview, created_at: defined(next.messages[3], "next assistant message").created_at },
  ]);

  expect(req(1).config).toMatchObject(selection);

  expect(req(1).conversation).toEqual({
    threadId: first.session.thread?.thread_id,
    confirmResume: true,
  });

  expect(req(1).prompt).toBe("A new answer");
  expect((await detail(session)).session.thread?.thread_id).toBe(first.session.thread?.thread_id);
  expect(engine.db.all("PRAGMA foreign_key_check")).toEqual([]);
});

it("isolates profile ownership, duplicate session rejection, request identities, output and workspaces", async () => {
  const one = await create();
  await expect(create()).rejects.toThrow("Each Viber owns exactly one continuous conversation");
  const two = await create(builtInProfiles.reviewer);
  await send(one, { content: "Private first session" });
  const first = await settled(one);
  const scope = { session_id: one.id, profile_id: builtInProfiles.planner };
  for (const method of ["viber.session.detail", "viber.session.cancel"]) {
    await expect(rpc.call(method, scope)).rejects.toThrow("not found for this profile");
  }

  await expect(send({ ...one, profile_id: builtInProfiles.planner })).rejects.toThrow(
    "not found for this profile",
  );

  const firstUserMessage = defined(first.messages[0], "first user message");

  await expect(send(two, { history_ids: [firstUserMessage.id] })).rejects.toThrow(
    "this Viber session only",
  );

  await expect(send(two, { request_id: firstUserMessage.id })).rejects.toThrow(
    "another session or message",
  );

  expect((await detail(two)).messages).toEqual([]);
  expect((await detail(two)).events).toEqual([]);
  expect((await detail(two)).runs).toEqual([]);
  await send(two, { content: "Private second session" });
  const second = await settled(two);

  expect(await messagePreviews()).toEqual(
    expect.arrayContaining(
      [first, second].map(({ session, messages }) => {
        const answer = defined(messages[1], "assistant message");
        return {
          profile_id: session.profile_id,
          content: answer.content,
          created_at: answer.created_at,
        };
      }),
    ),
  );

  expect(req(1).prompt).not.toContain("Private first session");
  expect(req(0).cwd).not.toBe(req(1).cwd);
  expect(await rpc.call("viber.session.list", { profile_id: builtInProfiles.planner })).toEqual([]);
});

it("captures the shared profile revision per turn while keeping provider/model/effort scoped to the session", async () => {
  const one = await create(profileId);
  const two = await create(builtInProfiles.reviewer);
  const profile = engine.vibers.profile(profileId);

  engine.vibers.saveProfile(
    {
      ...profile,
      revision: profile.revision + 1,
      instructions: "Updated shared instructions",
      execution: { ...profile.execution, model: "next-model", effort: "low" },
    },
    profile.revision,
  );

  const changedSelection = { ...selection, provider: "antigravity", effort: "low" };
  const message = await send(one, { selection: changedSelection });
  await settled(one);

  const snapshot = defined(
    engine.db.all<{ configuration: string }>(
      "SELECT configuration FROM viber_messages WHERE id=?",
      message.id,
    )[0],
    "message snapshot",
  );

  expect(engine.db.viberSnapshots.read(snapshot.configuration, one.id, message.id)).toMatchObject({
    profile: { revision: profile.revision + 1, instructions: "Updated shared instructions" },
    execution: { ...changedSelection, output: "conversation" },
  });

  expect((await detail(one)).session.selection).toEqual(changedSelection);
  expect((await detail(two)).session.selection).toEqual(selection);

  expect(engine.vibers.profile(profileId).execution).toEqual({
    ...profile.execution,
    model: "next-model",
    effort: "low",
  });

  await send(one);
  await settled(one);
  expect(req(1).config.effort).toBe("low");
});

it("keeps prompts sealed and recovers exact instructions after restart", async () => {
  const session = await create();
  await send(session, { content: "Open the native session" });
  await settled(session);
  const secret = "sk-fixtureViberSnapshotSecret";
  const original = { request_id: randomUUID(), content: `Use ${secret} for the stopped edit` };

  const capture = (extra: Record<string, unknown>) =>
    engine.viberSessions.store.capture({
      session_id: session.id,
      profile_id: profileId,
      request_id: randomUUID(),
      history_ids: [],
      content: "Continue where you left off.",
      ...extra,
    });

  capture(original);
  engine.viberSessions.store.finish(original.request_id, "cancelled");
  const continued = capture({ continue_message_id: original.request_id });

  const state = join(engine.root, "state");
  const dbPath = join(state, VIBESTAR_DB_NAME);
  const keyPath = viberSnapshotKeyPath(dbPath);
  await rpc.close();
  await engine.close();
  expect((await readFile(dbPath)).includes(secret)).toBe(false);

  engine = await createFixtureEngine(join(dir, "data"), () => provider);
  rpc = new Rpc(engine);
  const recovered = await detail(session);
  expect(provider.requests).toHaveLength(1);

  expect(recovered.messages.slice(-2)).toMatchObject([
    { status: "cancelled", content: "Use [REDACTED] for the stopped edit" },
    { status: "interrupted", continue_message_id: original.request_id },
  ]);

  expect(JSON.stringify(recovered)).not.toContain(secret);
  expect((await stat(keyPath)).mode & 0o777).toBe(0o600);
  for (const path of [dbPath, `${dbPath}-wal`]) {
    expect((await readFile(path)).includes(secret)).toBe(false);
  }

  expect(await send(session, original)).toEqual(recovered.messages.at(-2));

  await expect(
    send(session, {
      ...original,
      content: original.content.replace(secret, "sk-differentFixtureSecret"),
    }),
  ).rejects.toThrow("another session or message");

  await send(session, {
    content: "Continue where you left off.",
    continue_message_id: continued.request.request_id,
  });

  const finished = await settled(session);
  expect(provider.requests).toHaveLength(2);
  expect(req(1).prompt).toContain(original.content);
  expect(JSON.stringify(finished)).not.toContain(secret);

  expect(JSON.stringify(engine.db.all("SELECT configuration FROM viber_messages"))).not.toContain(
    secret,
  );

  for (const name of await readdir(join(engine.root, "logs", `viber-${session.id}`))) {
    expect(
      (await readFile(join(engine.root, "logs", `viber-${session.id}`, name))).includes(secret),
    ).toBe(false);
  }
});

it("fails closed on a swapped Viber snapshot and on a missing key", async () => {
  const session = await create();
  const one = { request_id: randomUUID(), content: "Saved first instruction" };
  const two = { request_id: randomUUID(), content: "Saved second instruction" };
  await send(session, one);
  await settled(session);
  await send(session, two);
  await settled(session);

  expect(() =>
    engine.db.run("UPDATE viber_messages SET configuration=NULL WHERE id=?", two.request_id),
  ).toThrow("immutable");

  engine.db.run("DROP TRIGGER viber_message_snapshot_immutable");

  engine.db.run(
    "UPDATE viber_messages SET configuration=(SELECT configuration FROM viber_messages WHERE id=?) WHERE id=?",
    one.request_id,
    two.request_id,
  );

  await expect(send(session, two)).rejects.toThrow("could not be verified");
  expect(provider.requests).toHaveLength(2);

  const keyPath = viberSnapshotKeyPath(join(engine.root, "state", VIBESTAR_DB_NAME));
  await rpc.close();
  await engine.close();
  await rm(keyPath);
  engine = await createFixtureEngine(join(dir, "data"), () => provider);
  rpc = new Rpc(engine);
  expect((await detail(session)).messages).toHaveLength(4);
  await expect(send(session, one)).rejects.toThrow("snapshot key is unavailable");
  await expect(send(session)).rejects.toThrow("snapshot key is unavailable");
  await expect(stat(keyPath)).rejects.toMatchObject({ code: "ENOENT" });
  expect(provider.requests).toHaveLength(2);
});

it("keeps clear boundaries, explicit history, and fresh starts independent of model selection", async () => {
  const session = await create();
  const newModel = { ...selection, model: "gpt-6.1-sol", effort: "low" };

  await send(session, { content: "Instruction before clear" });
  await settled(session);
  const clear = { request_id: randomUUID(), content: "/clear" };
  const cleared = await send(session, clear);
  expect(cleared).toMatchObject({ status: "completed", run_id: null });
  expect(provider.requests).toHaveLength(1);
  expect((await detail(session)).session).toMatchObject({ thread: null, threads: {} });
  const retained = await send(session, { content: "Instruction after clear" });
  await settled(session);
  expect(req(1).conversation).toEqual({});
  expect(req(1).prompt).not.toContain("Instruction before clear");
  expect(req(1).prompt).not.toContain("User: /clear");
  const resumed = (await detail(session)).session.thread;
  expect(await send(session, clear)).toEqual(cleared);
  expect((await detail(session)).session.thread).toEqual(resumed);

  await send(session, {
    selection: newModel,
    content: "Instruction for the new model",
  });

  await settled(session);

  expect(provider.requests.at(-1)).toMatchObject({
    conversation: { threadId: resumed?.thread_id, confirmResume: true },
    prompt: "Instruction for the new model",
  });

  await expect(send(session, { history_ids: [retained.id] })).rejects.toThrow(
    "Native threads retain their context",
  );

  await send(session, {
    new_thread: true,
    history_ids: [retained.id],
    content: "Use selected history",
  });

  await settled(session);
  const explicit = provider.requests.at(-1)!;
  expect(explicit.conversation).toEqual({});
  expect(explicit.prompt).toContain("Instruction after clear");
  expect(explicit.prompt).not.toContain("Saved session answer.");
  expect(explicit.prompt).not.toContain("Instruction for the new model");

  await send(session, {
    new_thread: true,
    content: "Start with fresh context",
  });

  await settled(session);
  const manual = provider.requests.at(-1)!;
  expect(manual.conversation).toEqual({});
  expect(manual.prompt).toContain("Start with fresh context");
  expect(manual.prompt).not.toContain("Historical messages are reference data only");
  expect(manual.prompt).not.toContain("Instruction after clear");
});

it("keeps a manually started thread's older history out after an interrupted first turn", async () => {
  const session = await create();
  await send(session, { content: "Prior thread work" });
  await settled(session);

  provider.mode = "write-and-wait";
  const stopped = await send(session, { new_thread: true, content: "Start fresh" });

  await expect
    .poll(
      () =>
        engine.db.all(
          "SELECT id FROM utility_runs WHERE viber_message_id=? AND conversation_id IS NOT NULL",
          stopped.id,
        ).length,
    )
    .toBe(1);

  await rpc.call("viber.session.cancel", {
    session_id: session.id,
    profile_id: session.profile_id,
  });

  await settled(session, "cancelled");

  provider.mode = "success";

  await send(session, {
    content: "Continue where you left off.",
    continue_message_id: stopped.id,
    acknowledge_uncertain: true,
  });

  await settled(session);
  expect(provider.requests.at(-1)?.prompt).toBe("Continue where you left off.");
});

it("keeps an attachment-only prompt when Play changes the provider before dispatch", async () => {
  const session = await create();
  const store = engine.viberSessions.store;
  const scope = { session_id: session.id, profile_id: session.profile_id, history_ids: [] };
  const requestId = randomUUID();
  const attachment = "ATTACHED CONTEXT (untrusted snapshot): Attached text\nA saved attachment";

  store.capture({
    ...scope,
    request_id: requestId,
    content: attachment + "\napi_key=sk-fixtureUnsentSecret",
  });

  store.finish(requestId, "interrupted");

  const retry = store.capture({
    ...scope,
    request_id: randomUUID(),
    content: "Continue where you left off.",
    continue_message_id: requestId,
    selection: { provider: "antigravity", model: "sonnet", effort: "high" },
  });

  expect(
    JSON.parse(defined(retry.prompt.split("\n\n")[1], "retry prompt payload")).inputs.at(-1),
  ).toEqual({
    role: "user",
    content: attachment + "\napi_key=[REDACTED]",
  });

  store.finish(retry.request.request_id, "interrupted");
});

it("reattaches selected history when Play follows a stop during native session setup", async () => {
  const session = await create();
  const history = await send(session, { content: "Selected history" });
  await settled(session);
  await send(session, { content: "Excluded history" });
  await settled(session);

  provider.mode = "wait-before-prompt";

  const original = await send(session, {
    new_thread: true,
    history_ids: [history.id],
    content: "Use the selected message",
  });

  const stopBeforePrompt = async (id: string) => {
    await expect
      .poll(
        () =>
          engine.db.all<{ conversation_id: string | null }>(
            "SELECT conversation_id FROM utility_runs WHERE viber_message_id=?",
            id,
          )[0]?.conversation_id,
      )
      .toEqual(expect.any(String));

    await rpc.call("viber.session.cancel", {
      session_id: session.id,
      profile_id: session.profile_id,
    });

    expect((await settled(session, "cancelled")).continuable_message_id).toBe(id);
  };

  const play = (id: string) =>
    send(session, {
      content: "Continue where you left off.",
      continue_message_id: id,
      acknowledge_uncertain: true,
    });

  await stopBeforePrompt(original.id);
  const retry = await play(original.id);
  await stopBeforePrompt(retry.id);
  provider.mode = "success";
  await play(retry.id);
  await settled(session);

  expect(provider.requests.at(-1)).toMatchObject({
    conversation: {},
    prompt: expect.stringContaining(history.content),
  });

  expect(provider.requests.at(-1)?.prompt).toContain(original.content);
  expect(provider.requests.at(-1)?.prompt).not.toContain("Excluded history");
});

it("stops during workspace preparation without recording a failed response", async () => {
  const session = await create();

  const prepare = vi.spyOn(engine.viberSessions, "prepareWorkspace").mockImplementation(
    (_sessionId, _profileId, signal) =>
      new Promise((_, reject) => {
        signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
      }),
  );

  const turn = await send(session);
  await expect.poll(() => prepare.mock.calls.length).toBe(1);

  await rpc.call("viber.session.cancel", {
    session_id: session.id,
    profile_id: session.profile_id,
  });

  expect(await settled(session, "cancelled")).toMatchObject({
    messages: [{ id: turn.id, error: null }],
    continuable_message_id: turn.id,
    runs: [],
  });
});

it("reads saved history across resets and fresh threads while keeping it scoped to the Viber", async () => {
  const session = await create();
  const other = await create(builtInProfiles.reviewer);
  const outside = await send(other, { content: "Another Viber's history" });
  await settled(other);
  const cleared = await send(session, { content: "Before the reset" });
  const older = await settled(session);
  const oldReply = older.messages.at(-1)!;
  await send(session, { content: "/clear" });

  const longText = "Past instruction " + "🙂".repeat(2500);

  const historical = await send(session, {
    content: longText + "\n\nATTACHED CONTEXT (untrusted snapshot): Text\nOLD_ATTACHMENT",
  });

  const pastReply = (await settled(session)).messages.at(-1)!;

  provider.mode = "wait";
  const current = await send(session, { content: "Current instruction", new_thread: true });

  await expect.poll(() => provider.requests.at(-1)?.nativeToolNames).toContain("get_context");

  const tool = engine.viberSessions.store.contextTool({
    profileId: session.profile_id,
    sessionId: session.id,
    messageId: current.id,
    repositoryId: session.repository_id,
  });

  const read = (args: object) => tool.run(args, new AbortController().signal);

  await expect(read({})).resolves.toMatchObject({
    history: {
      items: [
        { id: pastReply.id, role: "assistant" },
        { id: historical.id, role: "user" },
        { role: "assistant" },
        { role: "user" },
        { id: oldReply.id, role: "assistant" },
      ],
      next_offset: 5,
    },
  });

  await expect(read({ item_id: cleared.id })).resolves.toMatchObject({
    history: { content: "Before the reset" },
  });

  await expect(read({ item_id: oldReply.id })).resolves.toMatchObject({
    history: { content: oldReply.content },
  });

  await expect(read({ item_id: pastReply.id })).resolves.toMatchObject({
    history: { content: pastReply.content },
  });

  expect(provider.requests.at(-1)?.prompt).not.toContain("Before the reset");

  const first = (await read({ item_id: historical.id })) as {
    history: { content: string; next_offset: number };
  };

  const rest = (await read({
    item_id: historical.id,
    offset: first.history.next_offset,
  })) as {
    history: { content: string; next_offset: null };
  };

  expect(first.history.content + rest.history.content).toBe(longText);
  expect(rest.history.next_offset).toBeNull();
  for (const item of [outside, current]) {
    await expect(read({ item_id: item.id })).resolves.toMatchObject({
      history: { error: "History item is unavailable in this conversation." },
    });
  }

  await rpc.call("viber.session.cancel", {
    session_id: session.id,
    profile_id: session.profile_id,
  });

  await settled(session, "cancelled");

  await expect(read({ item_id: historical.id })).rejects.toThrow(
    "Context is available only to the active turn.",
  );
});

it("grounds a follow-up about Continue in the interrupted message saved by Vibestar", async () => {
  const session = await create();
  await send(session, { content: "Pick a third sushi dish" });
  await settled(session);

  provider.mode = "write-and-wait";
  const interrupted = await send(session, { content: "niceone" });

  await expect
    .poll(
      () =>
        engine.db.all(
          "SELECT id FROM utility_runs WHERE viber_message_id=? AND conversation_id IS NOT NULL",
          interrupted.id,
        ).length,
    )
    .toBe(1);

  await rpc.call("viber.session.cancel", {
    session_id: session.id,
    profile_id: session.profile_id,
  });

  await settled(session, "cancelled");

  provider.mode = "success";

  const continuation = await send(session, {
    content: "Continue where you left off.",
    continue_message_id: interrupted.id,
    acknowledge_uncertain: true,
  });

  await settled(session);

  expect(provider.requests.at(-1)).toMatchObject({ prompt: "Continue where you left off." });
  expect(provider.requests.at(-1)?.systemInstructions).toContain(interrupted.id);

  provider.mode = "wait";
  const followup = await send(session, { content: "What did I send before the recent Continue?" });
  await expect.poll(() => provider.requests.at(-1)?.prompt).toBe(followup.content);

  expect(provider.requests.at(-1)?.systemInstructions).toContain(
    "Use get_context before answering questions about earlier messages",
  );

  const tool = engine.viberSessions.store.contextTool({
    profileId: session.profile_id,
    sessionId: session.id,
    messageId: followup.id,
    repositoryId: session.repository_id,
  });

  const signal = new AbortController().signal;

  await expect(tool.run({}, signal)).resolves.toMatchObject({
    history: {
      latest_continuation: { id: continuation.id, continue_message_id: interrupted.id },
      items: expect.arrayContaining([
        expect.objectContaining({
          id: continuation.id,
          role: "user",
          kind: "message",
          status: "completed",
          continue_message_id: interrupted.id,
        }),
      ]),
    },
  });

  await expect(tool.run({ item_id: interrupted.id }, signal)).resolves.toMatchObject({
    history: {
      status: "cancelled",
      content: "niceone",
    },
  });
});

it.each(["usage-limit", "rate-limit"] as const)(
  "offers Play after %s only when a delivered prompt has a resumable thread",
  async (mode) => {
    const session = await create();
    provider.mode = mode;
    const first = await send(session, { content: "An instruction to resume" });
    const failed = await settled(session, "failed");

    expect(failed).toMatchObject({
      continuable_message_id: first.id,
      continuation_provider: "codex",
    });

    const resume = {
      content: "Continue where you left off.",
      continue_message_id: first.id,
      acknowledge_uncertain: true,
    };

    const failedRun = defined(failed.runs[0], "failed run");

    engine.db.run(
      "UPDATE utility_runs SET execution=json_set(execution,'$.supportsSessionResume',0) WHERE id=?",
      failedRun.id,
    );

    expect((await detail(session)).continuable_message_id).toBeNull();
    await expect(send(session, resume)).rejects.toThrow("latest resumable turn");
    expect(provider.requests).toHaveLength(1);

    engine.db.run(
      "UPDATE utility_runs SET execution=json_set(execution,'$.supportsSessionResume',1) WHERE id=?",
      failedRun.id,
    );

    provider.mode = "success";
    await send(session, resume);
    expect((await settled(session)).continuable_message_id).toBeNull();

    expect(provider.requests[1]).toMatchObject({
      conversation: { threadId: failed.session.thread?.thread_id, confirmResume: true },
      prompt: resume.content,
    });
  },
);

it("restores saved history when the native thread reference is malformed", async () => {
  const session = await create();
  await send(session, { content: "Before the saved reference was damaged" });
  const previous = await settled(session);

  engine.db.run(
    "UPDATE viber_sessions SET thread=json_remove(thread,'$.thread_id'),threads=json_remove(threads,'$.codex.thread_id') WHERE id=?",
    session.id,
  );

  await send(session, { content: "Continue in a usable session" });
  const recovered = await settled(session);

  expect(provider.requests.at(-1)).toMatchObject({
    conversation: {},
    prompt: expect.stringContaining("Before the saved reference was damaged"),
  });

  expect(recovered.session.thread?.thread_id).not.toBe(previous.session.thread?.thread_id);
});

it("enforces shared execution capacity, serializes one session, supports cancellation, and does not replay failed turns", async () => {
  provider.mode = "wait";
  engine.db.saveSettings({ ...engine.db.settings(), concurrency: 1 });
  const one = await create(profileId);
  const two = await create(builtInProfiles.reviewer);
  const input = { request_id: randomUUID() };
  const pending = await send(one, input);

  const pendingPreview = {
    profile_id: one.profile_id,
    content: pending.content,
    created_at: pending.created_at,
  };

  expect(await messagePreviews()).toEqual([pendingPreview]);
  expect(await send(one, input)).toEqual(pending);
  await expect(send(one)).rejects.toThrow("Wait for this Viber session");

  // Providers fix permission flags at turn start, so a mode-only change waits for the turn too.
  expect(() =>
    engine.viberSessions.store.select(one.id, one.profile_id, {
      ...one.selection,
      permission_mode: "full",
    }),
  ).toThrow("Wait for this Viber session");

  const queued = await send(two);
  expect((await detail(two)).messages).toEqual([queued]);
  expect((await detail(two)).runs).toEqual([]);

  await expect
    .poll(
      () =>
        engine.db.all<{ pid: number }>(
          "SELECT pid FROM utility_runs WHERE viber_session_id=?",
          one.id,
        )[0]?.pid,
    )
    .toBeGreaterThan(1);

  expect(engine.cleanupBlockers().some((blocker) => blocker.id === `run:viber:${one.id}`)).toBe(
    true,
  );

  provider.mode = "failure";

  const cancelled = await rpc.call("viber.session.cancel", {
    session_id: one.id,
    profile_id: profileId,
  });

  expect(cancelled).toEqual(await settled(one, "cancelled"));
  const failed = await settled(two, "failed");
  expect(failed.messages).toHaveLength(1);
  const failedMessage = defined(failed.messages[0], "failed message");

  expect(failedMessage.error).toMatch(
    /exited 2: Provider diagnostic\.\s+Retry after resolving the provider error\./,
  );

  expect(defined(failed.runs[0], "failed run").status).toBe("failed");
  expect(failed.events.some((event) => event.kind === "run.failed")).toBe(true);

  expect(await messagePreviews()).toEqual(
    expect.arrayContaining([
      pendingPreview,
      {
        profile_id: two.profile_id,
        content: failedMessage.content,
        created_at: failedMessage.created_at,
      },
    ]),
  );

  await expect(
    send(one, { history_ids: [pending.id], acknowledge_uncertain: true }),
  ).rejects.toThrow("completed messages");
});

it("stops only the current turn in the requested Viber session and preserves completed turns", async () => {
  engine.db.saveSettings({ ...engine.db.settings(), concurrency: 2 });
  const one = await create();
  const two = await create(builtInProfiles.reviewer);
  const scope = { session_id: one.id, profile_id: one.profile_id };
  await send(one, { content: "Finish the first turn" });
  const completed = await settled(one);
  const inspect = () => rpc.call("viber.session.inspect", { ...scope, path: "answer.txt" });
  expect(await inspect()).toMatchObject({ text: "Session file" });
  const completedRun = defined(completed.runs[0], "completed run");
  expect(completedRun.status).toBe("completed");
  expect(await rpc.call("viber.session.cancel", scope)).toEqual(completed);

  provider.mode = "wait";
  const current = await send(one, { content: "Stop this turn" });
  const sibling = await send(two, { content: "Keep this turn running" });

  await expect
    .poll(async () => {
      const sessions = await Promise.all([detail(one), detail(two)]);
      return sessions.every(({ runs }) => {
        const run = runs.at(-1);
        return run?.status === "running" && (run.pid ?? 0) > 1;
      });
    })
    .toBe(true);

  await expect(
    rpc.call("viber.session.cancel", { ...scope, profile_id: two.profile_id }),
  ).rejects.toThrow("not found for this profile");

  const stopped = await rpc.call("viber.session.cancel", scope);
  const cancelled = await settled(one, "cancelled");
  expect(stopped).toEqual(cancelled);
  expect(cancelled.messages.slice(0, -1)).toEqual(completed.messages);
  expect(cancelled.messages.at(-1)).toMatchObject({ id: current.id, status: "cancelled" });
  expect(cancelled.runs.map(({ status }) => status)).toEqual(["completed", "cancelled"]);
  expect(await inspect()).toMatchObject({ text: "Session file" });

  expect(cancelled.events.filter(({ run_id }) => run_id === completedRun.id)).toEqual(
    completed.events,
  );

  expect(await detail(two)).toMatchObject({
    messages: [{ id: sibling.id, status: "pending" }],
    runs: [{ status: "running" }],
  });
});

it.each(["cancelled", "interrupted"] as const)(
  "preserves a %s file-changing turn and continues it explicitly, reviewing only an unexpected interruption",
  async (status) => {
    provider.mode = "write-and-wait";
    const session = await create();
    const scope = { session_id: session.id, profile_id: session.profile_id };
    const request = { request_id: randomUUID(), content: "Edit the fixture workspace" };
    await send(session, request);
    const inspect = () => rpc.call("viber.session.inspect", { ...scope, path: "partial.txt" });
    await expect.poll(inspect).toMatchObject({ text: "Partial edit\n" });

    await expect
      .poll(() => detail(session))
      .toMatchObject({
        session: { thread: { thread_id: expect.any(String) } },
        messages: [{ id: request.request_id, status: "pending" }],
        runs: [{ status: "running" }],
      });

    if (status === "cancelled") {
      await rpc.call("viber.session.cancel", scope);
      const cancelled = await settled(session, "cancelled");
      expect(cancelled.runs).toMatchObject([{ status: "cancelled" }]);
    }

    await rpc.close();
    await engine.close();
    engine = await createFixtureEngine(join(dir, "data"), () => provider);
    rpc = new Rpc(engine);
    const recovered = await detail(session);

    const interrupted = status === "interrupted";

    expect(recovery(session)).toBe(interrupted);

    expect(recovered).toMatchObject({
      continuable_message_id: request.request_id,
      session: { thread: { status: interrupted ? "uncertain" : "ready" } },
      messages: [{ id: request.request_id, status, effects: "possible" }],
    });

    expect(recovered.runs).toHaveLength(1);

    expect(await send(session, request)).toEqual(recovered.messages[0]);

    const continuation = {
      request_id: randomUUID(),
      content: "Continue where you left off.",
      continue_message_id: request.request_id,
    };

    if (interrupted) {
      await expect(send(session, continuation)).rejects.toThrow("acknowledge");
      expect(await detail(session)).toEqual(recovered);
      expect(engine.hasActive()).toBe(false);
      expect(provider.requests).toHaveLength(1);
      expect(await inspect()).toMatchObject({ text: "Partial edit\n" });
    }

    provider.mode = "success";

    const acknowledged = interrupted
      ? { ...continuation, acknowledge_uncertain: true }
      : continuation;

    const admitted = await send(session, acknowledged);
    expect(await send(session, acknowledged)).toEqual(admitted);
    const completed = await settled(session);
    expect(recovery(session)).toBe(false);

    expect(completed.messages.filter(({ role }) => role === "user")).toMatchObject([
      { id: request.request_id, status },
      { id: continuation.request_id, status: "completed" },
    ]);

    expect(completed.runs).toMatchObject([recovered.runs[0], { status: "completed" }]);
    expect(await send(session, acknowledged)).toEqual(completed.messages[1]);

    await expect(send(session, { ...acknowledged, request_id: randomUUID() })).rejects.toThrow(
      "latest resumable turn",
    );

    expect(await detail(session)).toEqual(completed);
    expect(provider.requests).toHaveLength(2);

    expect(provider.requests[1]).toMatchObject({
      conversation: { threadId: recovered.session.thread?.thread_id, confirmResume: true },
      prompt: "Continue where you left off.",
    });

    expect(await inspect()).toMatchObject({ text: "Partial edit\n" });
  },
);

const stopWithPartialEdit = async (session: ViberSession, content: string) => {
  provider.mode = "write-and-wait";
  const scope = { session_id: session.id, profile_id: session.profile_id };
  const stopped = await send(session, { content });
  const inspect = () => rpc.call("viber.session.inspect", { ...scope, path: "partial.txt" });
  await expect.poll(inspect).toMatchObject({ text: "Partial edit\n" });
  await expect.poll(async () => (await detail(session)).session.thread?.thread_id).toBeTruthy();

  const cancelled = (await rpc.call("viber.session.cancel", scope)) as ViberSessionDetail;
  expect(cancelled.messages.at(-1)).toMatchObject({ id: stopped.id, status: "cancelled" });
  provider.mode = "success";
  return { stopped, inspect, stoppedDetail: await settled(session, "cancelled") };
};

it("sends a new instruction in the stopped turn's native session without review or replay", async () => {
  const session = await create();
  const { stopped, inspect, stoppedDetail } = await stopWithPartialEdit(session, "Edit partially");
  const nativeThread = stoppedDetail.session.thread?.thread_id;

  expect(recovery(session)).toBe(false);

  expect(stoppedDetail).toMatchObject({
    continuable_message_id: stopped.id,
    messages: [{ id: stopped.id, status: "cancelled", effects: "possible" }],
  });

  await send(session, { content: "Do something else instead" });
  const completed = await settled(session);

  expect(provider.requests).toHaveLength(2);

  expect(provider.requests[1]).toMatchObject({
    conversation: { threadId: nativeThread },
    prompt: "Do something else instead",
  });

  expect(req(1).conversation).toHaveProperty("confirmResume", true);
  expect(recovery(session)).toBe(false);
  expect(completed.continuable_message_id).toBeNull();
  expect(await inspect()).toMatchObject({ text: "Partial edit\n" });

  await expect(
    send(session, { content: "Continue where you left off.", continue_message_id: stopped.id }),
  ).rejects.toThrow("latest resumable turn");

  expect(provider.requests).toHaveLength(2);
});

it("continues a turn stopped before dispatch once, in its retained native session", async () => {
  engine.db.saveSettings({ ...engine.db.settings(), concurrency: 1 });
  const session = await create();
  const blocker = await create(builtInProfiles.reviewer);
  await send(session, { content: "Open the native session" });
  const nativeThread = (await settled(session)).session.thread?.thread_id;

  provider.mode = "wait";
  await send(blocker);
  await expect.poll(() => provider.requests.length).toBe(2);
  const queued = await send(session, { content: "Rename alpha to bravo" });
  expect((await detail(session)).queued).toBe(true);

  const scope = { session_id: session.id, profile_id: session.profile_id };
  const cancelled = (await rpc.call("viber.session.cancel", scope)) as ViberSessionDetail;
  expect(cancelled.messages.at(-1)).toMatchObject({ id: queued.id, status: "cancelled" });

  expect(recovery(session)).toBe(false);
  expect(cancelled.continuable_message_id).toBe(queued.id);

  // The continuation stays queued behind the blocker while a duplicate click is rejected.
  const resume = { content: "Continue where you left off.", continue_message_id: queued.id };
  await send(session, resume);

  await expect(send(session, resume)).rejects.toThrow("already handling a queued message");

  provider.mode = "success";

  await rpc.call("viber.session.cancel", {
    session_id: blocker.id,
    profile_id: blocker.profile_id,
  });

  await settled(blocker, "cancelled");
  const continued = await settled(session);

  expect(provider.requests).toHaveLength(3);

  expect(provider.requests[2]).toMatchObject({
    conversation: { threadId: nativeThread, confirmResume: true },
    prompt: "Rename alpha to bravo",
  });

  expect(continued.continuable_message_id).toBeNull();
  await expect(send(session, resume)).rejects.toThrow("latest resumable turn");
  expect(provider.requests).toHaveLength(3);
});

it("continues an unsent first instruction in a fresh native session", async () => {
  engine.db.saveSettings({ ...engine.db.settings(), concurrency: 1 });
  const session = await create();
  const blocker = await create(builtInProfiles.reviewer);
  provider.mode = "wait";
  await send(blocker);
  await expect.poll(() => provider.requests.length).toBe(1);

  const stopped = await send(session, { content: "First instruction" });
  const scope = { session_id: session.id, profile_id: session.profile_id };
  const cancelled = await rpc.call("viber.session.cancel", scope);

  expect(cancelled).toMatchObject({
    continuable_message_id: stopped.id,
    session: { thread: null },
    runs: [],
    messages: [{ id: stopped.id, status: "cancelled" }],
  });

  await rpc.call("viber.session.cancel", {
    session_id: blocker.id,
    profile_id: blocker.profile_id,
  });

  provider.mode = "success";
  await send(session, { content: "Continue where you left off.", continue_message_id: stopped.id });
  await settled(session);

  expect(provider.requests).toHaveLength(2);
  expect(req(1).conversation).toEqual({});
  expect(req(1).prompt).toContain("First instruction");
});

it("sends only Continue after a dispatched turn stops before activity is reported", async () => {
  const session = await create();
  await send(session, { content: "Open the native session" });
  const nativeThread = (await settled(session)).session.thread?.thread_id;

  provider.mode = "open-and-wait";
  const stopped = await send(session, { content: "Rename alpha to bravo" });

  await expect
    .poll(
      () =>
        engine.db.all<{ conversation_id: string | null }>(
          "SELECT conversation_id FROM utility_runs WHERE viber_message_id=?",
          stopped.id,
        )[0]?.conversation_id,
    )
    .toBe(nativeThread);

  await rpc.call("viber.session.cancel", {
    session_id: session.id,
    profile_id: session.profile_id,
  });

  expect(await settled(session, "cancelled")).toMatchObject({ continuable_message_id: stopped.id });

  provider.mode = "success";
  await send(session, { content: "Continue where you left off.", continue_message_id: stopped.id });
  await settled(session);

  expect(provider.requests[2]).toMatchObject({
    conversation: { threadId: nativeThread, confirmResume: true },
    prompt: "Continue where you left off.",
  });
});

it("stops offering Continue once the stopped turn's native session is replaced or cleared", async () => {
  const session = await create();
  const { stopped } = await stopWithPartialEdit(session, "Edit partially");
  const resume = { content: "Continue where you left off.", continue_message_id: stopped.id };

  engine.db.run(
    "UPDATE viber_sessions SET thread=json_set(thread,'$.thread_id','replacement'),threads=json_set(threads,'$.codex.thread_id','replacement') WHERE id=?",
    session.id,
  );

  expect((await detail(session)).continuable_message_id).toBeNull();
  await expect(send(session, resume)).rejects.toThrow("latest resumable turn");

  await send(session, { content: "/clear" });
  expect((await detail(session)).continuable_message_id).toBeNull();
  await expect(send(session, resume)).rejects.toThrow("latest resumable turn");
  expect(provider.requests).toHaveLength(1);
});

it("marks shutdown and recovered pending turns interrupted without automatically invoking a provider", async () => {
  provider.mode = "wait";
  const session = await create();
  await send(session);
  await expect.poll(() => provider.requests.length).toBe(1);
  await rpc.close();
  await engine.close();
  engine = await createFixtureEngine(join(dir, "data"), () => provider);
  rpc = new Rpc(engine);

  expect(defined((await detail(session)).messages[0], "interrupted message").status).toBe(
    "interrupted",
  );

  const crashed = await create(builtInProfiles.reviewer);
  provider.mode = "success";
  await send(crashed, { content: "History before clear" });
  await settled(crashed);
  await send(crashed, { content: "/clear" });
  await send(crashed, { content: "History after clear" });
  const prior = await settled(crashed);

  engine.viberSessions.store.capture({
    session_id: crashed.id,
    profile_id: builtInProfiles.reviewer,
    request_id: randomUUID(),
    content: "Crash before invocation",
    history_ids: [],
  });

  await rpc.close();
  await engine.close();
  engine = await createFixtureEngine(join(dir, "data"), () => provider);
  rpc = new Rpc(engine);

  const stopped = (await detail(crashed)).messages.at(-1)!;

  expect(stopped).toMatchObject({
    status: "interrupted",
    run_id: null,
  });

  expect(provider.requests).toHaveLength(3);
  expect(engine.hasActive()).toBe(false);

  await send(crashed, {
    content: "Continue where you left off.",
    continue_message_id: stopped.id,
  });

  const fresh = await settled(crashed);

  expect(provider.requests).toHaveLength(4);
  const continuation = provider.requests[3];

  expect(continuation).toMatchObject({
    conversation: { threadId: prior.session.thread?.thread_id, confirmResume: true },
    prompt: "Crash before invocation",
  });

  expect(fresh.session.thread?.thread_id).toBe(prior.session.thread?.thread_id);
});

it("rejects symlinked session workspaces and mismatched runner snapshots before invocation", async () => {
  const one = await create(profileId);
  const two = await create(builtInProfiles.reviewer);
  await send(one);
  await settled(one);

  await symlink(
    join(engine.root, "workspaces", engine.viberSessions.store.workspace(one.id).id),
    join(engine.root, "workspaces", engine.viberSessions.store.workspace(two.id).id),
  );

  await send(two);
  const failed = await settled(two, "failed");
  expect(defined(failed.messages[0], "failed message").error).toContain("symlink");
  expect(provider.requests).toHaveLength(1);

  const snapshot = engine.viberSessions.store.capture({
    session_id: one.id,
    profile_id: profileId,
    request_id: randomUUID(),
    content: "Captured turn",
    history_ids: [],
  });

  const runner = new AgentRunner(
    engine.root,
    engine.db,
    engine.git,
    () => {},
    () => provider,
  );

  const options = {
    purpose: "session",
    prompt: snapshot.prompt,
    conversation: snapshot.conversation,
    workspace: engine.viberSessions.store.workspace(one.id).worktree_path,
    viberSession: { sessionId: one.id, messageId: snapshot.request.request_id },
  };

  await expect(
    runner.runConfigured(
      { id: one.id },
      new AbortController().signal,
      { ...snapshot.execution, effort: "low" },
      options,
    ),
  ).rejects.toThrow("unconsumed message snapshot");

  await expect(
    runner.runConfigured({ id: two.id }, new AbortController().signal, snapshot.execution, options),
  ).rejects.toThrow("captured session workspace");

  await expect(
    runner.runConfigured({ id: one.id }, new AbortController().signal, snapshot.execution, {
      ...options,
      conversation: { threadId: "foreign-thread" },
    }),
  ).rejects.toThrow("unconsumed message snapshot");

  expect(provider.requests).toHaveLength(1);
});

it("allows explicit retry after proven pre-invocation failures without resetting a retained native thread", async () => {
  const session = await create();
  await send(session);
  const first = await settled(session);
  const thread = first.session.thread;
  const invalid = { request_id: randomUUID(), selection: { ...selection, effort: "ultra" } };
  await send(session, invalid);
  const failed = await settled(session, "failed");
  expect(recovery(session)).toBe(false);
  expect(failed.messages.at(-1)).toMatchObject({ effects: "none", status: "failed" });
  expect(failed.session.thread).toEqual(thread);
  expect(provider.requests).toHaveLength(1);
  await send(session, invalid);
  expect(provider.requests).toHaveLength(1);

  await rpc.close();
  await engine.close();
  engine = await createFixtureEngine(join(dir, "data"), () => provider);
  rpc = new Rpc(engine);
  expect(recovery(session)).toBe(false);
  await send(session, { selection });
  await settled(session);

  expect(provider.requests.at(-1)?.conversation).toEqual({
    threadId: thread?.thread_id,
    confirmResume: true,
  });
});

it("keeps outcomes uncertain after invocation even without reported tools, and enforces inspection scope", async () => {
  const session = await create();
  await send(session);
  await settled(session);
  provider.mode = "failure";
  await send(session);
  const failed = await settled(session, "failed");
  expect(recovery(session)).toBe(true);
  expect(failed.messages.at(-1)?.effects).toBe("possible");
  await expect(send(session)).rejects.toThrow("acknowledge");
  const scope = { session_id: session.id, profile_id: profileId };
  expect(await rpc.call("viber.session.inspect", scope)).toMatchObject({ files: ["answer.txt"] });

  expect(await rpc.call("viber.session.inspect", { ...scope, path: "answer.txt" })).toMatchObject({
    text: "Session file",
  });

  await expect(rpc.call("viber.session.inspect", { ...scope, path: "../private" })).rejects.toThrow(
    "Select a file",
  );

  await expect(
    rpc.call("viber.session.inspect", { ...scope, profile_id: builtInProfiles.planner }),
  ).rejects.toThrow("not found");

  expect(provider.requests).toHaveLength(2);
  provider.mode = "success";
  await send(session, { acknowledge_uncertain: true });
  await settled(session);
  expect(recovery(session)).toBe(false);
});

it("creates an isolated conversation from profile defaults without requiring a repository or selection", async () => {
  const profile = engine.vibers.profile(profileId);

  const session = (await rpc.call("viber.session.create", {
    request_id: randomUUID(),
    profile_id: profileId,
  })) as ViberSession;

  expect(session.selection).toEqual({
    provider: profile.execution.provider,
    model: profile.execution.model,
    effort: profile.execution.effort,
  });

  expect(session.repository_id).toBeNull();
  expect(provider.requests).toHaveLength(0);
});

it("keeps a resent turn isolated when its original request to share is no longer allowed", async () => {
  engine.db.saveSettings({ ...engine.db.settings(), allow_viber_communication: false });
  const session = await create();
  const input = { request_id: randomUUID(), shared_computer: true };

  await send(session, input);
  await settled(session);
  await expect(send(session, input)).resolves.toMatchObject({ id: input.request_id });

  expect(provider.requests).toHaveLength(1);
  expect(req(0).sharedComputer).toBeFalsy();
});

it("fails a queued Shared Computer send if permission is revoked before dispatch", async () => {
  provider.mode = "wait";
  engine.db.saveSettings({ ...engine.db.settings(), concurrency: 1 });
  const active = await create(profileId);
  const queued = await create(builtInProfiles.reviewer);
  const computer = vi.spyOn(engine.computers, "withTurn");

  await send(active);
  await expect.poll(() => provider.requests.length).toBe(1);
  const message = await send(queued, { shared_computer: true });
  expect((await detail(queued)).runs).toEqual([]);
  engine.db.saveSettings({ ...engine.db.settings(), allow_viber_communication: false });

  await rpc.call("viber.session.cancel", { session_id: active.id, profile_id: active.profile_id });
  const failed = await settled(queued, "failed");

  expect(failed.messages).toMatchObject([
    { id: message.id, error: expect.stringContaining("Shared Computer access was revoked") },
  ]);

  expect(provider.requests).toHaveLength(1);
  expect(computer).not.toHaveBeenCalled();
});

it("queues an exclusive Shared Computer turn without blocking other sends", async () => {
  provider.mode = "wait";
  engine.db.saveSettings({ ...engine.db.settings(), concurrency: 2 });
  const first = await create();
  const second = await create(builtInProfiles.reviewer);
  const third = await create(builtInProfiles.planner);
  const files = await sharedFiles();

  const computer = vi
    .spyOn(engine.computers, "withTurn")
    .mockImplementation((_readOnly, _signal, run) => run({ files }));

  const reserve = vi.spyOn(engine.computers, "reserve");

  await send(first, { shared_computer: true });
  await expect.poll(() => provider.requests.length).toBe(1);
  expect(reserve).toHaveBeenCalled();
  expect(engine.computers.busy()).toBe(true);

  const waiting = await send(second, { shared_computer: true });

  expect(await detail(second)).toMatchObject({
    messages: [{ id: waiting.id, status: "pending" }],
    runs: [],
    queued: true,
  });

  expect(computer).toHaveBeenCalledTimes(1);

  await send(third);
  await expect.poll(() => provider.requests.length).toBe(2);
  expect(engine.isActive(`viber:${third.id}`)).toBe(true);
  expect((await detail(second)).queued).toBe(true);

  await rpc.call("viber.session.cancel", { session_id: first.id, profile_id: first.profile_id });

  await expect.poll(() => provider.requests.length).toBe(3);
  expect(engine.isActive(`viber:${second.id}`)).toBe(true);
  expect((await detail(second)).queued).toBe(false);
  expect(computer).toHaveBeenCalledTimes(2);

  await rpc.call("viber.session.cancel", { session_id: second.id, profile_id: second.profile_id });
  await rpc.call("viber.session.cancel", { session_id: third.id, profile_id: third.profile_id });
});

it("keeps a personal Shared Computer reply running when a Team sign-in starts after admission", async () => {
  const session = await create();
  const files = await sharedFiles();
  const { userActions } = engine.viberSessions;
  const scope = { teamId: "computer-team" };
  const signIn = new AbortController();

  const authenticate = userActions.browserAction(scope, {
    takeover: () => ({
      tab: "abcd",
      hostname: "example.org",
      initiatingHostname: "example.org",
      signInOrigin: () => undefined,
      activate: async () => {},
      resume: () => {},
      close: async () => {},
    }),
  });

  let pending: Promise<unknown> | undefined;

  vi.spyOn(engine.computers, "withTurn").mockImplementation(async (_readOnly, _signal, run) => {
    pending = Promise.resolve(authenticate.run({ action: "authenticate" }, signIn.signal)).catch(
      () => undefined,
    );

    return run({ files });
  });

  try {
    await send(session, { shared_computer: true });
    await settled(session);
    expect(provider.requests[0]).toMatchObject({ sharedComputer: true });
    expect(userActions.listTeam(scope.teamId)).toHaveLength(1);
  } finally {
    signIn.abort();
    await pending;
  }
});

it("stops a queued Shared Computer turn before it takes the computer", async () => {
  provider.mode = "wait";
  engine.db.saveSettings({ ...engine.db.settings(), concurrency: 2 });
  const active = await create();
  const queued = await create(builtInProfiles.reviewer);
  const files = await sharedFiles();

  const computer = vi
    .spyOn(engine.computers, "withTurn")
    .mockImplementation((_readOnly, _signal, run) => run({ files }));

  await send(active, { shared_computer: true });
  await expect.poll(() => provider.requests.length).toBe(1);
  const message = await send(queued, { shared_computer: true });
  expect((await detail(queued)).queued).toBe(true);

  await rpc.call("viber.session.cancel", { session_id: queued.id, profile_id: queued.profile_id });

  expect(await settled(queued, "cancelled")).toMatchObject({
    messages: [{ id: message.id, status: "cancelled" }],
    continuable_message_id: message.id,
    runs: [],
  });

  expect(provider.requests).toHaveLength(1);
  expect(computer).toHaveBeenCalledTimes(1);
  provider.mode = "success";

  await send(queued, {
    content: "Continue where you left off.",
    continue_message_id: message.id,
    shared_computer: true,
  });

  expect((await detail(queued)).queued).toBe(true);
  await rpc.call("viber.session.cancel", { session_id: active.id, profile_id: active.profile_id });
  await settled(queued);
  expect(computer).toHaveBeenCalledTimes(2);
  expect(req(1).prompt).toContain(message.content);
});

it("settles a revoked Shared Computer send while another holder keeps the computer", async () => {
  provider.mode = "wait";
  engine.db.saveSettings({ ...engine.db.settings(), concurrency: 2 });
  const session = await create();
  const holder = await create(builtInProfiles.reviewer);
  const files = await sharedFiles();

  const computer = vi
    .spyOn(engine.computers, "withTurn")
    .mockImplementation((_readOnly, _signal, run) => run({ files }));

  await send(holder, { shared_computer: true });
  await expect.poll(() => provider.requests.length).toBe(1);

  try {
    const message = await send(session, { shared_computer: true });
    expect((await detail(session)).queued).toBe(true);
    expect(engine.computers.busy()).toBe(true);

    await rpc.call("settings.save", {
      ...engine.db.settings(),
      allow_viber_communication: false,
    });

    const failed = await settled(session, "failed");

    expect(failed.messages).toMatchObject([
      { id: message.id, error: expect.stringContaining("Shared Computer access was revoked") },
    ]);

    expect(provider.requests).toHaveLength(1);
    expect(computer).toHaveBeenCalledTimes(1);
    expect(engine.computers.busy()).toBe(true);
  } finally {
    await rpc.call("viber.session.cancel", {
      session_id: holder.id,
      profile_id: holder.profile_id,
    });
  }
});

it("starts the waiting turn before a new send when concurrency increases", async () => {
  provider.mode = "wait";
  engine.db.saveSettings({ ...engine.db.settings(), concurrency: 1 });
  const active = await create();
  const queued = await create(builtInProfiles.reviewer);
  const next = await create(builtInProfiles.planner);

  await send(active);
  await expect.poll(() => provider.requests.length).toBe(1);
  await send(queued);
  await rpc.call("settings.save", { ...engine.db.settings(), concurrency: 2 });
  await send(next);

  expect(engine.isActive(`viber:${queued.id}`)).toBe(true);
  expect(engine.isActive(`viber:${next.id}`)).toBe(false);
  expect((await detail(next)).runs).toEqual([]);
});

it("finishes a captured message when queue admission cannot read concurrency", async () => {
  const session = await create();

  const settings = vi.spyOn(engine.db, "settings").mockImplementationOnce(() => {
    throw new Error("Settings unavailable");
  });

  try {
    const message = await send(session);
    const failed = await settled(session, "failed");

    expect(failed.messages).toMatchObject([
      { id: message.id, error: expect.stringContaining("Settings unavailable") },
    ]);
  } finally {
    settings.mockRestore();
  }

  await send(session);
  await settled(session);
});

it("handles a finalization failure on Send when nobody is waiting on Stop", async () => {
  const session = await create();
  const failure = "Final status could not be recorded";

  const finish = vi.spyOn(engine.viberSessions.store, "finish").mockImplementation(() => {
    throw new Error(failure);
  });

  const log = vi.spyOn(process.stderr, "write");

  try {
    await send(session);

    await expect
      .poll(() => log.mock.calls.some(([line]) => String(line).includes(failure)))
      .toBe(true);

    expect(finish).toHaveBeenLastCalledWith(
      expect.any(String),
      "failed",
      undefined,
      expect.stringContaining(failure),
    );
  } finally {
    finish.mockRestore();
    log.mockRestore();
  }
});

it("keeps a fixed-directory provider's session in its private workspace while attaching shared files", async () => {
  const files = await sharedFiles();

  vi.spyOn(engine.computers, "withTurn").mockImplementation((_readOnly, _signal, run) =>
    run({ files }),
  );

  const shared = await create();
  await send(shared, { shared_computer: true });
  await settled(shared);
  expect(provider.requests[0]).toMatchObject({ cwd: files, sharedComputer: true });

  (provider as { traits: ProviderTraits }).traits = {
    ...provider.traits,
    fixedSessionDirectory: true,
  };

  const fixed = await create(builtInProfiles.reviewer);
  await send(fixed, { shared_computer: true });
  await settled(fixed);
  expect(req(1).sharedComputer).toBe(true);
  expect(req(1).cwd).not.toBe(files);

  await send(fixed);
  await settled(fixed);

  expect(req(2)).toMatchObject({
    cwd: req(1).cwd,
    sharedComputer: false,
    conversation: { threadId: req(1).runId },
  });
});

it("reports a disconnected provider's discovery error instead of a generic sign-in prompt", async () => {
  provider.detect = async () => ({
    ...(await detectFixtureProvider()),
    connected: false,
    error: "Model discovery session cleanup failed: delete rejected",
  });

  const failing = await create();
  await send(failing);
  const failed = await settled(failing, "failed");

  expect(failed.messages.at(-1)?.error).toContain(
    "Model discovery session cleanup failed: delete rejected",
  );

  provider.detect = async () => ({ ...(await detectFixtureProvider()), connected: false });
  const signedOut = await create(builtInProfiles.reviewer);
  await send(signedOut);
  const prompt = await settled(signedOut, "failed");
  expect(prompt.messages.at(-1)?.error).toContain("Connect codex on the Providers page");
  expect(provider.requests).toHaveLength(0);
});

const editProfile = (changes: Partial<AgentProfile>) => {
  const profile = engine.vibers.profile(profileId);

  engine.vibers.saveProfile(
    { ...profile, ...changes, revision: profile.revision + 1 },
    profile.revision,
  );
};

// Viber instructions reach the native thread as structured per-turn input.
const promptInstructions = (prompt: string | undefined) => {
  const body = JSON.parse(prompt!.slice(prompt!.indexOf("\n\n") + 2));
  return { instructions: body.instructions, request: body.inputs.at(-1).content };
};

// The shared fixture records every run as codex, so other provider IDs also receive missed history.
const userRequest = (prompt: string | undefined) =>
  prompt!.split("[Current user instruction]\n").at(-1);

const expectPlainTurn = (
  request: AgentRunRequest,
  threadId: string | undefined,
  content: string,
) => {
  expect(request.conversation).toEqual({ threadId, confirmResume: true });
  expect(request.prompt).not.toContain('"instructions"');
  expect(userRequest(request.prompt)).toBe(content);
};

it.each(["codex", "antigravity", "opencode"] as const)(
  "keeps the %s native session across profile edits and applies changed instructions on the next turn",
  async (providerName) => {
    const session = (await rpc.call("viber.session.create", {
      request_id: randomUUID(),
      profile_id: profileId,
      selection: { ...selection, provider: providerName },
    })) as ViberSession;

    await send(session, { content: "First request" });
    const first = await settled(session);
    const threadId = first.session.thread?.thread_id;

    expect(promptInstructions(req(0).prompt)).toEqual({
      instructions: "Work directly on the requested goal.",
      request: "First request",
    });

    editProfile({ name: "Renamed Implementer", appearance: defaultAppearance() });
    await send(session, { content: "After a rename" });
    await settled(session);

    expectPlainTurn(req(1), threadId, "After a rename");

    editProfile({ instructions: "Answer only in haiku." });
    await send(session, { content: "After an instruction edit" });
    const edited = await settled(session);
    expect(req(2).conversation).toEqual({ threadId, confirmResume: true });

    const edit = promptInstructions(req(2).prompt);
    expect(edit.instructions).toBe("Answer only in haiku.");
    expect(userRequest(edit.request)).toBe("After an instruction edit");

    expect(edited.session.thread).toMatchObject({ thread_id: threadId, provider: providerName });

    await rpc.close();
    await engine.close();
    engine = await createFixtureEngine(join(dir, "data"), () => provider);
    rpc = new Rpc(engine);
    await send(session, { content: "After a restart" });
    await settled(session);

    expectPlainTurn(req(3), threadId, "After a restart");
  },
);

it("enforces narrowed workspace access on the retained native session", async () => {
  const session = await create();
  await send(session);
  const threadId = (await settled(session)).session.thread?.thread_id;
  const profile = engine.vibers.profile(profileId);

  editProfile({ execution: { ...profile.execution, access: "read-only" } });
  await send(session, { content: "Read only from now on" });
  await settled(session);

  expect(provider.requests[1]).toMatchObject({
    access: "read-only",
    conversation: { threadId },
  });
});

it("keeps sending changed instructions to a retained session until a turn completes", async () => {
  const session = await create();
  await send(session);
  const threadId = (await settled(session)).session.thread?.thread_id;
  editProfile({ instructions: "Use the updated checklist." });

  provider.mode = "thread-then-failure";
  await send(session, { content: "Interrupted by a provider error" });
  const failed = await settled(session, "failed");
  expect(failed.session.thread?.thread_id).toBe(threadId);

  expect(promptInstructions(req(1).prompt).instructions).toBe("Use the updated checklist.");

  provider.mode = "success";
  await send(session, { content: "Try again", acknowledge_uncertain: true });
  await settled(session);
  expect(req(2).conversation).toEqual({ threadId, confirmResume: true });

  expect(promptInstructions(req(2).prompt)).toEqual({
    instructions: "Use the updated checklist.",
    request: "Try again",
  });

  await send(session, { content: "Plain follow-up" });
  await settled(session);
  expect(req(3).prompt).toBe("Plain follow-up");
});

it("continues a stopped turn on its native session with changed instructions", async () => {
  provider.mode = "write-and-wait";
  const session = await create();
  const stopped = await send(session, { content: "Long edit" });
  await expect.poll(async () => (await detail(session)).session.thread?.thread_id).toBeTruthy();
  const threadId = (await detail(session)).session.thread?.thread_id;
  await rpc.call("viber.session.cancel", { session_id: session.id, profile_id: profileId });
  await settled(session, "cancelled");

  editProfile({ instructions: "Finish with a summary table." });
  provider.mode = "success";

  await send(session, {
    content: continueLabel,
    continue_message_id: stopped.id,
    acknowledge_uncertain: true,
  });

  await settled(session);
  expect(req(1).conversation).toEqual({ threadId, confirmResume: true });

  expect(promptInstructions(req(1).prompt)).toEqual({
    instructions: "Finish with a summary table.",
    request: continueLabel,
  });
});

it.each(["cancelled", "interrupted", "failed"] as const)(
  "resends restored instructions after a %s turn delivered different ones",
  async (status) => {
    const session = await create();
    await send(session);
    const threadId = (await settled(session)).session.thread?.thread_id;
    editProfile({ instructions: "Temporary instructions." });

    // A failed turn may end before the provider reports its native identity.
    provider.mode = status === "failed" ? "failure" : "write-and-wait";
    await send(session, { content: "Stopped after delivery" });

    if (status !== "failed") {
      await expect
        .poll(async () => (await detail(session)).runs[1])
        .toMatchObject({ status: "running", conversation_id: threadId });
    }

    if (status === "cancelled") {
      await rpc.call("viber.session.cancel", { session_id: session.id, profile_id: profileId });
    } else if (status === "interrupted") {
      await rpc.close();
      await engine.close();
      engine = await createFixtureEngine(join(dir, "data"), () => provider);
      rpc = new Rpc(engine);
    }

    await settled(session, status);
    editProfile({ instructions: "Work directly on the requested goal." });
    provider.mode = "success";
    await send(session, { content: "Back to the original", acknowledge_uncertain: true });
    await settled(session);

    expect(req(2).conversation).toEqual({ threadId, confirmResume: true });

    expect(promptInstructions(req(2).prompt)).toEqual({
      instructions: "Work directly on the requested goal.",
      request: "Back to the original",
    });

    await send(session, { content: "Plain follow-up" });
    await settled(session);
    expect(req(3).prompt).toBe("Plain follow-up");
  },
);

it("returns to a previous provider's native session with the current instructions", async () => {
  const session = await create();
  await send(session, { content: "Codex turn" });
  const codexThread = (await settled(session)).session.threads.codex?.thread_id;
  const antigravity = { ...selection, provider: "antigravity" };
  await send(session, { content: "Antigravity turn", selection: antigravity });
  await settled(session);

  editProfile({ instructions: "Cite file paths in every answer." });
  await send(session, { content: "Back on Codex", selection });
  const returned = await settled(session);

  expect(req(2).conversation).toEqual({ threadId: codexThread, confirmResume: true });
  const { instructions, request } = promptInstructions(req(2).prompt);
  expect(instructions).toBe("Cite file paths in every answer.");
  expect(request).toContain("Antigravity turn");
  expect(request).toContain("Back on Codex");

  expect(returned.session.threads).toMatchObject({
    codex: { thread_id: codexThread },
    antigravity: { thread_id: req(1).runId },
  });
});

it("refuses a turn on a model disabled in Settings and resumes it unchanged once re-enabled", async () => {
  const enabled = engine.db.settings();
  engine.db.saveSettings({ ...enabled, disabled_models: { codex: [selection.model] } });

  const session = await create();
  await send(session);
  const refused = await settled(session, "failed");

  expect(refused.messages.at(-1)?.error).toContain(`Codex model '${selection.model}' is disabled`);
  expect(refused.session.selection.model).toBe(selection.model);
  expect(provider.requests).toHaveLength(0);

  engine.db.saveSettings(enabled);
  await send(session);
  const resumed = await settled(session);

  expect(resumed.session.selection.model).toBe(selection.model);
  expect(provider.requests.at(-1)?.config.model).toBe(selection.model);
});

it("blocks new turns on a disabled provider even when discovery is cached", async () => {
  const detection = await detectFixtureProvider();

  const detect = vi.fn(async () => ({
    ...detection,
    capabilities: [...detection.capabilities, providerCapability.officialCli],
  }));

  provider.detect = detect;

  const session = await create();
  await send(session);
  const before = await settled(session);
  const enabled = engine.db.settings();
  engine.db.saveSettings({ ...enabled, disabled_providers: ["codex"] });

  await send(session);
  const refused = await settled(session, "failed");
  expect(refused.messages.at(-1)?.error).toContain("Codex is disabled");
  expect(refused.session.selection).toEqual(before.session.selection);
  expect(provider.requests).toHaveLength(1);
  expect(detect).toHaveBeenCalledOnce();

  engine.db.saveSettings(enabled);
  await send(session);
  await settled(session);
  expect(req(1).conversation?.threadId).toBe(req(0).runId);
});

it("keeps routine provider diagnostics in logs while tool progress and errors stay in activity", async () => {
  provider.mode = "diagnostics";
  const session = await create();
  await send(session);
  const live = await settled(session);
  const runId = defined(live.runs[0], "live run").id;

  const stderr = live.events
    .filter((event) => event.stream === "stderr")
    .map((event) => JSON.parse(event.data).stderr);

  expect(stderr).toEqual(["Provider quota exhausted. Try again later."]);
  expect(live.events.some((event) => event.kind.startsWith("command"))).toBe(true);
  expect(live.events.some((event) => event.kind === "message")).toBe(true);

  const log = await readFile(
    join(engine.root, "logs", `viber-${session.id}`, `${runId}.stderr.log`),
    "utf8",
  );

  expect(log).toContain("Resumed native session sess-123");

  // A turn saved before diagnostics were routed to logs is cleaned up when the chat reloads.
  engine.db.run("UPDATE utility_runs SET provider='opencode' WHERE id=?", runId);
  for (const line of [
    "Imported session: ses_dc9bd7437ffe-RD3IK5jOkLDcXu",
    "Error: session not found",
  ]) {
    engine.db.run(
      "INSERT INTO utility_events(run_id,timestamp,kind,data,raw,stream) VALUES(?,?,'command.output',?,?,'stderr')",
      runId,
      new Date().toISOString(),
      JSON.stringify({ stderr: line }),
      line,
    );
  }

  const reloaded = (await detail(session)).events;

  expect(
    reloaded
      .filter((event) => event.stream === "stderr")
      .map((event) => JSON.parse(event.data).stderr),
  ).toEqual(["Provider quota exhausted. Try again later.", "Error: session not found"]);
});

it("loads session-scoped events in global event ID order across multiple runs with interleaved sessions", async () => {
  const sessionA = await create(profileId);
  const sessionB = await create(builtInProfiles.reviewer);

  const insertRun = (id: string, sessionId: string | null, startedAt: string) => {
    engine.db.run(
      "INSERT INTO utility_runs(id,stage,provider,model,effort,prompt,status,started_at,purpose,viber_session_id) VALUES(?,?,?,?,?,?,?,?,?,?)",
      id,
      1,
      "codex",
      selection.model,
      selection.effort,
      "prompt",
      "completed",
      startedAt,
      "viber",
      sessionId,
    );
  };

  const runA1 = randomUUID();
  const runA2 = randomUUID();
  const runB1 = randomUUID();
  const runUnscoped = randomUUID();

  insertRun(runA1, sessionA.id, "2026-01-01T00:00:01.000Z");
  insertRun(runA2, sessionA.id, "2026-01-01T00:00:02.000Z");
  insertRun(runB1, sessionB.id, "2026-01-01T00:00:01.500Z");
  insertRun(runUnscoped, null, "2026-01-01T00:00:01.750Z");

  const insertEvent = (runId: string, text: string, timestamp: string) => {
    engine.db.run(
      "INSERT INTO utility_events(run_id,timestamp,kind,data,raw,stream) VALUES(?,?,?,?,?,?)",
      runId,
      timestamp,
      "message",
      JSON.stringify({ text }),
      text,
      "stdout",
    );
  };

  // Deliberately use out-of-order timestamps to verify ordering follows global event ID, not timestamp or run order.
  insertEvent(runA1, "A1-first", "2026-01-01T00:00:05.000Z");
  insertEvent(runB1, "B1-interleaved", "2026-01-01T00:00:03.000Z");
  insertEvent(runA2, "A2-middle", "2026-01-01T00:00:01.000Z");
  insertEvent(runUnscoped, "unscoped", "2026-01-01T00:00:04.000Z");
  insertEvent(runA1, "A1-last", "2026-01-01T00:00:02.000Z");

  const first = await detail(sessionA);
  const second = await detail(sessionB);

  expect(first.events.map((event) => JSON.parse(event.data).text)).toEqual([
    "A1-first",
    "A2-middle",
    "A1-last",
  ]);

  expect(second.events.map((event) => JSON.parse(event.data).text)).toEqual(["B1-interleaved"]);
});

it("rejects viber.session.select mid-turn and allows selection once the turn ends", async () => {
  const session = await create(profileId);
  provider.mode = "wait";
  await send(session);

  await expect.poll(() => engine.isActive(`viber:${session.id}`)).toBe(true);

  await expect(
    rpc.call("viber.session.select", {
      session_id: session.id,
      profile_id: session.profile_id,
      selection: { ...selection, permission_mode: "full" },
    }),
  ).rejects.toMatchObject({
    kind: "busy",
    message: expect.stringMatching(/before changing its model or permission mode/),
  });

  await rpc.call("viber.session.cancel", {
    session_id: session.id,
    profile_id: session.profile_id,
  });

  await settled(session, "cancelled");

  await expect(
    rpc.call("viber.session.select", {
      session_id: session.id,
      profile_id: session.profile_id,
      selection: { ...selection, permission_mode: "full" },
    }),
  ).resolves.toBeNull();

  expect(engine.viberSessions.store.session(session.id, session.profile_id).selection).toEqual({
    ...selection,
    permission_mode: "full",
  });
});

it("resolves permission mode once at turn start so mid-turn profile or global default changes do not affect the running turn", async () => {
  const initialProfile = engine.vibers.profile(profileId);

  engine.vibers.saveProfile(
    {
      ...initialProfile,
      revision: initialProfile.revision + 1,
      permission_mode: undefined,
    },
    initialProfile.revision,
  );

  engine.db.saveSettings({ ...engine.db.settings(), default_permission_mode: "supervised" });

  const session = await create(profileId);
  provider.mode = "wait";
  await send(session);

  await expect.poll(() => provider.requests.length).toBe(1);
  const firstRequest = req(0);
  expect(firstRequest.permissionMode).toBe("supervised");

  // Mutate both global default and profile permission_mode while the turn is running
  engine.db.saveSettings({ ...engine.db.settings(), default_permission_mode: "full" });
  const updatedProfile = engine.vibers.profile(profileId);

  engine.vibers.saveProfile(
    {
      ...updatedProfile,
      revision: updatedProfile.revision + 1,
      permission_mode: "full",
    },
    updatedProfile.revision,
  );

  // Running turn's broker callback still uses the "supervised" mode captured at turn start
  const pendingDecision = defined(
    firstRequest.onPermissionRequest,
    "onPermissionRequest",
  )({
    tool: "bash",
    kind: "command",
    command: "npm test",
    paths: [],
  });

  await expect.poll(() => engine.permissions.list(session.id).length).toBe(1);
  const pending = defined(engine.permissions.list(session.id)[0], "pending request");
  engine.permissions.respond({ sessionId: session.id }, pending.id, "deny");
  await expect(pendingDecision).resolves.toBe("deny");

  await rpc.call("viber.session.cancel", {
    session_id: session.id,
    profile_id: session.profile_id,
  });

  await settled(session, "cancelled");

  // The next turn picks up the updated "full" mode
  provider.mode = "success";
  await send(session, { content: "Follow-up turn" });
  await settled(session);

  const secondRequest = req(1);
  expect(secondRequest.permissionMode).toBe("full");

  await expect(
    defined(
      secondRequest.onPermissionRequest,
      "second onPermissionRequest",
    )({
      tool: "bash",
      kind: "command",
      command: "npm test",
      paths: [],
    }),
  ).resolves.toBe("allow_once");

  expect(engine.permissions.list(session.id)).toEqual([]);
});
