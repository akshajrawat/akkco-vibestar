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
  "id,origin_session_id,origin_message_id,source_profile_id,source_name,target_profile_id,target_name,target_session_id,target_message_id,task,context,depth,status,awaited,resume_message_id,result,error,created_at,updated_at";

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

  requested = (messageId: string) => {
    const row = this.db.all<{ count: number }>(
      "SELECT count(*) AS count FROM viber_delegations WHERE origin_message_id=?",
      messageId,
    )[0];

    if (!row) {
      throw new AdeError("storage", "Missing delegation count.");
    }

    return row.count;
  };

  /** Delivered messages each target is still answering. */
  running = (profileId: string) =>
    this.db.all<{ id: string }>(
      "SELECT id FROM viber_delegations WHERE target_profile_id=? AND status='running'",
      profileId,
    );

  /** Messages waiting for their target, oldest first. */
  queued = () =>
    this.db.all<ViberDelegation>(
      `SELECT ${columns} FROM viber_delegations WHERE status='queued' ORDER BY created_at,rowid`,
    );

  /** This chat's own delegations; any ID it did not request is rejected. */
  owned = (sessionId: string, ids: string[]) => {
    const records = this.db.all<ViberDelegation>(
      `SELECT ${columns} FROM viber_delegations WHERE origin_session_id=? AND id IN (SELECT value FROM json_each(?)) ORDER BY created_at,rowid`,
      sessionId,
      JSON.stringify(ids),
    );

    if (records.length !== ids.length) {
      throw new AdeError(
        "not_found",
        "Use delegation IDs that delegate_to_viber returned in this chat.",
      );
    }

    return records;
  };

  /** Suspends the sender until these delegations finish; a result already delivered is not sent again. */
  await = (sessionId: string, ids: string[]) =>
    this.db.run(
      "UPDATE viber_delegations SET awaited=1,updated_at=? WHERE origin_session_id=? AND id IN (SELECT value FROM json_each(?)) AND resume_message_id IS NULL",
      now(),
      sessionId,
      JSON.stringify(ids),
    );

  /** The sender no longer waits, so it is not resumed automatically. */
  dropWait = (sessionId: string) =>
    this.db.run(
      "UPDATE viber_delegations SET awaited=0 WHERE origin_session_id=? AND awaited=1 AND resume_message_id IS NULL",
      sessionId,
    ).changes > 0;

  /** Names of the Vibers a suspended chat is waiting for. */
  waitingFor = (sessionId: string) =>
    this.db
      .all<{ target_name: string }>(
        "SELECT DISTINCT target_name FROM viber_delegations WHERE origin_session_id=? AND awaited=1 AND resume_message_id IS NULL ORDER BY target_name",
        sessionId,
      )
      .map(({ target_name }) => target_name);

  /** Awaited delegations of suspended chats whose every awaited delegation finished, oldest first. */
  resumable = () =>
    this.db.all<ViberDelegation>(
      `SELECT ${columns} FROM viber_delegations d
       WHERE awaited=1 AND resume_message_id IS NULL AND NOT EXISTS (
         SELECT 1 FROM viber_delegations w
         WHERE w.origin_session_id=d.origin_session_id AND w.awaited=1 AND w.resume_message_id IS NULL AND w.${active}
       )
       ORDER BY updated_at,rowid`,
    );

  markResumed = (ids: string[], messageId: string) =>
    this.db.run(
      "UPDATE viber_delegations SET resume_message_id=? WHERE id IN (SELECT value FROM json_each(?)) AND resume_message_id IS NULL",
      messageId,
      JSON.stringify(ids),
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

    const outcome = delegation ? unfinished[delegation.status] : undefined;
    if (delegation && outcome) {
      this.postWarning(delegation.origin_session_id, delegation.target_name, outcome);
    }
  };

  /** A Continue of a delivered message also works in the sender's checkout. */
  warnContinuation = (messageId: string, senderSessionId: string, targetName: string) =>
    this.db.transaction(() => {
      const message = this.db.all<{ status: string }>(
        "SELECT status FROM viber_messages WHERE id=? AND effects<>'none'",
        messageId,
      )[0];

      const outcome = message ? unfinished[message.status] : undefined;
      if (outcome) {
        this.postWarning(senderSessionId, targetName, outcome);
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
      this.db.run(
        "UPDATE viber_delegations SET status='running' WHERE status='queued' AND target_message_id IN (SELECT id FROM viber_messages)",
      );

      const posted = this.db.all<{ id: string; ended: number }>(
        `SELECT viber_delegations.id,
           m.status IN ('failed','cancelled','interrupted') OR ${delegationReply} IS NOT NULL AS ended
         FROM viber_delegations JOIN viber_messages m ON m.id=viber_delegations.target_message_id
         WHERE viber_delegations.status='running'`,
      );

      // A recorded outcome is kept exactly as the live path records it.
      for (const { id, ended } of posted) {
        if (ended) {
          this.finish(id);
        }
      }

      const unanswered = this.db.all<{ id: string }>(
        "SELECT id FROM viber_delegations WHERE status='running'",
      );

      this.db.run(
        "UPDATE viber_delegations SET status='interrupted',error='Execution core stopped. The delegated message was not repeated.',updated_at=? WHERE status='running'",
        now(),
      );

      for (const { id } of unanswered) {
        this.warnSender(id);
      }
    });
}
