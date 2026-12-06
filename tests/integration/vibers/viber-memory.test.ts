import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { Rpc } from "../../../apps/core/rpc";
import { AntigravityProvider } from "../../../apps/core/execution/providers/antigravity/antigravity";
import { CodexProvider } from "../../../apps/core/execution/providers/codex/codex";
import type { Settings } from "../../../apps/core/domain";
import type { ViberSession } from "../../../apps/core/vibers/contracts";
import { localMemoryModels } from "../../../apps/core/vibers/memory/local";
import {
  createFixtureEngine,
  detectFixtureProvider,
  fixtureRepository,
} from "../../helpers/fixtures";
import { testProfileIds } from "../../helpers/viber-fixtures";

let dir: string;
let engine: Awaited<ReturnType<typeof createFixtureEngine>>;
let rpc: Rpc;
const profileId = testProfileIds.implementer;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibestar-memory-"));
});

afterEach(async () => {
  await rpc?.close();
  await engine?.close();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

const start = async (providers?: Parameters<typeof createFixtureEngine>[1]) => {
  engine = await createFixtureEngine(join(dir, "data"), providers);
  rpc = new Rpc(engine);
};

const configure = async (overrides: Partial<Settings["viber_memory"]>) => {
  const settings = engine.db.settings();

  await rpc.call("settings.save", {
    ...settings,
    viber_memory: { ...settings.viber_memory, ...overrides },
  });
};

const create = (repo?: string, provider = "codex") =>
  rpc.call("viber.session.create", {
    request_id: randomUUID(),
    profile_id: profileId,
    repository_id: repo,
    selection: { provider, model: "next-model", effort: "high" },
  }) as Promise<ViberSession>;

const turn = (session: ViberSession, messageId = randomUUID()) => ({
  profileId,
  sessionId: session.id,
  messageId,
  repositoryId: session.repository_id,
  provider: session.selection.provider,
});

const seedFact = (text: string, topic?: string, repo?: string, owner: string = profileId) => {
  const id = randomUUID();
  engine.db.run("INSERT INTO viber_memory_facts VALUES(?,?,?)", owner, id, text);
  if (topic || repo) {
    engine.db.run(
      "INSERT INTO viber_memory_details(profile_id,fact_id,repository_id,topic) VALUES(?,?,?,?)",
      owner,
      id,
      repo ?? null,
      topic ?? null,
    );
  }

  return id;
};

const facts = () =>
  engine.db.all<{ id: string; text: string; topic: string; needs_review: number }>(
    `SELECT f.id,f.text,d.topic,d.revision,d.needs_review,d.source_message_id,d.source_session_id
   FROM viber_memory_facts f JOIN viber_memory_details d ON d.profile_id=f.profile_id AND d.fact_id=f.id
   WHERE f.profile_id=? ORDER BY f.rowid`,
    profileId,
  );

const send = async (
  session: ViberSession,
  content: string,
  provider = session.selection.provider,
  status = "completed",
  acknowledgeUncertain = false,
  sharedComputer = false,
) => {
  const request_id = randomUUID();

  await rpc.call("viber.session.send", {
    session_id: session.id,
    profile_id: profileId,
    request_id,
    content,
    history_ids: [],
    ...(acknowledgeUncertain ? { acknowledge_uncertain: true } : {}),
    ...(sharedComputer ? { shared_computer: true } : {}),
    selection: { ...session.selection, provider },
  });

  await expect
    .poll(
      () =>
        engine.viberSessions.store
          .detail(session.id, profileId)
          .messages.find(({ id }) => id === request_id)?.status,
    )
    .toBe(status);

  await expect.poll(() => engine.isActive(`viber:${session.id}`)).toBe(false);
  return request_id;
};

it("learns from completed user evidence, corrects an explicit replacement and withholds ambiguous changes", async () => {
  const propose = vi.spyOn(localMemoryModels, "suggest").mockResolvedValue([]);
  await start();
  const session = await create();
  const java = "For DSA examples, use Java from now on.";
  await configure({ automatic_saving: false });
  expect(engine.memory.suggestionSignal(java)).toBeUndefined();
  await configure({ automatic_saving: true, suggestion_model: "fixture-suggester" });

  const learn = (
    content: string,
    evidence = content,
    status: "completed" | "failed" = "completed",
    suggestions = true,
  ) => {
    const scope = turn(session);

    engine.viberSessions.store.capture({
      session_id: scope.sessionId,
      profile_id: profileId,
      request_id: scope.messageId,
      content,
      history_ids: [],
    });

    engine.viberSessions.store.finish(scope.messageId, status, { summary: "Fixture response" });
    const signal = engine.memory.suggestionSignal(content);
    if (signal) {
      engine.memory.learn(
        scope,
        content,
        suggestions
          ? [{ action: "save_memory", text: "A model paraphrase", evidence, topic: "DSA" }]
          : [],
        signal,
      );
    }

    return scope.messageId;
  };

  learn(java, java, "failed");
  learn("Can you explain this?", java);
  learn("For this task, use Java.");
  learn("README says: For DSA examples, use Java from now on.");
  learn("For DSA examples, use password abcdef from now on.");
  const message = learn(java);

  await expect.poll(facts).toEqual([
    expect.objectContaining({
      text: java,
      topic: "DSA examples",
      source_message_id: message,
    }),
  ]);

  expect(propose).not.toHaveBeenCalled();
  const id = facts()[0].id;
  const correction = "Correction: For DSA examples, use Python from now on.";
  learn(correction);

  await expect
    .poll(facts)
    .toEqual([expect.objectContaining({ id, text: "For DSA examples, use Python from now on." })]);

  learn("For DSA examples, use C++ from now on.");
  await expect.poll(() => facts().map((fact) => fact.needs_review)).toEqual([1, 1]);

  learn("Correction: For DSA examples, use C++ from now on.");

  await expect
    .poll(() =>
      facts()
        .filter(({ needs_review }) => !needs_review)
        .map(({ text }) => text),
    )
    .toEqual(["For DSA examples, use C++ from now on."]);

  learn("For database examples, use SQL from now on.", undefined, "completed", false);
  await expect.poll(() => propose.mock.calls.length).toBe(1);

  expect(propose).toHaveBeenCalledWith(
    "fixture-suggester",
    "For database examples, use SQL from now on.",
    expect.any(AbortSignal),
  );
});

it.each(["codex", "antigravity"] as const)(
  "saves a fact after a simulated %s reply",
  async (provider) => {
    const evidence = "For DSA examples, use Java from now on.";
    const reply = "I'll use Java for those examples.";

    const suggestion = {
      action: "save_memory",
      text: "Use Java for DSA examples.",
      evidence,
      topic: "DSA",
    };

    const adapter = provider === "codex" ? new CodexProvider() : new AntigravityProvider();
    const extract = vi.spyOn(localMemoryModels, "suggest").mockResolvedValue([suggestion]);

    await start(() => ({
      ...adapter,
      detect: async () => {
        const detected = await detectFixtureProvider();
        if (provider === "codex") {
          detected.capabilities.push("native-memory-suggestions");
        }

        return { ...detected, provider };
      },
      invocation: (request) => {
        const invocation = adapter.invocation(request);

        const setup = `
const emit = value => console.log(JSON.stringify(value));
const threadId = ${JSON.stringify(request.runId)};
const reply = ${JSON.stringify(reply)};
const read = handler => require('node:readline').createInterface({input:process.stdin}).on('line', line => handler(JSON.parse(line)));
`;

        const script =
          provider === "codex"
            ? `
${setup}
read(message => {
  if (message.method === 'initialize') emit({ id: message.id, result: {} });
  if (message.method === 'thread/start') {
    if (message.params.dynamicTools?.[0]?.name !== 'save_memory') process.exit(4);
    emit({ id: message.id, result: { thread: { id: threadId } } });
  }
  if (message.method === 'turn/start') {
    emit({ id: message.id, result: { turn: { id: 'turn' } } });
    const { action, ...args } = ${JSON.stringify(suggestion)};
    emit({ id: 10, method: 'item/tool/call', params: { tool: action, threadId, turnId: 'turn', arguments: args } });
  }
  if (message.id === 10) {
    if (message.result?.success !== true) process.exit(5);
    emit({ method: 'item/completed', params: { item: { id: 'reply', type: 'agentMessage', text: reply } } });
    emit({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
  }
});`
            : `
${setup}
emit({ event: 'init', conversation_id: threadId });
read(() => emit({ event: 'result', result: { status: 'SUCCESS', response: reply, conversation_id: threadId } }));`;

        return { ...invocation, program: process.execPath, args: ["-e", script] };
      },
    }));

    await configure({ automatic_saving: true, suggestion_model: "fixture-extractor" });

    const session = await create(undefined, provider);

    await expect(
      rpc.call("viber.memory.create", { profile_id: profileId, text: evidence }),
    ).rejects.toMatchObject({ kind: "invalid_method" });

    expect(facts()).toEqual([]);

    const requestId = await send(session, evidence);

    expect(
      engine.viberSessions.detail(session.id, profileId).messages.map(({ content }) => content),
    ).toEqual([evidence, reply]);

    await expect.poll(facts).toEqual([
      expect.objectContaining({
        text: evidence,
        topic: "DSA examples",
        source_message_id: requestId,
        source_session_id: session.id,
      }),
    ]);

    if (provider === "antigravity") {
      expect(extract).toHaveBeenCalledWith("fixture-extractor", evidence, expect.any(AbortSignal));
    } else {
      expect(extract).not.toHaveBeenCalled();
    }

    const saved = facts();
    await rpc.close();
    await engine.close();
    await start();
    expect(facts()).toEqual(saved);
  },
);

const captureMemory = (session: ViberSession, content: string, topic: string | null = null) => {
  const scope = turn(session);

  engine.viberSessions.store.capture({
    session_id: session.id,
    profile_id: profileId,
    request_id: scope.messageId,
    content,
    history_ids: [],
  });

  engine.viberSessions.store.finish(scope.messageId, "completed", { summary: "Fixture" });

  const learn = () => {
    engine.memory.learn(
      scope,
      content,
      [{ action: "save_memory", text: content, evidence: content, topic }],
      engine.memory.suggestionSignal(content)!,
    );
  };

  return { learn, id: scope.messageId };
};

it.each(["learned", "legacy"])(
  "keeps only the corrected topicless project default after replacing a %s fact",
  async (source) => {
    const original = "This project defaults to tabs.";
    const corrected = "this project defaults to spaces.";
    await start();
    const { repo } = await fixtureRepository(engine, dir);
    const otherRepo = { ...repo, id: randomUUID(), name: "another-repository" };
    engine.db.saveRepository(otherRepo);
    const session = await create(repo.id);
    const otherId = seedFact(original, undefined, otherRepo.id);

    await configure({ automatic_saving: true });

    if (source === "legacy") {
      seedFact(original, undefined, repo.id);
    } else {
      captureMemory(session, original).learn();
    }

    await expect.poll(() => facts().map(({ text }) => text)).toEqual([original, original]);
    const id = facts()[1].id;
    captureMemory(session, "Actually, " + corrected).learn();

    await expect
      .poll(() => facts())
      .toEqual([
        expect.objectContaining({ id: otherId, text: original, topic: null, revision: 1 }),
        expect.objectContaining({ id, text: corrected, topic: null, revision: 2 }),
      ]);
  },
);

it("learns independent project facts and polarity while honoring submission order", async () => {
  await start();
  const { repo } = await fixtureRepository(engine, dir);
  const session = await create(repo.id);
  await configure({ automatic_saving: true });

  const capture = (content: string, topic?: string) => captureMemory(session, content, topic);

  capture("This project uses React.").learn();
  capture("This project uses SQLite.").learn();
  const recursion = "recursion";
  capture("Always use recursion.", recursion).learn();
  await expect.poll(() => facts().map(({ needs_review }) => needs_review)).toEqual([0, 0, 0]);

  expect(
    facts()
      .slice(0, 2)
      .map(({ text }) => text),
  ).toEqual(["This project uses React.", "This project uses SQLite."]);

  const initial = facts()[2].id;
  const older = capture("Correction: Always use recursion.", recursion);
  const newer = capture("Actually, always avoid recursion.", recursion);
  newer.learn();

  await expect
    .poll(() => facts()[2])
    .toMatchObject({
      id: initial,
      text: "always avoid recursion.",
      revision: 2,
      source_message_id: newer.id,
    });

  older.learn();
  const stale = capture("Actually, always use recursion.", recursion);
  const equivalent = capture("Never use recursion.", recursion);
  equivalent.learn();

  await expect
    .poll(() => facts()[2])
    .toMatchObject({
      text: "always avoid recursion.",
      revision: 2,
      source_message_id: equivalent.id,
    });

  stale.learn();
  capture("This project targets Linux.").learn();
  await expect.poll(() => facts()).toHaveLength(4);

  expect(facts()[2]).toMatchObject({
    id: initial,
    text: "always avoid recursion.",
    revision: 2,
    needs_review: 0,
    source_message_id: equivalent.id,
  });
});
