import { AdeError, now } from "../domain";
import { redact } from "../execution/runtime/process";
import type { Database } from "../storage/database";
import {
  delegationDepth,
  delegationResultLength,
  type DelegationOrigin,
  type DelegationStatus,
  type ViberDelegation,
} from "./contracts";
import { delegationReply } from "./schema";

const columns =
  "id,origin_session_id,origin_message_id,source_profile_id,source_name,target_profile_id,target_name,target_session_id,target_message_id,task,context,depth,status,result,error,created_at,updated_at";

const active = "status IN ('queued','running')";

export const terminal = (status: DelegationStatus) => status !== "queued" && status !== "running";

export class DelegationStore {
  constructor(private readonly db: Database) {}

  get = (id: string) => {
    const record = this.db.all<ViberDelegation>(
      `SELECT ${columns} FROM viber_delegations WHERE id=?`,
      id,
    )[0];

    if (!record) {
      throw new AdeError("not_found", "Delegation not found.");
    }

    return record;
  };

  existing = (messageId: string, fingerprint: string) =>
    this.db.all<{ id: string }>(
      "SELECT id FROM viber_delegations WHERE origin_message_id=? AND fingerprint=?",
      messageId,
      fingerprint,
    )[0]?.id;

  requested = (messageId: string) =>
    this.db.all<{ count: number }>(
      "SELECT count(*) AS count FROM viber_delegations WHERE origin_message_id=?",
      messageId,
    )[0].count;

  /** A delivered message the target is still answering. */
  delivered = (profileId: string) =>
    this.db.all(
      "SELECT 1 FROM viber_delegations WHERE target_profile_id=? AND status='running'",
      profileId,
    ).length > 0;

  /** Messages waiting for their target, oldest first. */
  queued = () =>
    this.db.all<ViberDelegation>(
      `SELECT ${columns} FROM viber_delegations WHERE status='queued' ORDER BY created_at,rowid`,
    );

  /** The sender's checkout for a delivered message, or for a continuation of one. */
  checkout = (messageId: string) =>
    this.db.all<{ sessionId: string; profileId: string }>(
      `WITH RECURSIVE chain(id) AS (
         SELECT ?
         UNION SELECT json_extract(m.configuration,'$.continue_message_id')
         FROM viber_messages m JOIN chain ON m.id=chain.id
         WHERE json_extract(m.configuration,'$.continue_message_id') IS NOT NULL
       )
       SELECT origin_session_id AS sessionId,source_profile_id AS profileId
       FROM viber_delegations WHERE target_message_id IN (SELECT id FROM chain)`,
      messageId,
    )[0];

  create = (
    id: string,
    origin: DelegationOrigin,
    source: { name: string },
    target: { id: string; name: string; sessionId: string; messageId: string },
    request: { task: string; context: string },
    fingerprint: string,
  ) => {
    const timestamp = now();

    this.db.run(
      `INSERT INTO viber_delegations(id,origin_session_id,origin_message_id,source_profile_id,source_name,target_profile_id,target_name,target_session_id,target_message_id,task,context,depth,fingerprint,status,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'queued',?,?)`,
      id,
      origin.sessionId,
      origin.messageId,
      origin.profileId,
      source.name,
      target.id,
      target.name,
      target.sessionId,
      target.messageId,
      request.task,
      request.context,
      delegationDepth,
      fingerprint,
      timestamp,
      timestamp,
    );
  };

  markDelivered = (id: string) =>
    this.db.run(
      "UPDATE viber_delegations SET status='running',updated_at=? WHERE id=? AND status='queued'",
      now(),
      id,
    );

  /** Ends a message that could not be delivered. */
  fail = (id: string, error: unknown) =>
    this.db.run(
      `UPDATE viber_delegations SET status='failed',error=?,updated_at=? WHERE id=? AND ${active}`,
      redact(error instanceof Error ? error.message : String(error)).slice(0, 4000),
      now(),
      id,
    );

  /** Records the delivered message's outcome; only the first terminal outcome is kept. */
  finish = (id: string) => {
    const message = this.db.all<{ status: string; error: string | null; reply: string | null }>(
      `SELECT m.status,m.error,${delegationReply} AS reply
       FROM viber_delegations JOIN viber_messages m ON m.id=viber_delegations.target_message_id
       WHERE viber_delegations.id=?`,
      id,
    )[0];

    const status: Exclude<DelegationStatus, "queued" | "running"> =
      message?.status === "completed" && message.reply !== null
        ? "completed"
        : message?.status === "cancelled" || message?.status === "interrupted"
          ? message.status
          : "failed";

    return (
      this.db.run(
        `UPDATE viber_delegations SET status=?,result=?,error=?,updated_at=? WHERE id=? AND ${active}`,
        status,
        status === "completed" ? message!.reply!.slice(0, delegationResultLength) : null,
        status === "completed"
          ? null
          : redact(message?.error ?? "The delegated message did not finish.").slice(0, 4000),
        now(),
        id,
      ).changes > 0
    );
  };
}
