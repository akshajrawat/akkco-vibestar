import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Engine } from "../../../apps/core/execution/engine";
import { CodexProvider } from "../../../apps/core/execution/providers/codex/codex";
import type { AgentRunRequest } from "../../../apps/core/execution/providers/contracts";
import {
  continueLabel,
  type ViberMessage,
  type ViberSession,
} from "../../../apps/core/vibers/contracts";
import { createFixtureEngine, detectFixtureProvider } from "../../helpers/fixtures";
import { defined } from "../../helpers/defined";
import { nativeToolHeaders } from "../../helpers/native-tools";
import { testProfileIds } from "../../helpers/viber-fixtures";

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

/** Waits for every delegation the turn requested so far. */
const wait = call("wait_for_vibers", "requested");

const deliveredMarker = "sent the following message on the user's behalf";

const resumedMarker = "Vibestar resumed this chat";

/**
 * A turn asked to "Ask" another Viber runs `script` over the native tool socket, a turn told to
 * "Hold" waits for a `release` file in its workspace, a resumed turn replies "Resumed.", and other user turns reply
 * "Noted.". A `wait` step waits for the delegations requested earlier in the turn. A delivered turn answers
 * according to `child`, echoing `notes.txt` from its working directory or, for "hold", waiting for `release` there.
 */
class DelegationProvider extends CodexProvider {
  detect = detectFixtureProvider;

  readonly turns: AgentRunRequest[] = [];

  readonly children: AgentRunRequest[] = [];

  script: Step[] = [];

  child: "success" | "fail" | "wait" | "hold" | "nested" | "evidence" | "long" = "success";

  invocation = (request: AgentRunRequest) => {
    const prelude = `
      const { request } = require("node:http");
      const fs = require("node:fs");
      const send = (payload) => new Promise((resolve, reject) => {
        const operation = request({ socketPath: ${JSON.stringify(request.nativeTools?.args[1])}, method: "POST", path: "/", headers: ${nativeToolHeaders(request.nativeTools)} }, (response) => {
          let text = "";
          response.on("data", (chunk) => { text += chunk; });
          response.on("end", () => resolve(JSON.parse(text)));
        });
        operation.on("error", reject);
        operation.end(JSON.stringify(payload));
      });
      const log = (data) => console.log(JSON.stringify(data));
      const reply = (text) => {
        log({ type: "item.completed", item: { type: "agent_message", text } });
        log({ type: "turn.completed" });
      };
      log({ type: "thread.started", thread_id: ${JSON.stringify(request.conversation?.threadId ?? request.runId)} });`;

    const delivered = request.prompt.includes(deliveredMarker);

    const continuesHeldTask =
      request.prompt === continueLabel &&
      this.children.at(-1)?.prompt.includes("Hold until released.");

    (delivered ? this.children : this.turns).push(request);

    const body = delivered
      ? {
          wait: "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);",
          fail: "log({ type: 'turn.failed', error: { message: 'Child provider rejected the task.' } }); process.exitCode = 1;",
          long: `reply("\\u{1F600}".repeat(9000));`,
          hold: `const until = () => fs.existsSync("release") ? reply("Child held.") : setTimeout(until, 20);
                 process.on('SIGTERM', () => process.exit(0));
                 until();`,
          nested: `send(${JSON.stringify(delegate({ viber_id: third }))}).then((result) => reply(JSON.stringify(result)));`,
          evidence: `send(${JSON.stringify(call("read_schedule_file", { path: "notes.txt" }))}).then((result) => reply(JSON.stringify(result)));`,
          success: `reply("Child result. " + (fs.existsSync("notes.txt") ? fs.readFileSync("notes.txt", "utf8") : ""));`,
        }[this.child]
      : request.prompt.includes(resumedMarker)
        ? `reply("Resumed.");`
        : continuesHeldTask || request.prompt.includes("Hold")
          ? `const until = () => fs.existsSync("release") ? reply("Held.") : setTimeout(until, 20);
           process.on('SIGTERM', () => process.exit(0));
           until();`
          : request.prompt.includes("Ask")
            ? `(async () => {
               const results = [];
               const requested = () => [...new Set(results.flat().map((outcome) => outcome.result?.delegation_id).filter(Boolean))];
               const resolve = (step) => step.arguments === "requested" ? { ...step, arguments: { delegation_ids: requested() } } : step;
               for (const step of ${JSON.stringify(this.script)}) {
                 results.push(Array.isArray(step) ? await Promise.all(step.map((one) => send(resolve(one)))) : await send(resolve(step)));
               }
               reply(JSON.stringify(results));
             })().catch(() => { process.exitCode = 1; });`
            : `reply("Noted.");`;

    return { program: process.execPath, input: "", args: ["-e", `${prelude}\n${body}`] };
  };
}

let directory: string;
let engine: Engine;
let provider: DelegationProvider;
let session: ViberSession;

const open = async () => {
  engine = await createFixtureEngine(join(directory, "data"), () => provider);
  for (const id of [source, target, third]) {
    const row = defined(
      engine.db.all<{ data: string }>(
        "SELECT data FROM agent_profile_revisions WHERE profile_id=? AND revision=1",
        id,
      )[0],
      `profile revision for ${id}`,
    );

    // Writable access lets a test release a waiting turn by adding a file to its workspace.
    const profile = JSON.parse(row.data);
    profile.supported_access = ["read-only", "workspace-write"];
    profile.execution = { ...profile.execution, ...selection, access: "workspace-write" };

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

const sendTo = (chat: ViberSession, content: string) =>
  engine.viberSessions.send({
    session_id: chat.id,
    profile_id: chat.profile_id,
    request_id: randomUUID(),
    content,
    history_ids: [],
  });

const send = (content: string) => sendTo(session, content);

const messages = (chat: ViberSession) =>
  engine.viberSessions.detail(chat.id, chat.profile_id).messages;

const settled = async (message: ViberMessage, status = "completed") => {
  await expect
    .poll(
      () =>
        engine.db.all<{ status: string }>(
          "SELECT status FROM viber_messages WHERE id=?",
          message.id,
        )[0]?.status,
      { timeout: 15000 },
    )
    .toBe(status);
};

/** The other Viber's one continuous chat. */
const chatOf = (profileId: string) => engine.viberSessions.store.list(profileId)[0];
const requiredChat = (profileId: string) => defined(chatOf(profileId), `chat for ${profileId}`);

/** Each message in a chat as `role: content`, with the sender for Viber messages. */
const transcript = (chat: ViberSession) =>
  messages(chat).map(
    ({ role, content, sent_by }) => `${role}${sent_by ? ` (from ${sent_by})` : ""}: ${content}`,
  );

interface Outcome {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: string;
}

/** Tool results the latest sending turn received, in call order. */
const results = <T = Outcome[]>() => {
  const reply = messages(session)
    .filter(({ role, content }) => role === "assistant" && content.startsWith("["))
    .at(-1);

  return JSON.parse(reply!.content) as T;
};

const delegationRows = () =>
  engine.db.all<{ id: string; status: string; target_message_id: string }>(
    "SELECT id,status,target_message_id FROM viber_delegations ORDER BY rowid",
  );

const rowAt = (index = 0) => defined(delegationRows()[index], `delegation row ${index}`);
const resultAt = (index = 0) => defined(results()[index], `tool result ${index}`);

/** Waits until every delegation reached the given statuses, in request order. */
const finished = (...statuses: string[]) =>
  expect
    .poll(() => delegationRows().map(({ status }) => status), { timeout: 15000 })
    .toEqual(statuses);

const waitingFor = () => engine.viberSessions.detail(session.id, source).waiting_for;

/** Waits for the sender's automatically resumed turn to reply. */
const resumed = () =>
  expect.poll(() => transcript(session).at(-1), { timeout: 15000 }).toBe("assistant: Resumed.");

const checkoutWarning = (status: string) =>
  `assistant: Reviewer ${status} while working in this chat's checkout and may have changed files. Review the checkout before continuing.`;

const busyInTeam = () => {
  const team = randomUUID();
  const turn = randomUUID();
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
    turn,
    team,
    target,
    timestamp,
  );

  return turn;
};

/** Waits until the delivered turn has started its provider, so it may have changed files. */
const invoked = async () => {
  await expect
    .poll(
      () =>
        engine.db.all<{ effects: string }>(
          "SELECT m.effects FROM viber_delegations d JOIN viber_messages m ON m.id=d.target_message_id ORDER BY d.rowid DESC LIMIT 1",
        )[0]?.effects,
      { timeout: 15000 },
    )
    .toBe("possible");
};

/** Ends a "Hold" turn in the given chat. */
const release = (chat: ViberSession) =>
  writeFile(join(engine.viberSessions.store.workspace(chat.id).worktree_path, "release"), "");

it("suspends the sender, runs the task in the other Viber's chat and checkout, then resumes the sender with the reply", async () => {
  const chat = createSession(target);
  await settled(sendTo(chat, "Remember the release checklist."));
  const thread = provider.turns.at(-1)!.runId;

  await settled(send("Private planning note: launch codename Bluebird."));
  const senderThread = provider.turns.at(-1)!.runId;
  const checkout = engine.viberSessions.store.workspace(session.id).worktree_path;
  await writeFile(join(checkout, "notes.txt"), "Uncommitted release notes.");

  // One slot: the Reviewer can only run once the suspended sender has released it.
  engine.db.saveSettings({ ...engine.db.settings(), concurrency: 1 });
  provider.child = "hold";
  provider.script = [delegate(), wait];
  await settled(send("Ask the Reviewer to review the release notes."));

  const [delegatedSlice, waitingSlice] = results();
  const delegated = defined(delegatedSlice, "delegated result");
  const waiting = defined(waitingSlice, "waiting result");
  const id = rowAt(0).id;

  expect(delegated.result).toEqual({
    delegation_id: id,
    viber: "Reviewer",
    status: "queued",
    result: null,
    error: null,
  });

  expect(waiting.result).toMatchObject({ waiting: true, vibers: ["Reviewer"] });
  await expect.poll(() => provider.children.length, { timeout: 15000 }).toBe(1);
  expect(waitingFor()).toEqual(["Reviewer"]);

  await release(session);
  await resumed();
  expect(waitingFor()).toEqual([]);

  expect(engine.delegations.store.get(id)).toMatchObject({
    status: "completed",
    result: "Child held.",
  });

  expect(transcript(session).slice(-2)).toEqual([
    "user (from Reviewer): ### Reviewer · completed\n\nChild held.",
    "assistant: Resumed.",
  ]);

  // The resumed turn continues the sender's own native thread.
  expect(provider.turns.at(-1)!.conversation?.threadId).toBe(senderThread);
  // The sender gets the delegation ID for delegation_status without it showing in the chat.
  expect(provider.turns.at(-1)!.prompt).toContain(`Reviewer ${id}`);
  await rm(join(checkout, "release"));
  provider.child = "success";
  provider.script = [delegate({ task: "Review the release notes again." })];
  await settled(send("Ask the Reviewer to review the release notes."));
  await finished("completed", "completed");

  expect(engine.delegations.store.get(rowAt(1).id).result).toBe(
    "Child result. Uncommitted release notes.",
  );

  expect(engine.viberSessions.store.list(target).map(({ id }) => id)).toEqual([chat.id]);

  expect(transcript(chat)).toEqual([
    "user: Remember the release checklist.",
    "assistant: Noted.",
    "user (from Implementer): Review the release notes.",
    "assistant: Child held.",
    "user (from Implementer): Review the release notes again.",
    "assistant: Child result. Uncommitted release notes.",
  ]);

  const child = defined(provider.children[0], "first child request");
  expect(child.conversation?.threadId).toBe(thread);
  expect(child.cwd).toBe(checkout);
  expect(child.prompt).toContain("Implementer, another Viber, sent the following message");
  expect(child.prompt).not.toContain("Bluebird");

  // Only the resumed results are labeled in the sending chat.
  expect(messages(session).filter(({ sent_by }) => sent_by)).toHaveLength(1);
});

it("starts the other Viber's chat when it has none and labels only the delivered message", async () => {
  provider.script = [delegate({ context: "Focus on breaking changes." })];
  await settled(send("Ask the Reviewer."));
  await finished("completed");

  const chat = requiredChat(target);

  expect(transcript(chat)).toEqual([
    "user (from Implementer): Review the release notes.\n\nContext:\nFocus on breaking changes.",
    "assistant: Child result. ",
  ]);

  await settled(sendTo(chat, "Thanks."));
  expect(defined(messages(chat)[0], "first target chat message").sent_by_ids).toEqual([source]);

  expect(messages(chat).at(-2)).toMatchObject({
    content: "Thanks.",
    sent_by: undefined,
    sent_by_ids: undefined,
  });
});

it("queues messages for a Viber busy in its own chat and sends them in order when it is free", async () => {
  const chat = createSession(target);
  const hold = sendTo(chat, "Hold until released.");
  await expect.poll(() => provider.turns.length, { timeout: 15000 }).toBe(1);

  provider.script = [call("list_vibers"), delegate(), delegate({ task: "Check the plan." })];
  await settled(send("Ask the Reviewer."));

  // The sender is told the messages are queued instead of holding its slot while it waits.
  const [rosterSlice, firstSlice, secondSlice] = results();
  const roster = defined(rosterSlice, "roster result");
  const first = defined(firstSlice, "first delegation result");
  const second = defined(secondSlice, "second delegation result");

  expect(roster.result!.vibers).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: target, availability: "busy" })]),
  );

  expect([first.result!.status, second.result!.status]).toEqual(["queued", "queued"]);
  expect(provider.children).toEqual([]);

  await release(chat);
  await settled(hold);

  await expect
    .poll(() => delegationRows().map(({ status }) => status), { timeout: 15000 })
    .toEqual(["completed", "completed"]);

  expect(transcript(chat)).toEqual([
    "user: Hold until released.",
    "assistant: Held.",
    "user (from Implementer): Review the release notes.",
    "assistant: Child result. ",
    "user (from Implementer): Check the plan.",
    "assistant: Child result. ",
  ]);
});

it("queues a message for a Viber busy in a Team until it is free", async () => {
  const team = randomUUID();
  const turn = randomUUID();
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
    turn,
    team,
    target,
    timestamp,
  );

  provider.script = [delegate()];
  await settled(send("Ask the Reviewer."));
  expect(resultAt(0).result).toMatchObject({ status: "queued" });

  // The Team turn ends, releasing its execution slot.
  engine.db.run("UPDATE viber_team_messages SET status='completed' WHERE id=?", turn);
  engine.delegations.dispatch();

  await expect.poll(() => rowAt(0).status, { timeout: 15000 }).toBe("completed");
  expect(provider.children).toHaveLength(1);
});

it("moves on to the next queued message when one can no longer be sent", async () => {
  const team = randomUUID();
  const turn = randomUUID();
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
    turn,
    team,
    target,
    timestamp,
  );

  // An older queued message whose target chat was deleted.
  const orphan = randomUUID();

  engine.db.run(
    `INSERT INTO viber_delegations(id,origin_session_id,origin_message_id,source_profile_id,source_name,target_profile_id,target_name,target_session_id,target_message_id,task,context,depth,fingerprint,status,created_at,updated_at)
     VALUES(?,?,?,?,'Implementer',?,'Reviewer',NULL,?,'Earlier task','',1,'orphan','queued','2000-01-01T00:00:00.000Z',?)`,
    orphan,
    session.id,
    randomUUID(),
    source,
    target,
    randomUUID(),
    timestamp,
  );

  provider.script = [delegate()];
  await settled(send("Ask the Reviewer."));
  expect(resultAt(0).result).toMatchObject({ status: "queued" });

  engine.db.run("UPDATE viber_team_messages SET status='completed' WHERE id=?", turn);
  engine.delegations.dispatch();

  expect(engine.delegations.store.get(orphan)).toMatchObject({
    status: "failed",
    error: "Reviewer's chat was deleted.",
  });

  await expect.poll(() => rowAt(1).status, { timeout: 15000 }).toBe("completed");
  expect(provider.children).toHaveLength(1);
});

it("lets a user message waiting for the same Viber run before the queued Viber message", async () => {
  engine.db.saveSettings({ ...engine.db.settings(), concurrency: 1 });
  const busy = createSession(third);
  const hold = sendTo(busy, "Hold until released.");
  await expect.poll(() => provider.turns.length, { timeout: 15000 }).toBe(1);

  // The only slot is taken, so the message to the Reviewer waits for it.
  await expect(
    engine.delegations.delegate(
      { sessionId: session.id, profileId: source, messageId: randomUUID() },
      { viber_id: target, task: "Review the release notes." },
      AbortSignal.timeout(5000),
    ),
  ).resolves.toMatchObject({ status: "queued" });

  const chat = requiredChat(target);
  const typed = sendTo(chat, "Check the changelog first.");
  await expect.poll(() => engine.viberSessions.detail(chat.id, target).queued).toBe(true);

  await release(busy);
  await settled(hold);
  await settled(typed);
  await expect.poll(() => rowAt(0).status, { timeout: 15000 }).toBe("completed");

  expect(transcript(chat)).toEqual([
    "user: Check the changelog first.",
    "assistant: Noted.",
    "user (from Implementer): Review the release notes.",
    "assistant: Child result. ",
  ]);
});

it("stops a delivered message from the other Viber's chat as usual and continues it in the sender's checkout", async () => {
  // Continue resumes the stopped turn in the Reviewer's existing native session.
  const chat = createSession(target);
  await settled(sendTo(chat, "Say hello."));

  provider.child = "wait";
  provider.script = [delegate()];
  await settled(send("Ask the Reviewer."));
  await expect.poll(() => provider.children.length, { timeout: 15000 }).toBe(1);
  await invoked();

  await engine.viberSessions.cancel(chat.id, target);
  await finished("cancelled");

  expect(engine.delegations.store.get(rowAt(0).id).result).toBeNull();
  const stopped = messages(chat).at(-1)!;
  expect(stopped).toMatchObject({ status: "cancelled", sent_by: "Implementer" });
  expect(transcript(session)).toContain(checkoutWarning("was stopped"));

  await settled(
    engine.viberSessions.send({
      session_id: chat.id,
      profile_id: target,
      request_id: randomUUID(),
      content: continueLabel,
      history_ids: [],
      continue_message_id: stopped.id,
      acknowledge_uncertain: true,
    }),
  );

  expect(provider.turns.at(-1)?.prompt).toBe(continueLabel);

  expect(provider.turns.at(-1)!.cwd).toBe(
    engine.viberSessions.store.workspace(session.id).worktree_path,
  );
});

it("reports a failed delivered message once and waits for the user's recovery choice", async () => {
  provider.child = "fail";
  provider.script = [delegate()];
  await settled(send("Ask the Reviewer."));
  await finished("failed");

  const failed = engine.delegations.store.get(rowAt(0).id);
  expect(failed.result).toBeNull();
  expect(failed.error).toContain("Child provider rejected the task.");
  expect(engine.delegations.store.finish(failed.id)).toBe(false);

  provider.script = [delegate({ task: "Check the plan." })];
  await settled(send("Ask the Reviewer again."));

  expect(results()).toEqual([
    {
      ok: false,
      error:
        "Reviewer's last turn may have changed files. Ask the user to review it in Reviewer's chat first.",
    },
  ]);

  expect(provider.children).toHaveLength(1);
});

it("keeps a delivered turn from passing the task to another Viber", async () => {
  provider.child = "nested";
  provider.script = [delegate()];
  await settled(send("Ask the Reviewer."));
  await finished("completed");

  expect(JSON.parse(String(engine.delegations.store.get(rowAt(0).id).result))).toEqual({
    ok: false,
    error: "Tool unavailable for this execution.",
  });

  expect(delegationRows()).toHaveLength(1);
  expect(chatOf(third)).toBeUndefined();
});

it("sends a repeated request once and caps fan-out for a single turn", async () => {
  provider.script = [
    [delegate(), delegate()],
    delegate(),
    ...["One", "Two", "Three"].map((task) => delegate({ task })),
  ];

  await settled(send("Ask the Reviewer."));

  const [pairSlice, thirdSlice, ...rest] = results<[Outcome[], Outcome, ...Outcome[]]>();
  const [firstSlice, secondSlice] = defined(pairSlice, "parallel delegation pair");
  const first = defined(firstSlice, "first parallel outcome");
  const second = defined(secondSlice, "second parallel outcome");
  const thirdOutcome = defined(thirdSlice, "third outcome");
  for (const outcome of [first, second, thirdOutcome]) {
    expect(outcome.result).toMatchObject({ delegation_id: rowAt(0).id });
  }

  expect(rest.map(({ ok, error }) => ({ ok, error }))).toEqual([
    { ok: true, error: undefined },
    { ok: true, error: undefined },
    { ok: false, error: "A single turn can delegate at most 3 tasks. Use the results you have." },
  ]);

  await finished("completed", "completed", "completed");
  expect(provider.children).toHaveLength(3);
});

it("rejects self and unknown targets and redacts secrets before sending", async () => {
  const secret = `sk-${"a".repeat(24)}`;

  provider.script = [
    delegate({ viber_id: source }),
    delegate({ viber_id: randomUUID() }),
    delegate({ context: `api_key=${secret}` }),
  ];

  await settled(send("Ask other Vibers."));

  const [self, unknown, redactedSlice] = results();
  const redacted = defined(redactedSlice, "redacted outcome");
  expect(self).toEqual({ ok: false, error: "A Viber cannot delegate to itself." });

  expect(unknown).toEqual({
    ok: false,
    error: "That Viber is not available for delegation. Use an ID from list_vibers.",
  });

  expect(redacted.ok).toBe(true);
  await finished("completed");
  expect(defined(provider.children[0], "child request").prompt).not.toContain(secret);

  expect(defined(messages(requiredChat(target))[0], "target chat message").content).toContain(
    "api_key=[REDACTED]",
  );
});

it("keeps queued messages across a restart and never sends a message twice", async () => {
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

  provider.script = [delegate()];
  await settled(send("Ask the Reviewer."));

  // The first request is queued; the second was already posted when the core stopped.
  const queued = rowAt(0);
  const chat = requiredChat(target);
  const posted = randomUUID();

  engine.db.run(
    `INSERT INTO viber_delegations(id,origin_session_id,origin_message_id,source_profile_id,source_name,target_profile_id,target_name,target_session_id,target_message_id,task,context,depth,fingerprint,status,created_at,updated_at)
     VALUES(?,?,?,?,'Implementer',?,'Reviewer',?,?,'Check the plan.','',1,'posted','queued',?,?)`,
    posted,
    session.id,
    randomUUID(),
    source,
    target,
    chat.id,
    posted,
    timestamp,
    timestamp,
  );

  engine.db.run(
    "INSERT INTO viber_messages(id,session_id,role,content,status,created_at,effects) VALUES(?,?,'user','Check the plan.','completed',?,'none')",
    posted,
    chat.id,
    timestamp,
  );

  // A notice from outside the turn is never taken as its reply.
  engine.db.run(
    `INSERT INTO viber_messages(id,session_id,role,content,status,created_at,effects,timeline_kind)
     VALUES(?,?,'assistant','Schedule notice.','completed',?,'none','schedule_notification')`,
    randomUUID(),
    chat.id,
    timestamp,
  );

  await engine.close();
  await open();

  await expect
    .poll(() => engine.delegations.store.get(queued.id).status, { timeout: 15000 })
    .toBe("completed");

  expect(engine.delegations.store.get(posted)).toMatchObject({
    status: "interrupted",
    error: "Execution core stopped. The delegated message was not repeated.",
  });

  expect(provider.children).toHaveLength(1);

  expect(defined(provider.children[0], "child request").prompt).toContain(
    "Review the release notes.",
  );

  expect(
    messages(chat).filter(({ content }) => content === "Review the release notes."),
  ).toHaveLength(1);
});

it("warns the sender's chat before its next turn when a queued message is stopped after it may have changed the checkout", async () => {
  const chat = createSession(target);
  const hold = sendTo(chat, "Hold until released.");
  await expect.poll(() => provider.turns.length, { timeout: 15000 }).toBe(1);

  provider.child = "wait";
  provider.script = [delegate()];
  await settled(send("Ask the Reviewer."));
  expect(resultAt(0).result).toMatchObject({ status: "queued" });
  expect(transcript(session).some((line) => line.includes("may have changed files"))).toBe(false);

  await release(chat);
  await settled(hold);
  await expect.poll(() => provider.children.length, { timeout: 15000 }).toBe(1);
  await invoked();
  await engine.viberSessions.cancel(chat.id, target);
  await expect.poll(() => rowAt(0).status, { timeout: 15000 }).toBe("cancelled");

  expect(transcript(session).at(-1)).toBe(checkoutWarning("was stopped"));

  await settled(send("Thanks."));

  expect(transcript(session).slice(-3)).toEqual([
    checkoutWarning("was stopped"),
    "user: Thanks.",
    "assistant: Noted.",
  ]);
});

it("stops waiting when the sender is stopped and keeps the accepted message running", async () => {
  provider.child = "hold";
  provider.script = [delegate(), wait];
  await settled(send("Ask the Reviewer."));
  await expect.poll(() => provider.children.length, { timeout: 15000 }).toBe(1);
  expect(waitingFor()).toEqual(["Reviewer"]);

  await engine.viberSessions.cancel(session.id, source);
  expect(waitingFor()).toEqual([]);
  expect(rowAt(0).status).toBe("running");

  // The Reviewer is still working in the checkout, so the sender cannot write there meanwhile.
  expect(() => send("Edit the release notes.")).toThrow(
    "Another Viber is working in this chat's checkout. Wait for it to finish.",
  );

  await release(session);
  await finished("completed");
  expect(engine.delegations.store.get(rowAt(0).id).result).toBe("Child held.");
  expect(transcript(requiredChat(target)).at(-1)).toBe("assistant: Child held.");

  // The stopped sender is not resumed with the reply.
  engine.delegations.dispatch();
  expect(provider.turns.some(({ prompt }) => prompt.includes(resumedMarker))).toBe(false);
  expect(transcript(session).some((line) => line.includes("may have changed files"))).toBe(false);
});

it("sends a queued message once the user stops the turn it waited behind", async () => {
  const chat = createSession(target);
  const hold = sendTo(chat, "Hold until released.");
  await expect.poll(() => provider.turns.length, { timeout: 15000 }).toBe(1);

  provider.script = [delegate()];
  await settled(send("Ask the Reviewer."));
  expect(resultAt(0).result).toMatchObject({ status: "queued" });

  // An intentional Stop needs no review, so the queued message runs without a user choice.
  await engine.viberSessions.cancel(chat.id, target);
  await settled(hold, "cancelled");
  engine.delegations.dispatch();

  await expect.poll(() => rowAt(0).status, { timeout: 15000 }).toBe("completed");
  expect(provider.children).toHaveLength(1);
});

it("reads schedule evidence from the sender's checkout in a delivered turn", async () => {
  await settled(send("Start the checkout."));

  await writeFile(
    join(engine.viberSessions.store.workspace(session.id).worktree_path, "notes.txt"),
    "Sender checkout notes.",
  );

  provider.child = "evidence";
  provider.script = [delegate()];
  await settled(send("Ask the Reviewer."));
  await finished("completed");

  expect(JSON.parse(String(engine.delegations.store.get(rowAt(0).id).result))).toMatchObject({
    ok: true,
    result: expect.objectContaining({ text: "Sender checkout notes." }),
  });
});

it("starts and finishes storage maintenance even when queued messages cannot be dispatched", async () => {
  busyInTeam();
  provider.script = [delegate()];
  await settled(send("Ask the Reviewer."));
  expect(resultAt(0).result).toMatchObject({ status: "queued" });

  // The Team turn is interrupted on restart, so dispatch reads the corrupt settings at startup.
  const settings = engine.db.settings();
  engine.db.saveSettings(settings);
  engine.db.run("UPDATE settings SET value='{' WHERE key='pipeline'");
  await engine.close();
  await open();

  expect(rowAt(0).status).toBe("queued");
  await expect(engine.withStorageMaintenance(async () => "kept")).resolves.toBe("kept");
  expect(rowAt(0).status).toBe("queued");

  engine.db.saveSettings(settings);
  engine.delegations.dispatch();
  await expect.poll(() => rowAt(0).status, { timeout: 15000 }).toBe("completed");
  expect(provider.children).toHaveLength(1);
});

it("keeps completed, failed, cancelled and interrupted outcomes across a restart without sending again", async () => {
  provider.child = "long";
  provider.script = [delegate()];
  await settled(send("Ask the Reviewer."));
  await finished("completed");
  const completed = rowAt(0);
  const chat = requiredChat(target);

  // The core stopped after each target turn ended but before its delegation recorded it.
  engine.db.run(
    "UPDATE viber_delegations SET status='running',result=NULL WHERE id=?",
    completed.id,
  );

  const timestamp = new Date().toISOString();

  const ended = (status: string, error: string | null) => {
    const id = randomUUID();

    engine.db.run(
      "INSERT INTO viber_messages(id,session_id,role,content,status,created_at,error,effects) VALUES(?,?,'user','Earlier task',?,?,?,'possible')",
      id,
      chat.id,
      status,
      timestamp,
      error,
    );

    engine.db.run(
      `INSERT INTO viber_delegations(id,origin_session_id,origin_message_id,source_profile_id,source_name,target_profile_id,target_name,target_session_id,target_message_id,task,context,depth,fingerprint,status,created_at,updated_at)
       VALUES(?,?,?,?,'Implementer',?,'Reviewer',?,?,'Earlier task','',1,?,'running',?,?)`,
      id,
      session.id,
      randomUUID(),
      source,
      target,
      chat.id,
      id,
      id,
      timestamp,
      timestamp,
    );

    return id;
  };

  const failed = ended("failed", "Provider rejected the task.");
  const cancelled = ended("cancelled", null);
  const interrupted = ended("interrupted", "Provider process exited.");

  await engine.close();
  await open();

  // The reply is cut to the same length as when the turn finishes live.
  expect(engine.delegations.store.get(completed.id)).toMatchObject({
    status: "completed",
    result: "\u{1F600}".repeat(8000),
    error: null,
  });

  expect(engine.delegations.store.get(failed)).toMatchObject({
    status: "failed",
    error: "Provider rejected the task.",
  });

  expect(engine.delegations.store.get(cancelled)).toMatchObject({
    status: "cancelled",
    error: "The delegated message did not finish.",
  });

  expect(engine.delegations.store.get(interrupted)).toMatchObject({
    status: "interrupted",
    error: "Provider process exited.",
  });

  expect(provider.children).toHaveLength(1);

  expect(transcript(session).slice(-3)).toEqual([
    checkoutWarning("failed"),
    checkoutWarning("was stopped"),
    checkoutWarning("was interrupted"),
  ]);
});

it("sends a queued message only once the sender stops working in its checkout", async () => {
  const chat = createSession(target);
  const targetHold = sendTo(chat, "Hold until released.");
  await expect.poll(() => provider.turns.length, { timeout: 15000 }).toBe(1);

  provider.script = [delegate()];
  await settled(send("Ask the Reviewer."));
  expect(resultAt(0).result).toMatchObject({ status: "queued" });

  const senderHold = send("Hold until released.");
  await expect.poll(() => provider.turns.length, { timeout: 15000 }).toBe(3);

  await release(chat);
  await settled(targetHold);
  engine.delegations.dispatch();
  expect(rowAt(0).status).toBe("queued");
  expect(provider.children).toEqual([]);

  await release(session);
  await settled(senderHold);
  await expect.poll(() => rowAt(0).status, { timeout: 15000 }).toBe("completed");
});

it("runs parallel requests one at a time in the sender's checkout and resumes the sender with both replies", async () => {
  provider.script = [[delegate(), delegate({ viber_id: third })], wait];
  await settled(send("Ask the Reviewer and the Planner."));

  const [pairSlice] = results<[Outcome[]]>();
  const [firstSlice, secondSlice] = defined(pairSlice, "parallel delegation pair");
  const first = defined(firstSlice, "first parallel outcome");
  const second = defined(secondSlice, "second parallel outcome");
  expect([first.result!.status, second.result!.status]).toEqual(["queued", "queued"]);

  await resumed();
  await finished("completed", "completed");
  const resume = messages(session).at(-2)!;
  expect(resume.sent_by).toBe("Planner, Reviewer");
  expect(resume.sent_by_ids).toEqual([third, target]);
  expect(resume.content).toContain("### Reviewer · completed");
  expect(resume.content).toContain("### Planner · completed");
  expect(provider.turns.filter(({ prompt }) => prompt.includes(resumedMarker))).toHaveLength(1);
});

it.each([false, true])(
  "settles a stopped Continue through checkout cleanup (cleanup fails: %s)",
  async (cleanupFails) => {
    // Continue resumes the stopped turn in the Reviewer's existing native session.
    const chat = createSession(target);
    await settled(sendTo(chat, "Say hello."));

    provider.child = "wait";
    provider.script = [delegate({ task: "Hold until released." })];
    await settled(send("Ask the Reviewer."));
    await expect.poll(() => provider.children.length, { timeout: 15000 }).toBe(1);
    await invoked();

    await engine.viberSessions.cancel(chat.id, target);
    await finished("cancelled");
    const stopped = messages(chat).at(-1)!;

    const continued = engine.viberSessions.send({
      session_id: chat.id,
      profile_id: target,
      request_id: randomUUID(),
      content: continueLabel,
      history_ids: [],
      continue_message_id: stopped.id,
      acknowledge_uncertain: true,
    });

    await expect
      .poll(
        () =>
          engine.db.all<{ effects: string }>(
            "SELECT effects FROM viber_messages WHERE id=?",
            continued.id,
          )[0]?.effects,
        { timeout: 15000 },
      )
      .toBe("possible");

    const warnings = () =>
      transcript(session).filter((line) => line === checkoutWarning("was stopped"));

    if (cleanupFails) {
      const warn = vi
        .spyOn(engine.delegations.store, "warnContinuation")
        .mockImplementationOnce(() => {
          throw new Error("Could not record the checkout warning");
        });

      try {
        await expect(engine.viberSessions.cancel(chat.id, target)).rejects.toThrow(
          "Could not record the checkout warning",
        );
      } finally {
        warn.mockRestore();
      }
    } else {
      await engine.viberSessions.cancel(chat.id, target);
      expect(warnings()).toHaveLength(2);
    }

    expect(messages(chat).at(-1)).toMatchObject({ id: continued.id, status: "cancelled" });
    await settled(send("Use my checkout again."));
  },
  20000,
);

it("queues the task behind the busy Viber's own work and resumes the waiting sender afterwards", async () => {
  const chat = createSession(target);
  const hold = sendTo(chat, "Hold until released.");
  await expect.poll(() => provider.turns.length, { timeout: 15000 }).toBe(1);

  provider.script = [delegate(), wait];
  await settled(send("Ask the Reviewer."));
  expect(resultAt(1).result).toMatchObject({ waiting: true, vibers: ["Reviewer"] });
  expect(rowAt(0).status).toBe("queued");
  expect(waitingFor()).toEqual(["Reviewer"]);
  expect(provider.children).toEqual([]);

  await release(chat);
  await settled(hold);
  await resumed();

  expect(transcript(chat)).toEqual([
    "user: Hold until released.",
    "assistant: Held.",
    "user (from Implementer): Review the release notes.",
    "assistant: Child result. ",
  ]);
});

it("runs a user message to the waiting sender before its results resume it", async () => {
  const chat = createSession(target);
  const targetHold = sendTo(chat, "Hold until released.");
  await expect.poll(() => provider.turns.length, { timeout: 15000 }).toBe(1);

  provider.script = [delegate(), wait];
  await settled(send("Ask the Reviewer."));

  const senderHold = send("Hold until released.");
  await expect.poll(() => provider.turns.length, { timeout: 15000 }).toBe(3);

  // The Reviewer is free, but the sender's own turn still uses the checkout.
  await release(chat);
  await settled(targetHold);
  engine.delegations.dispatch();
  expect(rowAt(0).status).toBe("queued");

  await release(session);
  await settled(senderHold);
  await resumed();

  expect(transcript(session).slice(1)).toEqual([
    expect.stringMatching(/^assistant: \[/),
    "user: Hold until released.",
    "assistant: Held.",
    expect.stringMatching(/^user \(from Reviewer\): ### Reviewer · completed/),
    "assistant: Resumed.",
  ]);
});

it("returns finished results at once and reports delegation status only to the requesting chat", async () => {
  provider.script = [delegate()];
  await settled(send("Ask the Reviewer."));
  await finished("completed");
  const id = rowAt(0).id;

  const expected = {
    delegation_id: id,
    viber: "Reviewer",
    status: "completed",
    result: "Child result. ",
    error: null,
  };

  provider.script = [
    call("delegation_status", { delegation_ids: [id] }),
    call("wait_for_vibers", { delegation_ids: [id] }),
  ];

  await settled(send("Ask about it."));
  const status = resultAt(0);
  const waited = resultAt(1);
  expect(status.result).toEqual({ delegations: [expected] });
  expect(waited.result).toEqual({ waiting: false, results: [expected] });
  expect(waitingFor()).toEqual([]);

  const other = createSession(third);
  provider.script = [call("delegation_status", { delegation_ids: [id] })];
  await settled(sendTo(other, "Ask about it."));

  expect(JSON.parse(messages(other).at(-1)!.content)).toEqual([
    { ok: false, error: "Use delegation IDs that delegate_to_viber returned in this chat." },
  ]);

  expect(provider.turns.some(({ prompt }) => prompt.includes(resumedMarker))).toBe(false);
});

it("keeps waiting across a restart and resumes the sender once the task finishes", async () => {
  busyInTeam();
  provider.script = [delegate(), wait];
  await settled(send("Ask the Reviewer."));
  expect(rowAt(0).status).toBe("queued");

  // The Team turn is interrupted on restart, so the Reviewer is free when the core starts.
  await engine.close();
  await open();

  expect(waitingFor()).toEqual(["Reviewer"]);
  await resumed();
  expect(rowAt(0).status).toBe("completed");
});

it("stops waiting when the sender's suspended turn was interrupted by a restart", async () => {
  busyInTeam();
  provider.script = [delegate(), wait];
  await settled(send("Ask the Reviewer."));

  // The core stopped before the sending turn recorded its end, so the chat awaits the user's choice.
  const asking = messages(session)
    .filter(({ role }) => role === "user")
    .at(-1)!;

  engine.db.run(
    "UPDATE viber_messages SET status='pending',effects='possible' WHERE id=?",
    asking.id,
  );

  await engine.close();
  await open();

  await finished("completed");
  engine.delegations.dispatch();
  expect(waitingFor()).toEqual([]);
  expect(engine.viberSessions.store.requiresRecovery(session.id, source)).toBe(true);
  expect(provider.turns.some(({ prompt }) => prompt.includes(resumedMarker))).toBe(false);
});

it("shortens long replies so every awaited result fits in the resumed turn", async () => {
  provider.child = "long";
  provider.script = [...["One", "Two", "Three"].map((task) => delegate({ task })), wait];

  await settled(send("Ask the Reviewer."));
  await resumed();

  const resume = messages(session).at(-2)!;
  expect(resume.content.length).toBeLessThanOrEqual(32000);

  expect(
    resume.content.match(/\*Shortened\. Use delegation_status for the full reply\.\*/g),
  ).toHaveLength(3);

  expect(delegationRows().map(({ id }) => engine.delegations.store.get(id).result!.length)).toEqual(
    [16000, 16000, 16000],
  );
});

it("stops waiting when the sender's chat is cleared", async () => {
  busyInTeam();
  provider.script = [delegate(), wait];
  await settled(send("Ask the Reviewer."));
  expect(waitingFor()).toEqual(["Reviewer"]);

  send("/clear");
  expect(waitingFor()).toEqual([]);
});
