import { baselineSchema, permissionAllowlistSchema, schemaVersion } from "./schema";
import BetterSqlite3 from "better-sqlite3";
import { randomBytes, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { exists } from "../workspace/paths";
import { ConversationOutputSchema } from "../execution/contracts";
import { redact } from "../execution/runtime/process";
import { teamAssignments } from "../teams/context";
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

export class Database {
  private readonly connection: BetterSqlite3.Database;

  readonly records = new PersistedRecords(this);

  readonly viberSnapshots: ViberSnapshots;

  static open = async (path: string) => {
    let initialize = true;
    let hasSealedSnapshots = false;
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

        if (
          userVersion !== schemaVersion ||
          (!initialize &&
            (versions.length !== 1 ||
              versions[0] !== schemaVersion ||
              !objects.includes("viber_memory_documents")))
        ) {
          throw new AdeError(
            "migration",
            `Database ${path} is incompatible with schema ${schemaVersion} (recorded versions: ${versions.join(", ") || "none"}, SQLite user_version: ${userVersion}). Preserve the database and choose a fresh data root.`,
          );
        }

        hasSealedSnapshots =
          !initialize &&
          Boolean(
            source
              .prepare(
                "SELECT 1 FROM viber_messages WHERE json_type(configuration,'$.sealed') IS NOT NULL LIMIT 1",
              )
              .get(),
          );
      } finally {
        source.close();
      }
    }

    const key =
      path === ":memory:"
        ? undefined
        : await loadViberSnapshotKey(viberSnapshotKeyPath(path), !hasSealedSnapshots);

    return new Database(path, initialize, key);
  };

  private constructor(path: string, initialize: boolean, key?: Buffer) {
    this.viberSnapshots = new ViberSnapshots(path === ":memory:" ? randomBytes(32) : key);
    this.connection = new BetterSqlite3(path);
    try {
      this.connection.pragma("journal_mode = WAL");
      this.connection.pragma("foreign_keys = ON");
      this.connection.pragma("busy_timeout = 5000");

      if (initialize) {
        this.transaction(() => {
          this.connection.exec(baselineSchema);
          this.run("INSERT INTO schema_migrations VALUES(?,?)", schemaVersion, now());
        });
      } else {
        this.connection.exec(permissionAllowlistSchema);
      }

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
      "INSERT INTO repositories VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,name=excluded.name,data=excluded.data",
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
      SettingsSchema.parse,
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

      let nextPublication =
        this.all<{ next: number }>(
          "SELECT COALESCE(MAX(published_order),0)+1 AS next FROM viber_team_messages",
        )[0]?.next ?? 1;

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
