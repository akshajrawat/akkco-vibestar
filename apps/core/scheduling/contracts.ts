export const minimumScheduleMinutes = 5;

export type Cadence =
  | { kind: "once"; at: number }
  | { kind: "interval"; minutes: number }
  | { kind: "clock"; hour: number; minute: number; day?: number; weekdays?: true };

export type ScheduleTask =
  | { kind: "reminder" }
  | {
      kind: "instruction";
      changes_only?: true;
      /** Omitted means read-only. */
      access?: "workspace-write";
      browser_origins?: string[];
      github_workspace_session_id?: string;
      github_investigate?: true;
    };

export type ScheduleStatus =
  "pending" | "active" | "blocked_sign_in" | "retrying" | "paused" | "completed" | "cancelled";

export interface ViberSchedule {
  id: string;
  name: string;
  instructions: string;
  task: ScheduleTask;
  cadence: Cadence;
  timezone: string;
  error: string | null;
  last_run_at: number | null;
  next_run_at: number | null;
  status: ScheduleStatus;
  running?: true;
  /** The running execution is waiting for the user to answer a permission request. */
  awaiting_approval?: true;
  last_result?: string | null;
}

export const scheduleStatusLabel: Record<ScheduleStatus, string> = {
  pending: "Scheduled",
  active: "Active",
  blocked_sign_in: "Needs access",
  retrying: "Retrying",
  paused: "Paused",
  completed: "Completed",
  cancelled: "Cancelled",
};

export const scheduleCadenceLabel = (schedule: Pick<ViberSchedule, "task" | "cadence">) => {
  const { cadence } = schedule;
  switch (cadence.kind) {
    case "once":
      return "Once";
    case "interval":
      return `Every ${cadence.minutes} min`;
    case "clock": {
      const time = new Date(2000, 0, 1, cadence.hour, cadence.minute).toLocaleTimeString(
        undefined,
        { hour: "numeric", minute: "2-digit" },
      );

      const day =
        cadence.day !== undefined
          ? `Every ${["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][cadence.day]}`
          : cadence.weekdays
            ? "Weekdays"
            : "Daily";

      return `${day} at ${time}`;
    }
  }
};
