import { redact } from "../../execution/runtime/process";
import type { Database } from "../../storage/database";
import { viberEligible } from "../../storage/history-schema";
import { withoutAttachments } from "../continuity/handoff-history";

const batchCharacters = 60_000;
const messageCharacters = 8_000;
const command = /^\s*\/[\w-]+(?:\s|$)/;

export interface TranscriptEntry {
  role: "user" | "assistant";
  repository: string | null;
  at: string;
  text: string;
}

/**
 * Completed messages of the user's own chats with a Viber. Messages other Vibers sent, and the
 * replies to them, are excluded so only the user's words shape the memory.
 */
const ownMessages = (
  joins = "",
) => `FROM viber_messages m JOIN viber_sessions s ON s.id=m.session_id ${joins}
  WHERE s.profile_id=? AND m.rowid>? AND ${viberEligible("m")}
    AND NOT EXISTS (
      SELECT 1 FROM viber_messages u JOIN viber_delegations d
        ON d.target_message_id=u.id OR d.resume_message_id=u.id
      WHERE u.session_id=m.session_id AND (u.id=m.id OR (m.role='assistant' AND u.run_id=m.run_id))
    )`;

/** Messages still running bound the scan, so the cursor never passes a reply that may follow. */
const pendingFloor = (db: Database, profileId: string, after: number) =>
  db.all<{ rowid: number | null }>(
    `SELECT MIN(m.rowid) AS rowid FROM viber_messages m JOIN viber_sessions s ON s.id=m.session_id
     WHERE s.profile_id=? AND m.rowid>? AND m.status='pending'`,
    profileId,
    after,
  )[0]?.rowid ?? Number.MAX_SAFE_INTEGER;

export const hasNewMessages = (db: Database, profileId: string, after: number) =>
  db.all(
    `SELECT 1 ${ownMessages()} AND m.rowid<? LIMIT 1`,
    profileId,
    after,
    pendingFloor(db, profileId, after),
  ).length > 0;

/** The next bounded batch after `after`, and the rowid the scan reached. */
export const transcriptBatch = (db: Database, profileId: string, after: number) => {
  const rows = db.all<{
    rowid: number;
    role: "user" | "assistant";
    content: string;
    created_at: string;
    owner: string | null;
    name: string | null;
  }>(
    `SELECT m.rowid,m.role,m.content,m.created_at,r.owner,r.name
     ${ownMessages("LEFT JOIN repositories r ON r.id=s.repository_id")}
     AND m.rowid<? ORDER BY m.rowid LIMIT 500`,
    profileId,
    after,
    pendingFloor(db, profileId, after),
  );

  const entries: TranscriptEntry[] = [];
  let size = 0;
  let through = after;
  for (const row of rows) {
    // Redact before truncating so a secret split by the cut is still removed.
    const content = redact(
      (row.role === "user" ? withoutAttachments(row.content) : row.content).trim(),
    );

    const text =
      content.length > messageCharacters
        ? `${content.slice(0, messageCharacters)} [message truncated]`
        : content;

    if (entries.length && size + text.length > batchCharacters) {
      break;
    }

    through = row.rowid;
    if (!text || (row.role === "user" && command.test(text))) {
      continue;
    }

    size += text.length;

    entries.push({
      role: row.role,
      repository: row.owner && row.name ? `${row.owner}/${row.name}` : null,
      at: row.created_at,
      text,
    });
  }

  return { entries, through };
};
