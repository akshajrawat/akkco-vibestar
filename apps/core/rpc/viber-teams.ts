import { AdeError } from "../domain";
import {
  TeamCancelSchema,
  TeamSaveSchema,
  TeamScopeSchema,
  TeamSendSchema,
} from "../teams/contracts";
import type { RpcServices } from "./services";

export const viberTeamMethods = [
  "viber.team.list",
  "viber.team.get",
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

    case "viber.team.get":
      return teams.store.detail(TeamScopeSchema.parse(raw).team_id);

    case "viber.team.save": {
      engine.assertAvailable();
      const team = teams.store.save(TeamSaveSchema.parse(raw));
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
      const { team_id, message_id } = TeamCancelSchema.parse(raw);
      return teams.cancel(team_id, message_id);
    }

    default:
      throw new AdeError("invalid_method", `Unknown method: ${method}`);
  }
};
