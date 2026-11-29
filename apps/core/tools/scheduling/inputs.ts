import { z } from "zod";
import { minimumScheduleMinutes, type ViberSchedule } from "../../vibers/schedule-contracts";
import { scheduleTimezone } from "../../vibers/schedule-time";

const timing = {
  cadence: z.enum(["once", "interval", "clock"]).optional(),
  at: z.iso.datetime({ offset: true }).optional(),
  minutes: z.number().int().min(minimumScheduleMinutes).max(525600).optional(),
  hour: z.number().int().min(0).max(23).optional(),
  minute: z.number().int().min(0).max(59).optional(),
  weekday: z.number().int().min(0).max(6).optional(),
  weekdays: z.boolean().optional(),
  timezone: z.string().max(100).optional(),
};

type TimingFields = z.output<z.ZodObject<typeof timing>>;

export const scheduleTargets = z.union([z.array(z.uuid()).min(1).max(100), z.literal("all")]);

const fields = {
  ...timing,
  name: z.string().trim().min(1).max(100).optional(),
  instructions: z.string().trim().min(1).max(32000).optional(),
  task: z.enum(["reminder", "instruction"]).optional(),
  changes_only: z.boolean().optional(),
  browser_origins: z.array(z.string().url().max(200)).max(10).optional(),
  initial_result: z
    .strictObject({
      outcome: z.literal("observed"),
      summary: z.string().max(2000),
      observations: z
        .array(
          z.strictObject({
            key: z.string().min(1).max(120),
            value: z.string().max(1000).nullable(),
            notice: z.string().max(1000),
          }),
        )
        .max(50),
    })
    .optional(),
};

export const TriggerToolInput = z.strictObject({
  action: z.enum(["create", "update", "pause", "resume", "run_now"]),
  targets: scheduleTargets.optional(),
  ...fields,
});

export const TriggerInput = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("create"),
    ...fields,
    name: fields.name.unwrap(),
    instructions: fields.instructions.unwrap(),
    task: fields.task.unwrap(),
  }),
  z.strictObject({ action: z.literal("update"), targets: scheduleTargets, ...fields }),
  ...(["pause", "resume", "run_now"] as const).map((action) =>
    z.strictObject({ action: z.literal(action), targets: scheduleTargets }),
  ),
]);

export type TriggerInput = z.output<typeof TriggerInput>;
export const DeleteInput = z.strictObject({ targets: scheduleTargets });

export const InfoInput = z.strictObject({
  action: z.enum(["list", "inspect", "history"]),
  targets: scheduleTargets.optional(),
});

export const scheduleTiming = (proposal: TimingFields, time: number, existing?: ViberSchedule) => {
  const timezone = scheduleTimezone(proposal.timezone ?? existing?.timezone);
  const previous = existing?.cadence;

  const hasClockFields = [proposal.hour, proposal.minute, proposal.weekday, proposal.weekdays].some(
    (field) => field !== undefined,
  );

  const timingKinds = [
    proposal.at === undefined ? undefined : "once",
    proposal.minutes === undefined ? undefined : "interval",
    hasClockFields ? "clock" : undefined,
  ].filter((kind) => kind !== undefined);

  const kind = proposal.cadence ?? timingKinds[0];
  if (timingKinds.some((fieldKind) => fieldKind !== kind)) {
    throw new Error("Should this run once or repeat?");
  }

  let cadence = previous;
  switch (kind) {
    case "once": {
      const at =
        proposal.at === undefined && previous?.kind === "once"
          ? previous.at
          : Date.parse(proposal.at ?? "");

      if (
        (proposal.at !== undefined &&
          !z.iso.datetime({ offset: true }).safeParse(proposal.at).success) ||
        !Number.isFinite(at) ||
        at <= time
      ) {
        throw new Error("What future date and time should I use?");
      }

      cadence = { kind: "once", at };
      break;
    }

    case "interval": {
      const minutes =
        proposal.minutes ?? (previous?.kind === "interval" ? previous.minutes : undefined);

      if (
        minutes === undefined ||
        !Number.isInteger(minutes) ||
        minutes < minimumScheduleMinutes ||
        minutes > 525600
      ) {
        throw new Error(
          "What interval should I use? Recurring schedules need at least five minutes between runs.",
        );
      }

      cadence = { kind: "interval", minutes };
      break;
    }

    case "clock": {
      const clock = previous?.kind === "clock" ? previous : undefined;
      const hour = proposal.hour ?? clock?.hour;
      const minute = proposal.minute ?? clock?.minute;

      const weekday =
        proposal.weekday ?? (proposal.weekdays === undefined ? clock?.day : undefined);

      const weekdays =
        proposal.weekdays ?? (proposal.weekday === undefined ? clock?.weekdays : undefined);

      if (
        hour === undefined ||
        !Number.isInteger(hour) ||
        hour < 0 ||
        hour > 23 ||
        minute === undefined ||
        !Number.isInteger(minute) ||
        minute < 0 ||
        minute > 59 ||
        (weekday !== undefined &&
          (!Number.isInteger(weekday) || weekday < 0 || weekday > 6 || weekdays))
      ) {
        throw new Error("What local time and days should I use?");
      }

      cadence = {
        kind: "clock",
        hour,
        minute,
        ...(weekday !== undefined ? { day: weekday } : {}),
        ...(weekdays ? { weekdays: true } : {}),
      };

      break;
    }
  }

  if (!cadence) {
    throw new Error("When should this run?");
  }

  return { cadence, timezone, changed: kind !== undefined || proposal.timezone !== undefined };
};
