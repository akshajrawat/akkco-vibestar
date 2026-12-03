import { AdeError, now } from "../domain";
import { redact } from "../execution/runtime/process";
import type { Database } from "../storage/database";
import { ViberWorkspaceSchema, type ViberWorkspace } from "../vibers/contracts";
import { ViberStore } from "../vibers/store";
import {
  delegationDepth,
  delegationResultLength,
  type DelegationOrigin,
  type DelegationStatus,
  type ViberDelegation,
} from "./contracts";

type DelegationRecord = Omit<ViberDelegation, "target_name" | "inputs"> & { inputs: string };

const columns =
  "id,origin_session_id,origin_message_id,source_profile_id,target_profile_id,task,inputs,depth,status,run_id,result,error,created_at,updated_at";

const active = "status IN ('queued','running')";

export class DelegationStore {
  private readonly profiles: ViberStore;

  constructor(private readonly db: Database) {
    this.profiles = new ViberStore(db);
  }

  private view = (record: DelegationRecord): ViberDelegation => ({
    ...record,
    inputs: JSON.parse(record.inputs) as string[],
    target_name: this.profiles.profile(record.target_profile_id).name,
  });

  get = (id: string) => {
    const record = this.db.all<DelegationRecord>(
      `SELECT ${columns} FROM viber_delegations WHERE id=?`,
      id,
    )[0];

    if (!record) {
      throw new AdeError("not_found", "Delegation not found.");
    }

    return this.view(record);
  };

  list = (sessionId: string) =>
    this.db
      .all<DelegationRecord>(
        `SELECT ${columns} FROM viber_delegations WHERE origin_session_id=? ORDER BY created_at,rowid`,
        sessionId,
      )
      .map(this.view);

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

  activeTarget = (profileId: string) =>
    this.db.all(
      `SELECT 1 FROM viber_delegations WHERE target_profile_id=? AND ${active}`,
      profileId,
    ).length > 0;

  /** A pending delegation in the opposite direction would make the two Vibers wait on each other. */
  reverses = (sourceId: string, targetId: string) =>
    this.db.all(
      `SELECT 1 FROM viber_delegations WHERE source_profile_id=? AND target_profile_id=? AND ${active}`,
      targetId,
      sourceId,
    ).length > 0;

  create = (
    id: string,
    origin: DelegationOrigin,
    targetId: string,
    request: { task: string; context: string; inputs: string[] },
    fingerprint: string,
  ) => {
    const timestamp = now();

    this.db.run(
      `INSERT INTO viber_delegations(id,origin_session_id,origin_message_id,source_profile_id,target_profile_id,task,context,inputs,depth,fingerprint,status,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,'queued',?,?)`,
      id,
      origin.sessionId,
      origin.messageId,
      origin.profileId,
      targetId,
      redact(request.task),
      redact(request.context),
      JSON.stringify(request.inputs),
      delegationDepth,
      fingerprint,
      timestamp,
      timestamp,
    );
  };

  start = (id: string) =>
    this.db.run(
      "UPDATE viber_delegations SET status='running',updated_at=? WHERE id=? AND status='queued'",
      now(),
      id,
    ).changes > 0;

  bindRun = (id: string, runId: string) =>
    this.db.run("UPDATE viber_delegations SET run_id=? WHERE id=?", runId, id);

  saveWorkspace = (id: string, workspace: ViberWorkspace | null) =>
    this.db.run(
      "UPDATE viber_delegations SET workspace=? WHERE id=?",
      workspace && JSON.stringify(ViberWorkspaceSchema.parse(workspace)),
      id,
    );

  /** Only the first terminal outcome is kept, so late or repeated results are ignored. */
  finish = (
    id: string,
    status: Exclude<DelegationStatus, "queued" | "running">,
    result?: string,
    error?: unknown,
  ) =>
    this.db.run(
      `UPDATE viber_delegations SET status=?,result=?,error=?,updated_at=? WHERE id=? AND ${active}`,
      status,
      result === undefined ? null : redact(result).slice(0, delegationResultLength),
      error === undefined
        ? null
        : redact(error instanceof Error ? error.message : String(error)).slice(0, 4000),
      now(),
      id,
    ).changes > 0;

  /** Workspaces still recorded after their delegation ended, for example after a crash. */
  staleWorkspaces = () =>
    this.db
      .all<{ id: string; workspace: string }>(
        `SELECT id,workspace FROM viber_delegations WHERE workspace IS NOT NULL AND NOT ${active}`,
      )
      .map(({ id, workspace }) => ({
        id,
        workspace: ViberWorkspaceSchema.parse(JSON.parse(workspace)),
      }));
}
