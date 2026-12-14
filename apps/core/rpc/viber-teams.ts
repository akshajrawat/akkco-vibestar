import { AdeError } from "../domain";
import { z } from "zod";
import { PermissionRespondSchema } from "../execution/permissions/contracts";
import { SecretRespondSchema } from "../tools/secrets/contracts";
import {
  TeamDetailSchema,
  TeamMemberModelSchema,
  TeamMessageScopeSchema,
  TeamSaveSchema,
  TeamScopeSchema,
  TeamSendSchema,
  TeamUserActionSchema,
} from "../teams/contracts";
import type { RpcServices } from "./services";

export const viberTeamMethods = [
  "viber.team.list",
  "viber.team.get",
  "viber.team.diagnostics",
  "viber.team.save",
  "viber.team.delete",
  "viber.team.send",
  "viber.team.cancel",
  "viber.team.model",
  "viber.team.userAction.takeControl",
  "viber.team.userAction.resolve",
  "viber.team.permission.list",
  "viber.team.permission.respond",
  "viber.team.secret.respond",
] as const;

export const callViberTeams = async (
  { engine }: Pick<RpcServices, "engine">,
  method: string,
  raw: unknown,
) => {
  const { teams } = engine;
  switch (method) {
    case "viber.team.list":
      return teams.store.list();

    case "viber.team.get": {
      const { team_id, limit } = TeamDetailSchema.parse(raw);
      return teams.detail(team_id, limit);
    }

    case "viber.team.diagnostics": {
      const { team_id, message_id } = TeamMessageScopeSchema.parse(raw);
      return teams.store.diagnostics(team_id, message_id);
    }

    case "viber.team.save": {
      engine.assertAvailable();
      const team = await teams.save(TeamSaveSchema.parse(raw));
      engine.changed(team.id);
      return team;
    }

    case "viber.team.delete":
      engine.assertAvailable();
      await teams.delete(TeamScopeSchema.parse(raw).team_id);
      return null;

    case "viber.team.send":
      return teams.send(TeamSendSchema.parse(raw));

    case "viber.team.cancel": {
      const { team_id, message_id } = TeamMessageScopeSchema.parse(raw);
      return teams.cancel(team_id, message_id);
    }

    case "viber.team.model": {
      engine.assertAvailable();
      const { team_id, profile_id, selection } = TeamMemberModelSchema.parse(raw);
      teams.store.chooseModel(team_id, profile_id, selection);
      engine.changed(team_id);
      return teams.store.get(team_id);
    }

    case "viber.team.userAction.takeControl": {
      engine.assertAvailable();
      const { team_id, action_id } = TeamUserActionSchema.parse(raw);
      await engine.viberSessions.userActions.takeControl({ teamId: team_id }, action_id);
      return null;
    }

    case "viber.team.userAction.resolve": {
      engine.assertAvailable();

      const { team_id, action_id, dismiss } = TeamUserActionSchema.extend({
        dismiss: z.boolean(),
      }).parse(raw);

      engine.viberSessions.userActions.resolve({ teamId: team_id }, action_id, dismiss, (id) =>
        engine.schedules.resolveTeamAuthentication(team_id, id, dismiss),
      );

      return null;
    }

    case "viber.team.permission.list": {
      const { team_id } = TeamScopeSchema.parse(raw);
      return engine.permissions.listTeam(team_id);
    }

    case "viber.team.permission.respond": {
      const { team_id, request_id, decision } = PermissionRespondSchema.extend({
        team_id: z.string().uuid(),
      })
        .strict()
        .parse(raw);

      return engine.permissions.respond({ teamId: team_id }, request_id, decision);
    }

    case "viber.team.secret.respond": {
      const { team_id, request_id, secret } = SecretRespondSchema.extend({
        team_id: z.string().uuid(),
      })
        .strict()
        .parse(raw);

      engine.secrets.respond({ teamId: team_id }, request_id, secret);
      return null;
    }

    default:
      throw new AdeError("invalid_method", `Unknown method: ${method}`);
  }
};
