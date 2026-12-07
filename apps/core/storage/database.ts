import { historySearchSchema } from "./history-schema";
import { isDeepStrictEqual } from "node:util";
import {
  baselineSchema,
  memoryDocumentsSchema,
  openCodeCompatibilitySchema,
  openCodeRollbackRepair,
  openCodeSessionMigration,
  openCodeThreadReconciliation,
  schemaVersion,
  sharedComputerSchema,
  viberSchedulesSchema,
} from "./schema";
import BetterSqlite3 from "better-sqlite3";
import { randomBytes, randomUUID } from "node:crypto";
import { lstat, open, rename, rm } from "node:fs/promises";
import { exists } from "../workspace/paths";
import { ConversationOutputSchema } from "../execution/contracts";
import { redact } from "../execution/runtime/process";
import { teamAssignments } from "../teams/context";
import { teamSchema } from "../teams/schema";
import { delegationColumns, delegationSchema, delegationIndexes } from "../delegations/schema";
import { DelegationStore } from "../delegations/store";
import { PersistedRecords } from "./records";
import { RepositoryRecordSchema, sqliteFilePaths } from "./contracts";
import { ViberSnapshots, loadViberSnapshotKey, viberSnapshotKeyPath } from "./viber-snapshots";
import {
  defaultSettings,
  AdeError,
  SettingsSchema,
  now,
  type Repository,
  type Settings,
} from "../domain";

/** Maps settings saved by the fact-based memory to the memory document settings. */
const withMemoryDocumentSettings = (value: unknown) => {
  const memory = (value as { viber_memory?: unknown } | null)?.viber_memory;
  if (!memory || typeof memory !== "object") {
    return value;
  }

  const {
    automatic_saving: automaticSaving,
    suggestion_model: _suggestionModel,
    recall: _recall,
    share_with: _shareWith,
    embedding_model: _embeddingModel,
    ...current
  } = memory as Record<string, unknown>;

  return {
    ...(value as object),
    viber_memory: {
      ...(typeof automaticSaving === "boolean" ? { enabled: automaticSaving } : {}),
      ...current,
    },
  };
};

export class Database {
  private readonly connection: BetterSqlite3.Database;

  readonly records = new PersistedRecords(this);

  readonly viberSnapshots: ViberSnapshots;

  private static backupBeforeMigration = async (
    source: BetterSqlite3.Database,
    path: string,
    suffix: string,
    label: string,
    verify?: (copy: BetterSqlite3.Database) => void,
    current?: (copy: BetterSqlite3.Database) => boolean,
  ) => {
    let backup = `${path}${suffix}`;
    const staged = `${backup}.partial`;

    const privateFile = async (file: string) => {
      const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") {
          throw error;
        }
      });

      if (
        stat &&
        (!stat.isFile() ||
          stat.nlink !== 1 ||
          (stat.mode & 0o777) !== 0o600 ||
          stat.uid !== process.getuid?.())
      ) {
        throw new AdeError("backup", `${label} backup ${file} must be an owner-only regular file.`);
      }

      return Boolean(stat);
    };

    const validate = (file: string) => {
      const copy = new BetterSqlite3(file, { readonly: true, fileMustExist: true });
      try {
        if (copy.pragma("quick_check", { simple: true }) !== "ok") {
          throw new AdeError(
            "backup",
            `The pre-upgrade ${label.toLowerCase()} backup did not pass SQLite validation.`,
          );
        }

        verify?.(copy);
        return current?.(copy) ?? true;
      } finally {
        copy.close();
      }
    };

    const removeStaged = async () => {
      for (const file of sqliteFilePaths(staged)) {
        if (await privateFile(file)) {
          await rm(file);
        }
      }
    };

    await removeStaged();

    // A stale backup may hold the only copy of older data, so a fresh one gets its own name.
    for (let copy = 2; await privateFile(backup); copy++) {
      if (validate(backup)) {
        return;
      }

      backup = `${path}${suffix}-${copy}`;
    }

    const file = await open(staged, "wx", 0o600);
    try {
      await file.close();
      await source.backup(staged);
      // Publish a self-contained database without any staging WAL or shared-memory files.
      const copy = new BetterSqlite3(staged, { fileMustExist: true });
      try {
        copy.pragma("journal_mode = DELETE");
      } finally {
        copy.close();
      }

      if (!validate(staged)) {
        throw new AdeError("backup", `${label} data changed while it was being backed up.`);
      }

      await rename(staged, backup);
    } finally {
      await removeStaged();
    }
  };

  static open = async (path: string) => {
    let initialize = true;
    let hasSealedSnapshots = false;
    let legacyTeams = false;
    if (path !== ":memory:") {
      for (const file of sqliteFilePaths(path)) {
        try {
          const entry = await lstat(file);
          if (entry.isSymbolicLink() || !entry.isFile() || entry.nlink > 1) {
            throw new AdeError(
              "isolation",
              `Database file ${file} must be a regular non-symlink file without hard links.`,
            );
          }
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
            throw e;
          }
        }
      }
    }

    if (path !== ":memory:" && (await exists(path))) {
      const source = new BetterSqlite3(path, {
        readonly: true,
        fileMustExist: true,
      });

      try {
        const objects = source.prepare("SELECT name FROM sqlite_schema").pluck().all();
        const userVersion = source.pragma("user_version", { simple: true });

        const versions = objects.includes("schema_migrations")
          ? source.prepare("SELECT version FROM schema_migrations ORDER BY version").pluck().all()
          : [];

        initialize = objects.length === 0;

        legacyTeams =
          versions.join(",") === "0,45,46,47,48,49" &&
          [
            "viber_teams",
            "viber_team_members",
            "viber_team_handoffs",
            "viber_memory_private_runs",
          ].every((table) => objects.includes(table));

        // The previous schema also started at 0, before introducing private memory runs, which
        // memory documents later replaced.
        if (
          userVersion !== schemaVersion ||
          (!initialize &&
            !legacyTeams &&
            (versions.length !== 1 ||
              versions[0] !== schemaVersion ||
              !["viber_memory_private_runs", "viber_memory_documents"].some((table) =>
                objects.includes(table),
              )))
        ) {
          throw new AdeError(
            "migration",
            `Database ${path} is incompatible with schema ${schemaVersion} (recorded versions: ${versions.join(", ") || "none"}, SQLite user_version: ${userVersion}). Preserve the database and choose a fresh data root.`,
          );
        }

        if (!initialize) {
          hasSealedSnapshots = Boolean(
            source
              .prepare(
                "SELECT 1 FROM viber_messages WHERE json_type(configuration,'$.sealed') IS NOT NULL LIMIT 1",
              )
              .get(),
          );

          if (
            objects.includes("viber_pr_watches") ||
            (objects.includes("viber_schedules") &&
              (source
                .prepare("SELECT 1 FROM pragma_table_info('viber_schedules') WHERE name='account'")
                .get() ||
                source
                  .prepare(
                    `SELECT 1 FROM viber_schedules WHERE json_extract(task,'$.kind')='github'
                  OR json_type(task,'$.connector') IS NOT NULL LIMIT 1`,
                  )
                  .get())) ||
            source.prepare("SELECT 1 FROM settings WHERE key='github_schedule_account'").get()
          ) {
            // SQLite's backup includes committed WAL data before the conversion overwrites it.
            await this.backupBeforeMigration(source, path, ".before-generic-schedules", "Schedule");
          }

          if (
            objects.includes("viber_memory_facts") &&
            source.prepare("SELECT 1 FROM viber_memory_facts LIMIT 1").get()
          ) {
            await this.backupBeforeMigration(source, path, ".before-memory-documents", "Memory");
          }

          if (legacyTeams) {
            await this.backupBeforeMigration(
              source,
              path,
              ".before-teams-draft",
              "Teams draft",
              (copy) => {
                const tables = copy
                  .prepare(
                    "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('viber_team_members','viber_team_handoffs')",
                  )
                  .all() as { name: string }[];

                if (tables.length !== 2) {
                  throw new AdeError(
                    "backup",
                    "The Teams draft backup is missing its membership or handoff data.",
                  );
                }
              },
              (copy) =>
                ["viber_team_members", "viber_team_handoffs"].every((table) => {
                  const rows = (database: BetterSqlite3.Database) =>
                    database.prepare(`SELECT * FROM ${table}`).all();

                  return isDeepStrictEqual(rows(copy), rows(source));
                }),
            );
          }
        }
      } finally {
        source.close();
      }
    }

    const key =
      path === ":memory:"
        ? undefined
        : await loadViberSnapshotKey(viberSnapshotKeyPath(path), !hasSealedSnapshots);

    return new Database(path, initialize, legacyTeams, key);
  };

  private upgradeOptionalSchema = () => {
    this.connection.exec(sharedComputerSchema + viberSchedulesSchema);

    const columns = new Set(
      this.all<{ name: string }>("PRAGMA table_info(viber_schedules)").map(({ name }) => name),
    );

    if (!columns.has("timezone")) {
      this.run("ALTER TABLE viber_schedules ADD COLUMN timezone TEXT NOT NULL DEFAULT 'UTC'");

      this.run(
        "UPDATE viber_schedules SET timezone=?",
        Intl.DateTimeFormat().resolvedOptions().timeZone,
      );
    }

    if (!columns.has("last_result")) {
      this.run("ALTER TABLE viber_schedules ADD COLUMN last_result TEXT");
    }

    if (!columns.has("claim")) {
      this.run("ALTER TABLE viber_schedules ADD COLUMN claim TEXT");
    }

    if (!columns.has("team_id")) {
      this.run(
        "ALTER TABLE viber_schedules ADD COLUMN team_id TEXT REFERENCES viber_teams(id) ON DELETE CASCADE",
      );
    }

    if (
      !this.all<{ name: string }>("PRAGMA table_info(viber_messages)").some(
        ({ name }) => name === "timeline_kind",
      )
    ) {
      this.run(
        "ALTER TABLE viber_messages ADD COLUMN timeline_kind TEXT CHECK(timeline_kind IN ('schedule_chat','schedule_notification'))",
      );

      this.run(
        `UPDATE viber_messages SET timeline_kind=CASE json_extract(configuration,'$.kind')
            WHEN 'schedule_notification' THEN 'schedule_notification' ELSE 'schedule_chat' END
         WHERE json_extract(configuration,'$.kind') IN ('pr_watch','schedule_chat','schedule_notification')`,
      );
    }

    if (!columns.has("last_run_at")) {
      this.run("ALTER TABLE viber_schedules ADD COLUMN last_run_at INTEGER");
    }

    if (
      this.all("SELECT name FROM sqlite_schema WHERE type='table' AND name='viber_pr_watches'")
        .length
    ) {
      this.connection.exec(`
        INSERT INTO viber_schedules(id,profile_id,name,instructions,task,cadence,next_run_at,status,last_run_at,error)
        SELECT watch.id,session.profile_id,lower(watch.owner || '/' || watch.repo) || ' #' || watch.pull_number,
          'Monitor ' || watch.url || ' for meaningful review, check or mergeability changes.',
          '{"kind":"instruction","changes_only":true,"browser_approval_required":true}','{"kind":"interval","minutes":5}',
          CASE WHEN watch.status='active' AND retired.profile_id IS NULL THEN
            max(unixepoch('now') * 1000,coalesce(unixepoch(watch.last_checked_at) * 1000 + 300000,0))
          END,
          CASE WHEN retired.profile_id IS NOT NULL THEN 'cancelled'
            WHEN watch.status='failed' THEN 'paused' ELSE watch.status END,
          unixepoch(watch.last_checked_at) * 1000,
          CASE WHEN retired.profile_id IS NULL AND watch.status<>'cancelled'
            THEN 'Approve the GitHub browser origin before resuming.' END
        FROM viber_pr_watches watch JOIN viber_sessions session ON session.id=watch.session_id
        LEFT JOIN retired_viber_profiles retired ON retired.profile_id=session.profile_id;
        DROP TABLE viber_pr_watches;
      `);
    }

    // Earlier GitHub connectors authorized API reads. Only explicit browser approval carries forward.
    this.run(`
      WITH legacy_targets AS (
        SELECT id, json_extract(task,'$.pull') AS pull, json_extract(task,'$.repository') AS repo
        FROM viber_schedules WHERE json_extract(task,'$.kind')='github'
      )
      UPDATE viber_schedules
      SET instructions=instructions || CASE
            WHEN pull GLOB 'https://github.com/*' THEN char(10) || 'Target URL: ' || pull
            WHEN repo GLOB 'https://github.com/*' THEN char(10) || 'Target URL: ' || repo
            WHEN repo GLOB '?*/?*' AND repo NOT GLOB '*[^a-zA-Z0-9_./-]*'
              AND repo NOT GLOB '*/*/*'
              AND substr(repo,1,instr(repo,'/')-1) NOT IN ('.','..')
              AND substr(repo,instr(repo,'/')+1) NOT IN ('.','..')
              THEN char(10) || 'Target URL: https://github.com/' || repo
            ELSE '' END || CASE json_extract(task,'$.events')
              WHEN 'review_requested' THEN char(10) || 'Only notify for newly requested reviews.'
              WHEN 'changes_requested' THEN char(10) || 'Only notify for newly requested changes.'
              ELSE '' END,
          task=CASE WHEN json_type(task,'$.browser_origins')='array' AND EXISTS (
            SELECT 1 FROM json_each(task,'$.browser_origins')
            WHERE type='text' AND value IN ('https://github.com','https://github.com/')
          ) THEN '{"kind":"instruction","changes_only":true,"browser_origins":["https://github.com"]}'
          ELSE '{"kind":"instruction","changes_only":true,"browser_approval_required":true}' END,
          cursor=NULL,claim=NULL,
          error=CASE WHEN status IN ('cancelled','completed') THEN error
            WHEN json_type(task,'$.browser_origins') IS NOT 'array' OR NOT EXISTS (
              SELECT 1 FROM json_each(task,'$.browser_origins')
              WHERE type='text' AND value IN ('https://github.com','https://github.com/')
            ) THEN 'Approve the GitHub browser origin before resuming.'
            WHEN status='blocked_sign_in' THEN 'Sign in on Shared Computer before resuming.'
            ELSE error END
      FROM legacy_targets WHERE viber_schedules.id=legacy_targets.id
    `);

    this.run(`
      UPDATE viber_schedules
      SET task=json_set(task,'$.browser_approval_required',json('true')),
        cursor=NULL,claim=NULL,error=CASE WHEN status IN ('cancelled','completed') THEN error
          ELSE 'Approve the GitHub browser origin before resuming.' END
      WHERE json_extract(task,'$.kind')='instruction' AND json_extract(task,'$.connector')='github'
        AND coalesce(json_array_length(task,'$.browser_origins'),0)=0
    `);

    this.run(`UPDATE viber_schedules SET task=json_remove(task,'$.connector')
      WHERE json_type(task,'$.connector') IS NOT NULL`);

    if (columns.has("account")) {
      this.run("ALTER TABLE viber_schedules DROP COLUMN account");
    }

    this.run("DELETE FROM settings WHERE key='github_schedule_account'");

    // Schedules use their browser origins without approval. Pending approvals, including migrated
    // GitHub watches that never listed an origin, become runnable.
    this.run(`
      UPDATE viber_schedules
      SET task=json_remove(CASE WHEN coalesce(json_array_length(task,'$.browser_origins'),0)=0
          THEN json_set(task,'$.browser_origins',json('["https://github.com"]')) ELSE task END,
          '$.browser_approval_required'),
        revision=revision+1,
        error=CASE WHEN error NOT IN ('Approve browser origins in the Computer panel.',
            'Approve the GitHub browser origin before resuming.') THEN error
          WHEN status='blocked_sign_in' THEN 'Sign in on Shared Computer before resuming.' END
      WHERE json_extract(task,'$.browser_approval_required')=1
    `);
  };

  /** Turns saved memory facts into one memory document per Viber and drops the fact tables. */
  private convertMemoryFacts = () => {
    if (!this.all("SELECT 1 FROM sqlite_schema WHERE name='viber_memory_facts'").length) {
      return;
    }

    const facts = this.all<{
      profile_id: string;
      text: string;
      repository_id: string | null;
      owner: string | null;
      name: string | null;
    }>(
      `SELECT f.profile_id,f.text,d.repository_id,r.owner,r.name
       FROM viber_memory_facts f
       LEFT JOIN viber_memory_details d ON d.profile_id=f.profile_id AND d.fact_id=f.id
       LEFT JOIN repositories r ON r.id=d.repository_id
       WHERE f.profile_id NOT IN (SELECT profile_id FROM retired_viber_profiles)
       ORDER BY f.profile_id,f.rowid`,
    );

    const documents = new Map<string, string[]>();
    for (const fact of facts) {
      const label = fact.repository_id
        ? `${fact.owner && fact.name ? `${fact.owner}/${fact.name}` : "Repository-specific"}: `
        : "";

      const lines = fact.text
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => `- ${label}${line}`);

      documents.set(fact.profile_id, [...(documents.get(fact.profile_id) ?? []), ...lines]);
    }

    this.connection.exec(memoryDocumentsSchema);
    for (const [profileId, lines] of documents) {
      this.run(
        `INSERT INTO viber_memory_documents(profile_id,content,revision,updated_at,updated_by,scanned_through)
         VALUES(?,?,1,?,'cycle',0) ON CONFLICT(profile_id) DO NOTHING`,
        profileId,
        lines.join("\n"),
        now(),
      );
    }

    // History search triggers filtered private memory runs, so the index is rebuilt without them.
    this.connection.exec(`
      DROP TRIGGER IF EXISTS viber_messages_fts_insert;
      DROP TRIGGER IF EXISTS viber_messages_fts_update;
      DROP TRIGGER IF EXISTS viber_messages_fts_private;
      DROP TRIGGER IF EXISTS viber_messages_fts_delete;
      DROP TABLE IF EXISTS viber_messages_fts;
      DROP TABLE IF EXISTS viber_memory_vectors;
      DROP TABLE IF EXISTS viber_memory_shares;
      DROP TABLE IF EXISTS viber_memory_details;
      DROP TABLE IF EXISTS viber_memory_facts;
      DROP TABLE IF EXISTS viber_memory_private_runs;
    `);
  };

  private constructor(path: string, initialize: boolean, legacyTeams: boolean, key?: Buffer) {
    this.viberSnapshots = new ViberSnapshots(path === ":memory:" ? randomBytes(32) : key);
    this.connection = new BetterSqlite3(path);
    try {
      this.connection.pragma("journal_mode = WAL");
      this.connection.pragma("foreign_keys = ON");
      this.connection.pragma("busy_timeout = 5000");

      if (initialize) {
        this.transaction(() => {
          this.connection.exec(baselineSchema);
          this.run("INSERT INTO settings VALUES('schedule_browser_grants_v1','true')");
          this.run("INSERT INTO schema_migrations VALUES(?,?)", schemaVersion, now());
        });
      } else {
        // Early schema-0 data roots predate these features.
        this.transaction(this.upgradeOptionalSchema);
      }

      this.transaction(() => {
        this.connection.exec(
          "CREATE INDEX IF NOT EXISTS utility_events_run ON utility_events(run_id)",
        );

        this.convertMemoryFacts();
        this.connection.exec(memoryDocumentsSchema);

        this.connection.exec(teamSchema);
        for (const team of [false, true]) {
          const table = team ? "viber_team_messages_fts" : "viber_messages_fts";
          if (!this.all("SELECT 1 FROM sqlite_schema WHERE name=?", table).length) {
            this.connection.exec(historySearchSchema(team));
          }
        }

        this.connection.exec(delegationSchema);
        for (const [column, definition] of Object.entries(delegationColumns)) {
          if (
            !this.connection
              .prepare("SELECT 1 FROM pragma_table_info('viber_delegations') WHERE name=?")
              .get(column)
          ) {
            this.connection.exec(
              `ALTER TABLE viber_delegations ADD COLUMN ${column} ${definition}`,
            );
          }
        }

        this.connection.exec(delegationIndexes);

        if (
          !this.connection
            .prepare("SELECT 1 FROM pragma_table_info('viber_teams') WHERE name='logo'")
            .get()
        ) {
          this.connection.exec("ALTER TABLE viber_teams ADD COLUMN logo TEXT");
        }

        if (
          !this.connection
            .prepare("SELECT 1 FROM pragma_table_info('viber_teams') WHERE name='chief_id'")
            .get()
        ) {
          this.connection.exec("ALTER TABLE viber_teams ADD COLUMN chief_id TEXT");
        }

        if (
          !this.connection
            .prepare(
              "SELECT 1 FROM pragma_table_info('viber_team_participants') WHERE name='selection'",
            )
            .get()
        ) {
          this.connection.exec(
            "ALTER TABLE viber_team_participants ADD COLUMN selection TEXT CHECK(selection IS NULL OR json_valid(selection))",
          );
        }

        if (
          !this.connection
            .prepare("SELECT 1 FROM pragma_table_info('viber_team_threads') WHERE name='omitted'")
            .get()
        ) {
          this.connection.exec(
            "ALTER TABLE viber_team_threads ADD COLUMN omitted TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(omitted))",
          );
        }

        // The old handoff tables recorded private-chat snapshots and predefined membership.
        this.connection.exec(
          "DROP TABLE IF EXISTS viber_team_handoffs; DROP TABLE IF EXISTS viber_team_members;",
        );

        if (legacyTeams) {
          if (this.all("PRAGMA foreign_key_check").length) {
            throw new AdeError("migration", "Legacy Teams data failed foreign key verification.");
          }

          this.run("DELETE FROM schema_migrations WHERE version<>?", schemaVersion);
        }
      });

      this.transaction(() => {
        this.connection.exec(openCodeCompatibilitySchema);
        if (
          !this.all(
            "SELECT 1 FROM pragma_table_info('viber_sessions') WHERE name='opencode_selection'",
          ).length
        ) {
          this.connection.exec(openCodeSessionMigration);
        } else {
          this.connection.exec(openCodeRollbackRepair);
        }

        this.connection.exec(openCodeThreadReconciliation);
      });

      this.records.initialize();
    } catch (error) {
      this.connection.close();
      throw error;
    }
  }

  run = (sql: string, ...params: unknown[]) => this.connection.prepare(sql).run(...params);

  transaction = <T>(operation: () => T) => this.connection.transaction(operation)();

  backup = (path: string) => this.connection.backup(path);

  all = <T extends object = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
    this.connection.prepare(sql).all(...params) as T[];

  repositories = () =>
    this.records.list<Repository>(
      "repositories",
      this.all<{ id: string; data: string }>(
        "SELECT id,data FROM repositories ORDER BY owner,name",
      ),
      RepositoryRecordSchema.parse,
      "id",
    );

  repository = (id: string | null) => {
    if (!id) {
      throw new AdeError("repository_required", "This operation requires an attached repository.");
    }

    const row = this.all<{ data: string }>("SELECT data FROM repositories WHERE id=?", id)[0];
    if (!row) {
      throw new Error("Repository is not registered");
    }

    return this.records.decode<Repository>(
      {
        table: "repositories",
        id,
        column: "data",
        source: row.data,
        identity: "id",
      },
      RepositoryRecordSchema.parse,
    );
  };

  saveRepository = (r: Repository) =>
    this.run(
      "INSERT INTO repositories VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      r.id,
      r.owner,
      r.name,
      JSON.stringify(r),
    );

  assertOwnershipRecords = () => {
    if (this.repositories().length !== this.all("SELECT id FROM repositories").length) {
      throw new AdeError(
        "corrupt_record",
        "Saved workspace ownership records are corrupt. Preserve the data root and inspect persistence diagnostics before cleanup or migration.",
      );
    }
  };

  settings = () => {
    const row = this.all<{ value: string }>("SELECT value FROM settings WHERE key='pipeline'")[0];

    if (!row) {
      return structuredClone(defaultSettings);
    }

    return this.records.decode(
      {
        table: "settings",
        id: "pipeline",
        column: "value",
        source: row.value,
      },
      (value) => SettingsSchema.parse(withMemoryDocumentSettings(value)),
    );
  };

  displaySettings = () => {
    try {
      return this.settings();
    } catch (error) {
      if (error instanceof AdeError && error.kind === "corrupt_record") {
        return structuredClone(defaultSettings);
      }

      throw error;
    }
  };

  saveSettings = (s: Settings) =>
    this.run(
      "INSERT INTO settings VALUES('pipeline',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      JSON.stringify(SettingsSchema.parse(s)),
    );

  recover = () => {
    this.connection.transaction(() => {
      const timestamp = now();

      const completed = this.all<{
        id: string;
        team_id: string;
        profile_id: string;
        provider: string;
        conversation_id: string | null;
        output: string;
        roster: string;
        source_order: number | null;
      }>(
        `SELECT m.id,m.team_id,m.profile_id,r.provider,r.conversation_id,r.output,
           COALESCE(json_extract(r.execution,'$.team_roster'),'[]') AS roster,
           s.published_order AS source_order
         FROM viber_team_messages m
         JOIN utility_runs r ON r.id=m.run_id
         LEFT JOIN viber_team_messages s ON s.team_id=m.team_id AND s.id=m.reply_to_id
         WHERE m.status IN ('queued','running') AND r.status='completed' AND r.output IS NOT NULL
         ORDER BY COALESCE(r.ended_at,r.started_at),r.rowid`,
      );

      let nextPublication = this.all<{ next: number }>(
        "SELECT COALESCE(MAX(published_order),0)+1 AS next FROM viber_team_messages",
      )[0].next;

      for (const message of completed) {
        let summary: string;
        try {
          summary = ConversationOutputSchema.parse(JSON.parse(message.output)).summary;
        } catch {
          continue;
        }

        const roster = JSON.parse(message.roster) as { id: string; handle: string }[];

        const active = new Set(
          this.all<{ profile_id: string }>(
            `SELECT profile_id FROM viber_team_participants WHERE team_id=?
               AND profile_id NOT IN (SELECT profile_id FROM retired_viber_profiles)`,
            message.team_id,
          ).map(({ profile_id }) => profile_id),
        );

        const content = redact(summary);

        const mentions = teamAssignments(
          content,
          roster.filter(({ id }) => active.has(id)),
        );

        const updated = this.run(
          `UPDATE viber_team_messages SET status='completed',content=?,mentions=?,error=NULL,
             published_order=?,created_at=? WHERE team_id=? AND id=? AND status IN ('queued','running')`,
          content,
          JSON.stringify(mentions),
          nextPublication,
          timestamp,
          message.team_id,
          message.id,
        );

        if (!updated.changes) {
          continue;
        }

        nextPublication += 1;
        this.run("UPDATE viber_teams SET updated_at=? WHERE id=?", timestamp, message.team_id);

        // Assigned work is never started here. The sweep below interrupts it with the other queued replies.
        for (const profileId of new Set(mentions.map(({ profile_id }) => profile_id))) {
          this.run(
            `INSERT INTO viber_team_messages(id,team_id,profile_id,sender_name,content,reply_to_id,status,created_at)
             SELECT ?,?,p.id,json_extract(r.data,'$.name'),'',?,'queued',?
             FROM agent_profiles p
             JOIN agent_profile_revisions r ON r.profile_id=p.id AND r.revision=p.current_revision
             WHERE p.id=?`,
            randomUUID(),
            message.team_id,
            message.id,
            timestamp,
            profileId,
          );
        }

        if (message.source_order !== null) {
          this.run(
            `UPDATE viber_team_threads SET received_through=?,status='ready'
             WHERE team_id=? AND profile_id=? AND provider=? AND (? IS NULL OR thread_id=?)`,
            message.source_order,
            message.team_id,
            message.profile_id,
            message.provider,
            message.conversation_id,
            message.conversation_id,
          );
        }
      }

      this.run(
        "UPDATE utility_runs SET status='interrupted',ended_at=? WHERE status='running'",
        timestamp,
      );

      this.run(
        "UPDATE viber_sessions SET thread=json_set(thread,'$.status','uncertain') WHERE thread IS NOT NULL AND id IN (SELECT session_id FROM viber_messages WHERE status='pending' AND effects<>'none')",
      );

      this.run(
        `UPDATE viber_sessions
         SET opencode_active_thread=json_set(opencode_active_thread,'$.status','uncertain'),
             opencode_thread=CASE
               WHEN json_extract(opencode_thread,'$.thread_id')=json_extract(opencode_active_thread,'$.thread_id')
               THEN json_set(opencode_thread,'$.status','uncertain') ELSE opencode_thread END
         WHERE opencode_active_thread IS NOT NULL AND id IN
           (SELECT session_id FROM viber_messages WHERE status='pending' AND effects<>'none')`,
      );

      this.run(
        "UPDATE viber_messages SET status='interrupted',error='Execution core stopped before the turn finished.' WHERE status='pending'",
      );

      this.run(
        "UPDATE viber_team_messages SET status='interrupted',error='Execution core stopped. Send a new message to continue.' WHERE status IN ('running','queued')",
      );

      this.run(
        `UPDATE utility_events SET data=json_set(data,'$.status','interrupted')
         WHERE kind='context.activity' AND json_extract(data,'$.status')='pending'
           AND NOT EXISTS (SELECT 1 FROM utility_events final
             WHERE final.run_id=utility_events.run_id AND final.kind='context.activity'
               AND json_extract(final.data,'$.call_id')=json_extract(utility_events.data,'$.call_id')
               AND json_extract(final.data,'$.status')='completed')`,
      );

      new DelegationStore(this).recover();

      this.run(
        "UPDATE ai_usage SET status='interrupted',ended_at=?,duration_ms=CAST((julianday(?) - julianday(started_at))*86400000 AS INTEGER) WHERE status='running'",
        now(),
        now(),
      );
    })();
  };

  close = () => {
    if (this.connection.open) {
      this.connection.close();
    }
  };
}
