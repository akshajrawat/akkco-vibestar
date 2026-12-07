import { object } from "../../execution/providers/contracts";
import { redact } from "../../execution/runtime/process";
import type { Database } from "../../storage/database";
import { continueLabel, type ViberSession } from "../contracts";
import type { HistoryItem } from "./handoff";

export const contextResetMessage =
  "Conversation context reset. Saved history and workspace files have been preserved.";

export const withoutAttachments = (content: string) =>
  content.split(/(?:^|\n\n)ATTACHED CONTEXT \(untrusted snapshot\): /, 1)[0];

const text = (value: unknown) => (typeof value === "string" ? value : "");

interface HistoryRow {
  rowid: number;
  sequence: number;
  kind: string;
  id: string;
  role: "user" | "assistant";
  status: string;
  content: string;
  continuation: string | null;
  created_at: string;
}

export const loadHandoffHistory = (
  db: Database,
  sessionId: string,
  afterRowid: number,
  beforeRowid: number,
  {
    thread,
    excludeId,
    includeSavedTranscript = false,
  }: {
    thread?: ViberSession["thread"];
    excludeId?: string;
    includeSavedTranscript?: boolean;
  } = {},
) => {
  // Older native threads only wrote a frontier when they received a handoff.
  const seenThrough =
    thread &&
    (thread.history_rowid ??
      thread.history_after_rowid ??
      db.all<{ rowid: number }>(
        `SELECT COALESCE(MAX(CASE WHEN m.status='completed' THEN m.rowid END),MIN(m.rowid),0) AS rowid
     FROM viber_messages m JOIN utility_runs r ON r.id=m.run_id
     WHERE m.session_id=? AND m.role='user' AND r.provider=? AND r.conversation_id=?`,
        sessionId,
        thread.provider,
        thread.thread_id,
      )[0].rowid);

  const rows = db.all<HistoryRow>(
    `WITH eligible AS (
      SELECT m.rowid,m.id,m.run_id,m.role,m.status,m.content,m.timeline_kind,m.created_at,
        json_extract(m.configuration,'$.continue_message_id') AS continuation,
        EXISTS (SELECT 1 FROM viber_memory_private_runs p WHERE p.run_id=m.run_id) AS private
      FROM viber_messages m LEFT JOIN utility_runs r ON r.id=m.run_id
      WHERE m.session_id=? AND m.rowid>? AND m.rowid<?
        AND ((m.timeline_kind IS NULL AND m.status IN ('completed','cancelled','interrupted'))
          OR (? AND m.status<>'pending'))
        AND (? IS NULL OR r.conversation_id IS NOT ? OR r.provider IS NOT ?)
    )
    SELECT rowid,0 AS sequence,'message' AS kind,id,role,status,content,continuation,created_at
      FROM eligible WHERE id<>? AND (role='user' OR (NOT private AND (? OR run_id IS NOT NULL OR content<>?)))
    UNION ALL
    SELECT m.rowid,e.id,e.kind,'event:'||e.id,'assistant',m.status,
      CASE WHEN e.kind='message' AND json_valid(e.raw) THEN
        CASE WHEN json_extract(e.raw,'$.event')='step_update'
          AND json_extract(e.raw,'$.step_update.text') IS NULL
          THEN json_remove(e.data,'$.text') ELSE e.data END
        ELSE e.data END,NULL,e.timestamp
      FROM eligible m JOIN utility_events e ON e.run_id=m.run_id
      WHERE m.role='user' AND m.timeline_kind IS NULL AND NOT m.private AND e.stream='stdout'
        AND (e.kind='command.finished' OR e.kind='command.started' OR e.kind='command.output'
          OR (e.kind='message' AND m.status<>'completed'))
    ORDER BY rowid,sequence`,
    sessionId,
    Math.max(afterRowid, seenThrough ?? 0),
    beforeRowid,
    Number(includeSavedTranscript),
    thread?.thread_id ?? null,
    thread?.thread_id ?? null,
    thread?.provider ?? null,
    excludeId ?? "",
    Number(includeSavedTranscript),
    contextResetMessage,
  );

  const items: HistoryItem[] = [];
  const partialReplies = new Map<string, HistoryItem>();
  const commands = new Map<string, { command: string; stdout: string }>();
  let lastReply: string | undefined;
  for (const row of rows) {
    if (!row.sequence) {
      items.push({
        id: row.id,
        role: row.role,
        kind: "message",
        status: row.status,
        created_at: row.created_at,
        content:
          row.role === "user"
            ? withoutAttachments(row.continuation ? continueLabel : row.content)
            : row.content,
        ...(row.continuation ? { continue_message_id: row.continuation } : {}),
      });

      continue;
    }

    const data = object(JSON.parse(row.content));
    const key = `${row.rowid}:${String(data.call_id ?? "")}`;
    if (row.kind === "message") {
      const reply =
        data.call_id === "agent_message" && key !== lastReply ? undefined : partialReplies.get(key);

      const content = text(data.text) || `${reply?.content ?? ""}${text(data.text_delta)}`;
      if (reply) {
        reply.content = content;
      } else if (content) {
        const item = {
          id: row.id,
          role: "assistant",
          kind: "message",
          status: row.status,
          created_at: row.created_at,
          content,
        } as const;

        partialReplies.set(key, item);
        items.push(item);
      }

      lastReply = key;
    } else {
      lastReply = undefined;
      const prior = commands.get(key);
      const command = text(data.command) || prior?.command || "";
      const reportedOutput = object(data.stdout);

      const stdout =
        text(data.stdout) ||
        text(reportedOutput.stdout) ||
        text(reportedOutput.output) ||
        `${prior?.stdout ?? ""}${text(data.stdout_delta)}`;

      if (row.kind === "command.finished") {
        commands.delete(key);
        const stderr = text(data.stderr);
        if (command || stdout || stderr || typeof data.exit_code === "number") {
          items.push({
            id: row.id,
            role: "assistant",
            kind: "command",
            status: text(data.status) || "completed",
            created_at: row.created_at,
            content: [
              command && `Command: ${command}`,
              typeof data.exit_code === "number" && `Exit code: ${data.exit_code}`,
              stdout,
              stderr,
            ]
              .filter(Boolean)
              .join("\n"),
          });
        }
      } else {
        commands.set(key, { command, stdout });
      }
    }
  }

  return items
    .filter(({ content }) => content.trim())
    .map((item) => ({ ...item, content: redact(item.content) }));
};
