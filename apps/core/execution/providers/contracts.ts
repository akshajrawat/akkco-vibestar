import { z } from "zod";

import type { DisabledModels, NormalizedEvent, ProviderId, StageConfig } from "../../domain";
import type { ProcessInputProtocol } from "../runtime/process";
import type { WorkspaceAccess } from "../contracts";
import type {
  PermissionDecision,
  PermissionMode,
  PermissionToolKind,
} from "../permissions/contracts";

export const claudeConsoleBillingUrl = "https://platform.claude.com/settings/billing";

export const claudeConsoleCreditsMessage =
  "Claude Console reported insufficient API credits for Fable.";

export const claudeUsageSettingsUrl = "https://claude.ai/settings/usage";

export const claudeFableCreditsMessage =
  "Claude reported that Fable requires usage credits or that your available usage credits are insufficient.";

export const isClaudeCreditsMessage = (value: unknown): value is string =>
  value === claudeFableCreditsMessage || value === claudeConsoleCreditsMessage;

export const usageLimitHeadline = " usage limit reached";

/** Names the provider and model that ran out so the user knows which one to switch away from. */
export const usageLimitMessage = (provider: string, model: string) =>
  `${provider}${usageLimitHeadline}${model ? ` for ${model}` : ""}. Choose another provider or model, or wait until ${provider} usage resets.`;

export const providerCapability = {
  officialCli: "official-cli",
  nativeConversations: "native-conversations",
  acp: "acp",
} as const;

/** Explicit provider behavior instead of name checks in the execution engine. */
export interface ProviderTraits {
  /** Conversations can run over the Agent Client Protocol. */
  acp: boolean;
  /** A non-ACP conversation mode exists when ACP is unavailable. */
  printConversations: boolean;
  /** Native sessions can be persisted and resumed. */
  nativeConversations: boolean;
  /** System instructions need only be sent on the first native turn. */
  systemInstructionsOnce: boolean;
  /** Detached scheduled instructions can run without exposing foreground state. */
  schedules: boolean;
  /** Native sessions are bound to their directory, so shared files are only attached. */
  fixedSessionDirectory: boolean;
}

export interface NativeToolAttachment {
  directory: string;
  names: string[];
  socket: string;
  server: { command: string; args: string[] };
}

export const VerificationCheckSchema = z
  .object({
    name: z.string().min(1).max(1000),
    command: z.string().max(16000).nullable(),
    kind: z.enum(["check", "setup"]),
    outcome: z.enum(["passed", "failed", "blocked", "interrupted", "not_run", "unknown"]),
    required: z.boolean(),
    detail: z.string().max(16000),
    prerequisite: z.string().max(1000).nullable(),
    scope: z.enum(["repository", "issue", "manual", "discovery"]).optional(),
  })
  .strict();

export type ClaudeAuthMode = "api_key" | "subscription";

export interface ClaudeNativeAuthStatus {
  loggedIn: boolean;
  authMethod?: string;
  apiProvider?: string;
  planTier?: string;
  subscriptionType?: string;
  email?: string;
  orgName?: string;
  loginExpiresAt?: string | null;
  error?: string | null;
}

interface ClaudeAuthState {
  mode: ClaudeAuthMode;
  apiKeyConfigured: boolean;
  subscription?: ClaudeNativeAuthStatus;
}

export interface ProviderDetection {
  provider: string;
  installed: boolean;
  version: string;
  connected: boolean;
  accountLabel?: string;
  claudeAuth?: ClaudeAuthState;
  subscriptionLimits?: {
    reportedAt: string;
    planType?: string;
    windows: {
      usedPercent: number;
      windowDurationMins: number;
      resetsAt: number;
    }[];
  };
  models: {
    id: string;
    label?: string;
    supportedEfforts: string[];
    isDefault?: boolean;
    hidden?: boolean;
  }[];
  efforts: string[];
  capabilities: string[];
  error: string | null;
}

export const supportedEfforts = (d: ProviderDetection | undefined, model: string) =>
  (model ? d?.models.find((m) => m.id === model) : d?.models.find((m) => m.isDefault))
    ?.supportedEfforts ||
  (!model ? d?.efforts : []) ||
  [];

export const providerNames: Record<ProviderId, string> = {
  codex: "Codex",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  claude: "Claude Code",
};

export const providerDisabledError = (
  provider: ProviderId,
  disabled: readonly ProviderId[] = [],
) =>
  disabled.includes(provider)
    ? `${providerNames[provider]} is disabled. Enable it in Settings → AI Providers, or choose another provider.`
    : null;

const disabledFor = (d: ProviderDetection, disabled: DisabledModels) =>
  disabled[d.provider as ProviderId] ?? [];

/** The reported catalog without the models the user disabled in Settings. */
export const enabledCatalog = (
  d: ProviderDetection,
  disabled: DisabledModels = {},
): ProviderDetection => {
  const off = disabledFor(d, disabled);
  return off.length ? { ...d, models: d.models.filter((m) => !off.includes(m.id)) } : d;
};

/** Refuses a selection that resolves to a disabled model instead of substituting another one. */
export const modelAvailabilityError = (
  d: ProviderDetection,
  model: string,
  disabled: DisabledModels = {},
) => {
  const off = disabledFor(d, disabled);
  if (!off.length) {
    return null;
  }

  const name = providerNames[d.provider as ProviderId] ?? d.provider;
  const visible = d.models.filter((m) => !m.hidden);
  if (visible.length && visible.every((m) => off.includes(m.id))) {
    return `All ${name} models are disabled. Enable one in Settings → AI Providers, or choose another provider.`;
  }

  const resolved = model || d.models.find((m) => m.isDefault)?.id;
  if (resolved && off.includes(resolved)) {
    return `${name} model '${resolved}' is disabled. Choose another model, or enable it in Settings → AI Providers.`;
  }

  return null;
};

/** Why a chat cannot send with this selection, checked in the order the user can fix it. */
export const selectionError = (
  d: ProviderDetection,
  config: StageConfig,
  disabled: DisabledModels = {},
) => {
  if (!d.connected) {
    const name = providerNames[d.provider as ProviderId] ?? d.provider;
    return d.error || `Connect ${name} in Settings → AI Providers to send messages.`;
  }

  return (
    modelAvailabilityError(d, config.model, disabled) ||
    (!config.model && !d.models.some((m) => m.isDefault)
      ? "Choose a model before sending a message."
      : configurationError(d, config))
  );
};

export const configurationError = (d: ProviderDetection, config: StageConfig) => {
  if (config.model && !d.models.some((m) => m.id === config.model)) {
    return `${d.provider} model '${config.model}' is not available from the official CLI. Refresh model discovery.`;
  }

  if (!config.model && d.models.length && !d.models.some((m) => m.isDefault) && !d.efforts.length) {
    return `Choose a model. The ${d.provider} CLI did not report its default model.`;
  }

  const efforts = supportedEfforts(d, config.model);
  if (!efforts.includes(config.effort)) {
    return `${d.provider} model '${config.model || "CLI default"}' does not support '${config.effort}' effort. Supported: ${efforts.join(", ") || "capabilities unavailable"}.`;
  }

  return null;
};

export interface PermissionPromptInput {
  tool: string;
  kind: PermissionToolKind;
  command?: string;
  paths?: string[];
  summary?: string;
  /** The directory the provider will run the action in, when it differs from the run's cwd. */
  cwd?: string;
  /** Aborted when the provider withdraws the request before Vibestar answers it. */
  signal?: AbortSignal;
}

export interface AgentRunRequest {
  sharedComputer?: boolean;
  sharedComputerPaths?: { files: string; socket?: string };
  runId: string;
  cwd: string;
  stage: number;
  access: WorkspaceAccess;
  permissionMode?: PermissionMode;
  vibestarRoot?: string;
  config: StageConfig;
  prompt: string;
  schemaPath: string;
  nativeTools?: NativeToolAttachment["server"];
  nativeToolNames?: readonly string[];
  nativeToolSocket?: string;
  /** File holding the turn's tool socket token, for callers outside the MCP server. */
  nativeToolTokenFile?: string;
  systemInstructions?: string;
  background?: boolean;
  schema: Record<string, unknown>;
  workspaceType?: "task" | "utility";
  conversation?: { threadId?: string; confirmResume?: true; protocol?: "acp" };
  signal?: AbortSignal;
  onPermissionRequest?: (request: PermissionPromptInput) => Promise<PermissionDecision>;
  onPromptDispatch?: (supportsSessionResume: boolean) => void;
  onStoppedSession?: (threadId: string, usable: boolean) => void;
  onTranscriptLost?: (threadId: string) => void;
  preload?: {
    instructions: string;
    context?: string;
    onInjected?: (threadId: string) => void;
  };
}

/**
 * Provider-reported occupancy of a native session's context window. A reset means the provider
 * compacted the session or reported telemetry without a usable occupancy and effective window.
 */
export type ContextTelemetry =
  | { kind: "reading"; threadId?: string; usedTokens: number; contextWindow: number }
  | { kind: "reset"; threadId?: string };

const telemetryThread = (threadId: unknown) =>
  typeof threadId === "string" && threadId ? { threadId } : {};

export const contextReset = (threadId: unknown): ContextTelemetry => ({
  kind: "reset",
  ...telemetryThread(threadId),
});

export const contextReading = (
  threadId: unknown,
  usedTokens: unknown,
  contextWindow: unknown,
): ContextTelemetry =>
  Number.isSafeInteger(usedTokens) &&
  Number.isSafeInteger(contextWindow) &&
  (usedTokens as number) >= 0 &&
  (contextWindow as number) > 0
    ? {
        kind: "reading",
        ...telemetryThread(threadId),
        usedTokens: usedTokens as number,
        contextWindow: contextWindow as number,
      }
    : contextReset(threadId);

export const withSystemInstructions = (prompt: string, instructions?: string) =>
  instructions ? `${instructions}\n\n${prompt}` : prompt;

export const corruptSessionData = (message: string) =>
  /^(?:(?:failed to|could not) (?:read|load|parse) (?:the )?(?:saved )?(?:session|conversation|rollout)\b.*\b(?:corrupt(?:ed)?|invalid json|unexpected eof)\b|(?:session|conversation|rollout)(?: \S+)? (?:is )?corrupt(?:ed)?\b)/i.test(
    message,
  );

export const isUsageLimit = (message: string) =>
  /usage[ _-]*limit|insufficient[ _-]*quota|quota[ _-]*exceeded|rate[ _-]*limit|resource[ _-]*exhausted|too many requests|\b429\b/i.test(
    message,
  );

interface ProviderInvocation {
  program: string;
  args: string[];
  input?: string;
  inputProtocol?: ProcessInputProtocol;
  env?: Record<string, string>;
  isolateProviderConfig?: boolean;
  claudeCli?: true;
  claudeSubscription?: true;
}

export interface AgentProvider {
  readonly name: ProviderId;
  readonly label: string;
  readonly traits: ProviderTraits;
  detect: (cwd: string, signal?: AbortSignal) => Promise<ProviderDetection>;
  invocation: (r: AgentRunRequest) => ProviderInvocation | Promise<ProviderInvocation>;
  normalize: (raw: Record<string, unknown>) => NormalizedEvent[];
  /** Routine startup or resume stderr that belongs in logs, not in the user's activity. */
  routineDiagnostic?: (stderrLine: string) => boolean;
  shouldObserveStdout?: (raw: Record<string, unknown>) => boolean;
  result: (raw: Record<string, unknown>, conversation?: boolean) => unknown;
  conversationId: (raw: Record<string, unknown>) => string | null;
  /** Context-window telemetry for native conversations; absent when the provider reports none. */
  contextTelemetry?: (raw: Record<string, unknown>) => ContextTelemetry | null;
  outputSchema?: (schema: Record<string, unknown>) => Record<string, unknown>;
  parseStructuredOutput?: (schema: Record<string, unknown>, value: unknown) => unknown;
}

const list = z.array(z.string());

export const planSchemas = {
  1: z
    .object({
      summary: z.string(),
      understanding: z.string(),
      relevantFiles: list,
      existingPatterns: list,
      implementationSteps: list,
      tests: list,
      risks: list,
      openQuestions: list,
    })
    .strict(),
  2: z
    .object({
      goal: z.string(),
      scope: z.string(),
      filesToModify: list,
      filesToAdd: list,
      filesToDelete: list,
      implementationSteps: list,
      validationSteps: list,
      riskAnalysis: list,
      explicitNonGoals: list,
    })
    .strict(),
  3: z
    .object({
      summary: z.string(),
      filesChanged: list,
      testsPassed: list,
      testsFailed: list,
      testsSkipped: list,
      remainingRisks: list,
      verification: z.array(VerificationCheckSchema).max(200).optional(),
    })
    .strict(),
  5: z
    .object({
      approval: z.enum(["approved", "changes_requested", "blocked"]),
      summary: z.string(),
      findings: list,
      testsRun: list,
      testsNotRun: list,
      verification: z.array(VerificationCheckSchema).max(200).optional(),
      environmentLimitations: list.optional(),
      implementationConcerns: list.optional(),
      recommendedNextActions: list.optional(),
      issues: z
        .array(
          z
            .object({
              severity: z.enum(["critical", "high", "medium", "low"]),
              file: z.string().nullable(),
              summary: z.string(),
              evidence: z.string(),
            })
            .strict(),
        )
        .max(100)
        .optional(),
    })
    .strict(),
};

export const verifyFlags = (help: string, flags: string[]) => {
  for (const flag of flags) {
    if (!help.includes(flag)) {
      throw new Error(`Installed CLI lacks ${flag}. Update the official CLI before running.`);
    }
  }
};

export const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export const parseLine = (line: string) => {
  try {
    return object(JSON.parse(line));
  } catch {
    return {};
  }
};
