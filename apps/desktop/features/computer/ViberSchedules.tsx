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
  XCircle,
} from "lucide-react";
import {
  scheduleCadenceLabel,
  scheduleStatusLabel,
  type ScheduleStatus,
  type ViberSchedule,
} from "../../../core/vibers/schedule-contracts";
import { errorMessage, rpc } from "../../lib/api";

const visibleLimit = 4;

const isActiveStatus = (status: ScheduleStatus) => status === "active";

const finished = ({ status }: ViberSchedule) =>
  Number(status === "completed" || status === "cancelled");

const statusStyle: Record<ScheduleStatus, string> = {
  pending: "bg-surface-hover text-ink-secondary",
  active: "bg-accent-green/12 text-accent-green",
  blocked_sign_in: "bg-accent-amber/12 text-accent-amber",
  retrying: "bg-accent-amber/12 text-accent-amber",
  paused: "bg-surface-hover text-ink-muted",
  completed: "bg-surface-hover text-ink-muted",
  cancelled: "bg-surface-hover text-ink-disabled",
};

const iconContainerStyle: Record<ScheduleStatus, string> = {
  pending: "bg-surface-hover text-ink-secondary",
  active: "bg-accent-green/12 text-accent-green ring-1 ring-accent-green/25",
  blocked_sign_in: "bg-accent-amber/12 text-accent-amber ring-1 ring-accent-amber/25",
  retrying: "bg-accent-amber/12 text-accent-amber ring-1 ring-accent-amber/25",
  paused: "bg-surface-hover text-ink-muted",
  completed: "bg-surface-hover text-ink-secondary",
  cancelled: "bg-surface-hover text-ink-disabled",
};

const ScheduleIcon = ({ schedule }: { schedule: ViberSchedule }) => {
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
  const [approvalError, setApprovalError] = useState<{ id: string; message: string }>();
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
                  className="flex items-start gap-2.5 px-3 py-2.5 transition-colors hover:bg-surface-hover/40"
                >
                  <div
                    className={`mt-0.5 grid size-7 shrink-0 place-items-center rounded-full ${iconContainerStyle[schedule.status]}`}
                  >
                    <ScheduleIcon schedule={schedule} />
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-start justify-between gap-2">
                      <span className="min-w-0 wrap-break-word text-[13px] font-medium leading-snug text-foreground">
                        {schedule.name}
                      </span>
                      <span
                        className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${statusStyle[schedule.status]}`}
                      >
                        {isActiveStatus(schedule.status) && (
                          <span
                            aria-hidden="true"
                            className="size-1.5 rounded-full bg-accent-green shadow-[0_0_8px_var(--color-accent-green)]"
                          />
                        )}
                        {(schedule.status === "blocked_sign_in" ||
                          schedule.status === "retrying") && (
                          <span
                            aria-hidden="true"
                            className="size-1.5 rounded-full bg-accent-red shadow-[0_0_8px_var(--color-accent-red)]"
                          />
                        )}
                        {schedule.running ? "Running" : scheduleStatusLabel[schedule.status]}
                      </span>
                    </div>

                    <p className="mb-0 mt-0.5 text-xs text-ink-secondary">
                      {ownerNames && `${ownerNames.get(schedule.profile_id)} · `}
                      {scheduleCadenceLabel(schedule)} · {schedule.timezone}
                      {!schedule.running && schedule.next_run_at !== null && (
                        <>
                          {" · "}
                          {schedule.status === "retrying" || schedule.status === "blocked_sign_in"
                            ? "Next retry "
                            : "Next run "}
                          <time dateTime={new Date(schedule.next_run_at).toISOString()}>
                            {new Date(schedule.next_run_at).toLocaleString(undefined, {
                              month: "short",
                              day: "numeric",
                              hour: "numeric",
                              minute: "2-digit",
                              timeZone: schedule.timezone,
                              timeZoneName: "short",
                            })}
                          </time>
                        </>
                      )}
                    </p>

                    {schedule.status !== "cancelled" && (
                      <details className="mt-1 text-xs text-ink-secondary">
                        <summary className="cursor-pointer">Instructions</summary>
                        <p className="mt-1 max-h-28 overflow-auto whitespace-pre-wrap wrap-break-word">
                          {schedule.instructions}
                        </p>
                      </details>
                    )}

                    {schedule.error && (
                      <p className="mb-0 mt-1 text-xs leading-relaxed text-ink-secondary">
                        {schedule.error.replaceAll("**", "")}
                      </p>
                    )}

                    {schedule.task.kind === "instruction" &&
                      schedule.task.browser_approval_required &&
                      schedule.browser_approval_revision !== undefined &&
                      schedule.status !== "cancelled" &&
                      schedule.status !== "completed" && (
                        <div className="mt-1 text-xs">
                          <button
                            type="button"
                            className="text-ink-secondary underline hover:text-foreground"
                            onClick={() => {
                              setApprovalError(undefined);

                              void rpc<ViberSchedule>("viber.schedule.approveBrowser", {
                                profile_id: schedule.profile_id,
                                schedule_id: schedule.id,
                                revision: schedule.browser_approval_revision,
                              })
                                .then((approved) => {
                                  setLoaded(
                                    (current) =>
                                      current && {
                                        ...current,
                                        schedules: current.schedules.map((row) =>
                                          row.id === approved.id
                                            ? { ...approved, profile_id: row.profile_id }
                                            : row,
                                        ),
                                      },
                                  );
                                })
                                .catch((reason: unknown) =>
                                  setApprovalError({
                                    id: schedule.id,
                                    message: errorMessage(reason),
                                  }),
                                );
                            }}
                          >
                            Approve browser access to{" "}
                            {schedule.task.browser_origins?.join(", ") ?? "github.com"}
                          </button>
                          {approvalError?.id === schedule.id && (
                            <p role="alert" className="mt-1 text-accent-red">
                              {approvalError.message}
                            </p>
                          )}
                        </div>
                      )}

                    {schedule.last_result && schedule.last_result !== schedule.error && (
                      <details className="mt-1 text-xs text-ink-secondary">
                        <summary className="cursor-pointer">Last result</summary>
                        <p className="mt-1 max-h-28 overflow-auto whitespace-pre-wrap wrap-break-word">
                          {schedule.last_result}
                        </p>
                      </details>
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
