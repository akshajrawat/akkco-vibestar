import { z } from "zod";

import { providerIds, StageConfigSchema } from "../domain";
import { PermissionModeSchema } from "./permissions/contracts";

export const WorkspaceAccessSchema = z.enum(["read-only", "workspace-write"]);

/** Captured per invocation; labels, providers and historical stages grant no authority. */
export const AgentExecutionSchema = StageConfigSchema.extend({
  provider: z.enum(providerIds),
  access: WorkspaceAccessSchema,
  permission_mode: PermissionModeSchema.optional(),
  output: z.enum([
    "conversation",
    "summary",
    "plan",
    "refinement",
    "implementation",
    "review",
    "custom",
  ]),
}).strict();

export const ConversationOutputSchema = z
  .object({ summary: z.string(), transcriptLost: z.literal(true).optional() })
  .strict();

export const transcriptLostNotice =
  "Claude Code could not save its session transcript. Free disk space before continuing. The next Claude turn will start a fresh native session.";

export type WorkspaceAccess = z.infer<typeof WorkspaceAccessSchema>;
export type AgentExecution = z.infer<typeof AgentExecutionSchema>;
