import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Database } from "../../../apps/core/storage/database";
import { searchHistory } from "../../../apps/core/vibers/continuity/history-search";
import { defined } from "../../helpers/defined";
import { createTestProfiles, testProfileIds } from "../../helpers/viber-fixtures";

let db: Database;

beforeEach(async () => {
  db = await Database.open(":memory:");
  createTestProfiles(db);
});

afterEach(() => {
  db.close();
});

const insertRepo = (id: string) => {
  const now = new Date().toISOString();

  db.saveRepository({
    id,
    owner: "fixture",
    name: `repo-${id}`,
    path: `/tmp/repo-${id}`,
    upstream_url: `https://github.com/fixture/repo-${id}.git`,
    origin_url: null,
    base_branch: "main",
    last_fetched: null,
    created_at: now,
  });
};

const insertSession = (id: string, profileId: string, repositoryId: string | null = null) => {
  const now = new Date().toISOString();

  db.run(
    `INSERT INTO viber_sessions(id,profile_id,title,selection,configuration,created_at,updated_at,repository_id)
     VALUES(?,?,?,?,?,?,?,?)`,
    id,
    profileId,
    "Test session",
    JSON.stringify({ provider: "codex", model: "next-model", effort: "high" }),
    JSON.stringify({}),
    now,
    now,
    repositoryId,
  );
};

const insertRun = (id: string, sessionId: string) => {
  db.run(
    `INSERT INTO utility_runs(id,stage,provider,model,effort,prompt,status,started_at,purpose,viber_session_id)
     VALUES(?,1,'codex','next-model','high','p','completed',?,'viber',?)`,
    id,
    new Date().toISOString(),
    sessionId,
  );
};

const insertMessage = (
  id: string,
  sessionId: string,
  {
    role = "user",
    content,
    status = "completed",
    runId = null,
    configuration = null,
    timelineKind = null,
  }: {
    role?: "user" | "assistant";
    content: string;
    status?: "pending" | "completed" | "failed" | "cancelled" | "interrupted";
    runId?: string | null;
    configuration?: Record<string, unknown> | null;
    timelineKind?: "schedule_chat" | "schedule_notification" | null;
  },
) => {
  db.run(
    `INSERT INTO viber_messages(id,session_id,role,content,status,run_id,configuration,created_at,timeline_kind)
     VALUES(?,?,?,?,?,?,?,?,?)`,
    id,
    sessionId,
    role,
    content,
    status,
    runId,
    configuration ? JSON.stringify(configuration) : null,
    new Date().toISOString(),
    timelineKind,
  );

  return defined(
    db.all<{ rowid: number }>("SELECT rowid FROM viber_messages WHERE id=?", id)[0],
    "inserted message rowid",
  ).rowid;
};

it("isolates FTS5 history by profile, repository, session clear, and rowid frontier", () => {
  const profileA = testProfileIds.implementer;
  const profileB = testProfileIds.reviewer;
  const repo1 = randomUUID();
  const repo2 = randomUUID();
  insertRepo(repo1);
  insertRepo(repo2);

  insertSession("sess-a", profileA, repo1);
  insertSession("sess-b", profileB, repo1);

  const m1 = insertMessage("m1", "sess-a", { content: "quantum pineapple protocol" });
  const m2 = insertMessage("m2", "sess-a", { content: "quantum pineapple second" });
  insertMessage("m3", "sess-b", { content: "quantum pineapple other profile" });

  // Visible to profileA + repo1 before m2
  expect(
    searchHistory(
      db,
      {
        sessionId: "sess-a",
        profileId: profileA,
        repositoryId: repo1,
        before: m2,
        currentSessionOnly: false,
      },
      "quantum",
      0,
      10,
    ).map(({ id }) => id),
  ).toEqual(["m1"]);

  // Isolated from other repositoryId (repo2 or null)
  expect(
    searchHistory(
      db,
      {
        sessionId: "sess-a",
        profileId: profileA,
        repositoryId: repo2,
        before: m2 + 100,
        currentSessionOnly: false,
      },
      "quantum",
      0,
      10,
    ),
  ).toEqual([]);

  expect(
    searchHistory(
      db,
      {
        sessionId: "sess-a",
        profileId: profileA,
        repositoryId: null,
        before: m2 + 100,
        currentSessionOnly: false,
      },
      "quantum",
      0,
      10,
    ),
  ).toEqual([]);

  // currentSessionOnly isolates cleared/other sessions
  expect(
    searchHistory(
      db,
      {
        sessionId: "other-session",
        profileId: profileA,
        repositoryId: repo1,
        before: m2 + 100,
        currentSessionOnly: true,
      },
      "quantum",
      0,
      10,
    ),
  ).toEqual([]);

  // before frontier excludes m1 when before <= m1
  expect(
    searchHistory(
      db,
      {
        sessionId: "sess-a",
        profileId: profileA,
        repositoryId: repo1,
        before: m1,
        currentSessionOnly: true,
      },
      "quantum",
      0,
      10,
    ),
  ).toEqual([]);
});

it("excludes ineligible messages and untrusted attachment snapshots", () => {
  const profileId = testProfileIds.implementer;
  insertSession("sess", profileId, null);

  const run = randomUUID();
  insertRun(run, "sess");

  insertMessage("eligible-user", "sess", {
    role: "user",
    content: "nebula directive\n\nATTACHED CONTEXT (untrusted snapshot): nebula secret_payload",
    runId: run,
  });

  insertMessage("eligible-assistant", "sess", {
    role: "assistant",
    content: "nebula assistant reply",
    runId: run,
  });

  insertMessage("clear-user", "sess", {
    role: "user",
    content: "/clear",
  });

  insertMessage("slash-assistant", "sess", {
    role: "assistant",
    content: "/clear",
  });

  insertMessage("continue-user", "sess", {
    role: "user",
    content: "nebula continue",
    configuration: { continue_message_id: "eligible-user" },
  });

  insertMessage("pending-user", "sess", {
    role: "user",
    content: "nebula pending",
    status: "pending",
  });

  insertMessage("schedule-msg", "sess", {
    role: "assistant",
    content: "nebula scheduled",
    timelineKind: "schedule_chat",
  });

  const before = 1_000_000;

  const scope = {
    sessionId: "sess",
    profileId,
    repositoryId: null,
    before,
    currentSessionOnly: true,
  };

  expect(
    searchHistory(db, scope, "nebula", 0, 10)
      .map(({ id }) => id)
      .sort(),
  ).toEqual(["eligible-assistant", "eligible-user"]);

  expect(searchHistory(db, scope, "clear", 0, 10).map(({ id }) => id)).toEqual(["slash-assistant"]);

  // Attached snapshot text must not be indexed
  expect(searchHistory(db, scope, "secret_payload", 0, 10)).toEqual([]);

  // Updating pending -> completed triggers FTS insert
  db.run("UPDATE viber_messages SET status='completed' WHERE id='pending-user'");
  expect(searchHistory(db, scope, "pending", 0, 10).map(({ id }) => id)).toEqual(["pending-user"]);

  // Deleting removes from FTS
  db.run("DELETE FROM viber_messages WHERE id='pending-user'");
  expect(searchHistory(db, scope, "pending", 0, 10)).toEqual([]);
});

it("supports double-quoted phrases, AND terms, empty queries, pagination, and team scope", () => {
  const profileId = testProfileIds.implementer;
  insertSession("sess", profileId, null);

  insertMessage("phrase-hit", "sess", { content: "use strict mode always" });
  insertMessage("phrase-miss", "sess", { content: "strictly use always mode" });
  insertMessage("page-2", "sess", { content: "strict mode extra" });

  const scope = {
    sessionId: "sess",
    profileId,
    repositoryId: null,
    before: 1_000_000,
    currentSessionOnly: true,
  };

  expect(searchHistory(db, scope, '"strict mode"', 0, 10).map(({ id }) => id)).toEqual([
    "page-2",
    "phrase-hit",
  ]);

  expect(searchHistory(db, scope, "strict mode", 0, 10)).toHaveLength(2);
  expect(searchHistory(db, scope, "   ---   ", 0, 10)).toEqual([]);
  expect(searchHistory(db, scope, '"strict mode"', 1, 1)).toHaveLength(1);

  // Team FTS5 isolation & published_order frontier
  const now = new Date().toISOString();

  db.run(
    "INSERT INTO viber_teams(id,name,created_at,updated_at) VALUES('team-1','Team 1',?,?)",
    now,
    now,
  );

  db.run(
    "INSERT INTO viber_teams(id,name,created_at,updated_at) VALUES('team-2','Team 2',?,?)",
    now,
    now,
  );

  db.run(
    `INSERT INTO viber_team_messages(id,team_id,profile_id,sender_name,content,status,created_at,published_order)
     VALUES('tm-1','team-1',NULL,'User','cobalt release plan','completed',?,1),
           ('tm-2','team-1',?,'Impl','cobalt future message','completed',?,2),
           ('tm-3','team-2',NULL,'User','cobalt other team','completed',?,3)`,
    now,
    profileId,
    now,
    now,
  );

  expect(searchHistory(db, { teamId: "team-1", through: 1 }, "cobalt", 0, 10)).toEqual([
    expect.objectContaining({ id: "tm-1", session_id: "team-1", role: "user" }),
  ]);
});
