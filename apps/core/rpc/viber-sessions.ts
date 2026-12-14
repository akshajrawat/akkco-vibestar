import { z } from "zod";

import {
  AgentProfileSchema,
  ViberSessionCreateSchema,
  ViberSessionScopeSchema,
  ViberSessionSelectSchema,
  ViberSessionSendSchema,
  type ViberNavigation,
} from "../vibers/contracts";
import type { RpcServices } from "./services";
import { AdeError, remoteIdentity } from "../domain";
import type { ConversationWorkspaceStatus } from "../github/contracts";
import { capture } from "../execution/runtime/process";
import { gitCapture, gitChecked } from "../workspace/git/command";
import { managedFiles } from "../workspace/managed-files";
import { listChatSkills } from "../tools/skills/discovery";
import { PermissionRespondSchema } from "../execution/permissions/contracts";
import { SecretRespondSchema } from "../tools/secrets/contracts";

export const viberSessionMethods = [
  "profile.list",
  "profile.save",
  "viber.session.create",
  "viber.session.list",
  "viber.session.detail",
  "viber.workspace.status",
  "viber.workspace.links",
  "viber.workspace.action",
  "viber.workspace.watch",
  "viber.skill.list",
  "viber.schedule.list",
  "viber.userAction.takeControl",
  "viber.userAction.resolve",
  "viber.session.send",
  "viber.session.cancel",
  "viber.session.select",
  "viber.session.inspect",
  "viber.permission.list",
  "viber.permission.respond",
  "viber.secret.respond",
] as const;

export const callViberSessions = async (
  { engine, github }: Pick<RpcServices, "engine" | "github">,
  method: string,
  raw: unknown,
) => {
  const sessions = engine.viberSessions;
  switch (method) {
    case "profile.list": {
      const profiles = engine.vibers.listProfiles();

      if (z.object({ include_previews: z.literal(true) }).safeParse(raw).success) {
        const dates = engine.db.all<{ id: string; created_at: string }>(
          "SELECT id, created_at FROM agent_profiles WHERE id NOT IN (SELECT profile_id FROM retired_viber_profiles)",
        );

        return {
          profiles,
          previews: sessions.store.messagePreviews(),
          created_at_by_profile: Object.fromEntries(
            dates.map(({ id, created_at }) => [id, created_at]),
          ),
        } satisfies ViberNavigation;
      }

      return profiles;
    }

    case "profile.save": {
      engine.assertAvailable();

      const p = z
        .object({
          profile: AgentProfileSchema,
          expected_revision: z.number().int().positive().nullable(),
        })
        .strict()
        .parse(raw);

      const saved = engine.vibers.saveProfile(p.profile, p.expected_revision);
      engine.changed();
      return saved;
    }

    case "viber.session.create": {
      engine.assertAvailable();
      const session = sessions.store.create(ViberSessionCreateSchema.parse(raw));
      engine.changed();
      return session;
    }

    case "viber.session.list":
      return sessions.store.list(
        z.object({ profile_id: z.string().uuid() }).strict().parse(raw).profile_id,
      );

    case "viber.schedule.list": {
      const { profile_id, team_id } = z
        .strictObject({
          profile_id: z.uuid(),
          team_id: z.uuid().optional(),
        })
        .parse(raw);

      return engine.schedules.list(profile_id, team_id ?? null);
    }

    case "viber.userAction.takeControl": {
      const input = ViberSessionScopeSchema.extend({ action_id: z.uuid() }).strict().parse(raw);
      await sessions.takeUserAction(input.session_id, input.profile_id, input.action_id);
      return null;
    }

    case "viber.userAction.resolve": {
      const input = ViberSessionScopeSchema.extend({
        action_id: z.uuid(),
        dismiss: z.boolean().default(false),
      })
        .strict()
        .parse(raw);

      sessions.resolveUserAction(
        input.session_id,
        input.profile_id,
        input.action_id,
        input.dismiss,
      );

      return null;
    }

    case "viber.session.detail": {
      const input = ViberSessionScopeSchema.parse(raw);
      return sessions.detail(input.session_id, input.profile_id);
    }

    case "viber.workspace.status":
    case "viber.workspace.links": {
      const input = ViberSessionScopeSchema.partial({ session_id: true }).parse(raw);

      const active = input.session_id
        ? sessions.store.session(input.session_id, input.profile_id)
        : sessions.store.list(input.profile_id)[0];

      if (!active?.repository_id) {
        return null;
      }

      const repo = engine.db.repository(active.repository_id);
      const workspace = sessions.store.workspace(active.id);
      const branch = workspace.branch_name;
      if (method === "viber.workspace.links") {
        if (!branch || !(repo.upstream_url || repo.origin_url)) {
          return null;
        }

        try {
          remoteIdentity(repo.upstream_url || repo.origin_url || "");
        } catch {
          return null;
        }

        return github.client.branchLinks(repo, branch, undefined, workspace.issue_number);
      }

      const cwd =
        workspace.worktree_path &&
        !workspace.local_released &&
        workspace.workspace_checkpoint?.state === "ready"
          ? await engine.git.assertOwnedTask(workspace)
          : null;

      const changes = cwd
        ? await gitCapture(
            ["--no-optional-locks", "status", "--short", "--untracked-files=all"],
            cwd,
          )
        : null;

      return {
        sessionId: active.id,
        repository: repo.owner ? `${repo.owner}/${repo.name}` : repo.name,
        branch: branch || null,
        issue: workspace.issue_number || null,
        path: cwd,
        kind: workspace.workspace_mode === "local" ? "Local" : cwd ? "Git worktree" : null,
        remote: repo.origin_url || repo.upstream_url || null,
        base: repo.base_branch,
        hasUpstream: Boolean(repo.upstream_url),
        released:
          workspace.local_released === true ||
          Boolean(workspace.worktree_path && workspace.workspace_checkpoint?.state === "creating"),
        changes: changes?.code === 0 ? changes.stdout.trimEnd() : null,
      } satisfies ConversationWorkspaceStatus;
    }

    case "viber.workspace.watch": {
      const input = ViberSessionScopeSchema.extend({ investigate: z.boolean().optional() })
        .strict()
        .parse(raw);

      return sessions.watchGitHub(input.session_id, input.profile_id, undefined, input.investigate);
    }

    case "viber.workspace.action": {
      const input = ViberSessionScopeSchema.extend({
        action: z.enum([
          "diff",
          "stage",
          "commit",
          "push",
          "pullRequest",
          "branch",
          "createBranch",
          "worktrees",
          "release",
          "cleanup",
          "comment",
          "approve",
          "requestChanges",
          "merge",
        ]),
        value: z.string().trim().max(500).optional(),
        body: z.string().max(32000).optional(),
        pull: z.number().int().positive().optional(),
        head: z
          .string()
          .regex(/^[a-f0-9]{40}$/)
          .optional(),
      })
        .strict()
        .parse(raw);

      return sessions.withIdleWorkspace(input.session_id, input.profile_id, async (signal) => {
        const task = sessions.store.workspace(input.session_id);
        const repo = engine.db.repository(task.repo_id);
        if (repo.connected === false || task.local_released) {
          throw new AdeError(
            "repository_missing",
            "Resume the conversation in its connected workspace first.",
          );
        }

        if (input.action === "cleanup") {
          return engine.git.releaseCleanWorktree(
            repo,
            task,
            () => sessions.store.saveWorkspace(input.session_id, task),
            signal,
          );
        }

        if (input.action === "release") {
          if (task.workspace_mode !== "local") {
            throw new AdeError("ownership", "Release checkout applies to a local checkout.");
          }

          await engine.git.assertOwnedTask(task);
          sessions.store.saveWorkspace(input.session_id, { ...task, local_released: true });
          await engine.git.releaseLocalCheckout(repo, task);
          engine.changed();
          return null;
        }

        return engine.git.withLock(repo.id, async () => {
          const cwd = await engine.git.assertOwnedTask(task);
          const git = (args: string[]) => gitChecked(args, cwd, signal);
          switch (input.action) {
            case "diff":
              return git(["diff", "--no-ext-diff", "--no-textconv", "HEAD", "--"]);
            case "worktrees":
              return git(["worktree", "list"]);
            case "stage":
              await engine.git.assertWritableWorkspaceEntries(task);
              return git(["add", "--all", "--", "."]);
            case "commit": {
              if (!input.value) {
                throw new AdeError("invalid_input", "Enter a commit message.");
              }

              const identity = await Promise.all(
                ["user.name", "user.email"].map(async (key) => {
                  const local = await gitCapture(["config", "--local", "--get", key], cwd, signal);
                  if (local.code === 0) {
                    return [];
                  }

                  const global = await capture(
                    "git",
                    ["config", "--global", "--no-includes", "--get", key],
                    engine.root,
                    signal,
                  );

                  return global.code === 0 && global.stdout.trim()
                    ? ["-c", `${key}=${global.stdout.trim()}`]
                    : [];
                }),
              );

              return git([...identity.flat(), "commit", "-m", input.value]);
            }

            case "branch":
            case "createBranch":
              if (!input.value || task.workspace_mode !== "local" || input.value.startsWith("-")) {
                throw new AdeError("invalid_input", "Select a local branch in a direct checkout.");
              }

              if (await git(["status", "--porcelain", "--untracked-files=all"])) {
                throw new AdeError(
                  "git_conflict",
                  "Save checkout changes before switching branches.",
                );
              }

              await git(["check-ref-format", "--branch", input.value]);
              if (input.action === "createBranch") {
                await git(["switch", "--no-guess", "--create", input.value]);
              } else {
                await git(["show-ref", "--verify", `refs/heads/${input.value}`]);
                await git(["switch", "--no-guess", input.value]);
              }

              sessions.store.saveWorkspace(input.session_id, { ...task, branch_name: input.value });
              engine.changed();
              return null;
            case "push": {
              const remote = repo.origin_url || repo.upstream_url;
              remoteIdentity(remote);
              if (repo.upstream_url && task.branch_name === repo.base_branch) {
                throw new AdeError("permission", "Push from a feature branch.");
              }

              const result = await git([
                "push",
                "--",
                remote,
                `refs/heads/${task.branch_name}:refs/heads/${task.branch_name}`,
              ]);

              if (!repo.upstream_url && task.branch_name === repo.base_branch) {
                engine.db.saveRepository({
                  ...repo,
                  upstream_url: remote,
                  upstream_remote: repo.origin_remote ?? undefined,
                });

                engine.changed();
              }

              return result;
            }

            case "comment":
            case "approve":
            case "requestChanges":
            case "merge":
              if (
                !input.pull ||
                !input.head ||
                (["comment", "requestChanges"].includes(input.action) && !input.body?.trim())
              ) {
                throw new AdeError(
                  "invalid_input",
                  "Select the current pull request and provide any required comment.",
                );
              }

              return github.client.updatePullRequest(
                repo,
                task.branch_name,
                input.pull,
                input.action,
                input.body ?? "",
                input.head,
                signal,
              );
            case "pullRequest":
              if (!input.value) {
                throw new AdeError("invalid_input", "Enter a pull request title.");
              }

              return github.client.createPullRequest(
                repo,
                task.branch_name,
                input.value,
                input.body ?? "",
                signal,
              );
          }
        });
      });
    }

    case "viber.skill.list": {
      const scope = z
        .union([ViberSessionScopeSchema, z.strictObject({ repository_id: z.uuid().optional() })])
        .parse(raw);

      let repositoryId: string | null | undefined;
      const workspaces: string[] = [];
      if ("session_id" in scope) {
        const session = sessions.store.session(scope.session_id, scope.profile_id);
        repositoryId = session.repository_id;
        const assignment = sessions.store.workspace(session.id);
        if (assignment.worktree_path && assignment.workspace_checkpoint?.state === "ready") {
          workspaces.push(await engine.git.assertOwnedTask(assignment));
        }
      } else {
        repositoryId = scope.repository_id;
      }

      if (repositoryId) {
        const repository = engine.db.repository(repositoryId);
        if (repository.connected !== false && repository.clone_status !== "cloning") {
          workspaces.push(repository.path);
        }
      }

      return listChatSkills(engine.db.settings().disabled_providers, workspaces);
    }

    case "viber.session.send":
      return sessions.send(ViberSessionSendSchema.parse(raw));

    case "viber.session.inspect": {
      const input = ViberSessionScopeSchema.extend({ path: z.string().min(1).max(2000).optional() })
        .strict()
        .parse(raw);

      sessions.store.session(input.session_id, input.profile_id);
      const workspace = sessions.store.workspace(input.session_id);
      if (!workspace.repo_id) {
        return managedFiles(engine.root, workspace, input.path);
      }

      if (!workspace.worktree_path) {
        return { files: [], path: input.path || null, text: null };
      }

      await engine.git.assertOwnedTask(workspace);
      const diff = await engine.git.diff(workspace);
      if (input.path && !diff.files.some((file) => file.path === input.path)) {
        throw new AdeError("isolation", "Select a changed file from this conversation.");
      }

      const file = input.path ? await engine.git.file(workspace, input.path) : null;
      return {
        files: diff.files.map((file) => file.path),
        path: input.path || null,
        text: file ? (file.binary ? "Binary file" : file.modified) : null,
      };
    }

    case "viber.session.cancel": {
      engine.assertAvailable();
      const input = ViberSessionScopeSchema.parse(raw);
      return sessions.cancel(input.session_id, input.profile_id);
    }

    case "viber.session.select": {
      engine.assertAvailable();
      const input = ViberSessionSelectSchema.parse(raw);
      sessions.store.select(input.session_id, input.profile_id, input.selection);
      engine.changed(input.session_id);
      return null;
    }

    case "viber.permission.list": {
      const input = z.object({ session_id: z.string().uuid() }).strict().parse(raw);
      return engine.permissions.list(input.session_id);
    }

    case "viber.permission.respond": {
      const input = PermissionRespondSchema.extend({ session_id: z.string().uuid() })
        .strict()
        .parse(raw);

      return engine.permissions.respond(
        { sessionId: input.session_id },
        input.request_id,
        input.decision,
      );
    }

    case "viber.secret.respond": {
      const input = SecretRespondSchema.extend({ session_id: z.string().uuid() })
        .strict()
        .parse(raw);

      engine.secrets.respond({ sessionId: input.session_id }, input.request_id, input.secret);
      return null;
    }

    default:
      throw new AdeError("invalid_method", `Unknown method: ${method}`);
  }
};
