export const delegationSchema = `
CREATE TABLE IF NOT EXISTS viber_delegations(
  id TEXT PRIMARY KEY,
  origin_session_id TEXT NOT NULL REFERENCES viber_sessions(id) ON DELETE CASCADE,
  origin_message_id TEXT NOT NULL,
  source_profile_id TEXT NOT NULL REFERENCES agent_profiles(id),
  target_profile_id TEXT NOT NULL REFERENCES agent_profiles(id),
  target_name TEXT NOT NULL,
  task TEXT NOT NULL,
  context TEXT NOT NULL,
  inputs TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(inputs)),
  depth INTEGER NOT NULL CHECK(depth = 1),
  fingerprint TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed','cancelled','interrupted')),
  run_id TEXT UNIQUE REFERENCES utility_runs(id) ON DELETE SET NULL,
  result TEXT,
  error TEXT,
  workspace TEXT CHECK(workspace IS NULL OR json_valid(workspace)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(source_profile_id <> target_profile_id),
  UNIQUE(origin_message_id,fingerprint)
);

CREATE INDEX IF NOT EXISTS viber_delegation_origin ON viber_delegations(origin_session_id,created_at);
`;
