import { randomUUID } from "node:crypto";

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

const unfinished: Record<string, string> = {
  failed: "failed",
  cancelled: "was stopped",
  interrupted: "was interrupted",
};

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

  /** Ends a message that could not be delivered, or whose delivered turn could not record its outcome. */
  fail = (id: string, error: unknown) =>
    this.db.transaction(() => {
      const ended =
        this.db.run(
          `UPDATE viber_delegations SET status='failed',error=?,updated_at=? WHERE id=? AND ${active}`,
          redact(error instanceof Error ? error.message : String(error)).slice(0, 4000),
          now(),
          id,
        ).changes > 0;

      if (ended) {
        this.warnSender(id);
      }
    });

  /**
   * Tells the sender's chat when a delivered turn ended unfinished after it may have changed the
   * sender's checkout, so the user sees it before the sender's next turn there.
   */
  private warnSender = (id: string) => {
    const delegation = this.db.all<{
      origin_session_id: string;
      target_name: string;
      status: string;
    }>(
      `SELECT d.origin_session_id,d.target_name,d.status FROM viber_delegations d
       JOIN viber_messages m ON m.id=d.target_message_id
       WHERE d.id=? AND d.status IN ('failed','cancelled','interrupted') AND m.effects<>'none'`,
      id,
    )[0];

    if (delegation) {
      this.postWarning(
        delegation.origin_session_id,
        delegation.target_name,
        unfinished[delegation.status],
      );
    }
  };

  /** A Continue of a delivered message also works in the sender's checkout. */
  warnContinuation = (messageId: string, senderSessionId: string, targetName: string) =>
    this.db.transaction(() => {
      const message = this.db.all<{ status: string }>(
        "SELECT status FROM viber_messages WHERE id=? AND effects<>'none'",
        messageId,
      )[0];

      if (message && unfinished[message.status]) {
        this.postWarning(senderSessionId, targetName, unfinished[message.status]);
      }
    });

  private postWarning = (sessionId: string, targetName: string, outcome: string) => {
    const timestamp = now();

    this.db.run(
      "INSERT INTO viber_messages(id,session_id,role,content,status,created_at,effects) VALUES(?,?,'assistant',?,'completed',?,'none')",
      randomUUID(),
      sessionId,
      `${targetName} ${outcome} while working in this chat's checkout and may have changed files. Review the checkout before continuing.`,
      timestamp,
    );

    this.db.run("UPDATE viber_sessions SET updated_at=? WHERE id=?", timestamp, sessionId);
  };

  /** Records the delivered message's outcome; only the first terminal outcome is kept. */
  finish = (id: string) =>
    this.db.transaction(() => {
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

      const ended =
        this.db.run(
          `UPDATE viber_delegations SET status=?,result=?,error=?,updated_at=? WHERE id=? AND ${active}`,
          status,
          status === "completed" ? message!.reply!.slice(0, delegationResultLength) : null,
          status === "completed"
            ? null
            : redact(message?.error ?? "The delegated message did not finish.").slice(0, 4000),
          now(),
          id,
        ).changes > 0;

      if (ended) {
        this.warnSender(id);
      }

      return ended;
    });

  /**
   * Settles messages after the core stopped. A message already posted is never sent again: it
   * keeps the outcome its target recorded, otherwise it becomes interrupted. Queued messages stay
   * queued and are sent once their target is free.
   */
  recover = () =>
    this.db.transaction(() => {
      const timestamp = now();

      this.db.run(
        "UPDATE viber_delegations SET status='running' WHERE status='queued' AND target_message_id IN (SELECT id FROM viber_messages)",
      );

      const posted = this.db.all<{ id: string }>(
        "SELECT id FROM viber_delegations WHERE status='running'",
      );

      this.db.run(
        `UPDATE viber_delegations SET status='completed',result=substr(${delegationReply},1,?),error=NULL,updated_at=?
         WHERE status='running' AND ${delegationReply} IS NOT NULL`,
        delegationResultLength,
        timestamp,
      );

      this.db.run(
        `UPDATE viber_delegations
         SET status=m.status,error=substr(coalesce(m.error,'The delegated message did not finish.'),1,4000),updated_at=?
         FROM viber_messages m
         WHERE m.id=viber_delegations.target_message_id AND viber_delegations.status='running'
           AND m.status IN ('failed','cancelled')`,
        timestamp,
      );

      this.db.run(
        "UPDATE viber_delegations SET status='interrupted',error='Execution core stopped. The delegated message was not repeated.',updated_at=? WHERE status='running'",
        timestamp,
      );

      for (const { id } of posted) {
        this.warnSender(id);
      }
    });
}
