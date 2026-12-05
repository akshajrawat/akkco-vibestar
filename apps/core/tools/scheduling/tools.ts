import { minimumScheduleMinutes } from "../../vibers/schedule-contracts";
import { scheduleTimezone } from "../../vibers/schedule-time";
import type { ViberSchedules } from "../../runtime/scheduler/schedules";
import type { NativeTool } from "../transport";
import { DeleteInput, InfoInput, TriggerInput } from "./inputs";

export const schedulingTools = (
  schedules: ViberSchedules,
  scope: { sessionId: string | (() => string); profileId: string; teamId?: string },
  assertAvailable: () => void,
  assertEvidence?: (instructions: string) => void,
  supportsInstructionSchedules = true,
): NativeTool[] => [
  {
    name: "trigger_info",
    description:
      "List or inspect this Viber's schedules or retrieve their recent execution history. Returns the current time, default timezone and minimum recurring interval.",
    input: InfoInput,
    run: (raw) => {
      const { action, targets } = InfoInput.parse(raw);
      return {
        ...schedules.info(scope.profileId, action, targets, scope.teamId ?? null),
        now: new Date().toISOString(),
        timezone: scheduleTimezone(),
        minimum_interval_minutes: minimumScheduleMinutes,
      };
    },
  },
  {
    name: "trigger",
    description:
      "Create, update, pause, resume, or queue a schedule for immediate execution. Create requires name, instructions, and task. Other actions require targets (exact IDs from trigger_info, or 'all'). Pause, resume, and run_now accept only action and targets. For clock cadence, use local hour and minute, optional weekday (Sunday=0) or weekdays=true, and an IANA timezone. Background browser origins are public HTTPS origins such as https://example.com.",
    input: TriggerInput,
    run: (raw) => {
      assertAvailable();
      const input = TriggerInput.parse(raw);
      if (
        (input.action === "create" || input.action === "update") &&
        input.task === "instruction" &&
        !supportsInstructionSchedules
      ) {
        throw new Error(
          "OpenCode cannot create or update instruction schedules because its credentials and chat history share one provider store. Use Codex or Antigravity for this instruction, or create a reminder instead.",
        );
      }

      if (
        (input.action === "create" || input.action === "update") &&
        input.initial_result &&
        assertEvidence
      ) {
        if (input.action === "create") {
          assertEvidence(input.instructions);
        } else {
          for (const schedule of schedules.list(scope.profileId, scope.teamId ?? null)) {
            if (input.targets === "all" || input.targets.includes(schedule.id)) {
              assertEvidence(input.instructions ?? schedule.instructions);
            }
          }
        }
      }

      const sessionId = typeof scope.sessionId === "function" ? scope.sessionId() : scope.sessionId;
      return schedules.trigger({ ...scope, sessionId }, input);
    },
  },
  {
    name: "delete_trigger",
    description:
      "Delete specific schedules owned by this Viber, or delete all when the user asks. Pass exact schedule IDs or 'all'.",
    input: DeleteInput,
    run: (raw) => {
      assertAvailable();
      const { targets } = DeleteInput.parse(raw);
      const sessionId = typeof scope.sessionId === "function" ? scope.sessionId() : scope.sessionId;
      return schedules.remove({ ...scope, sessionId }, targets);
    },
  },
];
