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
import { AdeError } from "../domain";
import { managedFiles } from "../workspace/managed-files";
import { listChatSkills } from "../tools/skills/discovery";

export const viberSessionMethods = [
  "profile.list",
  "profile.save",
  "viber.session.create",
  "viber.session.list",
  "viber.session.detail",
  "viber.skill.list",
  "viber.schedule.list",
  "viber.userAction.takeControl",
  "viber.userAction.resolve",
  "viber.session.send",
  "viber.session.cancel",
  "viber.session.select",
  "viber.session.inspect",
] as const;

export const callViberSessions = async (
  { engine }: Pick<RpcServices, "engine">,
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

    default:
      throw new AdeError("invalid_method", `Unknown method: ${method}`);
  }
};
