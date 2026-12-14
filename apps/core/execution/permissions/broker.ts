import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";

import { AdeError, now, type CoreEvent } from "../../domain";
import type { Database } from "../../storage/database";
import type { WorkspaceAccess } from "../contracts";
import {
  maxPermissionCommandLength,
  permissionsChangedEvent,
  PermissionRequestSchema,
  type PermissionDecision,
  type PermissionMode,
  type PermissionRequest,
  type PermissionToolKind,
} from "./contracts";
import { allPathsInsideWorkspace, checkSafetyFloor, resolveCanonicalPath } from "./safety";

interface PermissionEvaluateInput {
  sessionId: string;
  teamId?: string;
  runId: string;
  mode: PermissionMode;
  tool: string;
  kind: PermissionToolKind;
  command?: string;
  cwd: string;
  paths?: string[];
  workspaceRoots: string[];
  summary?: string;
  background?: boolean;
  /** A read-only background turn has no one to ask, so it never prompts. */
  access?: WorkspaceAccess;
  /** Externally triggered runs never use more than supervised mode. */
  outside?: boolean;
  /** Reports while the request waits for the user. */
  onWait?: (waiting: boolean) => void;
  signal?: AbortSignal;
}

interface PermissionEvaluationResult {
  allowed: boolean;
  decision: PermissionDecision;
  reason?: string;
  safety_floor?: string;
}

interface PendingEntry {
  request: PermissionRequest;
  scopeKey: string;
  canonicalCwd: string;
  grantKey: string | null;
  onWait?: (waiting: boolean) => void;
  resolve: (decision: PermissionDecision) => void;
  cleanup: () => void;
}

const defaultSummary = (input: {
  tool: string;
  kind: PermissionToolKind;
  command?: string;
  paths: string[];
}) => {
  if (input.command) {
    return `Run command: ${input.command.slice(0, 160)}`;
  }

  if (input.paths.length) {
    return `${input.tool}: ${input.paths.slice(0, 3).join(", ")}`;
  }

  return `${input.tool} (${input.kind})`;
};

const evaluateModePolicy = (
  mode: PermissionMode,
  kind: PermissionToolKind,
  inWorkspace: boolean,
) => {
  if (kind === "read") {
    return inWorkspace || mode === "full";
  }

  if (kind === "edit") {
    return mode === "edits" || mode === "auto" || mode === "full";
  }

  return mode === "full";
};

export class PermissionBroker {
  private readonly pendingRequests = new Map<string, PendingEntry>();

  private readonly sessionGrants = new Map<string, Set<string>>();

  private closed = false;

  constructor(
    private readonly db: Database,
    private readonly root: string,
    private readonly emit: (event: CoreEvent) => void,
    private readonly changed: (id?: string) => void,
  ) {}

  list = (sessionId: string): PermissionRequest[] =>
    [...this.pendingRequests.values()]
      .filter(({ request }) => request.session_id === sessionId && !request.team_id)
      .map(({ request }) => request);

  listTeam = (teamId: string): PermissionRequest[] =>
    [...this.pendingRequests.values()]
      .filter(({ request }) => request.team_id === teamId)
      .map(({ request }) => request);

  respond = (
    scope: { sessionId: string } | { teamId: string },
    requestId: string,
    decision: PermissionDecision,
  ) => {
    const entry = this.pendingRequests.get(requestId);

    const matches =
      entry &&
      ("teamId" in scope
        ? entry.request.team_id === scope.teamId
        : entry.request.session_id === scope.sessionId && !entry.request.team_id);

    if (!matches || !entry) {
      throw new AdeError("not_found", "This permission request is no longer pending.");
    }

    const oneTimeOnly = Boolean(entry.request.safety_floor || entry.request.command_truncated);

    const effectiveDecision: PermissionDecision =
      oneTimeOnly && decision !== "deny" ? "allow_once" : decision;

    if (!oneTimeOnly) {
      if (effectiveDecision === "allow_session" && entry.grantKey) {
        this.grantSession(entry.scopeKey, entry.grantKey);
      } else if (effectiveDecision === "allow_always") {
        if (entry.request.command) {
          this.saveAllowlist(entry.request.command, entry.canonicalCwd);
        } else if (entry.grantKey) {
          this.grantSession(entry.scopeKey, entry.grantKey);
        }
      }
    }

    this.settleEntry(entry, effectiveDecision);
    return { ok: true as const };
  };

  settleRun = (runId: string) => {
    for (const entry of [...this.pendingRequests.values()]) {
      if (entry.request.run_id === runId) {
        this.settleEntry(entry, "deny");
      }
    }
  };

  clearSession = (sessionId: string, teamId?: string) => {
    const key = this.scopeKey(sessionId, teamId);
    this.sessionGrants.delete(key);
  };

  close = () => {
    this.closed = true;
    for (const entry of [...this.pendingRequests.values()]) {
      this.settleEntry(entry, "deny");
    }
  };

  isCommandAllowlisted = (command: string, canonicalCwd: string) =>
    this.db.all(
      "SELECT 1 FROM permission_allowlist WHERE command=? AND cwd=? LIMIT 1",
      command,
      canonicalCwd,
    ).length > 0;

  saveAllowlist = (command: string, canonicalCwd: string) => {
    this.db.run(
      "INSERT OR IGNORE INTO permission_allowlist(command, cwd, created_at) VALUES(?,?,?)",
      command,
      canonicalCwd,
      now(),
    );
  };

  requestPermission = async (
    input: PermissionEvaluateInput,
  ): Promise<PermissionEvaluationResult> => {
    if (this.closed || input.signal?.aborted) {
      return {
        allowed: false,
        decision: "deny",
        reason: "Execution is no longer active.",
      };
    }

    const canonicalCwd = await realpath(input.cwd).catch(() => resolve(input.cwd));
    const paths = input.paths ?? [];
    const workspaceRoots = input.workspaceRoots.length ? input.workspaceRoots : [canonicalCwd];

    const safetyFloor = await checkSafetyFloor({
      kind: input.kind,
      tool: input.tool,
      command: input.command,
      cwd: canonicalCwd,
      paths,
      workspaceRoots,
      vibestarRoot: this.root,
    });

    const inWorkspace = await allPathsInsideWorkspace(canonicalCwd, paths, workspaceRoots);

    if (input.background && input.access !== "workspace-write") {
      if (safetyFloor) {
        return {
          allowed: false,
          decision: "deny",
          reason: safetyFloor,
          safety_floor: safetyFloor,
        };
      }

      if (input.kind === "read" && inWorkspace) {
        return { allowed: true, decision: "allow_once" };
      }

      return {
        allowed: false,
        decision: "deny",
        reason: "Read-only background runs cannot prompt for permissions.",
      };
    }

    const scopeKey = this.scopeKey(input.sessionId, input.teamId);

    const resolvedPaths = await Promise.all(
      paths.map((path) => resolveCanonicalPath(canonicalCwd, path)),
    );

    const grantKey = this.sessionGrantKey(
      input.kind,
      input.tool,
      input.command,
      canonicalCwd,
      resolvedPaths,
    );

    const mode = input.outside ? "supervised" : input.mode;

    if (!safetyFloor) {
      if (evaluateModePolicy(mode, input.kind, inWorkspace)) {
        return { allowed: true, decision: "allow_once" };
      }

      if (grantKey && this.sessionGrants.get(scopeKey)?.has(grantKey)) {
        return { allowed: true, decision: "allow_session" };
      }

      if (
        input.kind === "command" &&
        input.command &&
        this.isCommandAllowlisted(input.command, canonicalCwd)
      ) {
        return { allowed: true, decision: "allow_always" };
      }
    }

    if (this.closed || input.signal?.aborted) {
      return {
        allowed: false,
        decision: "deny",
        reason: "Execution ended before permission was granted.",
        ...(safetyFloor ? { safety_floor: safetyFloor } : {}),
      };
    }

    const id = randomUUID();

    const commandTruncated =
      input.command !== undefined && input.command.length > maxPermissionCommandLength;

    const request: PermissionRequest = PermissionRequestSchema.parse({
      id,
      session_id: input.sessionId,
      ...(input.teamId ? { team_id: input.teamId } : {}),
      run_id: input.runId,
      tool: input.tool,
      kind: input.kind,
      ...(input.command !== undefined
        ? { command: input.command.slice(0, maxPermissionCommandLength) }
        : {}),
      ...(commandTruncated ? { command_truncated: true as const } : {}),
      cwd: canonicalCwd.slice(0, 4000),
      paths: paths.slice(0, 100).map((path) => path.slice(0, 4000)),
      summary: (input.summary || defaultSummary({ ...input, paths })).slice(0, 2000),
      ...(safetyFloor ? { safety_floor: safetyFloor.slice(0, 500) } : {}),
      created_at: now(),
    });

    const decision = await new Promise<PermissionDecision>((resolveDecision) => {
      const onAbort = () => {
        this.settleEntry(entry, "deny");
      };

      const entry: PendingEntry = {
        request,
        scopeKey,
        canonicalCwd,
        grantKey: safetyFloor || commandTruncated ? null : grantKey,
        onWait: input.onWait,
        resolve: resolveDecision,
        cleanup: () => {
          input.signal?.removeEventListener("abort", onAbort);
        },
      };

      this.pendingRequests.set(id, entry);
      input.signal?.addEventListener("abort", onAbort, { once: true });
      input.onWait?.(true);

      this.emit({
        event: permissionsChangedEvent,
        session_id: input.sessionId,
        run_id: input.runId,
      });

      this.changed(input.teamId ?? input.sessionId);
    });

    return {
      allowed: decision !== "deny",
      decision,
      ...(decision === "deny" ? { reason: safetyFloor || "Permission denied by user." } : {}),
      ...(safetyFloor ? { safety_floor: safetyFloor } : {}),
    };
  };

  private scopeKey = (sessionId: string, teamId?: string) =>
    teamId ? `team:${teamId}` : `session:${sessionId}`;

  private sessionGrantKey = (
    kind: PermissionToolKind,
    tool: string,
    command: string | undefined,
    canonicalCwd: string,
    resolvedPaths: string[],
  ) => {
    if (kind === "command") {
      return `command:${canonicalCwd}:${command ?? tool}`;
    }

    if (kind === "edit") {
      return `edit:${canonicalCwd}:${tool}`;
    }

    if (kind === "read") {
      const target = resolvedPaths.length ? [...resolvedPaths].sort().join("\0") : canonicalCwd;
      return `read:${target}`;
    }

    return `external:${canonicalCwd}:${tool}`;
  };

  private grantSession = (scopeKey: string, grantKey: string) => {
    let grants = this.sessionGrants.get(scopeKey);
    if (!grants) {
      grants = new Set();
      this.sessionGrants.set(scopeKey, grants);
    }

    grants.add(grantKey);
  };

  private settleEntry = (entry: PendingEntry, decision: PermissionDecision) => {
    if (!this.pendingRequests.delete(entry.request.id)) {
      return;
    }

    entry.cleanup();
    if (
      ![...this.pendingRequests.values()].some(
        ({ request }) => request.run_id === entry.request.run_id,
      )
    ) {
      entry.onWait?.(false);
    }

    entry.resolve(decision);

    this.emit({
      event: permissionsChangedEvent,
      session_id: entry.request.session_id,
      run_id: entry.request.run_id,
    });

    this.changed(entry.request.team_id ?? entry.request.session_id);
  };
}
