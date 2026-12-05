import type { TeamSummary } from "../../../core/teams/contracts";
import type { AgentProfile } from "../../../core/vibers/contracts";
import { TeamAvatar } from "./TeamAvatar";

export const TeamWelcome = ({
  team,
  profiles,
}: {
  team: TeamSummary;
  profiles: AgentProfile[];
}) => (
  <div className="team-welcome">
    <TeamAvatar team={team} profiles={profiles} className="team-welcome-avatar" />
    <h2>What should we work on?</h2>
    <p>
      {team.chief_id
        ? "Your Chief of Staff brings in the right Vibers for every message."
        : "Mention a Viber with @ to bring them in."}
    </p>
  </div>
);
