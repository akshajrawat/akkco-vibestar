import { rm } from "node:fs/promises";
import { join } from "node:path";

import { AdeError } from "../domain";
import type { Engine } from "../execution/engine";
import type { AgentRunner } from "../execution/agents/agent-runner";
import type { EngineScheduling } from "../execution/engine/scheduling";
import { ConversationOutputSchema } from "../execution/contracts";
import { prepareManagedWorkspace, removeManagedWorkspace } from "../workspace/managed";
import { managedPath } from "../workspace/paths";
import { ViberWorkspaceSchema } from "../vibers/contracts";
import type { TeamInput, TeamSaveInput } from "./contracts";
import { teamPrompt } from "./context";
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
      "assertAvailable" | "queueExecution" | "trackActivity"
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

    const replies = this.store.submit(input);
    for (const reply of replies) {
      try {
        this.dispatch(input.team_id, input.request_id, reply);
      } catch (reason) {
        this.store.finish(
          input.team_id,
          reply.id,
          this.shutdown.aborted ? "interrupted" : "failed",
          undefined,
          reason,
        );
      }
    }

    this.engine.changed(input.team_id);
    return this.store.detail(input.team_id);
  };

  save = async (input: TeamSaveInput) => {
    this.scheduling.assertAvailable();

    if (this.saving.has(input.id)) {
      throw new AdeError("busy", "This team membership update is already in progress.");
    }

    this.store.assertProfiles(input.participant_ids);

    const existing = new Set(this.store.participants(input.id).map(({ profile_id }) => profile_id));
    const removed = [...existing].filter((profileId) => !input.participant_ids.includes(profileId));

    if (!removed.length) {
      return this.store.save(input);
    }

    for (const profileId of removed) {
      if (this.store.active(input.id, profileId)) {
        throw new AdeError(
          "busy",
          "Wait for this Viber’s queued or running team replies to finish, or cancel them before removing the member.",
        );
      }
    }

    this.saving.add(input.id);
    try {
      for (const profileId of removed) {
        if (this.store.active(input.id, profileId)) {
          throw new AdeError(
            "busy",
            "Wait for this Viber’s queued or running team replies to finish, or cancel them before removing the member.",
          );
        }
      }

      for (const profileId of removed) {
        await this.removeWorkspaces(input.id, profileId);
      }

      return this.store.save(input);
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
      throw new AdeError("isolation", "A team execution requires a submitted user message.");
    }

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

    const buildPrompt = () =>
      teamPrompt(
        profile.name,
        thread ? undefined : profile.instructions,
        source,
        reply,
        this.store.history(
          teamId,
          thread?.received_through ?? 0,
          receivedThrough,
          source.reply_to_id,
          thread ? profileId : null,
        ),
      );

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
      conversation: { threadId: thread?.thread_id },
      teamConversation: {
        id: teamId,
        workspace,
        protocol: thread?.protocol ?? undefined,
        bindRun: (runId) => this.store.bindRun(teamId, messageId, runId),
        markInvocation: () => {
          this.store.markInvocation(teamId, messageId);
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
          this.store.recordThread(teamId, profile, messageId, threadId, thread, protocol),
        freshPrompt: () => {
          thread = undefined;
          return buildPrompt();
        },
      },
    });

    this.store.finish(teamId, messageId, "completed", {
      ...ConversationOutputSchema.parse(output),
      profile,
      receivedThrough,
    });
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
      const workspace = ViberWorkspaceSchema.parse(JSON.parse(participant.workspace));
      if (workspace.worktree_path) {
        await removeManagedWorkspace(this.engine.root, workspace, () =>
          this.store.saveWorkspace(participant.team_id, participant.profile_id, workspace),
        );
      }

      const logs = await managedPath(this.engine.root, join("logs", `team-${workspace.id}`));
      await rm(logs, { recursive: true, force: true });
    }
  };

  close = async () => {
    await Promise.allSettled([...this.pending.values()].map(({ done }) => done));
  };
}
