import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import BetterSqlite3 from "better-sqlite3";
import { afterEach, expect, it } from "vitest";

import { Engine } from "../../../apps/core/execution/engine";
import { dataRootChoice } from "../../../apps/core/storage/bootstrap";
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
  { versions: [0], userVersion: 0, label: "an older schema 0" },
  { versions: [0, 45, 46, 47, 48], userVersion: 0, label: "the previous versioned schema" },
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

it("pauses startup and throws clear error if interrupted migration journal is detected", async () => {
  const root = await createTempDir();
  const runtimeDir = join(root, "runtime");
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });

  await writeFile(
    join(runtimeDir, "migration-pending.json"),
    JSON.stringify({ source: "/old", target: root }),
    "utf8",
  );

  await expect(dataRootChoice(root, root)).rejects.toThrow(
    /An interrupted migration needs recovery/,
  );
});

it("indexes run events on fresh databases and restores the index when reopening saved data", async () => {
  const root = await createTempDir();
  const indexedColumns = "SELECT name FROM pragma_index_info('utility_events_run')";
  const fresh = await Engine.create(root);

  try {
    expect(fresh.db.all(indexedColumns)).toEqual([{ name: "run_id" }]);

    fresh.db.run(
      `INSERT INTO utility_runs(id,stage,provider,model,effort,prompt,status,started_at,purpose)
       VALUES('run-1',1,'codex','m','high','p','completed','2026-01-01T00:00:00.000Z','viber')`,
    );

    fresh.db.run(
      `INSERT INTO utility_events(run_id,timestamp,kind,data,raw,stream)
       VALUES('run-1','2026-01-01T00:00:01.000Z','message','{"text":"saved"}','saved','stdout')`,
    );

    fresh.db.run("DROP INDEX utility_events_run");
  } finally {
    await fresh.close();
  }

  const reopened = await Engine.create(root);
  try {
    expect(reopened.db.all(indexedColumns)).toEqual([{ name: "run_id" }]);

    expect(reopened.db.all("SELECT run_id,raw FROM utility_events")).toEqual([
      { run_id: "run-1", raw: "saved" },
    ]);
  } finally {
    await reopened.close();
  }
});
