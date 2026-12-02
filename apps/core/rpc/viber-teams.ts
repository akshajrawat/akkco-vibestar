import { AdeError } from "../domain";
import {
  TeamDetailSchema,
  TeamMessageScopeSchema,
  TeamSaveSchema,
  TeamScopeSchema,
  TeamSendSchema,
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
      return teams.store.detail(team_id, limit);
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

    default:
      throw new AdeError("invalid_method", `Unknown method: ${method}`);
  }
};
