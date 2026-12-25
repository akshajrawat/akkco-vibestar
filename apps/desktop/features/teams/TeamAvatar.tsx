import { Users } from "lucide-react";

import type { AgentProfile } from "../../../core/vibers/contracts";
import type { TeamSummary } from "../../../core/teams/contracts";
import { ViberProfileAvatar } from "../vibers/appearance/ViberAvatar";

export const TeamAvatar = ({
  team,
  profiles,
  className = "",
  label,
}: {
  team: Pick<TeamSummary, "name" | "logo" | "participants">;
  profiles: AgentProfile[];
  className?: string;
  label?: string;
}) => {
  const members = team.participants
    .map((participant) => profiles.find((profile) => profile.id === participant.profile_id))
    .filter((profile): profile is AgentProfile => profile !== undefined);

  const [first] = members;
  const count = members.length;
  const overflow = Math.max(0, count - 3);

  return (
    <div
      className={`team-avatar ${className}`}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      {team.logo ? (
        <img className="team-avatar-logo" src={team.logo} alt="" />
      ) : !first ? (
        <span className="team-avatar-empty">
          <Users aria-hidden="true" />
        </span>
      ) : count === 1 ? (
        <span className="team-avatar-single">
          <ViberProfileAvatar profile={first} />
        </span>
      ) : count === 2 ? (
        <span className="team-avatar-pair">
          {members.map((profile) => (
            <ViberProfileAvatar key={profile.id} profile={profile} />
          ))}
        </span>
      ) : (
        <span className="team-avatar-triangle">
          {members.slice(0, 3).map((profile) => (
            <ViberProfileAvatar key={profile.id} profile={profile} />
          ))}
          {overflow > 0 && <span className="team-avatar-overflow">+{overflow}</span>}
        </span>
      )}
    </div>
  );
};
