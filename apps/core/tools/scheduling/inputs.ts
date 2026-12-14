import { z } from "zod";
import { WorkspaceAccessSchema } from "../../execution/contracts";
import { minimumScheduleMinutes, type ViberSchedule } from "../../scheduling/contracts";
import { scheduleTimezone } from "../../scheduling/time";
import { nativeToolCallBytes } from "../transport";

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

const scheduleTargets = z.union([z.array(z.uuid()).min(1).max(100), z.literal("all")]);

const fields = {
  ...timing,
  name: z.string().min(1).max(100).regex(/\S/).optional(),
  instructions: z.string().min(1).max(32000).regex(/\S/).optional(),
  task: z.enum(["reminder", "instruction"]).optional(),
  changes_only: z.boolean().optional(),
  access: WorkspaceAccessSchema.optional(),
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

const triggerPayloadLimit = "Keep the encoded trigger request within 128 KiB.";
const triggerActions = ["create", "update", "pause", "resume", "run_now"] as const;

const triggerVariants = [
  z.strictObject({
    action: z.literal("create"),
    ...fields,
    name: fields.name.unwrap(),
    instructions: fields.instructions.unwrap(),
    task: fields.task.unwrap(),
  }),
  z.strictObject({ action: z.literal("update"), targets: scheduleTargets, ...fields }),
  z.strictObject({ action: z.enum(["pause", "resume", "run_now"]), targets: scheduleTargets }),
] as const;

// MCP clients read the top-level properties to build their tool signatures. Keep
// action constraints in branches without closing them over client-added fields.
const triggerProperties = {
  action: z.enum(triggerActions),
  targets: scheduleTargets.optional(),
  ...fields,
};

const triggerToolSchema = {
  ...z.toJSONSchema(z.strictObject(triggerProperties), { io: "input" }),
  oneOf: triggerVariants.map((variant) => {
    const { properties, required } = z.toJSONSchema(variant, { io: "input" });

    const forbidden = Object.keys(triggerProperties).filter(
      (key) => !Object.hasOwn(variant.shape, key),
    );

    return {
      properties: { action: properties?.action },
      required,
      ...(forbidden.length
        ? { not: { anyOf: forbidden.map((key) => ({ required: [key] })) } }
        : {}),
    };
  }),
};

export const TriggerInput = z
  .discriminatedUnion("action", triggerVariants)
  .refine((input) => nativeToolCallBytes("trigger", input) <= 128 * 1024, triggerPayloadLimit)
  .transform((input) => {
    if (input.action === "create") {
      return { ...input, name: input.name.trim(), instructions: input.instructions.trim() };
    }

    if (input.action === "update") {
      return { ...input, name: input.name?.trim(), instructions: input.instructions?.trim() };
    }

    return input;
  })
  .meta({ ...triggerToolSchema, description: triggerPayloadLimit });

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
