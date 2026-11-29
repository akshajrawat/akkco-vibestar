import { z } from "zod";

const ObservationSchema = z.strictObject({
  key: z.string().min(1).max(500),
  value: z.string().max(1000).nullable(),
  notice: z.string().max(2000),
});

export const ScheduledOutputSchema = z.strictObject({
  outcome: z.enum(["observed", "access_required", "target_missing", "temporary_failure"]),
  summary: z.string().max(8000),
  observations: z.array(ObservationSchema).max(250),
});

export type ScheduledOutput = z.output<typeof ScheduledOutputSchema>;

const BaselineSchema = z.array(ObservationSchema.pick({ key: true, value: true }));

export const scheduledChanges = (result: ScheduledOutput, saved: string | null) => {
  let baseline: Map<string, string | null> | undefined;
  if (saved !== null) {
    try {
      const parsed = BaselineSchema.safeParse(JSON.parse(saved));
      if (parsed.success) {
        baseline = new Map(parsed.data.map(({ key, value }) => [key, value]));
      }
    } catch {
      // Establish a silent baseline when saved state is unreadable or incomplete.
    }
  }

  const latest = new Map(result.observations.map((observation) => [observation.key, observation]));
  const notices: string[] = [];

  const observations = [...latest.values()].map(({ key, value, notice }) => {
    const previous = baseline?.get(key);
    if (
      baseline &&
      previous !== undefined &&
      previous !== null &&
      value !== null &&
      value !== previous &&
      notice
    ) {
      notices.push(notice);
    }

    return { key, value: value ?? previous ?? null };
  });

  // An omitted fact is unobserved. Only explicit values can clear a known condition.
  for (const [key, value] of baseline ?? []) {
    if (!latest.has(key) && observations.length < 250) {
      observations.push({ key, value });
    }
  }

  return {
    cursor: JSON.stringify(observations),
    message: notices.length ? notices.join("\n\n") : undefined,
  };
};
