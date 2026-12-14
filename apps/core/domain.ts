import { z } from "zod";

import { defaultPermissionMode, PermissionModeSchema } from "./execution/permissions/contracts";

export interface ActivityBlocker {
  id: string;
  kind:
    | "viber"
    | "terminal"
    | "github_sync"
    | "repository_scan"
    | "repository"
    | "maintenance"
    | "memory";
  label: string;
  session_id?: string;
  stoppable: boolean;
}

export class AdeError extends Error {
  constructor(
    public readonly kind: string,
    message: string,
    public readonly context?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AdeError";
  }
}

export const providerIds = ["codex", "antigravity", "opencode", "claude"] as const;

export type ProviderId = (typeof providerIds)[number];

const modelEffortError = (provider: string, model: string, effort: string) => {
  const suffix =
    provider === "antigravity" ? model.match(/-(low|medium|high|xhigh|max)$/)?.[1] : null;

  return suffix && suffix !== effort
    ? `Antigravity model ${model} encodes ${suffix} effort and conflicts with ${effort}. Select a matching model or effort.`
    : null;
};

export const StageConfigSchema = z.object({
  model: z
    .string()
    .max(200)
    .regex(/^[^\x00-\x1f]*$/),
  effort: z.string().min(1).max(30),
  timeout_secs: z.number().int().min(10).max(86400),
});

const PipelineStageConfigSchema = StageConfigSchema.extend({
  provider: z.enum(["codex", "antigravity"]).optional(),
});

// Persisted settings keys retain compatibility with existing data.
const pipelineStages = [
  { key: "antigravity", provider: "antigravity" },
  { key: "codex_plan", provider: "codex" },
  { key: "codex_implementation", provider: "codex" },
  { key: "antigravity_review", provider: "antigravity" },
] as const;

const defaultViberWorkspacePermission = "full-permission";

const ModelIdSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^\x00-\x1f]*$/);

/** Models the user turned off, keyed by provider. Unlisted models stay enabled. */
const DisabledModelsSchema = z.partialRecord(z.enum(providerIds), z.array(ModelIdSchema).max(1000));

export type DisabledModels = z.infer<typeof DisabledModelsSchema>;

/** Providers that can run isolated background turns, which the memory cycle requires. */
export const memoryProviderIds = ["codex", "antigravity", "claude"] as const;

export const memoryIntervals = ["manual", "12h", "1d", "2d", "3d", "4d", "5d", "6d", "7d"] as const;

export type MemoryInterval = (typeof memoryIntervals)[number];

const ViberMemorySettingsSchema = z.strictObject({
  enabled: z.boolean().default(true),
  /** `null` picks an economical model from the connected providers for each run. */
  model: z
    .strictObject({
      provider: z.enum(memoryProviderIds),
      model: StageConfigSchema.shape.model,
      effort: StageConfigSchema.shape.effort,
    })
    .nullable()
    .default(null),
  interval: z.enum(memoryIntervals).default("1d"),
});

const defaultViberMemorySettings: z.infer<typeof ViberMemorySettingsSchema> = {
  enabled: true,
  model: null,
  interval: "1d",
};

export const SettingsSchema = z
  .object({
    concurrency: z.number().int().min(1).max(4),
    antigravity: PipelineStageConfigSchema,
    antigravity_review: PipelineStageConfigSchema.optional(),
    codex_plan: PipelineStageConfigSchema,
    codex_implementation: PipelineStageConfigSchema,
    default_editor: z.enum(["", "code", "cursor", "windsurf", "codium"]).default(""),
    notification_preference: z.enum(["necessary", "all"]).default("necessary"),
    viber_workspace_permission: z
      .enum(["always-ask", "full-permission"])
      .default(defaultViberWorkspacePermission),
    default_permission_mode: PermissionModeSchema.default(defaultPermissionMode),
    allow_viber_communication: z.boolean().default(true),
    viber_memory: ViberMemorySettingsSchema.default(defaultViberMemorySettings),
    disabled_providers: z.array(z.enum(providerIds)).max(providerIds.length).default([]),
    disabled_models: DisabledModelsSchema.default({}),
    repository_discovery: z
      .object({
        roots: z.array(z.string().min(1).max(2000)).max(30),
        max_depth: z.number().int().min(1).max(8),
        scan_home: z.boolean(),
      })
      .default({
        roots: ["~/projects", "~/repos", "~/src", "~/code", "~/workspace"],
        max_depth: 4,
        scan_home: false,
      }),
  })
  .superRefine((settings, context) => {
    for (const { key, provider } of pipelineStages) {
      const config = settings[key];
      if (!config) {
        continue;
      }

      const error = modelEffortError(config.provider || provider, config.model, config.effort);
      if (error) {
        context.addIssue({
          code: "custom",
          path: [key, "effort"],
          message: error,
        });
      }
    }
  });

export type Settings = z.infer<typeof SettingsSchema>;
export type ProviderPreferences = Pick<Settings, "disabled_providers" | "disabled_models">;
export type StageConfig = z.infer<typeof StageConfigSchema>;

export const defaultSettings: Settings = {
  concurrency: 2,
  default_editor: "",
  notification_preference: "necessary",
  viber_workspace_permission: defaultViberWorkspacePermission,
  default_permission_mode: defaultPermissionMode,
  allow_viber_communication: true,
  viber_memory: defaultViberMemorySettings,
  disabled_providers: [],
  disabled_models: {},
  antigravity: { model: "", effort: "high", timeout_secs: 1800 },
  codex_plan: { model: "", effort: "high", timeout_secs: 1800 },
  codex_implementation: { model: "", effort: "high", timeout_secs: 3600 },
  repository_discovery: {
    roots: ["~/projects", "~/repos", "~/src", "~/code", "~/workspace"],
    max_depth: 4,
    scan_home: false,
  },
};

export interface Repository {
  id: string;
  owner: string;
  name: string;
  upstream_url: string;
  origin_url: string | null;
  base_branch: string;
  path: string;
  last_fetched: string | null;
  created_at: string;
  source?: "managed" | "imported";
  connected?: boolean;
  clone_status?: "cloning" | "ready";
  selection?: "explicit";
  environment?: "wsl" | "windows";
  distro?: string;
  windows_path?: string;
  upstream_remote?: string;
  remote_kind?: "https";
  local_project?: true;
  origin_remote?: string | null;
}

export interface WorkspaceAssignment {
  id: string;
  repo_id: string | null;
  branch_name: string;
  base_branch?: string;
  base_commit_sha: string;
  worktree_path: string;
  branch_owned?: boolean;
  workspace_mode?: "source" | "local";
  workspace_kind?: "managed";
  local_released?: true;
  managed_removal_identity?: string;
  kind?: string;
  goal?: string;
  issue_number?: number | null;
  claimed_scope?: string;
  scope_mode?: string;
  workspace_checkpoint?: {
    state: "fetching" | "creating" | "ready" | "removing" | "removed";
    git_common_dir: string;
    started_at?: string;
    cleanup_head?: string;
    operation?: {
      kind: string;
      pid: number;
      identity: string;
      started_at: string;
    } | null;
  };
}

export interface CoreEvent {
  event: string;
  session_id?: string;
  run_id?: string;
  kind?: string;
  data?: unknown;
  text?: string;
  stream?: string;
}

export interface NormalizedEvent {
  kind:
    | "run.started"
    | "message"
    | "analysis.status"
    | "file.read"
    | "file.changed"
    | "command.started"
    | "command.output"
    | "command.finished"
    | "test.result"
    | "run.completed"
    | "run.failed"
    | "run.cancelled";
  data: unknown;
}

const slug = (scope: string) =>
  scope
    .trim()
    .split(/[\\/]/)
    .pop()!
    .replace(/\.(spec|test)\.(tsx?|jsx?)$/, "")
    .slice(0, 100)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "scope";

export const branchName = (identifier: number | string, scope: string, suffix = 0) => {
  if (!/^[a-zA-Z0-9-]+$/.test(String(identifier))) {
    throw new AdeError("isolation", "Invalid task branch identifier.");
  }

  return `akkco/${identifier}-${slug(scope)}${suffix ? `-${suffix}` : ""}`;
};

export const remoteIdentity = (input: string) => {
  const u = new URL(
    input.startsWith("git@github.com:") ? `https://github.com/${input.slice(15)}` : input,
  );

  const m = u.pathname.match(/^\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
  if (
    !["https:", "ssh:"].includes(u.protocol) ||
    u.hostname !== "github.com" ||
    (u.username && !(u.protocol === "ssh:" && u.username === "git")) ||
    u.password ||
    u.port ||
    u.search ||
    u.hash ||
    !m ||
    m.slice(1).some((s) => s === "." || s === "..")
  ) {
    throw new AdeError(
      "invalid_input",
      "Use a GitHub HTTPS URL or git@github.com:owner/repository.git",
    );
  }

  return { owner: m[1] ?? "", name: m[2] ?? "" };
};

export const httpsGitRemote = (value: string) => {
  const url = URL.parse(value);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.hostname ||
    !url.pathname.split("/").filter(Boolean).length
  ) {
    throw new AdeError("invalid_input", "Use a Git HTTPS URL without embedded credentials.");
  }

  return url;
};

export const now = () => new Date().toISOString();
