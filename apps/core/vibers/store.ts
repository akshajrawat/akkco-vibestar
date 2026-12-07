import { contextTool } from "./continuity/context";
import { searchHistory } from "./continuity/history-search";
import type { MemoryTurnScope, ViberMemory } from "./memory/memory";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";

import { AdeError, now, providerIds, type WorkspaceAssignment } from "../domain";
import type { Database } from "../storage/database";
import { openCodeRollbackModel } from "../storage/schema";
import { redact } from "../execution/runtime/process";
import {
  ConversationOutputSchema,
  transcriptLostNotice,
  type AgentExecution,
} from "../execution/contracts";
import {
  AgentProfileSchema,
  ContextUsageSchema,
  ConversationSelectionSchema,
  ViberMessageSchema,
  ViberMessageSnapshotSchema,
  ViberSessionCreateSchema,
  ViberSessionSchema,
  ViberSessionScopeSchema,
  ViberSessionSendSchema,
  ViberThreadSchema,
  ViberWorkspaceSchema,
  agentPrompt,
  continueLabel,
  type AgentProfile,
  type ContextUsage,
  type ViberMessagePreview,
  type ViberSessionDetail,
  type ViberSession,
  type ViberWorkspace,
} from "./contracts";
import {
  handoffPrompt,
  renderSelectedHistory,
  selectHistory,
  type HistoryItem,
} from "./continuity/handoff";
import {
  contextResetMessage,
  withoutAttachments,
  loadHandoffHistory,
} from "./continuity/handoff-history";

const identity = z.string().uuid();

type CapturedTurn = z.infer<typeof ViberMessageSnapshotSchema>;

type ViberThread = z.infer<typeof ViberThreadSchema>;

const scheduleRequestDigest = (input: z.output<typeof ViberSessionSendSchema>) =>
  createHash("sha256").update(JSON.stringify(input)).digest("hex");

export const threadConfiguration = (
  execution: AgentExecution,
  instructions: string,
  legacyModel?: string,
) =>
  createHash("sha256")
    .update(
      JSON.stringify({
        provider: execution.provider,
        model: legacyModel,
        access: execution.access,
        instructions,
      }),
    )
    .digest("hex");

// Older threads included the model in the configuration hash.
const appliedConfiguration = (
  thread: ViberThread,
  execution: AgentExecution,
  instructions: string,
) =>
  [undefined, thread.model, ""].some(
    (model) => thread.configuration === threadConfiguration(execution, instructions, model),
  );

const updatedInstructionsPrompt = (instructions: string, content: string) =>
  agentPrompt(instructions, [
    {
      role: "context",
      content:
        "These are the current Viber instructions. They replace earlier instructions in this conversation.",
    },
    { role: "user", content },
  ]);

const rollbackSelection = {
  provider: "codex",
  model: openCodeRollbackModel,
  effort: "high",
} as const;

/** Viber profiles and appearances store. */
export class ViberStore {
  constructor(private readonly db: Database) {}

  saveProfile = (input: AgentProfile, expectedRevision: number | null) => {
    const profile = AgentProfileSchema.parse(input);
    if (profile.revision !== (expectedRevision || 0) + 1) {
      throw new AdeError("invalid_input", "Profile revisions must advance by one.");
    }

    return this.db.transaction(() => {
      this.assertProfileRevision(profile.id, expectedRevision);
      const timestamp = now();

      this.db.run(
        "INSERT INTO agent_profiles VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET current_revision=excluded.current_revision,updated_at=excluded.updated_at",
        profile.id,
        profile.revision,
        timestamp,
        timestamp,
      );

      const openCode = profile.execution.provider === "opencode";

      this.db.run(
        "INSERT INTO agent_profile_revisions VALUES(?,?,?,?)",
        profile.id,
        profile.revision,
        JSON.stringify(
          openCode
            ? { ...profile, execution: { ...profile.execution, ...rollbackSelection } }
            : profile,
        ),
        timestamp,
      );

      if (openCode) {
        this.db.run(
          "INSERT INTO viber_opencode_profiles VALUES(?,?,?)",
          profile.id,
          profile.revision,
          JSON.stringify(profile.execution),
        );
      }

      return profile;
    });
  };

  profile = (id: string, revision?: number) => {
    identity.parse(id);

    const row = this.db.all<{ revision: number; data: string }>(
      `SELECT r.revision, CASE WHEN o.execution IS NULL THEN r.data
          ELSE json_set(r.data,'$.execution',json(o.execution)) END AS data
        FROM agent_profile_revisions r JOIN agent_profiles p ON p.id=r.profile_id
        LEFT JOIN viber_opencode_profiles o ON o.profile_id=r.profile_id AND o.revision=r.revision
        WHERE p.id=? AND r.revision=COALESCE(?,p.current_revision)`,
      id,
      revision ?? null,
    )[0];

    if (!row) {
      throw new AdeError("not_found", "Agent profile revision not found.");
    }

    return this.db.records.decode(
      {
        table: "agent_profile_revisions",
        id: `${id}:${row.revision}`,
        column: "data",
        source: row.data,
      },
      (value) => {
        const profile = AgentProfileSchema.parse(value);
        if (profile.id !== id || profile.revision !== row.revision) {
          throw new Error("Profile identity mismatch.");
        }

        return profile;
      },
    );
  };

  listProfiles = () =>
    this.db
      .all<{ id: string }>(
        "SELECT id FROM agent_profiles WHERE id NOT IN (SELECT profile_id FROM retired_viber_profiles) ORDER BY created_at,id",
      )
      .flatMap(({ id }) => {
        try {
          return [this.profile(id)];
        } catch (error) {
          if (error instanceof AdeError && error.kind === "corrupt_record") {
            return [];
          }

          throw error;
        }
      });

  private assertProfileRevision = (id: string, expected: number | null) => {
    if (expected !== null) {
      z.number().int().positive().parse(expected);
    }

    const row = this.db.all<{ current_revision: number }>(
      "SELECT current_revision FROM agent_profiles WHERE id=?",
      id,
    )[0];

    if ((row?.current_revision ?? null) !== expected) {
      throw new AdeError(
        "stale_configuration",
        "The saved configuration changed. Reload it before applying your edits.",
      );
    }

    return row;
  };
}

/** Session ownership and captured turns are independent of Tasks and Flow revisions. */
export class ViberSessionStore {
  readonly profiles: ViberStore;

  constructor(private readonly db: Database) {
    this.profiles = new ViberStore(db);
  }

  create = (raw: z.input<typeof ViberSessionCreateSchema>) => {
    const input = ViberSessionCreateSchema.parse(raw);
    return this.db.transaction(() => {
      const previous = this.db.all<{ profile_id: string; configuration: string }>(
        "SELECT profile_id, configuration FROM viber_sessions WHERE id=?",
        input.request_id,
      )[0];

      if (previous) {
        if (
          previous.configuration !== JSON.stringify(input) ||
          previous.profile_id !== input.profile_id
        ) {
          throw new AdeError(
            "request_conflict",
            "This session request belongs to another Viber or selection.",
          );
        }

        return this.session(input.request_id, input.profile_id);
      }

      const existing = this.db.all<{ id: string }>(
        "SELECT id FROM viber_sessions WHERE profile_id=?",
        input.profile_id,
      )[0];

      if (existing) {
        throw new AdeError(
          "duplicate_session",
          "Each Viber owns exactly one continuous conversation.",
        );
      }

      if (
        this.db.all(
          "SELECT profile_id FROM retired_viber_profiles WHERE profile_id=?",
          input.profile_id,
        ).length
      ) {
        throw new AdeError("invalid_state", "Select an active Viber profile for a new session.");
      }

      const profile = this.profiles.profile(input.profile_id);

      const selection = ConversationSelectionSchema.parse(
        input.selection || {
          provider: profile.execution.provider,
          model: profile.execution.model,
          effort: profile.execution.effort,
        },
      );

      const timestamp = now();
      const repo = input.repository_id ? this.db.repository(input.repository_id) : null;
      if (repo && (repo.connected === false || repo.clone_status === "cloning")) {
        throw new AdeError("repository_missing", "Select a connected, ready repository.");
      }

      const workspace: ViberWorkspace = {
        id: randomUUID(),
        repo_id: repo?.id ?? null,
        kind: "general",
        goal: "Viber session",
        branch_name: "",
        base_branch: repo?.base_branch || "",
        base_commit_sha: "",
        worktree_path: "",
        ...(repo ? {} : { workspace_kind: "managed" as const }),
        created_at: timestamp,
        updated_at: timestamp,
        status: "not_started",
        stage: 0,
        error: null,
      };

      this.db.run(
        "INSERT INTO viber_sessions(id,profile_id,title,selection,configuration,created_at,updated_at,repository_id,workspace) VALUES(?,?,?,?,?,?,?,?,?)",
        input.request_id,
        profile.id,
        "New chat",
        JSON.stringify(selection.provider === "opencode" ? rollbackSelection : selection),
        JSON.stringify(input),
        timestamp,
        timestamp,
        repo?.id ?? null,
        JSON.stringify(workspace),
      );

      this.saveSelection(input.request_id, selection);
      return this.session(input.request_id, profile.id);
    });
  };

  /** Keeps the model picked in a chat so a team member following that chat uses it too. */
  select = (
    sessionId: string,
    profileId: string,
    selection: z.infer<typeof ConversationSelectionSchema>,
  ) => {
    this.writableSession(sessionId, profileId);
    this.saveSelection(sessionId, selection);
  };

  private saveSelection = (
    sessionId: string,
    selection: z.infer<typeof ConversationSelectionSchema>,
  ) => {
    if (selection.provider === "opencode") {
      // Older cores see a selection they refuse to dispatch instead of the previous provider.
      this.db.run(
        "UPDATE viber_sessions SET selection=?,opencode_selection=? WHERE id=?",
        JSON.stringify(rollbackSelection),
        JSON.stringify(selection),
        sessionId,
      );
    } else {
      this.db.run(
        "UPDATE viber_sessions SET selection=? WHERE id=?",
        JSON.stringify(selection),
        sessionId,
      );
    }
  };

  private saveThreads = (
    sessionId: string,
    active: z.infer<typeof ViberThreadSchema> | null,
    threads: Record<string, z.infer<typeof ViberThreadSchema>>,
  ) => {
    const { opencode, ...legacyThreads } = threads;
    const openCodeActive = active?.provider === "opencode";

    this.db.run(
      "UPDATE viber_sessions SET thread=?,threads=?,opencode_thread=?,opencode_active_thread=? WHERE id=?",
      active && !openCodeActive ? JSON.stringify(active) : null,
      JSON.stringify(legacyThreads),
      opencode ? JSON.stringify(opencode) : null,
      openCodeActive ? JSON.stringify(active) : null,
      sessionId,
    );
  };

  session = (sessionId: string, profileId: string) => {
    ViberSessionScopeSchema.parse({ session_id: sessionId, profile_id: profileId });

    const row = this.db.all<{
      selection: string;
      thread: string | null;
      threads: string | null;
      opencode_selection: string | null;
      opencode_thread: string | null;
      opencode_active_thread: string | null;
    }>("SELECT * FROM viber_sessions WHERE id=? AND profile_id=?", sessionId, profileId)[0];

    if (!row) {
      throw new AdeError("not_found", "Viber session not found for this profile.");
    }

    const legacyThread = ViberThreadSchema.safeParse(JSON.parse(row.thread ?? "null")).data;

    const openCodeThread = ViberThreadSchema.safeParse(
      JSON.parse(row.opencode_thread ?? "null"),
    ).data;

    const openCodeActive = ViberThreadSchema.safeParse(
      JSON.parse(row.opencode_active_thread ?? "null"),
    ).data;

    const savedThreads = JSON.parse(row.threads ?? "null");
    const threads: ViberSession["threads"] = {};
    if (legacyThread && legacyThread.provider !== "opencode") {
      threads[legacyThread.provider] = legacyThread;
    }

    for (const provider of providerIds) {
      const saved =
        provider === "opencode"
          ? openCodeThread
          : ViberThreadSchema.safeParse(savedThreads?.[provider]).data;

      if (saved?.provider === provider) {
        threads[provider] = saved;
      }
    }

    return ViberSessionSchema.parse({
      ...row,
      selection: JSON.parse(row.opencode_selection ?? row.selection),
      thread: row.opencode_active_thread
        ? openCodeActive?.provider === "opencode"
          ? openCodeActive
          : null
        : legacyThread?.provider !== "opencode"
          ? (legacyThread ?? null)
          : null,
      threads,
    });
  };

  workspace = (sessionId: string): ViberWorkspace => {
    const row = this.db.all<{ repository_id: string | null; workspace: string | null }>(
      "SELECT repository_id,workspace FROM viber_sessions WHERE id=?",
      sessionId,
    )[0];

    if (!row?.workspace) {
      throw new AdeError(
        "recovery",
        "This legacy session has no owned workspace. Start a new chat and select its repository; old files and messages are preserved.",
      );
    }

    const workspace = ViberWorkspaceSchema.parse(JSON.parse(row.workspace));
    if (
      workspace.kind !== "general" ||
      workspace.repo_id !== row.repository_id ||
      workspace.workspace_mode ||
      !workspace.id ||
      workspace.id === sessionId
    ) {
      throw new AdeError("ownership", "Viber workspace does not match its saved session.");
    }

    return workspace;
  };

  saveWorkspace = (sessionId: string, workspace: ViberWorkspace | WorkspaceAssignment) => {
    const previous = this.workspace(sessionId);
    if (workspace.id !== previous.id || workspace.repo_id !== previous.repo_id) {
      throw new AdeError("ownership", "Viber workspace ownership changed.");
    }

    this.db.run(
      "UPDATE viber_sessions SET workspace=? WHERE id=?",
      JSON.stringify(ViberWorkspaceSchema.parse({ ...previous, ...workspace })),
      sessionId,
    );
  };

  list = (profileId: string) =>
    this.db
      .all<{ id: string }>(
        "SELECT id FROM viber_sessions WHERE profile_id=? ORDER BY updated_at DESC,rowid DESC",
        profileId,
      )
      .map(({ id }) => this.session(id, profileId));

  messagePreviews = () =>
    this.db.all<ViberMessagePreview>(`
      SELECT p.id AS profile_id, substr(m.content, 1, 280) AS content, m.created_at
      FROM agent_profiles p
      JOIN viber_messages m ON m.id = (
        SELECT messages.id FROM viber_sessions sessions
        JOIN viber_messages messages ON messages.session_id = sessions.id
        WHERE sessions.profile_id = p.id
        ORDER BY messages.created_at DESC, messages.rowid DESC
        LIMIT 1
      )
      WHERE p.id NOT IN (SELECT profile_id FROM retired_viber_profiles)
    `);

  detail = (sessionId: string, profileId: string): ViberSessionDetail => {
    const session = this.session(sessionId, profileId);

    const latest = this.lastUserTurn(sessionId);
    const resume = this.resumableTurn(session, true, latest);

    const stoppedClaude =
      latest &&
      ["cancelled", "interrupted"].includes(latest.status) &&
      this.turnProvider(session, latest) === "claude";

    return {
      session,
      continuable_message_id: resume?.id ?? null,
      ...(resume?.nativeProvider ? { continuation_provider: resume.nativeProvider } : {}),
      ...(latest?.resume_unavailable ? { native_session_lost: true as const } : {}),
      ...(stoppedClaude ? { claude_can_continue: resume?.id === latest.id } : {}),
      ...(latest?.status === "failed" && latest.transcript_lost
        ? { claude_session_lost: true as const }
        : {}),
      messages: this.db
        .all(
          `SELECT *,json_extract(configuration,'$.continue_message_id') AS continue_message_id,CASE WHEN timeline_kind IS NOT NULL THEN 1 END AS local_schedule,
           COALESCE(
             (SELECT source_name FROM viber_delegations d WHERE d.target_message_id=viber_messages.id),
             (SELECT group_concat(target_name,', ') FROM (SELECT DISTINCT target_name FROM viber_delegations d WHERE d.resume_message_id=viber_messages.id ORDER BY target_name))
           ) AS sent_by,
           COALESCE(
             (SELECT json_array(source_profile_id) FROM viber_delegations d WHERE d.target_message_id=viber_messages.id),
             NULLIF((SELECT json_group_array(target_profile_id) FROM (SELECT DISTINCT target_profile_id,target_name FROM viber_delegations d WHERE d.resume_message_id=viber_messages.id ORDER BY target_name)),'[]')
           ) AS sent_by_ids
           FROM viber_messages WHERE session_id=? ORDER BY rowid`,
          sessionId,
        )
        .map((row) => ViberMessageSchema.parse(row)),
    };
  };

  requiresRecovery = (sessionId: string, profileId: string, target?: ViberThread | null) => {
    const session = this.session(sessionId, profileId);

    const last = this.db.all<{ status: string; effects: string }>(
      "SELECT status,effects FROM viber_messages WHERE session_id=? AND role='user' AND timeline_kind IS NULL ORDER BY rowid DESC LIMIT 1",
      sessionId,
    )[0];

    // An intentional Stop keeps its partial work without needing review before the next turn.
    return (
      session.thread?.status === "uncertain" ||
      session.threads[session.selection.provider]?.status === "uncertain" ||
      target?.status === "uncertain" ||
      !!(last && !["completed", "cancelled"].includes(last.status) && last.effects !== "none")
    );
  };

  markInvocation = (messageId: string) => {
    this.db.run(
      "UPDATE viber_messages SET effects='possible' WHERE id=? AND status='pending'",
      messageId,
    );
  };

  previous = (input: z.output<typeof ViberSessionSendSchema>) => {
    this.session(input.session_id, input.profile_id);

    const row = this.db.all<{
      configuration: string | null;
      session_id: string;
      role: string;
      content: string;
      status: string;
      local_schedule?: number;
    }>(
      "SELECT *,json_extract(configuration,'$.continue_message_id') AS continue_message_id,CASE WHEN timeline_kind IS NOT NULL THEN 1 END AS local_schedule FROM viber_messages WHERE id=?",
      input.request_id,
    )[0];

    if (!row) {
      return null;
    }

    if (
      row.configuration === null &&
      row.session_id === input.session_id &&
      row.role === "user" &&
      row.status === "completed" &&
      row.content === "/clear" &&
      input.content === "/clear" &&
      !input.continue_message_id
    ) {
      return ViberMessageSchema.parse(row);
    }

    if (row.local_schedule) {
      if (
        row.session_id === input.session_id &&
        row.role === "user" &&
        row.status === "completed" &&
        JSON.parse(row.configuration ?? "{}").request_digest === scheduleRequestDigest(input)
      ) {
        return ViberMessageSchema.parse(row);
      }

      throw new AdeError(
        "request_conflict",
        "This message request belongs to another session or message.",
      );
    }

    const snapshot = row.configuration
      ? this.db.viberSnapshots.read(row.configuration, row.session_id, input.request_id)
      : null;

    const savedRequest = snapshot && JSON.stringify(snapshot.request);

    // Older snapshots stored the redacted request, including for idempotent retries.
    if (
      !savedRequest ||
      (savedRequest !== JSON.stringify(input) &&
        savedRequest !== JSON.stringify({ ...input, content: redact(input.content) }))
    ) {
      throw new AdeError(
        "request_conflict",
        "This message request belongs to another session or message.",
      );
    }

    return ViberMessageSchema.parse(row);
  };

  activeSession = (sessionId: string, profileId: string) => {
    const session = this.session(sessionId, profileId);
    if (
      this.db.all("SELECT profile_id FROM retired_viber_profiles WHERE profile_id=?", profileId)
        .length
    ) {
      throw new AdeError("not_found", "This Viber was deleted.");
    }

    return session;
  };

  writableSession = (sessionId: string, profileId: string) => {
    const session = this.activeSession(sessionId, profileId);
    if (
      this.db.all(
        "SELECT id FROM viber_messages WHERE session_id=? AND status='pending'",
        sessionId,
      ).length
    ) {
      throw new AdeError(
        "busy",
        "Wait for this Viber session to finish before sending another message.",
      );
    }

    return session;
  };

  clearContext = (sessionId: string, profileId: string, requestId: string) =>
    this.db.transaction(() => {
      this.writableSession(sessionId, profileId);
      const timestamp = now();

      this.db.run(
        "UPDATE viber_sessions SET thread=NULL,threads=NULL,opencode_thread=NULL,opencode_active_thread=NULL,updated_at=? WHERE id=?",
        timestamp,
        sessionId,
      );

      this.db.run(
        "INSERT INTO viber_messages(id,session_id,role,content,status,created_at,effects) VALUES(?,?,'user','/clear','completed',?,'none')",
        requestId,
        sessionId,
        timestamp,
      );

      this.db.run(
        "INSERT INTO viber_messages(id,session_id,role,content,status,created_at) VALUES(?,?,'assistant',?,'completed',?)",
        randomUUID(),
        sessionId,
        contextResetMessage,
        timestamp,
      );

      return ViberMessageSchema.parse(
        this.db.all("SELECT * FROM viber_messages WHERE id=?", requestId)[0],
      );
    });

  private lastClearRowid = (sessionId: string) =>
    this.db.all<{ rowid: number }>(
      "SELECT rowid FROM viber_messages WHERE session_id=? AND role='user' AND content='/clear' AND configuration IS NULL AND status='completed' ORDER BY rowid DESC LIMIT 1",
      sessionId,
    )[0]?.rowid ?? 0;

  contextTool = (
    scope: MemoryTurnScope,
    memory?: ViberMemory,
    activity?: Parameters<typeof contextTool>[0]["activity"],
    currentSessionOnly = false,
    recallRepositoryId = scope.repositoryId,
  ) => {
    const frontier = () => {
      const session = this.activeSession(scope.sessionId, scope.profileId);
      if (session.repository_id !== scope.repositoryId) {
        throw new AdeError("isolation", "Context scope does not match this Viber session.");
      }

      const turn = this.db.all<{ rowid: number }>(
        "SELECT rowid FROM viber_messages WHERE session_id=? AND id=? AND role='user' AND status='pending'",
        scope.sessionId,
        scope.messageId,
      )[0];

      if (!turn) {
        throw new AdeError("context", "Context is available only to the active turn.");
      }

      return turn.rowid;
    };

    return contextTool({
      history: (itemId, surrounding) => {
        const before = frontier();
        if (!itemId || /^event:\d+$/.test(itemId)) {
          return loadHandoffHistory(this.db, scope.sessionId, 0, before, {
            includeSavedTranscript: true,
          });
        }

        const item = this.db.all<{ session_id: string; rowid: number }>(
          `SELECT m.session_id,m.rowid FROM viber_messages m JOIN viber_sessions s ON s.id=m.session_id
           WHERE m.id=? AND m.rowid<? AND s.profile_id=? AND s.repository_id IS ?
             AND (?=0 OR s.id=?) AND m.status<>'pending'`,
          itemId,
          before,
          scope.profileId,
          scope.repositoryId,
          Number(currentSessionOnly),
          scope.sessionId,
        )[0];

        if (!item) {
          return [];
        }

        const neighbors = (direction: "earlier" | "later") => {
          if (!surrounding) {
            return item.rowid;
          }

          const earlier = direction === "earlier";
          return (
            this.db
              .all<{ rowid: number }>(
                `SELECT m.rowid FROM viber_messages m WHERE m.session_id=? AND m.rowid<? AND m.status<>'pending'
             AND m.rowid${earlier ? "<" : ">"}? AND length(trim(m.content))>0
             AND (m.role='user' OR NOT EXISTS (SELECT 1 FROM viber_memory_private_runs WHERE run_id=m.run_id))
             ORDER BY m.rowid ${earlier ? "DESC" : "ASC"} LIMIT ?`,
                item.session_id,
                before,
                item.rowid,
                surrounding,
              )
              .at(-1)?.rowid ?? item.rowid
          );
        };

        return loadHandoffHistory(
          this.db,
          item.session_id,
          neighbors("earlier") - 1,
          neighbors("later") + 1,
          { includeSavedTranscript: true },
        );
      },
      search: (query, offset, limit) =>
        searchHistory(
          this.db,
          { ...scope, before: frontier(), currentSessionOnly },
          query,
          offset,
          limit,
        ),
      recall:
        memory &&
        (async (query, offset, limit, signal) => {
          frontier();

          const result = await memory.recall(
            { ...scope, repositoryId: recallRepositoryId },
            query,
            offset,
            limit,
            signal,
          );

          signal.throwIfAborted();
          frontier();
          return result;
        }),
      activity,
    });
  };

  private lastUserTurn = (sessionId: string) =>
    this.db.all<{
      id: string;
      status: string;
      content: string;
      configuration: string | null;
      conversation_id: string | null;
      provider: string | null;
      stopped_session: string | null;
      transcript_lost: string | null;
      resume_unavailable: number | null;
      rowid: number;
      run_id: string | null;
      effects: string;
      prompt_dispatched: number | null;
      supports_resume: number | null;
      error_kind: string | null;
    }>(
      `SELECT m.rowid,m.id,m.status,m.content,m.configuration,m.run_id,m.effects,r.conversation_id,
         r.provider,
         json_extract(r.execution,'$.stoppedSession') AS stopped_session,
         json_extract(r.execution,'$.transcriptLost') AS transcript_lost,
         json_extract(r.execution,'$.resumeUnavailable') AS resume_unavailable,
         json_extract(r.execution,'$.promptDispatched') AS prompt_dispatched,
         json_extract(r.execution,'$.supportsSessionResume') AS supports_resume,
         json_extract(r.execution,'$.errorKind') AS error_kind
       FROM viber_messages m LEFT JOIN utility_runs r ON r.id=m.run_id
       WHERE m.session_id=? AND m.role='user' AND m.timeline_kind IS NULL ORDER BY m.rowid DESC LIMIT 1`,
      sessionId,
    )[0];

  private turnProvider = (
    session: ViberSession,
    turn: NonNullable<ReturnType<ViberSessionStore["lastUserTurn"]>>,
    capturedProvider?: AgentExecution["provider"],
  ) =>
    capturedProvider ??
    (turn.provider && providerIds.includes(turn.provider as never)
      ? (turn.provider as (typeof providerIds)[number])
      : (session.thread?.provider ?? session.selection.provider));

  private claudeTurnCanContinue = (
    session: ViberSession,
    turn: NonNullable<ReturnType<ViberSessionStore["lastUserTurn"]>>,
  ) =>
    !!turn.stopped_session &&
    ["cancelled", "interrupted"].includes(turn.status) &&
    turn.conversation_id === turn.stopped_session &&
    session.threads.claude?.thread_id === turn.stopped_session;

  private resumableTurn = (
    session: ViberSession,
    forDisplay = false,
    previous = this.lastUserTurn(session.id),
  ) => {
    if (
      !previous ||
      previous.resume_unavailable ||
      previous.transcript_lost ||
      (!["cancelled", "interrupted"].includes(previous.status) &&
        !(previous.status === "failed" && previous.error_kind === "usage_limit"))
    ) {
      return undefined;
    }

    let snapshot: CapturedTurn | undefined;
    if (previous.configuration) {
      try {
        snapshot = this.db.viberSnapshots.read(previous.configuration, session.id, previous.id);
      } catch (error) {
        if (
          forDisplay &&
          error instanceof AdeError &&
          ["snapshot_integrity", "snapshot_key"].includes(error.kind)
        ) {
          return undefined;
        }

        throw error;
      }
    }

    const provider = this.turnProvider(session, previous, snapshot?.execution.provider);

    const delivered =
      previous.stopped_session ||
      (previous.prompt_dispatched ?? (previous.run_id !== null && previous.effects !== "none"));

    const nativeProvider = delivered || snapshot?.nativeContinuation ? provider : undefined;

    const threadId = previous.conversation_id ?? snapshot?.conversation.threadId;

    if (nativeProvider) {
      if (
        nativeProvider === "claude" &&
        previous.status !== "failed" &&
        !snapshot?.nativeContinuation &&
        !this.claudeTurnCanContinue(session, previous)
      ) {
        return undefined;
      }

      const thread = this.savedThread(session, nativeProvider);
      if (previous.supports_resume === 0 || !threadId || thread?.thread_id !== threadId) {
        return undefined;
      }
    }

    return {
      id: previous.id,
      originalPrompt: snapshot?.originalPrompt ?? snapshot?.request.content ?? previous.content,
      provider,
      nativeProvider,
      historyIds: snapshot?.originalHistoryIds ?? snapshot?.request.history_ids ?? [],
      historyAfterRowid:
        snapshot?.historyAfterRowid ?? (snapshot?.request.new_thread ? previous.rowid - 1 : 0),
    };
  };

  /** Native identity is the session's provider binding; instructions and access apply per turn. */
  private savedThread = (session: ViberSession, provider: AgentExecution["provider"]) =>
    session.threads[provider] || (session.thread?.provider === provider ? session.thread : null);

  /** An incomplete turn since the thread's last completion may have delivered other instructions. */
  private deliveredOtherInstructions = (sessionId: string, thread: ViberThread) =>
    this.db
      .all<{ id: string; configuration: string }>(
        `SELECT m.id,m.configuration FROM viber_messages m JOIN utility_runs r ON r.id=m.run_id
         WHERE m.session_id=? AND m.role='user' AND m.status<>'completed' AND m.effects<>'none'
           AND r.provider=? AND COALESCE(r.conversation_id,json_extract(r.execution,'$.resumeThreadId'))=?
           AND m.rowid>COALESCE((SELECT MAX(c.rowid) FROM viber_messages c JOIN utility_runs cr ON cr.id=c.run_id
             WHERE c.session_id=? AND c.status='completed' AND cr.provider=?
               AND COALESCE(cr.conversation_id,json_extract(cr.execution,'$.resumeThreadId'))=?),0)`,
        sessionId,
        thread.provider,
        thread.thread_id,
        sessionId,
        thread.provider,
        thread.thread_id,
      )
      .some(({ id, configuration }) => {
        const snapshot = this.db.viberSnapshots.read(configuration, sessionId, id);
        return !appliedConfiguration(thread, snapshot.execution, snapshot.profile.instructions);
      });

  assertUnsharedThread = (
    sessionId: string,
    provider: AgentExecution["provider"],
    threadId: string,
  ) => {
    if (
      this.db.all(
        `SELECT 1 FROM viber_sessions s, json_each(s.threads) t
        WHERE s.id<>? AND t.key=? AND json_extract(t.value,'$.thread_id')=?
        UNION ALL
        SELECT 1 FROM viber_sessions WHERE id<>?
          AND ?='opencode' AND ? IN (
            json_extract(opencode_thread,'$.thread_id'),
            json_extract(opencode_active_thread,'$.thread_id')
          )
        UNION ALL
        SELECT 1 FROM viber_team_threads WHERE provider=? AND thread_id=?
        UNION ALL
        SELECT 1 FROM utility_runs
        WHERE viber_session_id IS NOT ? AND json_extract(execution,'$.configuration.provider')=? AND conversation_id=?
        LIMIT 1`,
        sessionId,
        provider,
        threadId,
        sessionId,
        provider,
        threadId,
        provider,
        threadId,
        sessionId,
        provider,
        threadId,
      ).length
    ) {
      throw new AdeError("isolation", "The native thread already belongs to another Viber.");
    }
  };

  /** `framing` reaches the provider ahead of the message but is not saved as its content. */
  capture = (raw: z.input<typeof ViberSessionSendSchema>, framing?: string) =>
    this.db.transaction(() => {
      const input = ViberSessionSendSchema.parse(raw);
      const session = this.writableSession(input.session_id, input.profile_id);

      const interrupted = input.continue_message_id ? this.resumableTurn(session) : undefined;

      if (
        input.continue_message_id &&
        (interrupted?.id !== input.continue_message_id ||
          input.content !== continueLabel ||
          input.history_ids.length ||
          input.new_thread)
      ) {
        throw new AdeError("recovery", "Continue must target the latest resumable turn.");
      }

      const profile = this.profiles.profile(session.profile_id);
      const selection = input.selection || session.selection;
      const execution = { ...profile.execution, ...selection, output: "conversation" as const };
      this.workspace(session.id);

      const targetProvider = execution.provider;
      const resumeUnavailable = this.lastUserTurn(session.id)?.resume_unavailable;
      if (resumeUnavailable && framing) {
        throw new AdeError("recovery", "Send a new message to start a new session.");
      }

      const candidateThread = resumeUnavailable ? null : this.savedThread(session, targetProvider);

      if (interrupted?.nativeProvider && interrupted.nativeProvider !== targetProvider) {
        throw new AdeError("recovery", "Continue requires the interrupted turn's native provider.");
      }

      if (targetProvider === "claude" && input.new_thread) {
        throw new AdeError("context", "Send /clear to start a fresh Claude session.");
      }

      if (
        this.requiresRecovery(session.id, input.profile_id, candidateThread) &&
        !input.acknowledge_uncertain
      ) {
        throw new AdeError(
          "recovery",
          "The previous turn may have changed files or executed commands. Inspect its activity and acknowledge the uncertain outcome before sending a new instruction. No operation was replayed.",
        );
      }

      const retryHistoryIds = interrupted?.nativeProvider ? [] : (interrupted?.historyIds ?? []);
      const thread = input.new_thread || retryHistoryIds.length ? null : candidateThread;

      const conversation = thread ? { threadId: thread.thread_id } : {};

      const historyAfterRowid = input.new_thread
        ? this.db.all<{ rowid: number }>(
            "SELECT rowid FROM viber_messages WHERE session_id=? ORDER BY rowid DESC LIMIT 1",
            session.id,
          )[0]?.rowid
        : Math.max(thread?.history_after_rowid ?? 0, interrupted?.historyAfterRowid ?? 0) ||
          undefined;

      const minRowid = Math.max(this.lastClearRowid(session.id), historyAfterRowid ?? 0);

      let originalPrompt: string | undefined;
      if (interrupted && !interrupted.nativeProvider) {
        originalPrompt =
          interrupted.provider === targetProvider
            ? interrupted.originalPrompt
            : redact(interrupted.originalPrompt);
      }

      const framedContent = framing ? `${framing}\n\n${input.content}` : input.content;

      const content =
        originalPrompt ??
        (interrupted?.nativeProvider === "claude"
          ? `${continueLabel}\nInspect the current workspace and preserve changes already made. Continue only the remaining work.`
          : framedContent);

      const historyIds = input.history_ids.length ? input.history_ids : retryHistoryIds;

      let context: string | undefined;
      if (historyIds.length) {
        if (thread) {
          throw new AdeError(
            "context",
            "Native threads retain their context. Start a new thread to attach selected history.",
          );
        }

        const history = historyIds.map((id) => {
          const row = this.db.all<HistoryItem>(
            `SELECT id,role,content,status,'message' AS kind FROM viber_messages m
             WHERE id=? AND session_id=? AND status='completed' AND timeline_kind IS NULL
               AND (role<>'assistant' OR NOT EXISTS (SELECT 1 FROM viber_memory_private_runs p WHERE p.run_id=m.run_id))`,
            id,
            session.id,
          )[0];

          if (!row) {
            throw new AdeError(
              "context",
              "Select completed messages from this Viber session only.",
            );
          }

          return {
            ...row,
            content: redact(row.role === "user" ? withoutAttachments(row.content) : row.content),
          };
        });

        if (
          JSON.stringify(history.map(({ role, content }) => ({ role, content }))).length > 64_000
        ) {
          throw new AdeError(
            "context",
            "Selected history exceeds 64,000 characters. Select fewer messages.",
          );
        }

        context = renderSelectedHistory(history);
      } else if (!input.new_thread && !interrupted?.nativeProvider) {
        context = selectHistory(
          loadHandoffHistory(this.db, session.id, minRowid, Number.MAX_SAFE_INTEGER, {
            thread,
            excludeId: input.continue_message_id,
          }),
        );
      }

      let prompt = handoffPrompt(content, context, thread ? undefined : profile.instructions);

      if (
        thread &&
        (!appliedConfiguration(thread, execution, profile.instructions) ||
          this.deliveredOtherInstructions(session.id, thread))
      ) {
        prompt = updatedInstructionsPrompt(profile.instructions, prompt);
      }

      const snapshot = ViberMessageSnapshotSchema.parse({
        request: input,
        profile,
        execution,
        prompt,
        conversation,
        originalPrompt: originalPrompt ?? (framing ? framedContent : undefined),
        originalHistoryIds: retryHistoryIds.length ? retryHistoryIds : undefined,
        nativeContinuation: interrupted?.nativeProvider ? true : undefined,
        historyAfterRowid,
      });

      this.db.run(
        "INSERT INTO viber_messages(id,session_id,role,content,status,configuration,created_at,effects) VALUES(?,?,'user',?,'pending',?,?,'none')",
        input.request_id,
        session.id,
        redact(input.content),
        this.db.viberSnapshots.seal(snapshot),
        now(),
      );

      this.saveSelection(session.id, selection);

      this.db.run(
        "UPDATE viber_sessions SET title=CASE WHEN NOT EXISTS(SELECT 1 FROM viber_messages WHERE session_id=? AND id<>?) THEN ? ELSE title END,updated_at=? WHERE id=?",
        session.id,
        input.request_id,
        redact(input.content).slice(0, 90),
        now(),
        session.id,
      );

      const updatedThreads = { ...(session.threads || {}) };
      if (thread) {
        updatedThreads[targetProvider] = thread;
      } else {
        delete updatedThreads[targetProvider];
      }

      this.saveThreads(session.id, thread, updatedThreads);

      return snapshot;
    });

  assertExecution = (
    sessionId: string,
    messageId: string,
    execution: AgentExecution,
    prompt: string,
    conversation: CapturedTurn["conversation"] = {},
    originalPrompt?: string,
  ) => {
    const row = this.db.all<{ configuration: string }>(
      "SELECT configuration FROM viber_messages WHERE id=? AND session_id=? AND role='user' AND status='pending' AND run_id IS NULL",
      messageId,
      sessionId,
    )[0];

    const snapshot = row
      ? this.db.viberSnapshots.read(row.configuration, sessionId, messageId)
      : null;

    if (
      !snapshot ||
      JSON.stringify(snapshot.execution) !== JSON.stringify(execution) ||
      snapshot.prompt !== prompt ||
      JSON.stringify(snapshot.conversation) !== JSON.stringify(conversation) ||
      snapshot.originalPrompt !== originalPrompt
    ) {
      throw new AdeError(
        "isolation",
        "Viber execution must match its unconsumed message snapshot.",
      );
    }
  };

  recoverThread = (sessionId: string, messageId: string) =>
    this.db.transaction(() => {
      const row = this.db.all<{
        configuration: string;
        run_id: string;
        resume_thread_id: string;
        rowid: number;
      }>(
        "SELECT m.rowid,m.configuration,m.run_id,json_extract(r.execution,'$.resumeThreadId') AS resume_thread_id FROM viber_messages m JOIN utility_runs r ON r.id=m.run_id WHERE m.id=? AND m.session_id=? AND m.status='pending' AND r.status='running' AND r.conversation_id IS NULL AND json_extract(r.execution,'$.resumeThreadId') IS NOT NULL",
        messageId,
        sessionId,
      )[0];

      const snapshot = row && this.db.viberSnapshots.read(row.configuration, sessionId, messageId);
      if (!snapshot || snapshot.conversation.threadId !== row.resume_thread_id) {
        throw new AdeError("recovery", "A fresh thread requires a pending resumed turn.");
      }

      const session = this.session(sessionId, snapshot.profile.id);
      this.assertThread(sessionId, snapshot.execution.provider, snapshot.conversation.threadId);
      const threads = { ...session.threads };
      delete threads[snapshot.execution.provider];
      this.saveThreads(sessionId, null, threads);

      if (snapshot.nativeContinuation) {
        return null;
      }

      const history = loadHandoffHistory(
        this.db,
        sessionId,
        Math.max(this.lastClearRowid(sessionId), snapshot.historyAfterRowid ?? 0),
        row.rowid,
        { excludeId: snapshot.request.continue_message_id },
      );

      const prompt = handoffPrompt(
        snapshot.originalPrompt ?? snapshot.request.content,
        selectHistory(history),
        snapshot.profile.instructions,
      );

      this.db.run(
        "UPDATE utility_runs SET prompt=?,execution=json_set(execution,'$.resumeThreadId',NULL,'$.contextRecovery',1) WHERE id=?",
        redact(prompt),
        row.run_id,
      );

      return prompt;
    });

  forgetThread = (sessionId: string, provider: AgentExecution["provider"], threadId: string) =>
    this.db.transaction(() => {
      const owner = this.db.all<{ profile_id: string }>(
        "SELECT profile_id FROM viber_sessions WHERE id=?",
        sessionId,
      )[0];

      const session = this.session(sessionId, owner.profile_id);
      if (session.threads[provider]?.thread_id === threadId) {
        const threads = { ...session.threads };
        delete threads[provider];

        this.saveThreads(
          sessionId,
          session.thread?.provider === provider ? null : session.thread,
          threads,
        );
      }
    });

  assertThread = (sessionId: string, provider: AgentExecution["provider"], threadId: string) => {
    const row = this.db.all<{ thread: string | null }>(
      "SELECT COALESCE(opencode_active_thread,thread) AS thread FROM viber_sessions WHERE id=?",
      sessionId,
    )[0];

    const thread = row?.thread ? ViberThreadSchema.parse(JSON.parse(row.thread)) : null;
    if (thread?.provider !== provider || thread.thread_id !== threadId) {
      throw new AdeError(
        "recovery",
        "The native thread changed. Send /clear to start a new thread.",
      );
    }

    return thread;
  };

  recordThread = (
    sessionId: string,
    messageId: string,
    threadId: string,
    model: string,
    injectedThrough?: number,
    protocol?: "acp" | "print",
  ) => {
    const row = this.db.all<{
      configuration: string;
      run_id: string;
      resume_thread_id: string | null;
      history_rowid: number | null;
    }>(
      "SELECT m.configuration,m.run_id,json_extract(r.execution,'$.resumeThreadId') AS resume_thread_id,json_extract(r.execution,'$.historyRowid') AS history_rowid FROM viber_messages m JOIN utility_runs r ON r.id=m.run_id WHERE m.id=? AND m.session_id=? AND m.status='pending'",
      messageId,
      sessionId,
    )[0];

    if (!row) {
      throw new AdeError("isolation", "Thread identity requires a pending session turn.");
    }

    const snapshot = this.db.viberSnapshots.read(row.configuration, sessionId, messageId);
    const currentSession = this.session(sessionId, snapshot.profile.id);
    const savedThread = this.savedThread(currentSession, snapshot.execution.provider);

    const resumedThread = row.resume_thread_id;

    const expected = resumedThread || savedThread?.thread_id || currentSession.thread?.thread_id;

    if (expected && expected !== threadId) {
      throw new AdeError(
        "provider_failed",
        "Provider returned a different native thread. Send /clear to start a new thread.",
      );
    }

    this.assertUnsharedThread(sessionId, snapshot.execution.provider, threadId);
    if (
      this.db.all(
        "SELECT id FROM utility_runs WHERE conversation_id=? AND json_extract(execution,'$.configuration.provider')=? AND viber_session_id=? AND id<>? AND ? IS NULL LIMIT 1",
        threadId,
        snapshot.execution.provider,
        sessionId,
        row.run_id,
        resumedThread || null,
      ).length
    ) {
      throw new AdeError(
        "isolation",
        "Provider thread already belongs to a saved execution. A fresh thread cannot reuse another conversation.",
      );
    }

    const thread = ViberThreadSchema.parse({
      thread_id: threadId,
      provider: snapshot.execution.provider,
      protocol,
      // A resumed thread keeps its applied configuration until this turn completes.
      configuration:
        savedThread?.thread_id === threadId
          ? savedThread.configuration
          : threadConfiguration(snapshot.execution, snapshot.profile.instructions),
      status: "uncertain",
      model,
      history_rowid:
        injectedThrough ?? row.history_rowid ?? snapshot.historyRowid ?? savedThread?.history_rowid,
      history_after_rowid:
        snapshot.historyAfterRowid ?? (resumedThread ? savedThread?.history_after_rowid : 0),
      context:
        savedThread?.thread_id === threadId && savedThread.context?.model === model
          ? savedThread.context
          : undefined,
    });

    const threads = {
      ...(currentSession.threads || {}),
      [snapshot.execution.provider]: thread,
    };

    this.saveThreads(sessionId, thread, threads);
  };

  /** Saves a reading only from the running turn bound to the session's current native thread. */
  recordContext = (
    sessionId: string,
    messageId: string,
    runId: string,
    threadId: string,
    context: ContextUsage | null,
  ) =>
    this.db.transaction(() => {
      const row = this.db.all<{ profile_id: string; provider: string }>(
        `SELECT s.profile_id,r.provider FROM viber_messages m
         JOIN utility_runs r ON r.id=m.run_id
         JOIN viber_sessions s ON s.id=m.session_id
         WHERE m.id=? AND m.session_id=? AND m.status='pending' AND r.id=? AND r.status='running' AND r.conversation_id=?`,
        messageId,
        sessionId,
        runId,
        threadId,
      )[0];

      const session = row && this.session(sessionId, row.profile_id);
      const saved = session?.threads[row.provider];
      if (!session || saved?.thread_id !== threadId) {
        return;
      }

      const update = (thread: z.infer<typeof ViberThreadSchema>) => ({
        ...thread,
        context: context ? ContextUsageSchema.parse(context) : undefined,
      });

      const active =
        session.thread?.provider === row.provider && session.thread.thread_id === threadId
          ? update(session.thread)
          : session.thread;

      this.saveThreads(sessionId, active, { ...session.threads, [row.provider]: update(saved) });
    });

  finish = (
    messageId: string,
    status: "completed" | "failed" | "cancelled" | "interrupted",
    output?: unknown,
    error?: string | AdeError,
  ) =>
    this.db.transaction(() => {
      const row = this.db.all<{
        session_id: string;
        run_id: string | null;
        effects: string;
        rowid: number;
        configuration: string;
        transcript_lost: string | null;
        resume_thread_id: string | null;
        provider: AgentExecution["provider"] | null;
      }>(
        `SELECT m.rowid,m.session_id,m.run_id,m.effects,m.configuration,r.provider,
           json_extract(r.execution,'$.transcriptLost') AS transcript_lost,
           json_extract(r.execution,'$.resumeThreadId') AS resume_thread_id
         FROM viber_messages m LEFT JOIN utility_runs r ON r.id=m.run_id
         WHERE m.id=? AND m.status='pending'`,
        messageId,
      )[0];

      if (!row) {
        return;
      }

      const response = status === "completed" ? ConversationOutputSchema.parse(output) : undefined;

      this.db.run(
        "UPDATE viber_messages SET status=?,error=? WHERE id=?",
        status,
        response?.transcriptLost
          ? transcriptLostNotice
          : error
            ? redact(String(error)).slice(0, 32000)
            : null,
        messageId,
      );

      if (response) {
        this.db.run(
          "INSERT INTO viber_messages(id,session_id,role,content,status,run_id,created_at) VALUES(?,?,'assistant',?,'completed',?,?)",
          randomUUID(),
          row.session_id,
          redact(response.summary),
          row.run_id,
          now(),
        );
      }

      this.db.run("UPDATE viber_sessions SET updated_at=? WHERE id=?", now(), row.session_id);

      if (
        status === "failed" &&
        error instanceof AdeError &&
        error.kind === "viber_session_reopen_failed" &&
        row.run_id &&
        row.resume_thread_id &&
        row.provider
      ) {
        this.forgetThread(row.session_id, row.provider, row.resume_thread_id);

        this.db.run(
          "UPDATE utility_runs SET execution=json_set(execution,'$.resumeUnavailable',1) WHERE id=?",
          row.run_id,
        );

        this.db.run("UPDATE viber_messages SET effects='none' WHERE id=?", messageId);
        return;
      }

      // An intentional Stop is not an uncertain outcome, so it leaves the thread ready.
      const settled = status === "completed" || status === "cancelled";
      // Claude reported that this native session was not saved; it cannot be resumed.
      const lostThread = status === "failed" ? row.transcript_lost : null;
      if (settled || row.effects !== "none" || lostThread) {
        const nextStatus = settled ? "ready" : "uncertain";

        const owner = this.db.all<{ profile_id: string }>(
          "SELECT profile_id FROM viber_sessions WHERE id=?",
          row.session_id,
        )[0]!;

        const session = this.session(row.session_id, owner.profile_id);
        if (lostThread && session.threads.claude?.thread_id === lostThread) {
          const threads = { ...session.threads };
          delete threads.claude;

          this.saveThreads(
            row.session_id,
            session.thread?.provider === "claude" ? null : session.thread,
            threads,
          );

          return;
        }

        if (lostThread && row.effects === "none") {
          return;
        }

        if (session.thread) {
          if (response?.transcriptLost) {
            const threads = { ...session.threads };
            delete threads[session.thread.provider];
            this.saveThreads(row.session_id, null, threads);
            return;
          }

          // A completed turn applied its captured instructions to the native thread.
          const snapshot =
            status === "completed"
              ? this.db.viberSnapshots.read(row.configuration, row.session_id, messageId)
              : null;

          const applied = snapshot
            ? {
                configuration: threadConfiguration(
                  snapshot.execution,
                  snapshot.profile.instructions,
                ),
              }
            : {};

          const activeThread = {
            ...session.thread,
            status: nextStatus,
            history_rowid: status === "completed" ? row.rowid : session.thread.history_rowid,
            ...applied,
          } as const;

          this.saveThreads(row.session_id, activeThread, {
            ...session.threads,
            [activeThread.provider]: activeThread,
          });
        }
      }
    });
}
