import { z } from "zod";

const model = z
  .string()
  .trim()
  .max(128)
  .regex(/^(?:[\w][\w.-]*(?:\/[\w][\w.-]*)?(?::[\w][\w.-]*)?)?$/);

export const defaultViberMemorySettings = {
  automatic_saving: true,
  suggestion_model: "qwen2.5:1.5b",
};

export const ViberMemorySettingsSchema = z.strictObject({
  automatic_saving: z.boolean().default(defaultViberMemorySettings.automatic_saving),
  suggestion_model: model.default(defaultViberMemorySettings.suggestion_model),
});

const topic = z
  .string()
  .trim()
  .min(2)
  .max(80)
  .regex(/^[\p{L}\p{N}][\p{L}\p{N} .+#/&-]*$/u);

export const MemorySuggestionSchema = z.strictObject({
  scope: z.enum(["viber", "repository"]),
  text: z.string().trim().min(1).max(320),
  evidence: z.string().trim().min(1).max(500),
  topic: topic.nullable().optional(),
  wait_for_result: z.boolean().optional(),
});
