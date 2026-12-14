import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { AdeError, type NormalizedEvent } from "../../../domain";
import { claudeProbeInvocation } from "../../runtime/sandbox";
import { checked, execute } from "../../runtime/process";
import type { PermissionMode } from "../../permissions/contracts";
import {
  contextReading,
  contextReset,
  object,
  withSystemInstructions,
  type AgentProvider,
  type AgentRunRequest,
  type ClaudeAuthMode,
  type ClaudeNativeAuthStatus,
  type ProviderDetection,
} from "../contracts";

const minimumClaudeVersion = "2.1.334";

const supportedClaudeVersion = (version: string) => {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:\s|$)/.exec(version);
  if (!match) {
    return false;
  }

  const [major = 0, minor = 0, patch = 0] = match.slice(1).map(Number);

  const [minimumMajor = 0, minimumMinor = 0, minimumPatch = 0] = minimumClaudeVersion
    .split(".")
    .map(Number);

  return (
    major > minimumMajor ||
    (major === minimumMajor &&
      (minor > minimumMinor || (minor === minimumMinor && patch >= minimumPatch)))
  );
};

const claudeConfigRoot = (home: string) => join(home, ".config", "akkco-vibestar");

export const claudeNativePath = (home: string) => join(home, ".claude");

export const claudeKeyPath = (home: string) => join(claudeConfigRoot(home), "claude-api-key");

export const claudeAuthPath = (home: string) => join(claudeConfigRoot(home), "claude-auth.json");

export const claudeLoginInstructions =
  "Sign in to Claude Code with `claude auth login` or in Settings → AI Providers.";

export const claudeApiKeyInstructions =
  "Configure a Claude Console API key in Settings → AI Providers.";

export const isValidClaudeApiKey = (key: string) =>
  /^sk-ant-api[\w-]+$/.test(key) && key.length <= 512;

const unsafeConfigurationError = (detail: string) => new AdeError("authentication", detail);

const ensurePrivateDirectory = async (
  directory: string,
  create = false,
  missingMessage?: string,
) => {
  const home = await realpath(homedir());
  const configParent = join(home, ".config");
  const configRoot = claudeConfigRoot(home);

  const unsafeDirectory = () =>
    unsafeConfigurationError("Claude Code sign-in needs a private local configuration directory.");

  const hierarchy =
    directory === configRoot ? [configParent, configRoot] : [configParent, configRoot, directory];

  if (create) {
    for (const path of hierarchy) {
      await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") {
          throw error;
        }
      });

      if (!(await lstat(path)).isDirectory() || (await realpath(path)) !== path) {
        throw unsafeDirectory();
      }
    }
  } else {
    for (const path of hierarchy.slice(0, -1)) {
      const parent = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") {
          return null;
        }

        throw error;
      });

      if (parent && (!parent.isDirectory() || (await realpath(path)) !== path)) {
        throw unsafeDirectory();
      }
    }
  }

  const entry = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" && missingMessage) {
      throw new AdeError("authentication", missingMessage);
    }

    if (error.code === "ENOENT") {
      return null;
    }

    throw error;
  });

  if (!entry) {
    return null;
  }

  if (
    !entry.isDirectory() ||
    entry.uid !== process.getuid?.() ||
    entry.mode & 0o077 ||
    (await realpath(directory)) !== directory
  ) {
    throw unsafeDirectory();
  }

  return directory;
};

/** The native CLI configuration, shared with `claude` the same way Codex shares `~/.codex`. */
export const claudeNativeDirectory = async () => {
  const directory = await realpath(claudeNativePath(await realpath(homedir()))).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        throw new AdeError("authentication", claudeLoginInstructions);
      }

      throw error;
    },
  );

  if (!(await lstat(directory)).isDirectory()) {
    throw unsafeConfigurationError("Claude Code configuration must be a directory.");
  }

  return directory;
};

const readPrivateFile = async (path: string, missingMessage: string, unsafeMessage: string) => {
  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      return null;
    }

    throw error;
  });

  if (!entry) {
    throw new AdeError("authentication", missingMessage);
  }

  if (
    !entry.isFile() ||
    entry.nlink !== 1 ||
    entry.uid !== process.getuid?.() ||
    entry.mode & 0o077 ||
    entry.size > 4096
  ) {
    throw unsafeConfigurationError(unsafeMessage);
  }

  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const identity = await file.stat();
    if (identity.dev !== entry.dev || identity.ino !== entry.ino) {
      throw unsafeConfigurationError(unsafeMessage);
    }

    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
};

const writePrivateFile = async (path: string, contents: string) => {
  await ensurePrivateDirectory(dirname(path), true);

  const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      return null;
    }

    throw error;
  });

  if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1)) {
    throw unsafeConfigurationError("Claude configuration path must be a regular private file.");
  }

  const staged = `${path}.${randomUUID()}.tmp`;

  const handle = await open(
    staged,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );

  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await rm(staged, { force: true }).catch(() => {});
    throw error;
  }

  await handle.close();
  try {
    await rename(staged, path);
  } catch (error) {
    await rm(staged, { force: true }).catch(() => {});
    throw error;
  }
};

export const readClaudeAuthMode = async (): Promise<ClaudeAuthMode> => {
  const home = await realpath(homedir());
  const path = claudeAuthPath(home);
  const configDir = await ensurePrivateDirectory(dirname(path), false);
  if (!configDir) {
    return "api_key";
  }

  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      return null;
    }

    throw error;
  });

  if (!entry) {
    return "api_key";
  }

  const raw = await readPrivateFile(
    path,
    "Claude authentication mode is not configured.",
    "Claude authentication configuration must be a private regular file.",
  );

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw unsafeConfigurationError("Claude authentication configuration is invalid.");
  }

  const mode = object(parsed).mode;
  if (mode !== "api_key" && mode !== "subscription") {
    throw unsafeConfigurationError("Claude authentication configuration is invalid.");
  }

  return mode;
};

export const saveClaudeAuthMode = async (mode: ClaudeAuthMode) => {
  if (mode !== "api_key" && mode !== "subscription") {
    throw new AdeError(
      "invalid_input",
      "Choose either Claude API key or Claude Code subscription.",
    );
  }

  const home = await realpath(homedir());
  await writePrivateFile(claudeAuthPath(home), JSON.stringify({ mode }));
};

export const readClaudeApiKey = async () => {
  const home = await realpath(homedir());
  const path = claudeKeyPath(home);
  await ensurePrivateDirectory(dirname(path), false, claudeApiKeyInstructions);

  const key = (
    await readPrivateFile(
      path,
      claudeApiKeyInstructions,
      "Claude API key file must be a private 0600 regular file.",
    )
  ).trim();

  if (!isValidClaudeApiKey(key)) {
    throw unsafeConfigurationError(
      "Configured Claude API key is invalid. Save a Claude Console key starting with sk-ant-api.",
    );
  }

  return key;
};

const hasClaudeApiKey = async () => {
  try {
    await readClaudeApiKey();
    return true;
  } catch {
    return false;
  }
};

export const saveClaudeApiKey = async (rawKey: string) => {
  const key = rawKey.trim();
  if (!isValidClaudeApiKey(key)) {
    throw new AdeError(
      "invalid_input",
      "Enter a valid Claude Console API key starting with sk-ant-api.",
    );
  }

  const home = await realpath(homedir());
  await writePrivateFile(claudeKeyPath(home), key);
};

export const clearClaudeApiKey = async () => {
  const home = await realpath(homedir());
  const path = claudeKeyPath(home);
  const configDir = await ensurePrivateDirectory(dirname(path), false);
  if (!configDir) {
    return;
  }

  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      return null;
    }

    throw error;
  });

  if (entry && (!entry.isFile() || entry.isSymbolicLink() || entry.uid !== process.getuid?.())) {
    throw unsafeConfigurationError("Claude API key path must be a regular private file.");
  }

  await rm(path, { force: true });
};

export const claudeSubscriptionLogout = async (cwd: string) => {
  const cli = await checked("which", ["claude"], cwd).catch(() => "");
  if (!cli) {
    throw new AdeError(
      "provider_unavailable",
      "Install Claude Code in the Vibestar Core environment.",
    );
  }

  const result = await execute({
    program: cli,
    args: ["auth", "logout"],
    cwd,
    timeoutMs: 10000,
  });

  if (result.code !== 0) {
    throw new AdeError(
      "authentication",
      result.stderr.trim() || "Claude Code could not sign out of the native CLI session.",
    );
  }
};

const automaticEffort = ["default"];
const standardEfforts = ["low", "medium", "high", "max", "default"];
const allEfforts = ["low", "medium", "high", "xhigh", "max", "default"];

const curatedClaudeModels: {
  id: string;
  label: string;
  supportedEfforts?: string[];
}[] = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  { id: "claude-fable-5-2", label: "Claude Fable 5.2" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
  { id: "claude-fable-5-1", label: "Claude Fable 5.1" },
  { id: "claude-fable-5", label: "Claude Fable 5" },
  { id: "claude-opus-5", label: "Claude Opus 5" },
  { id: "claude-opus-4-8", label: "Claude Opus 4.8" },
  { id: "claude-opus-4-7", label: "Claude Opus 4.7" },
  { id: "claude-opus-4-6", label: "Claude Opus 4.6", supportedEfforts: standardEfforts },
  { id: "claude-opus-4-5", label: "Claude Opus 4.5", supportedEfforts: automaticEffort },
  { id: "claude-sonnet-5", label: "Claude Sonnet 5" },
  { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", supportedEfforts: standardEfforts },
  { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", supportedEfforts: automaticEffort },
];

const hiddenClaudeAliases: {
  id: string;
  label: string;
  isDefault?: boolean;
  hidden: true;
  supportedEfforts?: string[];
}[] = [
  { id: "default", label: "Claude Code default", isDefault: true, hidden: true },
  { id: "opus", label: "Opus", hidden: true },
  { id: "sonnet", label: "Sonnet", hidden: true },
  { id: "haiku", label: "Haiku", hidden: true },
  { id: "sonnet[1m]", label: "Sonnet (1M context)", hidden: true },
  { id: "opus[1m]", label: "Opus (1M context)", hidden: true },
];

const buildClaudeApiModels = (
  available: { id: string; label?: string }[],
): ProviderDetection["models"] => {
  const byId = new Map(available.map((item) => [item.id, item]));
  const matchedIds = new Set<string>();
  const models: ProviderDetection["models"] = [];

  for (const entry of curatedClaudeModels) {
    const exact = byId.get(entry.id);

    const dated = exact
      ? undefined
      : available.find(
          (item) =>
            item.id.startsWith(`${entry.id}-`) &&
            /^\d{8}$/.test(item.id.slice(entry.id.length + 1)) &&
            !matchedIds.has(item.id),
        );

    const match = exact ?? dated;
    if (!match) {
      continue;
    }

    matchedIds.add(match.id);

    models.push({
      id: match.id,
      label: entry.label,
      supportedEfforts: entry.supportedEfforts ?? allEfforts,
    });
  }

  for (const item of available) {
    if (matchedIds.has(item.id)) {
      continue;
    }

    models.push({
      id: item.id,
      label: item.label || item.id,
      supportedEfforts: automaticEffort,
    });
  }

  if (!models.length) {
    return [];
  }

  return [
    ...models,
    ...hiddenClaudeAliases.map((alias) => ({
      ...alias,
      supportedEfforts: alias.supportedEfforts ?? allEfforts,
    })),
  ];
};

const fetchClaudeApiModels = async (apiKey: string, signal?: AbortSignal) => {
  const discovered: { id: string; label?: string }[] = [];
  const seen = new Set<string>();
  let afterId: string | undefined;

  for (let page = 0; page < 10; page++) {
    const url = new URL("https://api.anthropic.com/v1/models");
    url.searchParams.set("limit", "100");
    if (afterId) {
      url.searchParams.set("after_id", afterId);
    }

    const response = await fetch(url, {
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      redirect: "error",
      signal: AbortSignal.any([AbortSignal.timeout(8000), ...(signal ? [signal] : [])]),
    }).catch(() => {
      signal?.throwIfAborted();
      throw new AdeError("network", "Vibestar Core could not reach the Claude API.");
    });

    if (!response.ok) {
      await response.body?.cancel();
      throw new AdeError(
        response.status === 401 || response.status === 403
          ? "authentication"
          : "provider_unavailable",
        response.status === 401 || response.status === 403
          ? "Claude Console rejected the configured API key."
          : `Claude Console could not verify the API key (HTTP ${response.status}).`,
      );
    }

    const body = object(await response.json());
    const items = Array.isArray(body.data) ? body.data : [];
    for (const raw of items) {
      const item = object(raw);
      if (typeof item.id !== "string" || !item.id || seen.has(item.id)) {
        continue;
      }

      seen.add(item.id);

      discovered.push({
        id: item.id,
        label: typeof item.display_name === "string" ? item.display_name : undefined,
      });
    }

    if (body.has_more !== true || typeof body.last_id !== "string" || !body.last_id) {
      break;
    }

    afterId = body.last_id;
  }

  return buildClaudeApiModels(discovered);
};

const probeNativeSubscriptionStatus = async (
  cwd: string,
  signal?: AbortSignal,
): Promise<ClaudeNativeAuthStatus> => {
  const authDeadline = Date.now() + 5000;
  let probe;

  try {
    probe = await claudeProbeInvocation(cwd, authDeadline, signal, "auth-status");
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof AdeError && error.message === claudeLoginInstructions) {
      return { loggedIn: false };
    }

    return {
      loggedIn: false,
      error:
        error instanceof AdeError
          ? error.message
          : "Claude Code could not check native CLI sign-in status.",
    };
  }

  const auth = await execute({
    ...probe,
    cwd,
    signal,
    deadline: authDeadline,
  });

  let status: Record<string, unknown>;
  try {
    status = object(JSON.parse(auth.stdout));
  } catch {
    return {
      loggedIn: false,
      error: "Claude Code could not report its sign-in status.",
    };
  }

  if (typeof status.loggedIn !== "boolean") {
    return {
      loggedIn: false,
      error: "Claude Code could not report its sign-in status.",
    };
  }

  if (!status.loggedIn) {
    return {
      loggedIn: false,
      authMethod: typeof status.authMethod === "string" ? status.authMethod : undefined,
    };
  }

  return {
    loggedIn: true,
    authMethod: typeof status.authMethod === "string" ? status.authMethod : undefined,
    apiProvider: typeof status.apiProvider === "string" ? status.apiProvider : undefined,
    planTier: typeof status.planTier === "string" ? status.planTier : undefined,
    subscriptionType:
      typeof status.subscriptionType === "string" ? status.subscriptionType : undefined,
    email: typeof status.email === "string" ? status.email : undefined,
    orgName: typeof status.orgName === "string" ? status.orgName : undefined,
    loginExpiresAt:
      typeof status.loginExpiresAt === "string" || status.loginExpiresAt === null
        ? status.loginExpiresAt
        : undefined,
  };
};

const worker = {
  program: process.execPath,
  args: [__filename, "--claude-agent"],
};

type ClaudeTurnAuth =
  { authMode: "api_key"; apiKey: string } | { authMode: "subscription"; apiKey?: undefined };

export type ClaudeTurn = ClaudeTurnAuth & {
  prompt: string;
  model: string;
  effort: string;
  resume?: string;
  access: AgentRunRequest["access"];
  permissionMode?: PermissionMode;
  background?: boolean;
  sharedComputer?: boolean;
  sharedComputerFiles?: string;
  vibestarRoot?: string;
  nativeToolSocket?: string;
  nativeToolTokenFile?: string;
  nativeTools?: AgentRunRequest["nativeTools"];
  nativeToolNames?: AgentRunRequest["nativeToolNames"];
  schema?: AgentRunRequest["schema"];
  systemInstructions?: string;
};

export class ClaudeProvider implements AgentProvider {
  readonly name = "claude";

  readonly label = "Claude Code";

  readonly traits = {
    acp: false,
    printConversations: false,
    nativeConversations: true,
    systemInstructionsOnce: false,
    schedules: true,
    fixedSessionDirectory: true,
  } as const;

  detect = async (cwd: string, signal?: AbortSignal): Promise<ProviderDetection> => {
    const detection: ProviderDetection = {
      provider: this.name,
      installed: false,
      connected: false,
      version: "",
      efforts: [],
      models: [],
      capabilities: [],
      error: null,
    };

    try {
      const mode = await readClaudeAuthMode();
      const apiKeyConfigured = await hasClaudeApiKey();
      detection.claudeAuth = { mode, apiKeyConfigured };

      const deadline = Date.now() + 5000;

      const cli = await execute({
        ...(await claudeProbeInvocation(cwd, deadline, signal)),
        cwd,
        signal,
        deadline,
      });

      if (cli.code !== 0 || !cli.stdout.trim()) {
        throw new AdeError("provider_unavailable", "Claude Code could not report its version.");
      }

      detection.version = cli.stdout.trim();
      detection.installed = true;
      if (!supportedClaudeVersion(detection.version)) {
        throw new AdeError(
          "provider_unavailable",
          `Update Claude Code to ${minimumClaudeVersion} or newer in the Vibestar Core environment.`,
        );
      }

      if (mode === "subscription") {
        const subscription = await probeNativeSubscriptionStatus(cwd, signal);

        detection.claudeAuth = {
          mode,
          apiKeyConfigured,
          subscription,
        };

        if (!subscription.loggedIn) {
          detection.error = subscription.error ?? claudeLoginInstructions;
          return detection;
        }

        detection.models = buildClaudeApiModels(curatedClaudeModels);
        detection.connected = true;

        detection.accountLabel =
          [subscription.planTier || subscription.subscriptionType, subscription.email]
            .filter(Boolean)
            .join(" · ") || "Claude Code subscription";

        detection.efforts = detection.models[0]?.supportedEfforts ?? [];
        detection.capabilities = ["official-cli", "native-conversations"];
        return detection;
      }

      const apiKey = await readClaudeApiKey();
      detection.claudeAuth = { mode: "api_key", apiKeyConfigured: true };
      const models = await fetchClaudeApiModels(apiKey, signal);
      if (!models.length) {
        throw new AdeError(
          "provider_unavailable",
          "Claude Console returned no available models for this API key.",
        );
      }

      detection.models = models;
      detection.connected = true;
      detection.accountLabel = "Claude Console API key";
      detection.efforts = detection.models[0]?.supportedEfforts ?? [];
      detection.capabilities = ["official-cli", "native-conversations"];
    } catch (error) {
      signal?.throwIfAborted();

      detection.error =
        error instanceof AdeError
          ? error.message
          : detection.installed
            ? "Claude Code authentication failed."
            : "Claude Code could not be started in the Vibestar Core environment.";
    }

    return detection;
  };

  invocation = async (request: AgentRunRequest) => {
    const auth: ClaudeTurnAuth =
      (await readClaudeAuthMode()) === "subscription"
        ? { authMode: "subscription" }
        : { authMode: "api_key", apiKey: await readClaudeApiKey() };

    if (auth.authMode === "subscription") {
      await claudeNativeDirectory();
    }

    const threadId = request.conversation?.threadId;
    let accepted = false;

    const receive = (line: string) => {
      const raw = object(JSON.parse(line));
      if (raw.type === "prompt_dispatched") {
        request.onPromptDispatch?.(true);
      }

      if (raw.type === "accepted" && typeof raw.session_id === "string" && !accepted) {
        accepted = true;
        request.preload?.onInjected?.(raw.session_id);
      }

      if (raw.type === "transcript_lost" && typeof raw.session_id === "string") {
        request.onTranscriptLost?.(raw.session_id);
      }
    };

    return {
      ...worker,
      claudeCli: true as const,
      ...(auth.authMode === "subscription" ? { claudeSubscription: true as const } : {}),
      inputProtocol: {
        stdoutFormat: "jsonl" as const,
        start: (send: (message: ClaudeTurn) => void) => {
          const prompt = withSystemInstructions(
            request.prompt,
            request.preload?.context
              ? [request.preload.instructions, request.preload.context].filter(Boolean).join("\n\n")
              : request.preload?.instructions,
          );

          send({
            ...auth,
            prompt,
            model: request.config.model,
            effort: request.config.effort,
            resume: threadId,
            access: request.access,
            permissionMode: request.permissionMode,
            background: request.background,
            sharedComputer: request.sharedComputer,
            sharedComputerFiles: request.sharedComputerPaths?.files,
            vibestarRoot: request.vibestarRoot,
            nativeToolSocket: request.nativeToolSocket,
            nativeToolTokenFile: request.nativeToolTokenFile,
            nativeTools: request.nativeTools,
            nativeToolNames: request.nativeToolNames,
            schema: request.conversation ? undefined : request.schema,
            systemInstructions: request.systemInstructions,
          });
        },
        validate: (line: string) => {
          const raw = object(JSON.parse(line));
          if (raw.type === "resume_missing") {
            if (accepted || !threadId) {
              throw new AdeError(
                "provider_failed",
                "Claude reported an unexpected missing session.",
              );
            }

            throw new AdeError(
              "thread_resume_rejected",
              "Claude could not find the saved session.",
            );
          }
        },
        receive,
        receiveCancellation: (line: string) => {
          const raw = object(JSON.parse(line));
          if (raw.type === "prompt_dispatched") {
            request.onPromptDispatch?.(true);
          } else if (raw.type === "stopped_session" && typeof raw.session_id === "string") {
            request.onStoppedSession?.(raw.session_id, raw.usable === true);
          }
        },
        cancelGraceMs: 3000,
        cancel: (send: (message: { kind: "cancel" }) => void) => send({ kind: "cancel" }),
      },
    };
  };

  normalize = (raw: Record<string, unknown>): NormalizedEvent[] => {
    switch (raw.type) {
      case "session":
        return [{ kind: "run.started", data: raw }];
      case "text":
        return [{ kind: "message", data: raw }];
      case "tool":
        return [{ kind: raw.finished ? "command.finished" : "command.started", data: raw }];
      case "complete":
        return [{ kind: "run.completed", data: null }];
      case "failure":
        return [{ kind: "run.failed", data: { message: raw.message } }];
      default:
        return [];
    }
  };

  result = (raw: Record<string, unknown>, conversation?: boolean) =>
    raw.type === "complete"
      ? conversation
        ? {
            summary: raw.summary,
            ...(raw.transcriptLost === true ? { transcriptLost: true } : {}),
          }
        : raw.structured_output
      : undefined;

  contextTelemetry = (raw: Record<string, unknown>) =>
    raw.type === "context"
      ? contextReading(raw.session_id, raw.used_tokens, raw.context_window)
      : raw.type === "context_reset"
        ? contextReset(raw.session_id)
        : null;

  conversationId = (raw: Record<string, unknown>) =>
    raw.type === "accepted" && typeof raw.session_id === "string" ? raw.session_id : null;
}
