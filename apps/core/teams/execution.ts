import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { AdeError } from "../domain";
import type { Engine } from "../execution/engine";
import type { AgentRunner } from "../execution/agents/agent-runner";
import type { EngineScheduling } from "../execution/engine/scheduling";
import { ConversationOutputSchema } from "../execution/contracts";
import type { PermissionMode } from "../execution/permissions/contracts";
import {
  claudePermissionTool,
  commandAuthorizer,
  PermissionRunContext,
} from "../execution/permissions/tool";
import { openNativeTools, type NativeTool } from "../tools/transport";
import { shellTool } from "../tools/shell";
import { RunSecrets } from "../tools/secrets/service";
import { skillTool, systemInstructions } from "../tools/skills/registry";
import { schedulingTools } from "../tools/scheduling/tools";
import { assertScheduleEvidence, scheduleEvidenceTools } from "../tools/scheduling/evidence";
import { providerTraits } from "../execution/providers/registry";
import { prepareManagedWorkspace, removeManagedWorkspace } from "../workspace/managed";
import { managedPath, removeClaudeProjects } from "../workspace/paths";
import { ViberWorkspaceSchema, type ViberWorkspace } from "../vibers/contracts";
import type { TeamInput, TeamSaveInput } from "./contracts";
import { fitTeamHistory, teamPrompt } from "./context";
import { TeamStore } from "./store";

export class TeamExecution {
  readonly store: TeamStore;

  private readonly pending = new Map<
    string,
    { controller: AbortController; done: Promise<void> }
  >();

  private readonly saving = new Set<string>();

  constructor(
    private readonly engine: Pick<
      Engine,
      | "root"
      | "db"
      | "git"
      | "changed"
      | "withStorageMaintenance"
      | "computers"
      | "viberSessions"
      | "schedules"
      | "permissions"
      | "secrets"
    >,
    private readonly runner: AgentRunner,
    private readonly scheduling: Pick<
      EngineScheduling,
      "assertAvailable" | "queueExecution" | "repositoryOperation" | "trackActivity"
    >,
    private readonly shutdown: AbortSignal,
  ) {
    this.store = new TeamStore(engine.db);
  }

  send = (input: TeamInput) => {
    this.scheduling.assertAvailable();

    if (this.saving.has(input.team_id)) {
      throw new AdeError("busy", "Wait for the team membership update to finish.");
    }

    this.dispatchAll(
      input.team_id,
      input.request_id,
      this.store.submit(input),
      input.permission_mode,
    );

    this.engine.changed(input.team_id);
    return this.detail(input.team_id);
  };

  detail = (teamId: string, limit?: number) => {
    const detail = this.store.detail(teamId, limit);
    const actions = this.engine.viberSessions.userActions.listTeam(teamId);
    const secrets = this.engine.secrets.list({ teamId });
    return {
      ...detail,
      ...(actions.length ? { user_actions: actions } : {}),
      ...(secrets.length ? { secret_requests: secrets } : {}),
    };
  };

  private dispatchAll = (
    teamId: string,
    sourceId: string,
    replies: ReturnType<TeamStore["submit"]>,
    permissionModeOverride?: PermissionMode,
  ) => {
    for (const reply of replies) {
      try {
        this.dispatch(teamId, sourceId, reply, permissionModeOverride);
      } catch (reason) {
        this.store.finish(
          teamId,
          reply.id,
          this.shutdown.aborted ? "interrupted" : "failed",
          undefined,
          reason,
        );
      }
    }
  };

  save = async (input: TeamSaveInput) => {
    this.scheduling.assertAvailable();

    if (this.saving.has(input.id)) {
      throw new AdeError("busy", "This team membership update is already in progress.");
    }

    this.store.assertProfiles(input.participant_ids);

    const existing = new Set(this.store.participants(input.id).map(({ profile_id }) => profile_id));
    const removed = [...existing].filter((profileId) => !input.participant_ids.includes(profileId));

    for (const profileId of removed) {
      if (
        this.store.active(input.id, profileId) ||
        this.engine.schedules.teamRunning(input.id, profileId)
      ) {
        throw new AdeError(
          "busy",
          "Wait for this Viber’s queued or running team replies and scheduled work to finish before removing the member.",
        );
      }
    }

    // Commit membership first so cleanup can never strip the files of an active member.
    const team = this.store.save(input);
    this.engine.viberSessions.userActions.reconcile();
    if (!this.store.removals(input.id).length) {
      return team;
    }

    this.saving.add(input.id);
    try {
      await this.scheduling.repositoryOperation(
        () => this.finishRemovals(input.id),
        "Team member workspace removal is running",
      );

      return team;
    } catch (error) {
      this.engine.changed(input.id);

      throw new AdeError(
        "recovery",
        `The team was saved, but removing a former member’s workspace did not finish. Save the team again or restart to retry. ${String(error)}`,
      );
    } finally {
      this.saving.delete(input.id);
    }
  };

  private dispatch = (
    teamId: string,
    sourceId: string,
    reply: { id: string; profileId: string; name: string },
    permissionModeOverride?: PermissionMode,
  ) => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.shutdown]);

    const release = this.scheduling.trackActivity(
      {
        id: `team-queue:${reply.id}`,
        kind: "viber",
        label: `${reply.name} is queued in a team`,
        stoppable: true,
      },
      async () => {
        controller.abort();
        await this.pending.get(reply.id)?.done;
      },
    );

    const done = this.scheduling
      .queueExecution(
        `team:${teamId}:${reply.profileId}`,
        `${reply.name} in a team`,
        signal,
        async (runSignal) => {
          const useComputer =
            this.engine.db.settings().allow_viber_communication &&
            this.engine.computers.available();

          release();
          this.store.start(teamId, reply.id);
          this.engine.changed(teamId);
          try {
            await this.execute(
              teamId,
              sourceId,
              reply.id,
              reply.profileId,
              runSignal,
              useComputer,
              permissionModeOverride,
            );
          } catch (reason) {
            this.store.finish(
              teamId,
              reply.id,
              this.shutdown.aborted ? "interrupted" : runSignal.aborted ? "cancelled" : "failed",
              undefined,
              reason,
            );
          } finally {
            this.engine.changed(teamId);
          }
        },
      )
      .catch((reason: unknown) => {
        this.store.finish(
          teamId,
          reply.id,
          this.shutdown.aborted ? "interrupted" : signal.aborted ? "cancelled" : "failed",
          undefined,
          reason,
        );

        this.engine.changed(teamId);
      })
      .finally(() => {
        release();
        this.pending.delete(reply.id);
      });

    this.pending.set(reply.id, { controller, done });
  };

  private execute = async (
    teamId: string,
    sourceId: string,
    messageId: string,
    profileId: string,
    signal: AbortSignal,
    useComputer = false,
    permissionModeOverride?: PermissionMode,
  ) => {
    const saved = this.store.profile(profileId);

    const permissionMode =
      permissionModeOverride ??
      this.store.memberModel(teamId, profileId).selection.permission_mode ??
      this.store.profile(profileId).permission_mode;

    // Threads and runs follow the member's team model, not only its default.
    const profile = {
      ...saved,
      execution: {
        ...saved.execution,
        ...this.store.memberModel(teamId, profileId).selection,
        permission_mode: permissionMode,
      },
    };

    const execution = { ...profile.execution, output: "conversation" as const };
    const source = this.store.message(teamId, sourceId);
    const receivedThrough = source.published_order;
    if (receivedThrough === null) {
      throw new AdeError("isolation", "A team execution requires a published message.");
    }

    // Only the user's own messages can be delegated, so assignments never cascade.
    const roster =
      source.profile_id === null && this.store.get(teamId).chief_id === profileId
        ? this.store.roster(teamId, profileId, source)
        : [];

    const reply = source.reply_to_id
      ? this.store.replyContext(teamId, source.reply_to_id)
      : undefined;

    let thread = this.store.previousThread(teamId, profile);

    let omitted: number[] = [];

    const buildPrompt = () => {
      const { pending, recent } = this.store.history(
        teamId,
        thread,
        receivedThrough,
        source.reply_to_id,
        profileId,
      );

      const { context, included } = fitTeamHistory(recent);
      omitted = pending.filter((order) => !included.has(order));

      return teamPrompt({
        sender: profile.name,
        instructions: thread || execution.provider === "claude" ? undefined : profile.instructions,
        source,
        assignedBy: source.profile_id === null ? undefined : source.sender_name,
        roster,
        reply,
        context,
      });
    };

    signal.throwIfAborted();

    const workspace = await prepareManagedWorkspace(
      this.engine.root,
      this.store.workspace(teamId, profileId),
    );

    this.store.saveWorkspace(teamId, profileId, workspace);
    signal.throwIfAborted();

    const userActions = this.engine.viberSessions.userActions;

    const run = async (sharedComputer?: { files: string; socket?: string }) => {
      const browser = sharedComputer ? this.engine.viberSessions.browser(true) : undefined;

      const evidence = scheduleEvidenceTools(this.engine, workspace);
      const sessions = this.engine.viberSessions.store;

      const tools: NativeTool[] = [
        skillTool,
        this.store.contextTool(teamId, receivedThrough),
        {
          name: "list_vibers",
          description: "List other members of this team and their exact mention handles.",
          input: z.strictObject({}),
          run: () => ({
            vibers: this.store.roster(teamId, profileId).map(({ id, handle, description }) => ({
              id,
              name: handle,
              description,
              availability: this.store.active(teamId, id) ? "busy" : "available",
            })),
          }),
        },
        evidence.tool,
        ...schedulingTools(
          this.engine.schedules,
          {
            teamId,
            profileId,
            sessionId: () =>
              sessions.list(profileId)[0]?.id ??
              sessions.create({ profile_id: profileId, request_id: randomUUID() }).id,
          },
          () => {
            signal.throwIfAborted();
            this.scheduling.assertAvailable();
            this.store.workspace(teamId, profileId);
          },
          (instructions) => assertScheduleEvidence(instructions, browser?.verified, evidence.files),
          providerTraits(execution.provider).schedules,
        ),
      ];

      if (browser) {
        tools.push(browser.tool, userActions.browserAction({ teamId }, browser));
      }

      const permissionContext = new PermissionRunContext();
      const authorizeCommand = commandAuthorizer(this.engine.permissions, permissionContext);
      const secrets = new RunSecrets();

      if (execution.provider === "claude") {
        tools.push(
          claudePermissionTool(this.engine.permissions, permissionContext),
          this.engine.secrets.tool({ teamId }, secrets),
          shellTool({
            root: this.engine.root,
            db: this.engine.db,
            git: this.engine.git,
            assignment: () => this.store.workspace(teamId, profileId),
            readOnly: execution.access === "read-only",
            sharedComputer,
            authorize: authorizeCommand,
            beforeSpawn: () => {
              if (sharedComputer && !this.engine.db.settings().allow_viber_communication) {
                throw new AdeError("computer_permission", "Shared Computer access was revoked.");
              }
            },
            secrets: secrets.env,
          }),
        );
      }

      const nativeTools = await openNativeTools(this.engine.root, tools, signal);
      try {
        return await this.runner.runConfigured(workspace, signal, execution, {
          prompt: buildPrompt(),
          purpose: `${profile.name} · ${this.store.get(teamId).name}`,
          systemInstructions:
            execution.provider === "claude"
              ? [
                  profile.instructions,
                  "Use the run_shell tool for workspace commands and for the Shared Computer shell when enabled.",
                ]
                  .filter(Boolean)
                  .join("\n\n")
              : undefined,
          turnInstructions: [
            systemInstructions,
            "Use get_context for earlier messages in this team. Use trigger to save requested reminders and recurring work in this team.",
            browser
              ? "Use computer_browser for web lookups in Shared Computer."
              : "Shared Computer browser access is unavailable for this turn. Answer without Shared Computer when possible. If the task requires it, tell the user and ask them to reconnect it.",
          ].join("\n\n"),
          conversation: { threadId: thread?.thread_id },
          sharedComputer,
          nativeTools,
          permissionContext,
          permissionMode,
          teamConversation: {
            id: teamId,
            workspace,
            protocol: thread?.protocol ?? undefined,
            bindRun: (runId) => this.store.bindRun(teamId, messageId, runId),
            markInvocation: () => {
              this.store.markInvocation(teamId, messageId, roster);
              if (thread) {
                this.engine.db.run(
                  "UPDATE viber_team_threads SET status='uncertain' WHERE team_id=? AND profile_id=? AND provider=? AND thread_id=?",
                  teamId,
                  profile.id,
                  execution.provider,
                  thread.thread_id,
                );
              }
            },
            recordThread: (threadId, protocol) =>
              this.store.recordThread(
                teamId,
                profile,
                messageId,
                threadId,
                thread,
                omitted,
                protocol,
              ),
            freshPrompt: () => {
              thread = undefined;
              return buildPrompt();
            },
          },
        });
      } finally {
        try {
          await nativeTools.close();
        } finally {
          secrets.clear();
          await browser?.finish();
        }
      }
    };

    const runTurn = async () => {
      const { computers } = this.engine;
      const allowed = () => this.engine.db.settings().allow_viber_communication;
      if (!useComputer || !allowed() || !computers.available()) {
        return run();
      }

      let started = false;
      try {
        return await computers.withTurn(
          execution.access === "read-only",
          signal,
          (mount) => {
            started = true;
            return run(mount);
          },
          { available: allowed, concurrent: true, desktopAccess: userActions.withDesktopAccess },
        );
      } catch (error) {
        // Never retry a provider turn that may already have changed the workspace.
        if (
          !started &&
          !signal.aborted &&
          error instanceof AdeError &&
          (error.kind === "computer_stopped" ||
            error.kind === "docker_offline" ||
            (error.kind === "busy" && !allowed()))
        ) {
          return run();
        }

        throw error;
      }
    };

    const output = await runTurn();

    const assignments = this.store.finish(teamId, messageId, "completed", {
      ...ConversationOutputSchema.parse(output),
      profile,
      receivedThrough,
      roster,
    });

    this.dispatchAll(teamId, messageId, assignments);
  };

  cancel = async (teamId: string, messageId: string) => {
    this.store.message(teamId, messageId);
    const pending = this.pending.get(messageId);
    if (pending) {
      pending.controller.abort();
      await pending.done;
    }

    return this.detail(teamId);
  };

  delete = (teamId: string) => {
    this.scheduling.assertAvailable();
    this.store.get(teamId);

    if (this.saving.has(teamId)) {
      throw new AdeError("busy", "Wait for the team membership update to finish.");
    }

    if (this.store.active(teamId)) {
      throw new AdeError(
        "busy",
        "Wait for queued or running team replies to finish, or cancel them before deleting the team.",
      );
    }

    return this.engine.withStorageMaintenance(async () => {
      if (this.store.active(teamId) || this.engine.schedules.teamRunning(teamId)) {
        throw new AdeError(
          "busy",
          "Wait for queued or running team replies and scheduled work to finish before deleting the team.",
        );
      }

      await this.removeWorkspaces(teamId);
      this.store.delete(teamId);
      this.engine.changed(teamId);
    });
  };

  removeWorkspaces = async (teamId?: string, profileId?: string) => {
    for (const participant of this.store.participants(teamId, profileId)) {
      await this.removeWorkspace(participant.workspace, (workspace) =>
        this.store.saveWorkspace(participant.team_id, participant.profile_id, workspace),
      );
    }

    await this.finishRemovals(teamId, profileId);
  };

  /** Former members' workspaces stay recorded until their files are gone. */
  finishRemovals = async (teamId?: string, profileId?: string) => {
    const errors: unknown[] = [];
    for (const removal of this.store.removals(teamId, profileId)) {
      try {
        await this.removeWorkspace(removal.workspace, (workspace) =>
          this.store.saveRemoval(removal.id, workspace),
        );

        this.store.finishRemoval(removal.id);
      } catch (error) {
        errors.push(error);
      }
    }

    if (errors.length) {
      throw errors[0];
    }
  };

  private removeWorkspace = async (data: string, save: (workspace: ViberWorkspace) => void) => {
    const workspace = ViberWorkspaceSchema.parse(JSON.parse(data));
    if (workspace.worktree_path) {
      await removeManagedWorkspace(this.engine.root, workspace, () => save(workspace));
    }

    await removeClaudeProjects(this.engine.root, workspace.id);

    const logs = await managedPath(this.engine.root, join("logs", `team-${workspace.id}`));
    await rm(logs, { recursive: true, force: true });
  };

  close = async () => {
    await Promise.allSettled([...this.pending.values()].map(({ done }) => done));
  };
}
