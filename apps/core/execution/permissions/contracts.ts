import { z } from "zod";

export const permissionModes = ["supervised", "edits", "auto", "full"] as const;

export const PermissionModeSchema = z.enum(permissionModes);

export const defaultPermissionMode: PermissionMode = "edits";

/** Reads a stored mode; an unknown or corrupt value falls back to the most restrictive mode. */
export const restrictivePermissionMode = (value: unknown): PermissionMode =>
  PermissionModeSchema.catch("supervised").parse(value);

export const permissionModeLabels: Record<PermissionMode, { label: string; description: string }> =
  {
    supervised: {
      label: "Supervised",
      description: "Ask before commands, file writes, and external actions.",
    },
    edits: {
      label: "Auto-accept edits",
      description:
        "Auto-approve workspace reads and edits, including the provider's own file commands; ask before other shell commands.",
    },
    auto: {
      label: "Auto",
      description: "Let supported providers approve routine actions; ask when unsure.",
    },
    full: {
      label: "Full access",
      description: "Allow commands and edits without prompts, except safety-floor actions.",
    },
  };

export const PermissionToolKindSchema = z.enum(["read", "edit", "command", "external"]);

export const maxPermissionCommandLength = 32000;

export const PermissionRequestSchema = z
  .object({
    id: z.string().min(1).max(200),
    session_id: z.string().min(1).max(200),
    team_id: z.string().min(1).max(200).optional(),
    run_id: z.string().min(1).max(200),
    tool: z.string().min(1).max(200),
    kind: PermissionToolKindSchema,
    command: z.string().max(maxPermissionCommandLength).optional(),
    /** Set when `command` was cut to fit; only a one-time decision can apply to it. */
    command_truncated: z.literal(true).optional(),
    cwd: z.string().max(4000),
    paths: z.array(z.string().max(4000)).max(100),
    summary: z.string().max(2000),
    /** Set when the safety floor forced this prompt; the UI hides "always allow". */
    safety_floor: z.string().max(500).optional(),
    created_at: z.string(),
  })
  .strict();

export const PermissionDecisionSchema = z.enum([
  "allow_once",
  "allow_session",
  "allow_always",
  "deny",
]);

export const PermissionRespondSchema = z
  .object({
    request_id: z.string().min(1).max(200),
    decision: PermissionDecisionSchema,
  })
  .strict();

/** CoreEvent `event` name emitted whenever a session's pending permission requests change. */
export const permissionsChangedEvent = "permissions.changed";

export type PermissionMode = z.infer<typeof PermissionModeSchema>;
export type PermissionToolKind = z.infer<typeof PermissionToolKindSchema>;
export type PermissionRequest = z.infer<typeof PermissionRequestSchema>;
export type PermissionDecision = z.infer<typeof PermissionDecisionSchema>;
