import { useId, useState } from "react";
import { ChevronDown, ChevronRight, ChevronUp, Crown } from "lucide-react";

import type { AgentProfile } from "../../../core/vibers/contracts";
import type { TeamDetail, TeamSummary } from "../../../core/teams/contracts";
import type { ProviderPreferences } from "../../../core/domain";
import { ViberSchedules } from "../computer/ViberSchedules";
import { ViberProfileAvatar } from "../vibers/appearance/ViberAvatar";
import { TeamMemberModel } from "./TeamMemberModel";
import {
  chiefFirst,
  resolveTeamMembers,
  teamActivityStatus,
  teamMemberState,
  teamMemberStateLabel,
  type ResolvedTeamMember,
} from "./team-utils";

/**
 * Mirrors the shared Computer panel shell so team members sit in the same
 * right-hand workspace lane with a live status summary. Opening a member
 * switches the lane to the full Shared Computer panel.
 */
export const TeamMembersPanel = ({
  detail,
  team,
  profiles,
  revision = 0,
  onOpenMember,
  providerPreferences,
}: {
  detail?: TeamDetail;
  team?: Pick<TeamSummary, "id" | "participants" | "chief_id">;
  profiles: AgentProfile[];
  revision?: number;
  onOpenMember?: (member: ResolvedTeamMember) => void;
  providerPreferences?: ProviderPreferences;
}) => {
  const [open, setOpen] = useState(true);
  const listId = useId();
  const currentTeam = detail?.team ?? team;
  const chiefId = currentTeam?.chief_id;

  const members = chiefFirst(
    resolveTeamMembers(currentTeam ?? { participants: [] }, profiles),
    chiefId,
  );

  const activity = teamActivityStatus(detail);

  return (
    <aside
      className="team-members-panel h-full min-h-0 overflow-auto bg-background p-3"
      aria-label="Team members"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="m-0 text-sm font-semibold">Members</h2>
        <button
          type="button"
          aria-label={open ? "Collapse members" : "Expand members"}
          aria-expanded={open}
          aria-controls={listId}
          className="flex min-w-0 items-center gap-2 rounded bg-transparent px-2 py-1 text-xs text-ink-secondary hover:text-foreground"
          onClick={() => setOpen((current) => !current)}
        >
          <span
            className="max-w-44 truncate"
            role="status"
            aria-label={activity ? "Team activity" : "Team member count"}
            title={activity}
          >
            {activity ?? `${members.length} ${members.length === 1 ? "member" : "members"}`}
          </span>
          {open ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
        </button>
      </div>

      <div id={listId} hidden={!open} className="mt-1.5">
        {members.length === 0 ? (
          <p className="px-2 py-2.5 text-xs text-ink-secondary">No active team members yet.</p>
        ) : (
          <ul className="team-member-list m-0 grid list-none gap-0.5 p-0">
            {members.map((member) => {
              const state = teamMemberState(member.profile_id, detail);

              return (
                <li key={member.profile_id}>
                  <button
                    type="button"
                    className="team-member flex min-w-0 w-full items-center gap-3 rounded-xl border-0 bg-transparent px-2 py-2 text-left"
                    data-state={state}
                    aria-label={`Open ${member.name} computer${member.profile_id === chiefId ? ", Chief of Staff" : ""}`}
                    title={`Open ${member.name} computer`}
                    onClick={() => onOpenMember?.(member)}
                  >
                    <span className="team-member-face relative grid size-10 shrink-0 place-items-center">
                      {member.profile ? (
                        <ViberProfileAvatar profile={member.profile} />
                      ) : (
                        <span className="text-[12px] font-semibold text-ink-muted">
                          {member.name.slice(0, 1).toUpperCase()}
                        </span>
                      )}
                      <span
                        className="team-member-dot absolute right-0 bottom-0 size-2.5 rounded-full"
                        aria-hidden="true"
                      />
                    </span>
                    <span className="grid min-w-0 flex-1">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <strong className="truncate text-[14px] font-medium">{member.name}</strong>
                        {member.profile_id === chiefId && (
                          <span className="team-chief-badge">
                            <Crown size={11} aria-hidden="true" />
                            Chief of Staff
                          </span>
                        )}
                      </span>
                      <small className="team-member-status truncate text-[12px] text-ink-muted">
                        {teamMemberStateLabel[state]}
                        {member.profile?.description && ` · ${member.profile.description}`}
                      </small>
                    </span>
                    <ChevronRight
                      size={15}
                      aria-hidden="true"
                      className="team-member-open shrink-0 text-ink-muted"
                    />
                  </button>
                  {member.profile && currentTeam && "id" in currentTeam && (
                    <TeamMemberModel
                      teamId={currentTeam.id}
                      profile={member.profile}
                      model={member.model}
                      providerPreferences={providerPreferences}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {members.length > 0 && (
        <ViberSchedules
          profileIds={members.map(({ profile_id }) => profile_id)}
          teamId={currentTeam?.id}
          ownerNames={new Map(members.map(({ profile_id, name }) => [profile_id, name]))}
          emptyLabel="No schedules yet. Ask a team member in this chat to set one."
          revision={revision}
        />
      )}
    </aside>
  );
};
