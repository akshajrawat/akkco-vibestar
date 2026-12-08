import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import BetterSqlite3 from "better-sqlite3";
import { afterEach, expect, it } from "vitest";

import { Engine } from "../../../apps/core/execution/engine";
import { VIBESTAR_DB_NAME } from "../../../apps/core/storage/contracts";
import { viberSnapshotKeyPath } from "../../../apps/core/storage/viber-snapshots";
import { exists } from "../../../apps/core/workspace/paths";

let testDirs: string[] = [];

const createTempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), "vibestar-test-baseline-"));
  testDirs.push(dir);
  return dir;
};

afterEach(async () => {
  for (const dir of testDirs) {
    await rm(dir, { recursive: true, force: true });
  }

  testDirs = [];
});

it("initializes a valid schema 0 database and preserves it across restart", async () => {
  const root = await createTempDir();
  let engine = await Engine.create(root);
  let baseline: { version: number; applied_at: string }[];

  try {
    expect(await exists(join(root, "state", VIBESTAR_DB_NAME))).toBe(true);
    baseline = engine.db.all("SELECT version, applied_at FROM schema_migrations");
    expect(baseline).toEqual([{ version: 0, applied_at: expect.any(String) }]);
    expect(engine.db.all("PRAGMA user_version")).toEqual([{ user_version: 0 }]);
    expect(engine.db.all("PRAGMA foreign_key_check")).toEqual([]);

    engine.db.saveSettings({
      ...engine.db.displaySettings(),
      default_editor: "code",
    });
  } finally {
    await engine.close();
  }

  // Reopen engine on the exact same root
  engine = await Engine.create(root);

  try {
    const settings = engine.db.displaySettings();
    expect(settings.default_editor).toBe("code");
    expect(engine.db.all("SELECT version, applied_at FROM schema_migrations")).toEqual(baseline);

    expect(await exists(join(root, "state", VIBESTAR_DB_NAME))).toBe(true);
  } finally {
    await engine.close();
  }
});

it.each([
  { versions: [0], userVersion: 0, label: "a schema 0 database missing baseline tables" },
  {
    versions: [0, 45, 46, 47, 48],
    userVersion: 0,
    label: "a database with other recorded versions",
  },
  { versions: [], userVersion: 48, label: "an empty database with a nonzero SQLite version" },
])("rejects $label without modifying the database", async ({ versions, userVersion }) => {
  const root = await createTempDir();
  const stateDir = join(root, "state");
  await mkdir(stateDir);
  const path = join(stateDir, VIBESTAR_DB_NAME);
  const sqlite = new BetterSqlite3(path);

  try {
    sqlite.pragma(`user_version = ${userVersion}`);
    if (versions.length) {
      sqlite.exec(`
        CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
        CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO settings VALUES('example', 'keep this data');
      `);

      for (const version of versions) {
        sqlite.prepare("INSERT INTO schema_migrations VALUES(?, CURRENT_TIMESTAMP)").run(version);
      }
    }
  } finally {
    sqlite.close();
  }

  const original = await readFile(path);

  await expect(Engine.create(root)).rejects.toMatchObject({
    kind: "migration",
    message: expect.stringContaining(
      `recorded versions: ${versions.join(", ") || "none"}, SQLite user_version: ${userVersion}`,
    ),
  });

  expect(await readFile(path)).toEqual(original);
  expect(await exists(viberSnapshotKeyPath(path))).toBe(false);
});

it.each(["", "-wal", "-shm", "-journal"])(
  "rejects unsafe active database paths with suffix %j",
  async (suffix) => {
    const root = await createTempDir();
    const stateDir = join(root, "state");
    await mkdir(stateDir, { recursive: true, mode: 0o700 });

    const path = join(stateDir, `${VIBESTAR_DB_NAME}${suffix}`);
    const target = join(root, "target.sqlite");
    await symlink(target, path);

    await expect(Engine.create(root)).rejects.toThrow(
      /must be a regular non-symlink file without hard links/,
    );

    await writeFile(target, "");

    await expect(Engine.create(root)).rejects.toThrow(
      /must be a regular non-symlink file without hard links/,
    );

    await rm(path);
    await mkdir(path, { mode: 0o700 });

    await expect(Engine.create(root)).rejects.toThrow(
      /must be a regular non-symlink file without hard links/,
    );

    await rm(path, { recursive: true });
    await link(target, path);

    await expect(Engine.create(root)).rejects.toThrow(
      /must be a regular non-symlink file without hard links/,
    );
  },
);

it("creates every table, index and trigger from the baseline on a fresh database", async () => {
  const root = await createTempDir();
  const engine = await Engine.create(root);

  try {
    const names = (type: string) =>
      engine.db
        .all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type=? ORDER BY name", type)
        .map(({ name }) => name);

    expect(names("table")).toEqual(
      expect.arrayContaining([
        "viber_memory_documents",
        "viber_teams",
        "viber_team_threads",
        "viber_schedules",
        "viber_delegations",
        "shared_computer",
        "viber_messages_fts",
        "viber_team_messages_fts",
      ]),
    );

    expect(names("table")).not.toEqual(expect.arrayContaining(["viber_opencode_profiles"]));

    expect(names("index")).toEqual(
      expect.arrayContaining([
        "utility_events_run",
        "viber_delegation_target",
        "viber_delegation_resume",
        "viber_schedule_due",
      ]),
    );

    expect(names("trigger")).toEqual(
      expect.arrayContaining([
        "viber_messages_fts_insert",
        "viber_messages_fts_update",
        "viber_messages_fts_delete",
        "viber_team_messages_fts_insert",
        "viber_team_messages_fts_update",
        "viber_team_messages_fts_delete",
      ]),
    );

    expect(
      engine.db.all(
        "SELECT name FROM pragma_table_info('viber_sessions') WHERE name LIKE 'opencode%'",
      ),
    ).toEqual([]);
  } finally {
    await engine.close();
  }
});
