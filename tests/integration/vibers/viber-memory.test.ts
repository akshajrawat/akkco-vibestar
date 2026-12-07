import type { ViberSchedule } from "../../../apps/core/scheduling/contracts";
import { randomUUID } from "node:crypto";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import BetterSqlite3 from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";

import { Rpc } from "../../../apps/core/rpc";
import { Database } from "../../../apps/core/storage/database";
import { CodexProvider } from "../../../apps/core/execution/providers/codex/codex";
import type { AgentRunRequest } from "../../../apps/core/execution/providers/contracts";
import { searchHistory } from "../../../apps/core/vibers/continuity/history-search";
import type { ViberSession } from "../../../apps/core/vibers/contracts";
import { createFixtureEngine, detectFixtureProvider } from "../../helpers/fixtures";
import { createTestProfiles, testProfileIds } from "../../helpers/viber-fixtures";

const profileId = testProfileIds.implementer;
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibestar-memory-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Answers chat turns and, for memory turns, returns a document listing what the user said. */
class MemoryProvider extends CodexProvider {
  detect = detectFixtureProvider;

  readonly requests: AgentRunRequest[] = [];

  invocation = (request: AgentRunRequest) => {
    this.requests.push(request);
    const memoryTurn = Boolean(request.systemInstructions?.includes("long-term memory document"));

    const text = memoryTurn
      ? JSON.stringify({
          document: (
            JSON.parse(request.prompt) as { conversations: { role: string; text: string }[] }
          ).conversations
            .filter(({ role }) => role === "user")
            .map(({ text }) => `- ${text}`)
            .join("\n"),
        })
      : "Done.";

    return {
      program: process.execPath,
      input: "",
      args: [
        "-e",
        `console.log(JSON.stringify({type:'thread.started',thread_id:${JSON.stringify(request.conversation?.threadId || request.runId)}}));
         console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(text)}}}));
         console.log(JSON.stringify({type:'turn.completed'}));`,
      ],
    };
  };
}

it("turns saved facts into memory documents, drops the fact tables and keeps history search writable", async () => {
  const path = join(dir, "core.sqlite");
  const created = await Database.open(path);
  createTestProfiles(created);
  created.close();

  // Recreate the fact-based memory schema, including a history trigger that depends on it.
  const legacy = new BetterSqlite3(path);
  const repository = randomUUID();

  legacy.exec(`
    DROP TABLE viber_memory_documents;
    CREATE TABLE viber_memory_facts(profile_id TEXT NOT NULL REFERENCES agent_profiles(id), id TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY(profile_id,id));
    CREATE TABLE viber_memory_details(profile_id TEXT NOT NULL, fact_id TEXT NOT NULL, repository_id TEXT, topic TEXT, revision INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(profile_id,fact_id));
    CREATE TABLE viber_memory_vectors(profile_id TEXT NOT NULL, fact_id TEXT NOT NULL, vector BLOB);
    CREATE TABLE viber_memory_shares(profile_id TEXT NOT NULL, fact_id TEXT NOT NULL);
    CREATE TABLE viber_memory_private_runs(run_id TEXT PRIMARY KEY);
    DROP TRIGGER viber_messages_fts_insert;
    CREATE TRIGGER viber_messages_fts_insert AFTER INSERT ON viber_messages
      WHEN NOT EXISTS (SELECT 1 FROM viber_memory_private_runs WHERE run_id=NEW.run_id) BEGIN
      INSERT INTO viber_messages_fts(rowid,content,message_id) VALUES(NEW.rowid,NEW.content,NEW.id);
    END;
    CREATE TRIGGER viber_messages_fts_private AFTER INSERT ON viber_memory_private_runs BEGIN
      DELETE FROM viber_messages_fts WHERE rowid IN (SELECT rowid FROM viber_messages WHERE run_id=NEW.run_id);
    END;
  `);

  legacy
    .prepare("INSERT INTO repositories(id,owner,name,data) VALUES(?,?,?,?)")
    .run(repository, "acme", "api", "{}");

  const fact = legacy.prepare("INSERT INTO viber_memory_facts VALUES(?,?,?)");
  fact.run(profileId, "f1", "Prefers concise answers");
  fact.run(profileId, "f2", "Deploys from main\nRuns migrations first");
  fact.run(testProfileIds.reviewer, "f3", "Retired fact");

  legacy
    .prepare("INSERT INTO viber_memory_details(profile_id,fact_id,repository_id) VALUES(?,?,?)")
    .run(profileId, "f2", repository);

  legacy
    .prepare("INSERT INTO retired_viber_profiles(profile_id) VALUES(?)")
    .run(testProfileIds.reviewer);

  legacy.close();

  const migrated = await Database.open(path);
  await access(`${path}.before-memory-documents`);

  expect(
    migrated.all(
      "SELECT profile_id,content,revision,updated_by,scanned_through FROM viber_memory_documents",
    ),
  ).toEqual([
    {
      profile_id: profileId,
      content:
        "- Prefers concise answers\n- acme/api: Deploys from main\n- acme/api: Runs migrations first",
      revision: 1,
      updated_by: "cycle",
      scanned_through: 0,
    },
  ]);

  expect(
    migrated.all(
      "SELECT name FROM sqlite_schema WHERE name LIKE 'viber_memory_%' OR sql LIKE '%viber_memory_private_runs%' ORDER BY name",
    ),
  ).toEqual([{ name: "viber_memory_documents" }]);

  migrated.close();

  const reopened = await Database.open(path);
  const session = randomUUID();
  const now = new Date().toISOString();

  reopened.run(
    `INSERT INTO viber_sessions(id,profile_id,title,selection,configuration,created_at,updated_at)
     VALUES(?,?,'Chat',?,'{}',?,?)`,
    session,
    profileId,
    JSON.stringify({ provider: "codex", model: "next-model", effort: "high" }),
    now,
    now,
  );

  reopened.run(
    "INSERT INTO viber_messages(id,session_id,role,content,status,created_at) VALUES('m1',?,'user','quasar draft','pending',?)",
    session,
    now,
  );

  reopened.run("UPDATE viber_messages SET status='completed' WHERE id='m1'");

  const scope = {
    sessionId: session,
    profileId,
    repositoryId: null,
    before: 1_000_000,
    currentSessionOnly: true,
  };

  expect(searchHistory(reopened, scope, "quasar", 0, 5).map(({ id }) => id)).toEqual(["m1"]);
  reopened.close();
});

it("edits, syncs and injects a Viber's memory document through the RPC surface", async () => {
  const provider = new MemoryProvider();
  const engine = await createFixtureEngine(join(dir, "data"), () => provider);
  const rpc = new Rpc(engine);
  try {
    await expect(rpc.call("viber.memory.get", { profile_id: profileId })).resolves.toEqual({
      content: "",
      revision: 0,
      updated_at: null,
      updated_by: null,
    });

    // The startup run had no conversations to fold in, so it used no model.
    await expect
      .poll(() =>
        (rpc.call("viber.memory.status", {}) as Promise<{ last_run_at: string | null }>).then(
          ({ last_run_at }) => last_run_at,
        ),
      )
      .not.toBeNull();

    expect(provider.requests).toEqual([]);

    const session = (await rpc.call("viber.session.create", {
      request_id: randomUUID(),
      profile_id: profileId,
      selection: { provider: "codex", model: "next-model", effort: "high" },
    })) as ViberSession;

    const send = async (content: string) => {
      const request_id = randomUUID();

      await rpc.call("viber.session.send", {
        session_id: session.id,
        profile_id: profileId,
        request_id,
        content,
        history_ids: [],
      });

      await expect
        .poll(
          () =>
            engine.viberSessions.store
              .detail(session.id, profileId)
              .messages.find(({ id }) => id === request_id)?.status,
        )
        .toBe("completed");
    };

    await send("Remember that releases ship on Fridays.");
    expect(provider.requests.at(-1)?.systemInstructions).not.toContain("<viber_memory>");

    await expect(rpc.call("viber.memory.sync", {})).resolves.toMatchObject({ running: true });

    await expect
      .poll(() => engine.memory.documents.get(profileId).content)
      .toBe("- Remember that releases ship on Fridays.");

    const memoryTurn = provider.requests.at(-1)!;
    expect(memoryTurn).toMatchObject({ access: "read-only", background: true });
    expect(JSON.parse(memoryTurn.prompt)).toMatchObject({ current_document: "" });
    await expect.poll(() => engine.memory.status().running).toBe(false);

    const document = (await rpc.call("viber.memory.get", { profile_id: profileId })) as {
      revision: number;
    };

    expect(document).toMatchObject({ revision: 1, updated_by: "cycle" });

    await expect(
      rpc.call("viber.memory.update", {
        profile_id: profileId,
        content: "- Releases ship on Fridays.\n- Prefers short replies.",
        revision: document.revision,
      }),
    ).resolves.toMatchObject({ revision: 2, updated_by: "user" });

    await expect(
      rpc.call("viber.memory.update", { profile_id: profileId, content: "- Stale", revision: 1 }),
    ).rejects.toMatchObject({ kind: "conflict" });

    await send("What day do releases ship?");

    expect(provider.requests.at(-1)?.systemInstructions).toContain(
      "<viber_memory>\n- Releases ship on Fridays.\n- Prefers short replies.\n</viber_memory>",
    );

    const settings = engine.db.settings();

    await rpc.call("settings.save", {
      ...settings,
      viber_memory: { ...settings.viber_memory, enabled: false },
    });

    await expect(rpc.call("viber.memory.sync", {})).rejects.toMatchObject({
      kind: "memory_disabled",
    });

    await send("And deployments?");
    expect(provider.requests.at(-1)?.systemInstructions).not.toContain("<viber_memory>");

    await rpc.call("profile.delete", { profile_id: profileId, confirmed: true });

    expect(
      engine.db.all("SELECT 1 FROM viber_memory_documents WHERE profile_id=?", profileId),
    ).toEqual([]);

    await expect(
      rpc.call("viber.memory.update", { profile_id: profileId, content: "- Late", revision: 0 }),
    ).rejects.toMatchObject({ kind: "not_found" });
  } finally {
    await rpc.close();
    await engine.close();
  }
});

it("handles deleted repositories and oversized legacy facts during migration, and enforces the startup gate", async () => {
  const path = join(dir, "legacy.sqlite");
  const created = await Database.open(path);
  createTestProfiles(created);
  created.close();

  const legacy = new BetterSqlite3(path);
  const missingRepo = randomUUID();
  const oversized = "x".repeat(17 * 1024);

  legacy.exec(`
    DROP TABLE viber_memory_documents;
    CREATE TABLE viber_memory_facts(profile_id TEXT NOT NULL REFERENCES agent_profiles(id), id TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY(profile_id,id));
    CREATE TABLE viber_memory_details(profile_id TEXT NOT NULL, fact_id TEXT NOT NULL, repository_id TEXT, topic TEXT, revision INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(profile_id,fact_id));
    CREATE TABLE viber_memory_vectors(profile_id TEXT NOT NULL, fact_id TEXT NOT NULL, vector BLOB);
    CREATE TABLE viber_memory_shares(profile_id TEXT NOT NULL, fact_id TEXT NOT NULL);
    CREATE TABLE viber_memory_private_runs(run_id TEXT PRIMARY KEY);
  `);

  legacy
    .prepare("INSERT INTO viber_memory_facts VALUES(?,?,?)")
    .run(profileId, "f1", "Uses deleted repo");

  legacy
    .prepare("INSERT INTO viber_memory_details(profile_id,fact_id,repository_id) VALUES(?,?,?)")
    .run(profileId, "f1", missingRepo);

  legacy
    .prepare("INSERT INTO viber_memory_facts VALUES(?,?,?)")
    .run(testProfileIds.reviewer, "f2", oversized);

  legacy.close();

  const migrated = await Database.open(path);

  expect(
    migrated.all("SELECT profile_id,content FROM viber_memory_documents ORDER BY profile_id"),
  ).toEqual(
    expect.arrayContaining([
      { profile_id: profileId, content: "- Repository-specific: Uses deleted repo" },
      { profile_id: testProfileIds.reviewer, content: `- ${oversized}` },
    ]),
  );

  migrated.close();

  // A database lacking both the pre-migration marker and viber_memory_documents is rejected.
  const brokenPath = join(dir, "broken.sqlite");
  const broken = await Database.open(brokenPath);
  broken.close();
  const raw = new BetterSqlite3(brokenPath);
  raw.exec("DROP TABLE viber_memory_documents;");
  raw.close();

  await expect(Database.open(brokenPath)).rejects.toMatchObject({ kind: "migration" });
});

it("injects memory only into direct turns and fails when the configured memory model is disabled", async () => {
  const provider = new MemoryProvider();
  const engine = await createFixtureEngine(join(dir, "direct-only"), () => provider);
  const rpc = new Rpc(engine);
  try {
    await expect
      .poll(() =>
        (rpc.call("viber.memory.status", {}) as Promise<{ last_run_at: string | null }>).then(
          ({ last_run_at }) => last_run_at,
        ),
      )
      .not.toBeNull();

    await rpc.call("viber.memory.update", {
      profile_id: profileId,
      content: "- Always run vitest",
      revision: 0,
    });

    const session = (await rpc.call("viber.session.create", {
      request_id: randomUUID(),
      profile_id: profileId,
      selection: { provider: "codex", model: "next-model", effort: "high" },
    })) as ViberSession;

    // Scheduled instruction run must not inject <viber_memory>.
    const schedule: ViberSchedule = {
      id: randomUUID(),
      name: "Nightly",
      instructions: "Check status",
      task: { kind: "instruction" },
      cadence: { kind: "interval", minutes: 5 },
      timezone: "UTC",
      error: null,
      last_run_at: null,
      next_run_at: null,
      status: "active",
    };

    const scheduledRequests = provider.requests.length;

    // The fixture provider returns no schedule verification, so the run fails after dispatch.
    await expect(
      engine.viberSessions.runScheduledInstruction(
        profileId,
        session.id,
        schedule,
        null,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ kind: "unverified" });

    expect(provider.requests.length).toBe(scheduledRequests + 1);
    expect(provider.requests.at(-1)?.systemInstructions ?? "").not.toContain("<viber_memory>");

    // Delegated turn (delivered via delegation) must not inject <viber_memory>.
    const delegatedMessageId = randomUUID();

    engine.viberSessions.deliver(
      {
        session_id: session.id,
        profile_id: profileId,
        request_id: delegatedMessageId,
        content: "Delegated task",
        history_ids: [],
      },
      { framing: "Delegated from Reviewer." },
    );

    await expect
      .poll(
        () =>
          engine.viberSessions.store
            .detail(session.id, profileId)
            .messages.find(({ id }) => id === delegatedMessageId)?.status,
      )
      .toBe("completed");

    expect(provider.requests.at(-1)?.systemInstructions).not.toContain("<viber_memory>");

    // Explicitly configured memory model on a disabled provider fails rather than switching.
    const settings = engine.db.settings();

    await rpc.call("settings.save", {
      ...settings,
      disabled_providers: ["codex"],
      viber_memory: {
        ...settings.viber_memory,
        model: { provider: "codex", model: "next-model", effort: "high" },
      },
    });

    const beforeRequests = provider.requests.length;
    await rpc.call("viber.memory.sync", {});
    await expect.poll(() => engine.memory.status().running).toBe(false);

    expect(engine.memory.status().last_error).toBe(
      "Codex is disabled. Enable it in Settings → AI Providers, or choose another provider.",
    );

    expect(provider.requests.length).toBe(beforeRequests);
  } finally {
    await rpc.close();
    await engine.close();
  }
});
