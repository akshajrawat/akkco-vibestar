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
    .poll(() => {
      const msg = engine.viberSessions.store
        .detail(session.id, profileId)
        .messages.find(({ id }) => id === request_id);

      return msg && { status: msg.status, error: msg.error };
    })
    .toEqual({ status, error: null });

  await expect.poll(() => engine.isActive(`viber:${session.id}`)).toBe(false);
  return request_id;
};

it("learns from completed user evidence, corrects an explicit replacement and withholds ambiguous changes", async () => {
  vi.spyOn(localMemoryModels, "identify").mockResolvedValue("dig-1");
  vi.spyOn(localMemoryModels, "embed").mockImplementation(async (input) => input.map(() => [1, 0]));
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
        [{ scope: "viber", text: "A model paraphrase", evidence, topic: "DSA" }],
        signal,
        async (candidate, existing) =>
          candidate.explicit_correction && existing[0]
            ? { decision: "update", id: existing[0].id }
            : { decision: "new" },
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

  const id = facts()[0].id;
  const correction = "Correction: For DSA examples, use Python from now on.";
  learn(correction);

  await expect
    .poll(facts)
    .toEqual([expect.objectContaining({ id, text: "For DSA examples, use Python from now on." })]);

  learn("For DSA examples, use C++ from now on.");
  await expect.poll(() => facts()).toHaveLength(2);

  learn("Correction: For DSA examples, use C++ from now on.");

  await expect
    .poll(() => facts().map(({ text }) => text))
    .toContain("For DSA examples, use C++ from now on.");
});

it.each([
  { provider: "codex", wait: true, missingRepository: false },
  { provider: "codex", wait: true, missingRepository: true },
  { provider: "codex", wait: false, missingRepository: false },
  { provider: "antigravity", wait: true, missingRepository: false },
] as const)(
  "reports the save result for $provider when waiting is $wait and missing repository is $missingRepository",
  async ({ provider, wait, missingRepository }) => {
    const preference = "For DSA examples, use Java from now on.";
    const evidence = wait ? `${preference} Save this as a Viber-wide preference.` : preference;
    const reason = "No repository is attached to this chat.";
    const reply = missingRepository ? reason : "I'll use Java for those examples.";

    const suggestion = {
      scope: missingRepository ? "repository" : "viber",
      text: "Use Java for DSA examples.",
      evidence,
      topic: "DSA",
    };

    const adapter = provider === "codex" ? new CodexProvider() : new AntigravityProvider();

    await start(() => ({
      ...adapter,
      detect: async () => {
        const detected = await detectFixtureProvider();
        return { ...detected, provider };
      },
      invocation: (request) => {
        const invocation = adapter.invocation(request);
        const socketPath = request.nativeTools?.args[1];

        const setup = `
const emit = value => console.log(JSON.stringify(value));
const { request: httpRequest } = require('node:http');
const threadId = ${JSON.stringify(request.runId)};
const reply = ${JSON.stringify(reply)};
const wait = ${JSON.stringify(wait)};
const missingRepository = ${JSON.stringify(missingRepository)};
const accepted = saved => saved.ok && (
  missingRepository ? saved.result?.outcome === "skipped" && saved.result?.reason === ${JSON.stringify(reason)}
  : wait ? saved.result?.outcome === "saved" : saved.result?.queued === true
);
const socketPath = ${JSON.stringify(socketPath)};
const callSaveMemory = () => new Promise((resolve, reject) => {
  const req = httpRequest({ socketPath, method: 'POST', path: '/' }, res => {
    let body = '';
    res.on('data', chunk => { body += chunk; });
    res.on('end', () => resolve(JSON.parse(body)));
  });
  req.on('error', reject);
  req.end(JSON.stringify({ name: 'save_memory', arguments: ${JSON.stringify(suggestion)} }));
});
const read = handler => require('node:readline').createInterface({input:process.stdin}).on('line', line => handler(JSON.parse(line)));
`;

        const script =
          provider === "codex"
            ? `
${setup}
read(async message => {
  if (message.method === 'initialize') emit({ id: message.id, result: {} });
  if (message.method === 'thread/start') {
    if (message.params.dynamicTools) process.exit(4);
    emit({ id: message.id, result: { thread: { id: threadId } } });
  }
  if (message.method === 'turn/start') {
    emit({ id: message.id, result: { turn: { id: 'turn' } } });
    const saved = await callSaveMemory();
    if (!accepted(saved)) process.exit(5);
    emit({ method: 'item/completed', params: { item: { id: 'reply', type: 'agentMessage', text: reply } } });
    emit({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
  }
});`
            : `
${setup}
emit({ event: 'init', conversation_id: threadId });
read(async () => {
  const saved = await callSaveMemory();
  if (!accepted(saved)) process.exit(5);
  emit({ event: 'result', result: { status: 'SUCCESS', response: reply, conversation_id: threadId } });
});`;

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

    const firstResult = engine.db.all<{ status: string }>(
      `SELECT json_extract(e.data,'$.status') AS status FROM utility_events e
       JOIN utility_runs r ON r.id=e.run_id WHERE r.viber_message_id=?
       AND (e.kind='context.activity' AND json_extract(e.data,'$.status')='completed' OR e.kind='message')
       ORDER BY e.id LIMIT 1`,
      requestId,
    )[0];

    if (wait && !missingRepository) {
      expect(firstResult?.status).toBe("completed");
    }

    expect(
      engine.viberSessions.detail(session.id, profileId).messages.map(({ content }) => content),
    ).toEqual([evidence, reply]);

    if (missingRepository) {
      expect(facts()).toEqual([]);
      return;
    }

    await expect.poll(facts).toEqual([
      expect.objectContaining({
        text: preference,
        topic: "DSA examples",
        source_message_id: requestId,
        source_session_id: session.id,
      }),
    ]);

    const saved = facts();
    await rpc.close();
    await engine.close();
    await start();
    expect(facts()).toEqual(saved);
  },
);

const captureMemory = (
  session: ViberSession,
  content: string,
  topic: string | null = null,
  compare?: Parameters<typeof engine.memory.learn>[4],
) => {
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
      [{ scope: "repository", text: content, evidence: content, topic }],
      engine.memory.suggestionSignal(content)!,
      compare,
    );
  };

  return { learn, id: scope.messageId };
};

it.each(["learned", "legacy"])(
  "keeps only the corrected topicless project default after replacing a %s fact",
  async (source) => {
    vi.spyOn(localMemoryModels, "identify").mockResolvedValue("dig-1");

    vi.spyOn(localMemoryModels, "embed").mockImplementation(async (input) =>
      input.map(() => [1, 0]),
    );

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

    captureMemory(session, "Actually, " + corrected, null, async (candidate, existing) =>
      candidate.explicit_correction && existing[0]
        ? { decision: "update", id: existing[0].id }
        : { decision: "new" },
    ).learn();

    await expect
      .poll(() => facts())
      .toEqual([
        expect.objectContaining({ id: otherId, text: original, topic: null, revision: 1 }),
        expect.objectContaining({ id, text: corrected, topic: null, revision: 2 }),
      ]);
  },
);

it("learns independent project facts and polarity while honoring submission order", async () => {
  vi.spyOn(localMemoryModels, "identify").mockResolvedValue("dig-1");

  vi.spyOn(localMemoryModels, "embed").mockImplementation(async (input) =>
    input.map((text) =>
      text.toLowerCase().includes("recursion")
        ? [1, 0, 0, 0]
        : text.toLowerCase().includes("react")
          ? [0, 1, 0, 0]
          : text.toLowerCase().includes("sqlite")
            ? [0, 0, 1, 0]
            : [0, 0, 0, 1],
    ),
  );

  await start();
  const { repo } = await fixtureRepository(engine, dir);
  const session = await create(repo.id);
  await configure({ automatic_saving: true });

  const compare: Parameters<typeof engine.memory.learn>[4] = async (candidate, existing) => {
    if (
      candidate.text.toLowerCase().includes("always use recursion") &&
      existing.some(({ text }) => text.toLowerCase().includes("always avoid recursion"))
    ) {
      return { decision: "duplicate" };
    }

    if (candidate.explicit_correction && existing[0]) {
      return { decision: "update", id: existing[0].id };
    }

    if (
      candidate.text.toLowerCase().includes("never use recursion") &&
      existing.some(({ text }) => text.toLowerCase().includes("always avoid recursion"))
    ) {
      return { decision: "duplicate" };
    }

    return { decision: "new" };
  };

  const capture = (content: string, topic?: string) =>
    captureMemory(session, content, topic ?? null, compare);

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
      source_message_id: newer.id,
    });

  stale.learn();
  capture("This project targets Linux.").learn();
  await expect.poll(() => facts()).toHaveLength(4);

  expect(facts()[2]).toMatchObject({
    id: initial,
    text: "always avoid recursion.",
    revision: 2,
    needs_review: 0,
    source_message_id: newer.id,
  });
});
