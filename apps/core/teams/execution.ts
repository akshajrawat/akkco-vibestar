import { rm } from "node:fs/promises";
import { join } from "node:path";

import { AdeError } from "../domain";
import type { Engine } from "../execution/engine";
import type { AgentRunner } from "../execution/agents/agent-runner";
import type { EngineScheduling } from "../execution/engine/scheduling";
import { ConversationOutputSchema } from "../execution/contracts";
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
    private readonly engine: Pick<Engine, "root" | "db" | "changed" | "withStorageMaintenance">,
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

    this.dispatchAll(input.team_id, input.request_id, this.store.submit(input));
    this.engine.changed(input.team_id);
    return this.store.detail(input.team_id);
  };

  private dispatchAll = (
    teamId: string,
    sourceId: string,
    replies: ReturnType<TeamStore["submit"]>,
  ) => {
    for (const reply of replies) {
      try {
        this.dispatch(teamId, sourceId, reply);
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
      if (this.store.active(input.id, profileId)) {
        throw new AdeError(
          "busy",
          "Wait for this Viber’s queued or running team replies to finish, or cancel them before removing the member.",
        );
      }
    }

    // Commit membership first so cleanup can never strip the files of an active member.
    const team = this.store.save(input);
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
          release();
          this.store.start(teamId, reply.id);
          this.engine.changed(teamId);
          try {
            await this.execute(teamId, sourceId, reply.id, reply.profileId, runSignal);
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
  ) => {
    const profile = this.store.profile(profileId);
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

    const uncertainWrite =
      execution.access === "workspace-write"
        ? this.store.uncertainWrite(teamId, profileId)
        : undefined;

    if (uncertainWrite && source.reply_to_id !== uncertainWrite) {
      throw new AdeError(
        "recovery",
        "The previous turn may have changed files or run commands. Inspect its activity, then reply to that response and mention this Viber to confirm starting a new turn.",
      );
    }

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

    const output = await this.runner.runConfigured(workspace, signal, execution, {
      prompt: buildPrompt(),
      purpose: `${profile.name} · ${this.store.get(teamId).name}`,
      systemInstructions: execution.provider === "claude" ? profile.instructions : undefined,
      conversation: { threadId: thread?.thread_id },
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
          this.store.recordThread(teamId, profile, messageId, threadId, thread, omitted, protocol),
        freshPrompt: () => {
          thread = undefined;
          return buildPrompt();
        },
      },
    });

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

    return this.store.detail(teamId);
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
      if (this.store.active(teamId)) {
        throw new AdeError(
          "busy",
          "Wait for queued or running team replies to finish, or cancel them before deleting the team.",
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
