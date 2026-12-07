import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import BetterSqlite3 from "better-sqlite3";
import { afterEach, expect, it } from "vitest";

import { Engine } from "../../../apps/core/execution/engine";
import { VIBESTAR_DB_NAME } from "../../../apps/core/storage/contracts";
import { baselineSchema } from "../../../apps/core/storage/schema";
import { viberProfile, createTestProfiles, testProfileIds } from "../../helpers/viber-fixtures";

const timestamp = "2026-01-01T00:00:00.000Z";
const legacyVersions = [0, 45, 46, 47, 48, 49];

let testDirs: string[] = [];

const createDataRoot = async () => {
  const root = await mkdtemp(join(tmpdir(), "vibestar-teams-migration-"));
  testDirs.push(root);
  await mkdir(join(root, "state"), { recursive: true, mode: 0o700 });

  return root;
};

const tableNames = (engine: Engine) =>
  engine.db
    .all<{ name: string }>(
      "SELECT name FROM pragma_table_list WHERE type IN ('table','virtual') AND name LIKE 'viber_team%' ORDER BY name",
    )
    .map(({ name }) => name);

const seedProfile = (sqlite: BetterSqlite3.Database) => {
  sqlite
    .prepare("INSERT INTO agent_profiles VALUES(?,?,?,?)")
    .run(viberProfile.id, 1, timestamp, timestamp);

  sqlite
    .prepare("INSERT INTO agent_profile_revisions VALUES(?,?,?,?)")
    .run(viberProfile.id, 1, JSON.stringify(viberProfile), timestamp);
};

const seedPrivateViberRows = (sqlite: BetterSqlite3.Database, sessionId: string) => {
  seedProfile(sqlite);

  sqlite
    .prepare(
      "INSERT INTO viber_sessions(id,profile_id,title,selection,configuration,created_at,updated_at) VALUES(?,?,?,?,?,?,?)",
    )
    .run(sessionId, viberProfile.id, "Private chat", "{}", "{}", timestamp, timestamp);

  sqlite
    .prepare(
      "INSERT INTO viber_messages(id,session_id,role,content,status,created_at) VALUES(?,?,?,?,?,?)",
    )
    .run(randomUUID(), sessionId, "user", "PRIVATE_MESSAGE_SENTINEL", "completed", timestamp);

  sqlite
    .prepare("INSERT INTO viber_memory_facts(profile_id,id,text) VALUES(?,?,?)")
    .run(viberProfile.id, randomUUID(), "PRIVATE_MEMORY_SENTINEL");
};

/** Draft-team databases predate memory documents and still hold saved memory facts. */
const legacyMemorySchema = `
CREATE TABLE viber_memory_facts(
  profile_id TEXT NOT NULL REFERENCES agent_profiles(id),
  id TEXT NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY(profile_id, id)
);
CREATE TABLE viber_memory_details(
  profile_id TEXT NOT NULL,
  fact_id TEXT NOT NULL,
  repository_id TEXT,
  PRIMARY KEY(profile_id, fact_id)
);
CREATE TABLE viber_memory_private_runs(run_id TEXT PRIMARY KEY);
DROP TABLE viber_memory_documents;
`;

const legacyTeamSchema = `
CREATE TABLE viber_teams (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE viber_team_members (
  team_id TEXT NOT NULL REFERENCES viber_teams(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL REFERENCES agent_profiles(id) ON DELETE CASCADE,
  added_at TEXT NOT NULL,
  PRIMARY KEY(team_id, profile_id)
);
CREATE INDEX viber_team_members_profile ON viber_team_members(profile_id);

CREATE TABLE viber_team_handoffs (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES viber_teams(id) ON DELETE CASCADE,
  source_profile_id TEXT NOT NULL REFERENCES agent_profiles(id) ON DELETE CASCADE,
  target_profile_id TEXT NOT NULL REFERENCES agent_profiles(id) ON DELETE CASCADE,
  source_session_id TEXT NOT NULL REFERENCES viber_sessions(id) ON DELETE CASCADE,
  target_session_id TEXT NOT NULL REFERENCES viber_sessions(id) ON DELETE CASCADE,
  target_message_id TEXT REFERENCES viber_messages(id) ON DELETE SET NULL,
  context_snapshot TEXT NOT NULL,
  instruction TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('prepared', 'dispatched', 'completed', 'cancelled', 'failed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  error TEXT
);
`;

afterEach(async () => {
  for (const dir of testDirs) {
    await rm(dir, { recursive: true, force: true });
  }

  testDirs = [];
});

it("migrates draft team metadata and drops handoff-only tables while preserving private rows", async () => {
  const root = await createDataRoot();
  const path = join(root, "state", VIBESTAR_DB_NAME);
  const teamId = randomUUID();
  const sessionId = randomUUID();
  const sqlite = new BetterSqlite3(path);

  try {
    sqlite.pragma("foreign_keys = 0");
    sqlite.exec(baselineSchema);
    sqlite.exec(legacyMemorySchema);
    sqlite.exec(legacyTeamSchema);
    seedPrivateViberRows(sqlite, sessionId);

    sqlite
      .prepare("INSERT INTO viber_teams VALUES(?,?,?,?,?)")
      .run(teamId, "Draft Team", "Preserved description", timestamp, timestamp);

    sqlite
      .prepare("INSERT INTO viber_team_members VALUES(?,?,?)")
      .run(teamId, viberProfile.id, timestamp);

    sqlite
      .prepare("INSERT INTO viber_team_handoffs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(
        randomUUID(),
        teamId,
        viberProfile.id,
        viberProfile.id,
        sessionId,
        sessionId,
        null,
        "PRIVATE_HANDOFF_SENTINEL",
        "PRIVATE_HANDOFF_SENTINEL",
        "completed",
        timestamp,
        timestamp,
        null,
      );

    for (const version of legacyVersions) {
      sqlite.prepare("INSERT INTO schema_migrations VALUES(?,?)").run(version, timestamp);
    }
  } finally {
    sqlite.close();
  }

  const stalePath = `${path}.before-teams-draft`;
  const live = new BetterSqlite3(path);
  await live.backup(stalePath);
  await chmod(stalePath, 0o600);
  live.prepare("UPDATE viber_team_handoffs SET instruction='NEWER_INSTRUCTION'").run();
  live.close();

  const engine = await Engine.create(root);
  const backupPath = `${stalePath}-2`;

  try {
    if (process.platform !== "win32") {
      expect((await lstat(backupPath)).mode & 0o777).toBe(0o600);
    }

    const backup = new BetterSqlite3(backupPath, { readonly: true, fileMustExist: true });
    try {
      expect(backup.pragma("quick_check", { simple: true })).toBe("ok");

      expect(backup.prepare("SELECT profile_id FROM viber_team_members").all()).toEqual([
        { profile_id: viberProfile.id },
      ]);

      expect(backup.prepare("SELECT context_snapshot FROM viber_team_handoffs").all()).toEqual([
        { context_snapshot: "PRIVATE_HANDOFF_SENTINEL" },
      ]);

      const stale = new BetterSqlite3(stalePath, { readonly: true, fileMustExist: true });
      const instruction = "SELECT instruction FROM viber_team_handoffs";
      expect(stale.prepare(instruction).pluck().get()).toBe("PRIVATE_HANDOFF_SENTINEL");
      stale.close();
      expect(backup.prepare(instruction).pluck().get()).toBe("NEWER_INSTRUCTION");
    } finally {
      backup.close();
    }

    expect(engine.db.all("SELECT version FROM schema_migrations")).toEqual([{ version: 0 }]);

    expect(tableNames(engine)).toEqual([
      "viber_team_messages",
      "viber_team_messages_fts",
      "viber_team_participants",
      "viber_team_removals",
      "viber_team_threads",
      "viber_teams",
    ]);

    expect(
      engine.db
        .all<{ name: string }>("SELECT name FROM pragma_table_info('viber_teams')")
        .map(({ name }) => name),
    ).toContain("logo");

    expect(engine.teams.store.list()).toMatchObject([
      {
        id: teamId,
        name: "Draft Team",
        description: "Preserved description",
        logo: null,
        chief_id: null,
        participants: [],
        latest_message: null,
      },
    ]);

    expect(engine.db.all("SELECT content FROM viber_messages")).toEqual([
      { content: "PRIVATE_MESSAGE_SENTINEL" },
    ]);

    expect(engine.db.all("SELECT content FROM viber_memory_documents")).toEqual([
      { content: "- PRIVATE_MEMORY_SENTINEL" },
    ]);

    expect(engine.db.all("SELECT id FROM viber_sessions")).toEqual([{ id: sessionId }]);
    expect(engine.db.all("PRAGMA foreign_key_check")).toEqual([]);
  } finally {
    await engine.close();
  }

  expect((await lstat(backupPath)).size).toBeGreaterThan(0);
});

it("adds current team tables to a draft schema-0 database that has no team data", async () => {
  const root = await createDataRoot();
  const path = join(root, "state", VIBESTAR_DB_NAME);
  const sqlite = new BetterSqlite3(path);

  try {
    sqlite.exec(baselineSchema);
    sqlite.prepare("INSERT INTO schema_migrations VALUES(?,?)").run(0, timestamp);
  } finally {
    sqlite.close();
  }

  const engine = await Engine.create(root);

  try {
    expect(engine.db.all("SELECT version FROM schema_migrations")).toEqual([{ version: 0 }]);

    expect(tableNames(engine)).toEqual([
      "viber_team_messages",
      "viber_team_messages_fts",
      "viber_team_participants",
      "viber_team_removals",
      "viber_team_threads",
      "viber_teams",
    ]);

    expect(engine.teams.store.list()).toEqual([]);
    createTestProfiles(engine.db);

    const id = randomUUID();

    expect(
      engine.teams.store.save({
        id,
        name: "Fresh Team",
        description: "",
        participant_ids: [testProfileIds.implementer, testProfileIds.reviewer],
        logo: null,
        chief_id: null,
      }),
    ).toMatchObject({
      id,
      name: "Fresh Team",
      participants: [
        { profile_id: testProfileIds.implementer, name: "Implementer" },
        { profile_id: testProfileIds.reviewer, name: "Reviewer" },
      ],
    });

    expect(engine.db.all("PRAGMA foreign_key_check")).toEqual([]);
  } finally {
    await engine.close();
  }
});
