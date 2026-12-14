import { useEffect, useId, useState } from "react";
import {
  Bell,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  KeyRound,
  Pause,
  RefreshCw,
  ShieldAlert,
  XCircle,
} from "lucide-react";
import {
  scheduleCadenceLabel,
  scheduleStatusLabel,
  type ScheduleStatus,
  type ViberSchedule,
} from "../../../core/scheduling/contracts";
import { errorMessage, rpc } from "../../lib/api";

const visibleLimit = 4;

const isActiveStatus = (status: ScheduleStatus) => status === "active";

const finished = ({ status }: ViberSchedule) =>
  Number(status === "completed" || status === "cancelled");

const statusStyle: Record<ScheduleStatus, string> = {
  pending: "text-ink-secondary",
  active: "text-accent-green",
  blocked_sign_in: "text-accent-amber",
  retrying: "text-accent-amber",
  paused: "text-ink-muted",
  completed: "text-ink-muted",
  cancelled: "text-ink-disabled",
};

const clockTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const calendarDay = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

const runTime = (at: number) => {
  const date = new Date(at);

  const days = Math.round(
    (new Date(at).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86400000,
  );

  const day = days === 0 ? "Today" : days === 1 ? "Tomorrow" : calendarDay.format(date);
  return `${day}, ${clockTime.format(date)}`;
};

const ScheduleIcon = ({ schedule }: { schedule: ViberSchedule }) => {
  if (schedule.awaiting_approval) {
    return <ShieldAlert size={13} aria-hidden="true" className="text-accent-amber" />;
  }

  if (schedule.running) {
    return <RefreshCw size={13} aria-hidden="true" className="motion-safe:animate-spin" />;
  }

  switch (schedule.status) {
    case "retrying":
      return (
        <RefreshCw
          size={13}
          aria-hidden="true"
          className="animate-spin [animation-duration:4s] motion-reduce:animate-none"
        />
      );
    case "blocked_sign_in":
      return <KeyRound size={13} aria-hidden="true" />;
    case "paused":
      return <Pause size={13} aria-hidden="true" />;
    case "completed":
      return <CheckCircle2 size={13} aria-hidden="true" />;
    case "cancelled":
      return <XCircle size={13} aria-hidden="true" />;
    default:
      return schedule.task.kind === "reminder" ? (
        <Bell size={13} aria-hidden="true" />
      ) : (
        <Clock size={13} aria-hidden="true" />
      );
  }
};

type OwnedSchedule = ViberSchedule & { profile_id: string };

export const ViberSchedules = ({
  profileIds,
  ownerNames,
  teamId,
  emptyLabel = "Ask this Viber in chat to set a reminder, recurring check, or scheduled task.",
  revision,
}: {
  profileIds: string[];
  /** Names the Viber behind each schedule when the list combines several. */
  ownerNames?: Map<string, string>;
  teamId?: string;
  emptyLabel?: string;
  revision: number;
}) => {
  const [loaded, setLoaded] = useState<{
    profileKey: string;
    teamId?: string;
    schedules: OwnedSchedule[];
  }>();

  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const sectionId = useId();
  const [open, setOpen] = useState(true);
  const profileKey = profileIds.join(",");

  const schedules =
    loaded?.profileKey === profileKey && loaded.teamId === teamId ? loaded.schedules : undefined;

  useEffect(() => {
    let alive = true;

    void Promise.all(
      profileKey.split(",").map(async (profile_id) => {
        const rows = await rpc<ViberSchedule[]>("viber.schedule.list", {
          profile_id,
          ...(teamId ? { team_id: teamId } : {}),
        });

        return rows.map((row) => ({ ...row, profile_id }));
      }),
    )
      .then((rows) => {
        if (alive) {
          setLoaded({
            profileKey,
            teamId,
            schedules: rows.flat().sort((left, right) => finished(left) - finished(right)),
          });

          setError("");
        }
      })
      .catch((reason: unknown) => {
        if (alive) {
          setError(errorMessage(reason));
        }
      });

    return () => {
      alive = false;
    };
  }, [profileKey, teamId, revision]);

  const activeCount = schedules?.filter(({ status }) => isActiveStatus(status)).length ?? 0;

  const visible =
    schedules && !expanded && schedules.length > visibleLimit
      ? schedules.slice(0, visibleLimit)
      : schedules;

  const hiddenCount = schedules ? Math.max(0, schedules.length - visibleLimit) : 0;

  return (
    <section aria-labelledby="viber-schedules" className="mt-4 bg-transparent">
      <div className="flex items-center justify-between gap-2">
        <h2 id="viber-schedules" className="m-0 text-sm font-semibold">
          Schedules
        </h2>
        <button
          type="button"
          aria-label={open ? "Collapse schedules" : "Expand schedules"}
          aria-expanded={open}
          aria-controls={sectionId}
          className="flex items-center gap-2 rounded bg-transparent px-2 py-1 text-xs text-ink-secondary hover:text-foreground"
          onClick={() => setOpen((current) => !current)}
        >
          {activeCount > 0 && <span>{activeCount} active</span>}
          {open ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
        </button>
      </div>

      <div id={sectionId} hidden={!open}>
        {error ? (
          <p role="alert" className="mt-2 text-xs text-accent-red">
            Couldn’t load schedules. {error}
          </p>
        ) : schedules === undefined ? (
          <p role="status" className="mt-2 text-xs text-ink-secondary">
            Loading schedules…
          </p>
        ) : !schedules.length ? (
          <p className="mt-2 px-3 py-2.5 text-xs text-ink-secondary">{emptyLabel}</p>
        ) : (
          <div className="mt-2.5">
            <ul id={listId} className="m-0 grid list-none p-0">
              {visible?.map((schedule) => (
                <li
                  key={schedule.id}
                  className="flex items-start gap-2.5 rounded-md px-2 py-2 transition-colors hover:bg-surface-hover/40"
                >
                  <span className={`mt-0.5 shrink-0 ${statusStyle[schedule.status]}`}>
                    <ScheduleIcon schedule={schedule} />
                  </span>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-3">
                      <span className="min-w-0 truncate text-[13px] text-foreground">
                        {schedule.name}
                      </span>
                      {schedule.awaiting_approval ? (
                        <span className="shrink-0 text-xs text-accent-amber">Needs approval</span>
                      ) : schedule.running ? (
                        <span className="shrink-0 text-xs text-accent-green">Running</span>
                      ) : schedule.status === "active" && schedule.next_run_at !== null ? (
                        <time
                          dateTime={new Date(schedule.next_run_at).toISOString()}
                          className="shrink-0 text-xs text-ink-secondary tabular-nums"
                        >
                          {runTime(schedule.next_run_at)}
                        </time>
                      ) : (
                        <span className={`shrink-0 text-xs ${statusStyle[schedule.status]}`}>
                          {scheduleStatusLabel[schedule.status]}
                        </span>
                      )}
                    </div>

                    <p className="m-0 text-xs text-ink-muted">
                      {ownerNames && `${ownerNames.get(schedule.profile_id)} · `}
                      {scheduleCadenceLabel(schedule)}
                      {schedule.task.kind === "instruction" &&
                        schedule.task.access === "workspace-write" &&
                        " · Can edit"}
                    </p>

                    {schedule.awaiting_approval && (
                      <p className="mb-0 mt-1 text-xs leading-relaxed text-ink-secondary">
                        Waiting for your answer to a permission request in chat.
                      </p>
                    )}

                    {!schedule.awaiting_approval && schedule.error && (
                      <p className="mb-0 mt-1 text-xs leading-relaxed text-ink-secondary">
                        {schedule.error.replaceAll("**", "")}
                      </p>
                    )}
                  </div>
                </li>
              ))}
            </ul>

            {hiddenCount > 0 && (
              <div>
                <button
                  type="button"
                  aria-expanded={expanded}
                  aria-controls={listId}
                  className="flex w-full items-center justify-center gap-1.5 border-0 bg-transparent px-3 py-2 text-xs font-medium text-ink-secondary transition-colors hover:bg-surface-hover/50 hover:text-foreground"
                  onClick={() => setExpanded((current) => !current)}
                >
                  {expanded ? (
                    <>
                      <ChevronUp size={13} aria-hidden="true" />
                      <span>Show less</span>
                    </>
                  ) : (
                    <>
                      <ChevronDown size={13} aria-hidden="true" />
                      <span>Show {hiddenCount} more</span>
                    </>
                  )}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
};
