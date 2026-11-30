import { useState } from "react";
import { ChevronDown, Pencil } from "lucide-react";

import type { ComputerStatus } from "../../../core/computers/contracts";
import type { AgentProfile } from "../../../core/vibers/contracts";
import type { TeamDetail, TeamSummary } from "../../../core/teams/contracts";
import { Button } from "../../components/ui/button";
import { ComputerPanel } from "../computer/ComputerPanel";
import { ViberFace } from "../vibers/ViberFace";
import {
  resolveTeamMembers,
  teamActivityStatus,
  teamMemberState,
  teamMemberStateLabel,
} from "./team-utils";

/**
 * Mirrors the shared Computer panel shell so team members sit in the same
 * right-hand workspace lane with a live status summary. Expanding a member
 * mounts the existing ComputerPanel with the app's controller props.
 */
export const TeamMembersPanel = ({
  detail,
  team,
  profiles,
  computer,
  onEditTeam,
}: {
  detail?: TeamDetail;
  team?: Pick<TeamSummary, "participants">;
  profiles: AgentProfile[];
  computer?: {
    supported: boolean;
    status?: ComputerStatus;
    reset?: () => Promise<void>;
  };
  onEditTeam?: () => void;
}) => {
  const [expanded, setExpanded] = useState<string>();
  const members = resolveTeamMembers(detail?.team ?? team ?? { participants: [] }, profiles);
  const activity = teamActivityStatus(detail);

  return (
    <aside
      id="team-members-panel"
      className="team-members-panel h-full min-h-0 overflow-auto bg-background p-3"
      aria-label="Team members"
    >
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <h2 className="m-0 text-sm font-semibold">Members</h2>
        <div className="flex items-center gap-1">
          {onEditTeam && (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label="Edit team"
              title="Edit team"
              onClick={onEditTeam}
            >
              <Pencil size={14} />
            </Button>
          )}
          <div
            className="flex items-center gap-1.5 rounded-full bg-surface-hover px-2 py-1 text-xs text-ink-secondary"
            role="status"
            aria-label={activity ? "Team activity" : "Team member count"}
          >
            {activity ? (
              <span className="max-w-44 truncate" title={activity}>
                {activity}
              </span>
            ) : (
              <span>
                {members.length} {members.length === 1 ? "member" : "members"}
              </span>
            )}
          </div>
        </div>
      </div>

      {members.length === 0 ? (
        <p className="rounded-xl border border-border-default p-4 text-sm text-ink-secondary">
          No active team members. Edit Team to add Vibers.
        </p>
      ) : (
        <ul className="team-member-list m-0 grid list-none gap-1.5 p-0">
          {members.map((member) => {
            const state = teamMemberState(member.profile_id, detail);
            const label = teamMemberStateLabel[state];
            const open = expanded === member.profile_id;

            return (
              <li key={member.profile_id} className="grid gap-1.5">
                <button
                  type="button"
                  className="team-member flex min-w-0 items-center gap-2.5 rounded-xl border-0 bg-surface-elevated px-2.5 py-2 text-left"
                  data-state={state}
                  aria-expanded={open}
                  aria-controls={`team-member-computer-${member.profile_id}`}
                  aria-label={`${member.name}: ${label}`}
                  onClick={() =>
                    setExpanded((current) =>
                      current === member.profile_id ? undefined : member.profile_id,
                    )
                  }
                >
                  <span className="team-member-face grid size-9 shrink-0 place-items-center overflow-hidden rounded-lg bg-surface-hover">
                    {member.profile ? (
                      <ViberFace profile={member.profile} />
                    ) : (
                      <span className="text-[12px] font-semibold text-ink-muted">
                        {member.name.slice(0, 1).toUpperCase()}
                      </span>
                    )}
                  </span>
                  <span className="grid min-w-0 flex-1">
                    <strong className="truncate text-[13px] font-medium">{member.name}</strong>
                    <small className="team-member-status truncate text-[11px] text-ink-muted">
                      {label}
                    </small>
                  </span>
                  <span
                    className="team-member-dot size-2 shrink-0 rounded-full"
                    aria-hidden="true"
                  />
                  <ChevronDown
                    size={14}
                    aria-hidden="true"
                    className={`shrink-0 text-ink-muted${open ? " transform-[rotate(180deg)]" : ""}`}
                  />
                </button>

                {open && (
                  <div
                    id={`team-member-computer-${member.profile_id}`}
                    className="h-[360px] min-h-0 overflow-hidden rounded-xl border border-border-default"
                  >
                    <ComputerPanel
                      supported={computer?.supported ?? false}
                      status={computer?.status}
                      reset={computer?.reset}
                    />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
};
