import { minimumScheduleMinutes } from "../../vibers/schedule-contracts";
import { scheduleTimezone } from "../../vibers/schedule-time";
import type { ViberSchedules } from "../../runtime/scheduler/schedules";
import type { NativeTool } from "../transport";
import { DeleteInput, InfoInput, TriggerInput, TriggerToolInput } from "./inputs";

export const schedulingTools = (
  schedules: ViberSchedules,
  scope: { sessionId: string; profileId: string },
  assertAvailable: () => void,
): NativeTool[] => [
  {
    name: "trigger_info",
    description:
      "List or inspect this Viber's schedules or retrieve their recent execution history. Returns the current time, default timezone and minimum recurring interval.",
    input: InfoInput,
    run: (raw) => {
      const { action, targets } = InfoInput.parse(raw);
      return {
        ...schedules.info(scope.profileId, action, targets),
        now: new Date().toISOString(),
        timezone: scheduleTimezone(),
        minimum_interval_minutes: minimumScheduleMinutes,
      };
    },
  },
  {
    name: "trigger",
    description:
      "Create, update, pause, resume, or queue a schedule for immediate execution. Use exact IDs from trigger_info or 'all'. For clock cadence, use local hour and minute, optional weekday (Sunday=0) or weekdays=true, and an IANA timezone. Background browser origins are public HTTPS origins such as https://example.com.",
    input: TriggerToolInput,
    run: (raw) => {
      assertAvailable();
      return schedules.trigger(scope, TriggerInput.parse(raw));
    },
  },
  {
    name: "delete_trigger",
    description:
      "Delete specific schedules owned by this Viber, or delete all when the user asks. Pass exact schedule IDs or 'all'.",
    input: DeleteInput,
    run: (raw) => {
      assertAvailable();
      return schedules.remove(scope, DeleteInput.parse(raw).targets);
    },
  },
];
