export const delegationSchema = `
CREATE TABLE IF NOT EXISTS viber_delegations(
  id TEXT PRIMARY KEY,
  origin_session_id TEXT NOT NULL REFERENCES viber_sessions(id) ON DELETE CASCADE,
  origin_message_id TEXT NOT NULL,
  source_profile_id TEXT NOT NULL REFERENCES agent_profiles(id),
  source_name TEXT NOT NULL DEFAULT '',
  target_profile_id TEXT NOT NULL REFERENCES agent_profiles(id),
  target_name TEXT NOT NULL,
  target_session_id TEXT REFERENCES viber_sessions(id) ON DELETE SET NULL,
  target_message_id TEXT,
  task TEXT NOT NULL,
  context TEXT NOT NULL,
  depth INTEGER NOT NULL CHECK(depth = 1),
  fingerprint TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed','cancelled','interrupted')),
  awaited INTEGER NOT NULL DEFAULT 0,
  resume_message_id TEXT,
  result TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(source_profile_id <> target_profile_id),
  UNIQUE(origin_message_id,fingerprint)
);

CREATE INDEX IF NOT EXISTS viber_delegation_origin ON viber_delegations(origin_session_id,created_at);
`;

/** Columns added after the first delegation schema, which ran delegated tasks outside any chat. */
export const delegationColumns = {
  source_name: "TEXT NOT NULL DEFAULT ''",
  target_session_id: "TEXT REFERENCES viber_sessions(id) ON DELETE SET NULL",
  target_message_id: "TEXT",
  awaited: "INTEGER NOT NULL DEFAULT 0",
  resume_message_id: "TEXT",
};

/** Created after the column migration, since older tables gain these columns there. */
export const delegationIndexes = `
CREATE INDEX IF NOT EXISTS viber_delegation_target ON viber_delegations(target_message_id);
CREATE INDEX IF NOT EXISTS viber_delegation_resume ON viber_delegations(resume_message_id);
`;

/** The target Viber's reply from the delegated message's own run, once that message completed. */
export const delegationReply = `(SELECT a.content FROM viber_messages u
  JOIN viber_messages a ON a.session_id=u.session_id AND a.role='assistant' AND a.run_id=u.run_id
  WHERE u.id=viber_delegations.target_message_id AND u.status='completed'
  ORDER BY a.rowid LIMIT 1)`;
