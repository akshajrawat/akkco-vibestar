import { sharedComputerInstructions } from "../../tools/computer/instructions";
import { z } from "zod";
import { Usage } from "../output/usage";
import { discoverCodexModels } from "../providers/codex/codex-models";
import { hostInvocation } from "../runtime/sandbox";
import { restrictivePermissionMode, type PermissionMode } from "../permissions/contracts";
import type { PermissionBroker } from "../permissions/broker";
import type { PermissionRunContext } from "../permissions/tool";
import { mkdir, mkdtemp, open, readdir, rm, writeFile, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
  AdeError,
  now,
  type CoreEvent,
  type NormalizedEvent,
  type ProviderId,
  type WorkspaceAssignment,
} from "../../domain";
import type { Database } from "../../storage/database";
import type { GitWorkspace } from "../../workspace/git/worktrees";
import { execute, redact, type ProcessRequest } from "../runtime/process";
import { BoundedWriter } from "../output/bounded-output";
import { AgentExecutionSchema, type AgentExecution } from "../contracts";
import { executionSchema } from "./execution-output";
import { ViberSessionStore } from "../../vibers/store";
import { nativeToolTokenFile, openNativeTools } from "../../tools/transport";
import { managedPath } from "../../workspace/paths";
import {
  object,
  isClaudeCreditsMessage,
  providerCapability,
  type AgentProvider,
  type AgentRunRequest,
  isUsageLimit,
  usageLimitMessage,
  configurationError,
  modelAvailabilityError,
  providerDisabledError,
  type ProviderDetection,
  type NativeToolAttachment,
} from "../providers/contracts";

interface TeamConversation {
  id: string;
  workspace: WorkspaceAssignment;
  protocol?: "acp" | "print";
  bindRun: (runId: string) => void;
  markInvocation: () => void;
  recordThread: (threadId: string, protocol?: "acp" | "print") => void;
  freshPrompt: () => string;
}

interface AgentRunOptions {
  prompt: string;
  purpose: string;
  workspace?: string;
  sharedComputer?: { files: string; socket?: string };
  schema?: z.ZodType;
  nativeTools?: NativeToolAttachment;
  permissionContext?: PermissionRunContext;
  /** Conversation mode, resolved by the caller when the turn starts. */
  permissionMode?: PermissionMode;
  systemInstructions?: string;
  turnInstructions?: string;
  selectedSkills?: string;
  background?: boolean;
  /** Set for runs started by something outside Vibestar; they never exceed supervised mode. */
  outside?: boolean;
  /** Reports while a permission request of this run waits for the user. */
  onPermissionWait?: (waiting: boolean) => void;
  /** Keeps prompts, logs and output of an isolated utility turn out of saved history; the value replaces failure details. */
  privateOutput?: string;
  contextPaths?: string[];
  conversation?: { threadId?: string; instructions?: string; context?: string };
  originalPrompt?: string;
  detachedSessionId?: string;
  detachedTeamWorkspace?: WorkspaceAssignment;
  /** The team whose chat answers permission requests of a detached team run. */
  detachedTeamId?: string;
  /** `checkoutSessionId` runs the turn in another Viber session's workspace, for a message it sent. */
  viberSession?: { sessionId: string; messageId: string; checkoutSessionId?: string };
  teamConversation?: TeamConversation;
}

interface UtilityTurn {
  purpose: string;
  systemInstructions: string;
  prompt: string;
  timeout_secs: number;
  /** Replaces the failure details, which may quote private input. */
  failure: string;
}

export class AgentRunner {
  private readonly detections = new Map<string, { at: number; value: ProviderDetection }>();

  private detectionGeneration = 0;

  constructor(
    private readonly root: string,
    private readonly db: Database,
    private readonly git: GitWorkspace,
    private readonly emit: (e: CoreEvent) => void,
    private readonly providers: (stage: number, provider?: ProviderId) => AgentProvider,
    private readonly permissions?: PermissionBroker,
  ) {}

  clearProviderDetection = () => {
    this.detectionGeneration += 1;
    this.detections.clear();
  };

  private detect = async (provider: AgentProvider, signal: AbortSignal) => {
    signal.throwIfAborted();
    const disabled = providerDisabledError(provider.name, this.db.settings().disabled_providers);
    if (disabled) {
      throw new AdeError("provider_unavailable", disabled);
    }

    const cached = this.detections.get(provider.name);
    if (cached && Date.now() - cached.at < 30000) {
      return cached.value;
    }

    const generation = this.detectionGeneration;
    const value = await provider.detect(this.root, signal);
    signal.throwIfAborted();

    const disabledDuringDiscovery = providerDisabledError(
      provider.name,
      this.db.settings().disabled_providers,
    );

    if (disabledDuringDiscovery) {
      throw new AdeError("provider_unavailable", disabledDuringDiscovery);
    }

    // Cache successful official discovery briefly, never authentication failures or fixture capabilities.
    if (
      value.capabilities.includes(providerCapability.officialCli) &&
      value.installed &&
      value.connected &&
      generation === this.detectionGeneration
    ) {
      this.detections.set(provider.name, { at: Date.now(), value });
    }

    return value;
  };

  runConfigured = (
    owner: { id: string },
    signal: AbortSignal,
    execution: AgentExecution,
    options: AgentRunOptions,
  ) => this.execute(owner, signal, execution, options);

  detectProvider = (provider: ProviderId, signal: AbortSignal) =>
    this.detect(this.providers(0, provider), signal);

  /** Runs a private, read-only turn without tools in an empty workspace and returns its reply. */
  runUtility = async (
    selection: { provider: ProviderId; model: string; effort: string },
    turn: UtilityTurn,
    signal: AbortSignal,
  ) => {
    const cache = await managedPath(this.root, join(this.root, "cache", "utility"));
    await mkdir(cache, { recursive: true, mode: 0o700 });
    const workspace = await mkdtemp(join(cache, "utility-"));
    try {
      // Background turns run in the sandbox, which requires a native tool endpoint.
      const tools = await openNativeTools(this.root, [], signal);
      try {
        const result = await this.execute(
          { id: randomUUID() },
          signal,
          {
            ...selection,
            access: "read-only",
            output: "conversation",
            timeout_secs: turn.timeout_secs,
          },
          {
            workspace,
            nativeTools: tools,
            background: true,
            privateOutput: turn.failure,
            purpose: turn.purpose,
            systemInstructions: turn.systemInstructions,
            prompt: turn.prompt,
          },
        );

        return String(object(result).summary ?? "");
      } finally {
        await tools.close();
      }
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  };

  private execute = async (
    t: { id: string },
    signal: AbortSignal,
    settings: AgentExecution,
    options: AgentRunOptions,
  ) => {
    const execution = AgentExecutionSchema.parse(settings);
    const resultSchema = executionSchema(execution, options.schema);
    const schema = z.toJSONSchema(resultSchema);
    const conversation = execution.output === "conversation";
    if (options.conversation && !conversation) {
      throw new AdeError("invalid_state", "Provider threads require conversation output.");
    }

    if (options.viberSession) {
      if (!conversation || t.id !== options.viberSession.sessionId) {
        throw new AdeError(
          "isolation",
          "Standalone Viber turns require their own captured session workspace.",
        );
      }

      new ViberSessionStore(this.db).assertExecution(
        options.viberSession.sessionId,
        options.viberSession.messageId,
        execution,
        options.prompt,
        options.conversation,
        options.originalPrompt,
      );
    }

    const workspaceSessionId = options.viberSession
      ? (options.viberSession.checkoutSessionId ?? options.viberSession.sessionId)
      : options.detachedSessionId;

    const detached = Boolean(options.detachedSessionId || options.detachedTeamWorkspace);
    if (
      detached &&
      (!options.background ||
        !conversation ||
        options.sharedComputer ||
        (execution.access !== "read-only" &&
          (!this.permissions || (options.detachedTeamWorkspace && !options.detachedTeamId))))
    ) {
      throw new AdeError(
        "isolation",
        "Background Viber instructions require isolated execution, and writes require a chat that can approve them.",
      );
    }

    const detachedTeamWorkspace = options.detachedTeamWorkspace;
    if (
      detachedTeamWorkspace &&
      (options.detachedSessionId ||
        options.viberSession ||
        options.teamConversation ||
        t.id !== detachedTeamWorkspace.id ||
        detachedTeamWorkspace.workspace_kind !== "managed" ||
        detachedTeamWorkspace.repo_id !== null)
    ) {
      throw new AdeError(
        "isolation",
        "Scheduled team instructions require an owned team workspace.",
      );
    }

    const viberWorkspace = workspaceSessionId
      ? new ViberSessionStore(this.db).workspace(workspaceSessionId)
      : null;

    if (viberWorkspace && options.workspace !== viberWorkspace.worktree_path) {
      throw new AdeError(
        "isolation",
        "Standalone Viber turns require their own captured session workspace.",
      );
    }

    const team = options.teamConversation;
    if (
      team &&
      (!conversation ||
        options.viberSession ||
        t.id !== team.workspace.id ||
        team.workspace.workspace_kind !== "managed" ||
        team.workspace.repo_id !== null)
    ) {
      throw new AdeError("isolation", "A team turn requires its own conversation workspace.");
    }

    const sessionId = options.viberSession?.sessionId ?? team?.id;

    // Detached runs that may write ask in the chat that owns them.
    const permissionScope = sessionId
      ? { sessionId, teamId: team?.id }
      : detached && execution.access === "workspace-write"
        ? options.detachedTeamId
          ? { sessionId: options.detachedTeamId, teamId: options.detachedTeamId }
          : { sessionId: options.detachedSessionId! }
        : undefined;

    const assignment = viberWorkspace ?? team?.workspace ?? detachedTeamWorkspace;
    if (!assignment && !options?.workspace) {
      throw new AdeError("invalid_state", "No workspace path specified for execution");
    }

    const table = "utility_runs";

    const provider = this.providers(0, execution.provider);
    const config = execution;

    if (options.background && !provider.traits.schedules) {
      throw new AdeError(
        "provider_unavailable",
        `${provider.label} detached runs are blocked until its provider state can be isolated from foreground conversations.`,
      );
    }

    const id = randomUUID();
    const started = Date.now();
    const prompt = options.prompt;
    const usage = new Usage(this.db);
    const purpose = options.purpose;
    const resumeThreadId = options.conversation?.threadId ?? null;
    const delivery = options.viberSession ? { promptDispatched: false } : {};

    this.db.transaction(() => {
      usage.start(id, {
        viber_session_id: options.viberSession?.sessionId || null,
        purpose,
        provider: provider.name,
        model: config.model,
        effort: config.effort,
      });

      this.db.run(
        `INSERT INTO ${table}(id,stage,provider,model,effort,prompt,status,started_at,purpose,viber_session_id,viber_message_id,execution)
         VALUES(?,0,?,?,?,?,'running',?,?,?,?,?)`,
        id,
        provider.name,
        config.model,
        config.effort,
        options.privateOutput ? "" : redact(prompt),
        now(),
        purpose,
        options.viberSession?.sessionId || null,
        options.viberSession?.messageId || null,
        JSON.stringify({
          configuration: execution,
          output_schema: schema,
          resumeThreadId,
          ...delivery,
        }),
      );

      if (options.viberSession) {
        this.db.run(
          "UPDATE viber_messages SET run_id=? WHERE id=?",
          id,
          options.viberSession.messageId,
        );
      }

      team?.bindRun(id);
    });

    this.emit({ event: "usage.changed", session_id: sessionId });

    const utilityEvent = (event: NormalizedEvent, raw = "", stream = "stdout") => {
      if (!sessionId) {
        return;
      }

      this.db.run(
        "INSERT INTO utility_events(run_id,timestamp,kind,data,raw,stream) VALUES(?,?,?,?,?,?)",
        id,
        now(),
        event.kind,
        JSON.stringify(event.data ?? null),
        raw,
        stream,
      );

      this.emit({
        event: "utility.event",
        session_id: sessionId,
        run_id: id,
        ...event,
      });
    };

    const dir = join(
      this.root,
      "logs",
      options.viberSession ? `viber-${options.viberSession.sessionId}` : team ? `team-${t.id}` : id,
    );

    let cwd = "";
    let stdout: Awaited<ReturnType<typeof open>> | undefined;
    let stderr: Awaited<ReturnType<typeof open>> | undefined;
    const outputAbort = new AbortController();
    const runSignal = AbortSignal.any([signal, outputAbort.signal]);
    let outputFailure: Error | undefined;

    const writes = new BoundedWriter((error) => {
      outputFailure = error;
      outputAbort.abort();
    });

    let final: unknown;
    const conversationMessages = new Map<string, string>();
    const assistantSegments: { key: string; text: string }[] = [];
    let failure: unknown;
    let privateStopReason: string | undefined;
    let code: number | null = null;
    let invoked = false;
    let officialCodex = false;
    let completedTurn = false;
    let nativeThreadId: string | null = null;
    const privateContext = Boolean(options.privateOutput);

    const schemaPath = join(this.root, "artifacts", `${id}-schema.json`);
    try {
      cwd = assignment ? await this.git.assertOwnedTask(assignment) : options.workspace!;

      const sharedComputer = options.sharedComputer && {
        ...options.sharedComputer,
        useAsCwd:
          !provider.traits.fixedSessionDirectory &&
          viberWorkspace?.workspace_kind === "managed" &&
          (await readdir(cwd)).length === 0,
      };

      const providerCwd = sharedComputer?.useAsCwd ? sharedComputer.files : cwd;
      const workspaceRoots = [cwd, ...(sharedComputer ? [sharedComputer.files] : [])];

      // Read-only turns run host commands without an OS sandbox, and outside triggers are not the
      // user, so both ignore a saved mode. An unknown stored mode is the most restrictive one.
      const permissionMode: PermissionMode =
        execution.access === "read-only" || options.outside
          ? "supervised"
          : restrictivePermissionMode(
              options.permissionMode ??
                execution.permission_mode ??
                this.db.settings().default_permission_mode,
            );

      const permissions = this.permissions;

      const permissionPolicy = {
        mode: permissionMode,
        background: options.background,
        access: execution.access,
        outside: options.outside,
        onWait: options.onPermissionWait,
      };

      if (options.permissionContext && permissionScope) {
        options.permissionContext.bind({
          ...permissionScope,
          ...permissionPolicy,
          runId: id,
          cwd: providerCwd,
          workspaceRoots,
          signal: runSignal,
        });
      }

      const detection = await this.detect(provider, signal);

      if (signal.aborted) {
        throw new AdeError("cancelled", "Run cancelled");
      }

      officialCodex = detection.provider === "codex";
      usage.recordLimits(id, detection.subscriptionLimits);
      if (!detection.installed || !detection.capabilities.length) {
        throw new AdeError(
          "provider_unavailable",
          detection.error || `${provider.name} is unavailable`,
        );
      }

      if (!detection.connected) {
        throw new AdeError(
          "authentication",
          detection.error ||
            `Connect ${provider.name} on the Providers page using the official CLI.`,
        );
      }

      if (
        (options.viberSession || team) &&
        !detection.capabilities.includes(providerCapability.nativeConversations)
      ) {
        throw new AdeError(
          "provider_unavailable",
          `Update the official ${provider.label} CLI before using persistent native Viber conversations.`,
        );
      }

      const invalid =
        modelAvailabilityError(detection, config.model, this.db.settings().disabled_models) ||
        configurationError(detection, config);

      if (invalid) {
        throw new AdeError("model", invalid);
      }

      const selectedConfig = {
        ...config,
        model: config.model || detection.models.find((m) => m.isDefault)?.id || "",
      };

      if (sessionId && !selectedConfig.model) {
        throw new AdeError(
          "model",
          "Choose a model before sending a message. The CLI did not report its default model.",
        );
      }

      const savedThread =
        options.viberSession && resumeThreadId
          ? new ViberSessionStore(this.db).assertThread(
              options.viberSession.sessionId,
              selectedConfig.provider,
              resumeThreadId,
            )
          : undefined;

      const acpProvider = conversation && provider.traits.acp;
      const supportsAcp = detection.capabilities.includes(providerCapability.acp);
      const savedProtocol = savedThread?.protocol ?? team?.protocol;
      if (options.background && acpProvider && !supportsAcp) {
        throw new AdeError(
          "provider_unavailable",
          `Background ${provider.label} runs require ACP.`,
        );
      }

      const hasSystemInstructions = (threadId: string) =>
        this.db.all(
          `SELECT 1 FROM utility_runs WHERE conversation_id=? AND provider=? AND status='completed'
         AND json_extract(execution,'$.native_system')=1 LIMIT 1`,
          threadId,
          detection.provider,
        ).length > 0;

      if (savedProtocol === "acp" && acpProvider && !supportsAcp) {
        throw new AdeError(
          "provider_unavailable",
          `The saved ${provider.label} thread requires an ACP-capable CLI.`,
        );
      }

      let acpConversation =
        acpProvider && supportsAcp && (!resumeThreadId || savedProtocol === "acp");

      if (acpProvider && !provider.traits.printConversations && !acpConversation) {
        throw new AdeError(
          "provider_unavailable",
          `${provider.label} could not start ACP. Update the CLI and try again.`,
        );
      }

      const conversationProtocol = acpConversation
        ? ("acp" as const)
        : provider.traits.acp
          ? ("print" as const)
          : undefined;

      if (selectedConfig.model && !config.model) {
        this.db.run(`UPDATE ${table} SET model=? WHERE id=?`, selectedConfig.model, id);
        this.db.run("UPDATE ai_usage SET model=? WHERE id=?", selectedConfig.model, id);
      }

      this.db.run(
        `UPDATE ${table} SET execution=? WHERE id=?`,
        JSON.stringify({
          configuration: selectedConfig,
          ...(options.systemInstructions ? { native_system: 1 } : {}),
          output_schema: schema,
          resumeThreadId,
          ...delivery,
        }),
        id,
      );

      if (!options.privateOutput) {
        await mkdir(dir, { recursive: true });
      }

      const outputSchema = provider.outputSchema?.(schema) || schema;
      if (!conversation) {
        await writeFile(schemaPath, JSON.stringify(outputSchema, null, 2));
      }

      const contextPaths = options.contextPaths?.length ? options.contextPaths : undefined;

      const recordConversation = (conversationId: string, injectedThrough?: number) => {
        if (options.viberSession) {
          new ViberSessionStore(this.db).recordThread(
            options.viberSession.sessionId,
            options.viberSession.messageId,
            conversationId,
            selectedConfig.model,
            injectedThrough,
            acpConversation ? "acp" : conversationProtocol,
          );
        }

        if (team && nativeThreadId !== conversationId) {
          if (nativeThreadId) {
            throw new AdeError("isolation", "The provider changed the active team thread.");
          }

          team.recordThread(conversationId, conversationProtocol);
        }

        nativeThreadId = conversationId;
        this.db.run("UPDATE ai_usage SET provider_session_id=? WHERE id=?", conversationId, id);
        this.db.run(`UPDATE ${table} SET conversation_id=? WHERE id=?`, conversationId, id);
      };

      const onPromptDispatch = options.viberSession
        ? (supportsSessionResume: boolean) => {
            this.db.run(
              "UPDATE utility_runs SET execution=json_set(execution,'$.promptDispatched',1,'$.supportsSessionResume',?) WHERE id=?",
              Number(supportsSessionResume),
              id,
            );
          }
        : undefined;

      let awaitingContext = false;

      const prepareInvocation = async (
        text: string,
        thread: AgentRunRequest["conversation"],
        preload?: AgentRunRequest["preload"],
        historyRowid?: number,
      ) => {
        awaitingContext = !!preload?.context || (conversation && provider.name === "claude");

        const systemInstructions =
          provider.traits.systemInstructionsOnce &&
          thread?.threadId &&
          hasSystemInstructions(thread.threadId)
            ? undefined
            : options.systemInstructions;

        const { viberSession } = options;

        const request: AgentRunRequest = {
          runId: id,
          cwd: providerCwd,
          stage: 0,
          access: execution.access,
          permissionMode,
          vibestarRoot: this.root,
          config: selectedConfig,
          prompt:
            [text, options.selectedSkills].filter(Boolean).join("\n\n") +
            sharedComputerInstructions(sharedComputer),
          sharedComputer: Boolean(sharedComputer),
          sharedComputerPaths: sharedComputer
            ? { files: sharedComputer.files, socket: sharedComputer.socket }
            : undefined,
          schemaPath,
          schema: outputSchema,
          systemInstructions:
            [systemInstructions, options.turnInstructions].filter(Boolean).join("\n\n") ||
            undefined,
          background: options.background,
          nativeTools: options.nativeTools?.server,
          nativeToolNames: options.nativeTools?.names,
          nativeToolSocket: options.nativeTools?.socket,
          nativeToolTokenFile:
            options.nativeTools && nativeToolTokenFile(options.nativeTools.directory),
          workspaceType: "utility",
          conversation: thread,
          signal: runSignal,
          onPermissionRequest:
            permissionScope && permissions
              ? async (permissionInput) =>
                  (
                    await permissions.requestPermission({
                      ...permissionInput,
                      ...permissionScope,
                      ...permissionPolicy,
                      runId: id,
                      cwd: resolve(providerCwd, permissionInput.cwd ?? ""),
                      workspaceRoots,
                      signal: permissionInput.signal
                        ? AbortSignal.any([runSignal, permissionInput.signal])
                        : runSignal,
                    })
                  ).decision
              : undefined,
          onPromptDispatch,
          onStoppedSession:
            viberSession && provider.name === "claude"
              ? (threadId, usable) => {
                  if (!usable && (threadId === nativeThreadId || threadId === resumeThreadId)) {
                    new ViberSessionStore(this.db).forgetThread(
                      viberSession.sessionId,
                      "claude",
                      threadId,
                    );
                  }

                  if (!usable || (nativeThreadId && nativeThreadId !== threadId)) {
                    return;
                  }

                  if (!nativeThreadId) {
                    recordConversation(threadId, historyRowid);
                  }

                  this.db.run(
                    "UPDATE utility_runs SET execution=json_set(execution,'$.stoppedSession',?) WHERE id=?",
                    threadId,
                    id,
                  );
                }
              : undefined,
          onTranscriptLost:
            viberSession && provider.name === "claude"
              ? (threadId) =>
                  this.db.run(
                    "UPDATE utility_runs SET execution=json_set(execution,'$.transcriptLost',?) WHERE id=?",
                    threadId,
                    id,
                  )
              : undefined,
          preload: awaitingContext
            ? {
                instructions: "",
                ...preload,
                onInjected: (threadId) => {
                  recordConversation(threadId, historyRowid);
                  awaitingContext = false;
                },
              }
            : preload,
        };

        const directInvocation = await provider.invocation(request);

        return hostInvocation(
          this.root,
          this.db,
          assignment ?? null,
          directInvocation,
          execution.access === "read-only",
          conversation ? undefined : schemaPath,
          provider.name,
          options.workspace,
          contextPaths,
          workspaceSessionId,
          sharedComputer,
          options.nativeTools,
          options.background,
        );
      };

      const confirmResume =
        (options.viberSession !== undefined || team !== undefined) && resumeThreadId !== null;

      const deadline = Date.now() + config.timeout_secs * 1000;

      const invocation = await prepareInvocation(
        prompt,
        conversation
          ? {
              ...(resumeThreadId ? { threadId: resumeThreadId } : {}),
              ...(confirmResume ? { confirmResume: true } : {}),
              ...(acpConversation ? { protocol: "acp" as const } : {}),
            }
          : undefined,
        options.conversation?.instructions !== undefined
          ? {
              instructions: options.conversation.instructions,
              context: options.conversation.context,
            }
          : undefined,
      );

      if (!options.privateOutput) {
        stdout = await open(join(dir, `${id}.jsonl`), "a", 0o600);
        stderr = await open(join(dir, `${id}.stderr.log`), "a", 0o600);
      }

      if (assignment && execution.access === "workspace-write") {
        await this.git.assertWritableWorkspaceEntries(assignment);
      }

      const before =
        assignment && execution.access === "read-only"
          ? await this.git.fingerprint(assignment)
          : null;

      this.emit({ event: "changed", session_id: sessionId });

      const processOptions: Omit<ProcessRequest, "program" | "args"> = {
        cwd,
        signal: runSignal,
        deadline,
        beforeSpawn: () => {
          if (sharedComputer && !this.db.settings().allow_viber_communication) {
            throw new AdeError(
              "computer_permission",
              "Shared Computer access was revoked before dispatch.",
            );
          }

          if (options.viberSession) {
            new ViberSessionStore(this.db).markInvocation(options.viberSession.messageId);
          }

          team?.markInvocation();
          invoked = true;
        },
        onSpawn: (pid, identity) => {
          this.db.run(`UPDATE ${table} SET pid=?,process_identity=? WHERE id=?`, pid, identity, id);
        },
        onLine: (stream, line) => {
          let raw: Record<string, unknown>;
          try {
            raw = object(JSON.parse(line));
          } catch {
            raw = { unparsed: line };
          }

          if (stream === "stdout" && provider.shouldObserveStdout?.(raw) === false) {
            return;
          }

          if (!privateContext) {
            writes.write(`${line}\n`, (value) =>
              (stream === "stdout" ? stdout : stderr)!.write(value),
            );
          }

          const conversationId = stream === "stdout" ? provider.conversationId(raw) : null;
          if (stream === "stdout") {
            usage.observe(id, raw);
            const session = object(object(raw.result).thread).id ? object(raw.result) : {};
            const reportedModel = object(raw.init).model || raw.model || session.model;
            if (typeof reportedModel === "string" && reportedModel) {
              this.db.run(`UPDATE ${table} SET model=? WHERE id=?`, reportedModel, id);
              this.db.run("UPDATE ai_usage SET model=? WHERE id=?", reportedModel, id);
            }

            if (raw.event === "init" || ["system", "thread.started"].includes(String(raw.type))) {
              const reportedEffort =
                object(raw.init).reasoning_effort ||
                object(raw.init).effort ||
                raw.reasoning_effort ||
                raw.effort;

              if (typeof reportedEffort === "string" && reportedEffort) {
                this.db.run(`UPDATE ${table} SET effort=? WHERE id=?`, reportedEffort, id);
                this.db.run("UPDATE ai_usage SET effort=? WHERE id=?", reportedEffort, id);
              }
            }
          }

          this.emit({
            event: "usage.changed",
            session_id: sessionId,
          });

          if (conversationId && !awaitingContext) {
            recordConversation(conversationId);
          }

          const viberSession = options.viberSession;

          const telemetry =
            stream === "stdout" && viberSession && nativeThreadId
              ? provider.contextTelemetry?.(raw)
              : null;

          if (viberSession && nativeThreadId && telemetry) {
            if ((telemetry.threadId ?? nativeThreadId) === nativeThreadId) {
              new ViberSessionStore(this.db).recordContext(
                viberSession.sessionId,
                viberSession.messageId,
                id,
                nativeThreadId,
                telemetry.kind === "reading"
                  ? {
                      model: selectedConfig.model,
                      used_tokens: telemetry.usedTokens,
                      context_window: telemetry.contextWindow,
                      observed_at: now(),
                    }
                  : null,
              );
            }
          }

          const result = stream === "stdout" ? provider.result(raw, conversation) : undefined;

          if (result !== undefined) {
            final = result;
          }

          for (const event of stream === "stderr"
            ? provider.routineDiagnostic?.(line)
              ? []
              : [{ kind: "command.output" as const, data: { stderr: line } }]
            : provider.normalize(raw)) {
            if (conversation && event.kind === "message") {
              const data = object(event.data);
              const key = String(data.call_id ?? "answer");

              const delta = typeof data.text_delta === "string" ? data.text_delta : "";
              if (acpConversation) {
                if (delta) {
                  const previous = assistantSegments.at(-1);
                  if (previous?.key === key) {
                    previous.text += delta;
                  } else {
                    assistantSegments.push({ key, text: delta });
                  }
                }
              } else {
                const text =
                  typeof data.text === "string"
                    ? data.text
                    : `${conversationMessages.get(key) || ""}${delta}`;

                conversationMessages.set(key, text);
              }
            }

            if (event.kind === "run.failed") {
              failure = event.data;
              const stopReason = object(event.data).stopReason;
              if (
                acpConversation &&
                typeof stopReason === "string" &&
                ["max_tokens", "max_turn_requests", "refusal"].includes(stopReason)
              ) {
                privateStopReason = stopReason;
              }
            }

            if (event.kind === "run.completed") {
              completedTurn = true;
            }

            if (!privateContext) {
              utilityEvent(event, line, stream);
            } else if (event.kind === "run.started" || event.kind === "run.completed") {
              utilityEvent({ kind: event.kind, data: null }, "", stream);
            }
          }
        },
      };

      const run = (next: typeof invocation) =>
        execute({
          ...processOptions,
          ...next,
          beforeSpawn: () => {
            processOptions.beforeSpawn?.();
            if (!next.inputProtocol) {
              onPromptDispatch?.(provider.traits.nativeConversations);
            }
          },
        });

      let output;
      try {
        output = await run(invocation);
      } catch (error) {
        // Provider adapters report this error only during setup, before sending the prompt.
        if (
          resumeThreadId === null ||
          (!options.viberSession && !team) ||
          !(error instanceof AdeError) ||
          error.kind !== "thread_resume_rejected"
        ) {
          throw error;
        }

        runSignal.throwIfAborted();
        if (Date.now() >= deadline || nativeThreadId) {
          throw error;
        }

        const fresh = options.viberSession
          ? new ViberSessionStore(this.db).recoverThread(
              options.viberSession.sessionId,
              options.viberSession.messageId,
            )
          : team!.freshPrompt();

        if (fresh === null) {
          throw new AdeError(
            "viber_session_reopen_failed",
            "The provider rejected the saved session.",
          );
        }

        if (team) {
          this.db.run(
            "UPDATE utility_runs SET prompt=?,execution=json_set(execution,'$.resumeThreadId',NULL) WHERE id=?",
            redact(fresh),
            id,
          );
        }

        acpConversation =
          acpConversation || Boolean(options.viberSession && acpProvider && supportsAcp);

        this.emit({ event: "changed", session_id: sessionId });

        const freshInvocation = await prepareInvocation(
          fresh,
          acpConversation ? { protocol: "acp" } : {},
        );

        failure = undefined;
        privateStopReason = undefined;
        final = undefined;
        completedTurn = false;
        conversationMessages.clear();
        assistantSegments.length = 0;
        output = await run(freshInvocation);
      }

      await writes.drain();
      if (signal.aborted) {
        throw new AdeError("cancelled", "Run cancelled");
      }

      code = output.code;
      const failureMessage = object(failure).message;
      if (provider.name === "claude" && isClaudeCreditsMessage(failureMessage)) {
        throw new AdeError("provider_failed", failureMessage);
      }

      if (code !== 0 || failure) {
        const diagnostic = JSON.stringify(failure);
        const stderrLimited = isUsageLimit(output.stderr);
        const detail = stderrLimited || !diagnostic ? output.stderr.slice(-6000) : diagnostic;

        throw new AdeError(
          stderrLimited || (diagnostic && isUsageLimit(diagnostic))
            ? "usage_limit"
            : "provider_failed",
          privateContext
            ? `${provider.name} failed to complete this turn (exit ${code}).`
            : `${provider.name} / ${purpose} exited ${code}: ${detail}. Retry after resolving the provider error.`,
          { provider: provider.name, stage: 0, code },
        );
      }

      if ((sessionId || options.background) && (!completedTurn || !nativeThreadId)) {
        throw new AdeError(
          "provider_failed",
          "Provider exited without a completed native turn and thread identity. Inspect activity before explicitly continuing; no automatic replay is allowed.",
        );
      }

      if (conversation && !resultSchema.safeParse(final).success) {
        // Preserve chunk order and separate distinct assistant segments with a blank line.
        const summary = acpConversation
          ? assistantSegments.map(({ text }) => text).join("\n\n")
          : [...conversationMessages.values()].reverse().find((text) => text.trim());

        if (summary?.trim()) {
          final = { summary };
        } else if (options.background) {
          // The scheduler requires a separate validated tool result after the provider turn.
          final = { summary: "" };
        }
      }

      const value =
        !conversation && provider.parseStructuredOutput
          ? provider.parseStructuredOutput(schema, final)
          : final;

      const result = resultSchema.parse(value);

      if (
        assignment &&
        execution.access === "read-only" &&
        before !== (await this.git.fingerprint(assignment))
      ) {
        throw new AdeError(
          "planning_violation",
          "A read-only planning or review run modified the worktree. Review the changes before retrying.",
        );
      }

      if (signal.aborted) {
        throw new AdeError("cancelled", "Run cancelled");
      }

      await writes.drain();
      if (signal.aborted) {
        throw new AdeError("cancelled", "Run cancelled");
      }

      this.db.run(
        `UPDATE ${table} SET status='completed',ended_at=?,exit_code=?,output=? WHERE id=?`,
        now(),
        code,
        privateContext ? null : JSON.stringify(result),
        id,
      );

      usage.finish(id, started, "completed");
      return result;
    } catch (error) {
      this.detections.delete(provider.name);

      const kind = error instanceof AdeError ? error.kind : "provider_failed";

      const usageLimited =
        kind === "usage_limit" ||
        kind === "rate_limit" ||
        (error instanceof AdeError && isClaudeCreditsMessage(error.message)) ||
        (kind === "provider_failed" && error instanceof Error && isUsageLimit(error.message));

      const credits = error instanceof AdeError && isClaudeCreditsMessage(error.message);
      const reported = object(object(failure).error).message ?? object(failure).message;
      const limitDetail = !privateContext && typeof reported === "string" ? `\n\n${reported}` : "";

      const e =
        usageLimited && !credits && !signal.aborted
          ? new AdeError(
              "usage_limit",
              `${usageLimitMessage(provider.label, execution.model)}${limitDetail}`,
            )
          : privateContext && !credits
            ? new AdeError(
                kind,
                signal.aborted
                  ? "Run cancelled"
                  : privateStopReason
                    ? `${provider.label} stopped the turn (${privateStopReason}).`
                    : "The provider did not complete the Viber turn.",
              )
            : outputFailure || error;

      utilityEvent({
        kind: signal.aborted ? "run.cancelled" : "run.failed",
        data: { message: redact(String(e)) },
      });

      const status = signal.aborted ? "cancelled" : "failed";

      const diagnostic = options.privateOutput
        ? options.privateOutput
        : redact(e instanceof Error ? e.message : String(e));

      usage.finish(id, started, status, diagnostic);

      this.db.run(
        `UPDATE ${table} SET status=?,ended_at=?,exit_code=?,output=?,error=?,
          execution=CASE WHEN ? THEN json_set(execution,'$.errorKind','usage_limit') ELSE execution END
          WHERE id=?`,
        status,
        now(),
        code,
        privateContext || final === undefined ? null : JSON.stringify(final),
        diagnostic,
        Number(usageLimited && status === "failed" && !!options.viberSession),
        id,
      );

      throw e;
    } finally {
      this.permissions?.settleRun(id);
      try {
        await writes.drain().catch(() => {});
      } finally {
        await stdout?.close();
        await stderr?.close();
        if (!conversation) {
          await unlink(schemaPath).catch(() => {});
        }

        if (invoked && officialCodex && !signal.aborted && !conversation) {
          const after = await discoverCodexModels(
            this.root,
            AbortSignal.any([signal, AbortSignal.timeout(5000)]),
          ).catch(() => null);

          usage.recordLimits(id, after?.subscriptionLimits, true);
        }

        this.emit({
          event: "usage.changed",
          session_id: sessionId,
        });
      }
    }
  };
}
