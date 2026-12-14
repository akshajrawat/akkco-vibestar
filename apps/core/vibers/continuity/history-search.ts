import type { Database } from "../../storage/database";

import { viberEligible } from "../../storage/history-schema";

export interface HistoryMatch {
  id: string;
  session_id: string;
  role: "user" | "assistant";
  created_at: string;
  passage: string;
}

const searchExpression = (query: string) =>
  (query.match(/"[^"]+"|[\p{L}\p{N}_]+/gu) ?? [])
    .map((part) => part.replace(/^"|"$/g, ""))
    .filter((part) => /[\p{L}\p{N}_]/u.test(part))
    .slice(0, 24)
    .map((part) => `"${part.replaceAll('"', '""')}"`)
    .join(" AND ");

export const searchHistory = (
  db: Database,
  scope:
    | { teamId: string; through: number }
    | {
        sessionId: string;
        profileId: string;
        repositoryId: string | null;
        before: number;
        currentSessionOnly: boolean;
      },
  query: string,
  offset: number,
  limit: number,
) => {
  const expression = searchExpression(query);
  if (!expression) {
    return [];
  }

  const team = "teamId" in scope;
  const messages = team ? "viber_team_messages" : "viber_messages";
  const index = `${messages}_fts`;

  const filter = team
    ? "m.team_id=? AND m.published_order<=? AND m.status='completed'"
    : `s.profile_id=? AND s.repository_id IS ? AND m.rowid<? AND (?=0 OR s.id=?) AND ${viberEligible("m")}`;

  return db.all<HistoryMatch>(
    `SELECT m.id, ${team ? "m.team_id" : "m.session_id"} AS session_id,
       ${team ? "CASE WHEN m.profile_id IS NULL THEN 'user' ELSE 'assistant' END" : "m.role"} AS role,
       m.created_at,substr(snippet(${index},0,'','',' … ',32),1,1200) AS passage
     FROM ${index} JOIN ${messages} m ON m.rowid=${index}.rowid AND m.id=${index}.message_id
     ${team ? "" : "JOIN viber_sessions s ON s.id=m.session_id"}
     WHERE ${index} MATCH ? AND ${filter}
     ORDER BY bm25(${index}),m.rowid DESC LIMIT ? OFFSET ?`,
    expression,
    ...(team
      ? [scope.teamId, scope.through]
      : [
          scope.profileId,
          scope.repositoryId,
          scope.before,
          Number(scope.currentSessionOnly),
          scope.sessionId,
        ]),
    limit,
    offset,
  );
};
