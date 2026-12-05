export const teamSchema = `
CREATE TABLE IF NOT EXISTS viber_teams(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  logo TEXT,
  chief_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS viber_team_participants(
  team_id TEXT NOT NULL REFERENCES viber_teams(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL REFERENCES agent_profiles(id),
  workspace TEXT NOT NULL CHECK(json_valid(workspace)),
  selection TEXT CHECK(selection IS NULL OR json_valid(selection)),
  PRIMARY KEY(team_id,profile_id)
);

CREATE TABLE IF NOT EXISTS viber_team_removals(
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  workspace TEXT NOT NULL CHECK(json_valid(workspace))
);

CREATE TABLE IF NOT EXISTS viber_team_threads(
  team_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  protocol TEXT,
  configuration TEXT NOT NULL,
  received_through INTEGER NOT NULL,
  omitted TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(omitted)),
  status TEXT NOT NULL CHECK(status IN ('ready','uncertain')),
  PRIMARY KEY(team_id,profile_id,provider),
  UNIQUE(provider,thread_id),
  FOREIGN KEY(team_id,profile_id) REFERENCES viber_team_participants(team_id,profile_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS viber_team_messages(
  position INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  team_id TEXT NOT NULL REFERENCES viber_teams(id) ON DELETE CASCADE,
  profile_id TEXT REFERENCES agent_profiles(id),
  sender_name TEXT NOT NULL,
  content TEXT NOT NULL,
  reply_to_id TEXT,
  mentions TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(mentions)),
  request_fingerprint TEXT,
  run_id TEXT UNIQUE REFERENCES utility_runs(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed','cancelled','interrupted')),
  error TEXT,
  created_at TEXT NOT NULL,
  published_order INTEGER UNIQUE,
  UNIQUE(team_id,id),
  UNIQUE(reply_to_id,profile_id),
  FOREIGN KEY(team_id,reply_to_id) REFERENCES viber_team_messages(team_id,id)
);

CREATE INDEX IF NOT EXISTS viber_team_feed ON viber_team_messages(team_id,position);
CREATE INDEX IF NOT EXISTS viber_team_history ON viber_team_messages(team_id,published_order);
`;
