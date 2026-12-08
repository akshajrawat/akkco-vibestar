export const workspaceOwnershipSchema = `
DROP TRIGGER IF EXISTS viber_repository_immutable;
DROP TRIGGER IF EXISTS viber_workspace_owner_immutable;
CREATE TRIGGER viber_repository_immutable BEFORE UPDATE OF repository_id ON viber_sessions
WHEN OLD.repository_id IS NOT NULL OR NEW.repository_id IS NULL OR
  json_extract(NEW.workspace,'$.repo_id') IS NOT NEW.repository_id
BEGIN SELECT RAISE(ABORT,'Viber repository ownership is immutable'); END;
CREATE TRIGGER viber_workspace_owner_immutable BEFORE UPDATE OF workspace ON viber_sessions
WHEN json_extract(OLD.workspace,'$.id') IS NOT json_extract(NEW.workspace,'$.id') OR
  json_extract(NEW.workspace,'$.repo_id') IS NOT NEW.repository_id OR
  (OLD.repository_id IS NOT NULL AND json_extract(OLD.workspace,'$.repo_id') IS NOT json_extract(NEW.workspace,'$.repo_id'))
BEGIN SELECT RAISE(ABORT,'Viber workspace ownership is immutable'); END;
`;

export const viberSchedulesSchema = `
CREATE TABLE IF NOT EXISTS viber_schedules(
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES agent_profiles(id),
  team_id TEXT REFERENCES viber_teams(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  instructions TEXT NOT NULL,
  task TEXT NOT NULL CHECK(json_valid(task)),
  cadence TEXT NOT NULL CHECK(json_valid(cadence)),
  timezone TEXT NOT NULL DEFAULT 'UTC',
  claim TEXT,
  next_run_at INTEGER,
  status TEXT NOT NULL CHECK(status IN ('pending','active','blocked_sign_in','retrying','paused','completed','cancelled')),
  revision INTEGER NOT NULL DEFAULT 0,
  last_run_at INTEGER,
  last_result TEXT,
  cursor TEXT CHECK(cursor IS NULL OR json_valid(cursor)),
  error TEXT,
  CHECK((next_run_at IS NULL) = (status IN ('paused','completed','cancelled')))
);
CREATE TABLE IF NOT EXISTS viber_schedule_runs(
  id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL REFERENCES viber_schedules(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL REFERENCES agent_profiles(id),
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  status TEXT NOT NULL,
  result TEXT
);
CREATE INDEX IF NOT EXISTS viber_schedule_run_profile ON viber_schedule_runs(profile_id,started_at);
CREATE TABLE IF NOT EXISTS viber_user_actions(
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES viber_sessions(id) ON DELETE CASCADE,
  schedule_id TEXT REFERENCES viber_schedules(id) ON DELETE CASCADE,
  hostname TEXT NOT NULL,
  created_at TEXT NOT NULL,
  ready INTEGER NOT NULL,
  resolved INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS viber_user_action_session ON viber_user_actions(session_id, resolved);
CREATE TABLE IF NOT EXISTS viber_sign_in_tabs(tab TEXT PRIMARY KEY);
CREATE INDEX IF NOT EXISTS viber_schedule_profile ON viber_schedules(profile_id);
CREATE INDEX IF NOT EXISTS viber_schedule_due ON viber_schedules(next_run_at) WHERE next_run_at IS NOT NULL;
`;

export const sharedComputerSchema = `
CREATE TABLE IF NOT EXISTS shared_computer(
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  socket TEXT NOT NULL,
  daemon_id TEXT NOT NULL,
  workspace_root TEXT NOT NULL,
  reset_pending INTEGER NOT NULL DEFAULT 0 CHECK(reset_pending IN (0,1))
);
`;

export const schemaVersion = 0;

export const baselineSchema = `
CREATE TABLE schema_migrations(
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE settings(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE repositories(
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  name TEXT NOT NULL,
  data TEXT NOT NULL
);

CREATE UNIQUE INDEX repositories_checkout ON repositories(
  lower(owner),
  lower(name),
  CASE WHEN json_valid(data) THEN json_extract(CASE WHEN json_valid(data) THEN data END,'$.path') END
);

CREATE TABLE local_repositories(
  path TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  indexed_at TEXT NOT NULL
);

CREATE TABLE persistence_diagnostics(
  table_name TEXT NOT NULL,
  record_id TEXT NOT NULL,
  column_name TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  resolved_at TEXT,
  PRIMARY KEY(table_name, record_id, column_name)
);

CREATE TABLE agent_profiles(
  id TEXT PRIMARY KEY,
  current_revision INTEGER NOT NULL CHECK(current_revision > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(id, current_revision) REFERENCES agent_profile_revisions(profile_id, revision) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE agent_profile_revisions(
  profile_id TEXT NOT NULL REFERENCES agent_profiles(id),
  revision INTEGER NOT NULL CHECK(revision > 0),
  data TEXT NOT NULL CHECK(json_valid(data)),
  created_at TEXT NOT NULL,
  PRIMARY KEY(profile_id, revision)
);

CREATE TABLE retired_viber_profiles(
  profile_id TEXT PRIMARY KEY
);

CREATE TABLE viber_sessions(
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES agent_profiles(id),
  title TEXT NOT NULL,
  selection TEXT NOT NULL CHECK(json_valid(selection)),
  configuration TEXT NOT NULL CHECK(json_valid(configuration)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  repository_id TEXT REFERENCES repositories(id),
  workspace TEXT CHECK(workspace IS NULL OR json_valid(workspace)),
  thread TEXT CHECK(thread IS NULL OR json_valid(thread)),
  threads TEXT CHECK(threads IS NULL OR json_valid(threads))
);

CREATE INDEX viber_profile_sessions ON viber_sessions(profile_id, updated_at);
CREATE UNIQUE INDEX viber_profile_single_session ON viber_sessions(profile_id);
CREATE UNIQUE INDEX viber_native_thread ON viber_sessions(
  json_extract(thread, '$.provider'),
  json_extract(thread, '$.thread_id')
) WHERE thread IS NOT NULL;

CREATE TABLE utility_runs(
  id TEXT PRIMARY KEY,
  stage INTEGER NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  effort TEXT NOT NULL,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  exit_code INTEGER,
  pid INTEGER,
  process_identity TEXT,
  conversation_id TEXT,
  output TEXT,
  error TEXT,
  purpose TEXT NOT NULL,
  execution TEXT CHECK(execution IS NULL OR json_valid(execution)),
  viber_session_id TEXT REFERENCES viber_sessions(id) ON DELETE CASCADE,
  viber_message_id TEXT REFERENCES viber_messages(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX viber_message_run ON utility_runs(viber_message_id);
CREATE INDEX viber_session_runs ON utility_runs(viber_session_id, started_at);

CREATE TABLE utility_events(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES utility_runs(id) ON DELETE CASCADE,
  timestamp TEXT NOT NULL,
  kind TEXT NOT NULL,
  data TEXT NOT NULL CHECK(json_valid(data)),
  raw TEXT NOT NULL,
  stream TEXT NOT NULL
);

CREATE TABLE viber_messages(
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES viber_sessions(id),
  role TEXT NOT NULL CHECK(role IN ('user','assistant')),
  content TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','completed','failed','cancelled','interrupted')),
  run_id TEXT REFERENCES utility_runs(id),
  configuration TEXT CHECK(configuration IS NULL OR json_valid(configuration)),
  created_at TEXT NOT NULL,
  error TEXT,
  effects TEXT NOT NULL DEFAULT 'possible' CHECK(effects IN ('none','possible')),
  timeline_kind TEXT CHECK(timeline_kind IN ('schedule_chat','schedule_notification'))
);

CREATE UNIQUE INDEX viber_pending_message ON viber_messages(session_id) WHERE status='pending';
CREATE INDEX viber_session_messages ON viber_messages(session_id, created_at);

CREATE TABLE ai_usage(
  id TEXT PRIMARY KEY,
  viber_session_id TEXT REFERENCES viber_sessions(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  effort TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  duration_ms INTEGER,
  status TEXT NOT NULL,
  input_tokens INTEGER,
  cached_input_tokens INTEGER,
  output_tokens INTEGER,
  reasoning_tokens INTEGER,
  total_tokens INTEGER,
  error TEXT,
  provider_session_id TEXT,
  subscription_limits TEXT,
  subscription_limits_after TEXT
);

CREATE INDEX viber_usage ON ai_usage(viber_session_id, started_at);

CREATE TRIGGER viber_message_snapshot_immutable BEFORE UPDATE OF id,session_id,role,content,configuration,created_at ON viber_messages BEGIN SELECT RAISE(ABORT,'Viber message snapshots are immutable'); END;

CREATE TRIGGER viber_session_owner_immutable BEFORE UPDATE OF id,profile_id,configuration,created_at ON viber_sessions BEGIN SELECT RAISE(ABORT,'Viber session ownership is immutable'); END;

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
  topic TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  source_message_id TEXT,
  source_session_id TEXT,
  source_at TEXT,
  evidence TEXT,
  subject TEXT,
  needs_review INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(profile_id,fact_id),
  FOREIGN KEY(profile_id,fact_id) REFERENCES viber_memory_facts(profile_id,id) ON DELETE CASCADE
);
CREATE INDEX viber_memory_scope ON viber_memory_details(profile_id,repository_id,topic);

CREATE TABLE viber_memory_vectors(
  profile_id TEXT NOT NULL,
  fact_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  model TEXT NOT NULL,
  digest TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  vector BLOB NOT NULL,
  topic_vector BLOB,
  PRIMARY KEY(profile_id,fact_id),
  FOREIGN KEY(profile_id,fact_id) REFERENCES viber_memory_details(profile_id,fact_id) ON DELETE CASCADE
);

CREATE TABLE viber_memory_shares(
  profile_id TEXT NOT NULL,
  fact_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  session_id TEXT NOT NULL REFERENCES viber_sessions(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  in_context INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(profile_id,fact_id,revision,session_id,provider,thread_id),
  FOREIGN KEY(profile_id,fact_id) REFERENCES viber_memory_facts(profile_id,id) ON DELETE CASCADE
);
CREATE INDEX viber_memory_share_thread ON viber_memory_shares(session_id,provider,thread_id);

CREATE TABLE viber_memory_private_runs(
  run_id TEXT PRIMARY KEY REFERENCES utility_runs(id) ON DELETE CASCADE
);
${sharedComputerSchema}
${viberSchedulesSchema}
`;

// These extensions retain the schema-0 representation consumed by older binaries.
// Older binaries reject this unknown Codex model instead of silently switching providers.
export const openCodeRollbackModel = "opencode (requires a newer Vibestar)";

const rollbackSelection = JSON.stringify({
  provider: "codex",
  model: openCodeRollbackModel,
  effort: "high",
});

// Only an older core writes a dispatchable legacy selection, which abandons the OpenCode choice.
const legacySelectionTrigger = `
CREATE TRIGGER viber_legacy_selection AFTER UPDATE OF selection ON viber_sessions
WHEN json_extract(NEW.selection,'$.model') IS NOT '${openCodeRollbackModel}'
BEGIN
  UPDATE viber_sessions SET opencode_selection=NULL, opencode_active_thread=NULL WHERE id=NEW.id;
END;
`;

// Earlier builds left a dispatchable legacy selection beside an OpenCode choice.
export const openCodeRollbackRepair = `
DROP TRIGGER IF EXISTS viber_legacy_selection;
UPDATE viber_sessions SET selection='${rollbackSelection}'
WHERE opencode_selection IS NOT NULL
  AND json_extract(selection,'$.model') IS NOT '${openCodeRollbackModel}';
UPDATE agent_profile_revisions
SET data=json_set(data,'$.execution.model','${openCodeRollbackModel}')
WHERE json_extract(data,'$.execution.provider')='codex' AND json_extract(data,'$.execution.model')=''
  AND EXISTS(SELECT 1 FROM viber_opencode_profiles o
    WHERE o.profile_id=agent_profile_revisions.profile_id
      AND o.revision=agent_profile_revisions.revision);
${legacySelectionTrigger}`;

// An older core interrupts OpenCode turns without marking their thread. Keep a thread
// uncertain while its latest OpenCode turn ended with possible effects.
export const openCodeThreadReconciliation = `
UPDATE viber_sessions SET
  opencode_thread=json_set(opencode_thread,'$.status','uncertain'),
  opencode_active_thread=CASE
    WHEN json_extract(opencode_active_thread,'$.thread_id')=json_extract(opencode_thread,'$.thread_id')
    THEN json_set(opencode_active_thread,'$.status','uncertain') ELSE opencode_active_thread END
WHERE json_extract(opencode_thread,'$.status')='ready' AND EXISTS(
  SELECT 1 FROM viber_messages m JOIN utility_runs r ON r.id=m.run_id
  WHERE m.session_id=viber_sessions.id
    AND m.status IN ('interrupted','failed','cancelled') AND m.effects<>'none'
    AND r.provider='opencode'
    AND COALESCE(r.conversation_id,json_extract(r.execution,'$.resumeThreadId'))
      =json_extract(viber_sessions.opencode_thread,'$.thread_id')
    AND NOT EXISTS(
      SELECT 1 FROM viber_messages later JOIN utility_runs lr ON lr.id=later.run_id
      WHERE later.session_id=m.session_id AND later.rowid>m.rowid AND later.status='completed'
        AND lr.provider='opencode'
        AND lr.conversation_id=json_extract(viber_sessions.opencode_thread,'$.thread_id')));
`;

export const openCodeCompatibilitySchema = `
CREATE TABLE IF NOT EXISTS viber_opencode_profiles(
  profile_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  execution TEXT NOT NULL CHECK(json_valid(execution)),
  PRIMARY KEY(profile_id, revision),
  FOREIGN KEY(profile_id, revision) REFERENCES agent_profile_revisions(profile_id, revision) ON DELETE CASCADE
);
`;

export const openCodeSessionMigration = `
ALTER TABLE viber_sessions ADD COLUMN opencode_selection TEXT CHECK(json_valid(opencode_selection));
ALTER TABLE viber_sessions ADD COLUMN opencode_thread TEXT CHECK(json_valid(opencode_thread));
ALTER TABLE viber_sessions ADD COLUMN opencode_active_thread TEXT CHECK(json_valid(opencode_active_thread));
CREATE UNIQUE INDEX viber_opencode_thread ON viber_sessions(json_extract(opencode_thread, '$.thread_id'))
  WHERE opencode_thread IS NOT NULL;

INSERT INTO viber_opencode_profiles(profile_id,revision,execution)
SELECT profile_id,revision,json_extract(data,'$.execution') FROM agent_profile_revisions
WHERE json_extract(data,'$.execution.provider')='opencode';
UPDATE agent_profile_revisions
SET data=json_set(data,'$.execution.provider','codex','$.execution.model','${openCodeRollbackModel}','$.execution.effort','high')
WHERE json_extract(data,'$.execution.provider')='opencode';

UPDATE viber_sessions SET
  opencode_selection=CASE WHEN json_extract(selection,'$.provider')='opencode' THEN selection END,
  opencode_thread=COALESCE(json_extract(threads,'$.opencode'),
    CASE WHEN json_extract(thread,'$.provider')='opencode' THEN thread END),
  opencode_active_thread=CASE WHEN json_extract(thread,'$.provider')='opencode' THEN thread END,
  selection=CASE WHEN json_extract(selection,'$.provider')='opencode'
    THEN '${rollbackSelection}' ELSE selection END,
  thread=CASE WHEN json_extract(thread,'$.provider')='opencode' THEN NULL ELSE thread END,
  threads=json_remove(threads,'$.opencode')
WHERE json_extract(selection,'$.provider')='opencode' OR
  json_extract(thread,'$.provider')='opencode' OR json_type(threads,'$.opencode') IS NOT NULL;

${legacySelectionTrigger}
CREATE TRIGGER viber_opencode_clear AFTER INSERT ON viber_messages
WHEN NEW.role='user' AND NEW.content='/clear' AND NEW.configuration IS NULL AND NEW.status='completed'
BEGIN
  UPDATE viber_sessions SET opencode_thread=NULL, opencode_active_thread=NULL WHERE id=NEW.session_id;
END;
`;
