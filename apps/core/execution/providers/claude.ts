import { lstat, mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { AdeError, type NormalizedEvent } from "../../domain";
import { claudeProbeInvocation } from "../runtime/sandbox";
import { execute } from "../runtime/process";
import {
  object,
  withSystemInstructions,
  type AgentProvider,
  type AgentRunRequest,
  type ProviderDetection,
} from "./contracts";

const minimumClaudeVersion = "2.1.334";

const supportedClaudeVersion = (version: string) => {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:\s|$)/.exec(version);
  if (!match) {
    return false;
  }

  const [major, minor, patch] = match.slice(1).map(Number);
  const [minimumMajor, minimumMinor, minimumPatch] = minimumClaudeVersion.split(".").map(Number);
  return (
    major > minimumMajor ||
    (major === minimumMajor &&
      (minor > minimumMinor || (minor === minimumMinor && patch >= minimumPatch)))
  );
};

export const claudeConfig = "/tmp/vibestar-claude";

export const claudeLoginPath = (home: string) =>
  join(home, ".config", "akkco-vibestar", "claude-code");

export const claudeLoginInstructions = "Connect Claude Code in Settings → Providers.";

export const claudeLoginDirectory = async (create = false) => {
  const home = await realpath(homedir());
  const directory = claudeLoginPath(home);

  const unsafeDirectory = () =>
    new AdeError(
      "authentication",
      "Claude Code sign-in needs a private local configuration directory.",
    );

  if (create) {
    for (const path of [join(home, ".config"), dirname(directory), directory]) {
      await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") {
          throw error;
        }
      });

      if (!(await lstat(path)).isDirectory() || (await realpath(path)) !== path) {
        throw unsafeDirectory();
      }
    }
  }

  const entry = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      throw new AdeError("authentication", claudeLoginInstructions);
    }

    throw error;
  });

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

const worker = {
  program: process.execPath,
  args: [__filename, "--claude-agent"],
};

export interface ClaudeTurn {
  prompt: string;
  model: string;
  effort: string;
  resume?: string;
  access: AgentRunRequest["access"];
  background?: boolean;
  sharedComputer?: boolean;
  nativeTools?: AgentRunRequest["nativeTools"];
  nativeToolNames?: AgentRunRequest["nativeToolNames"];
  schema?: AgentRunRequest["schema"];
  systemInstructions?: string;
}

export class ClaudeProvider implements AgentProvider {
  readonly name = "claude";

  readonly label = "Claude Code";

  readonly traits = {
    acp: false,
    printConversations: false,
    nativeConversations: true,
    preload: false,
    memory: false,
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
      const deadline = Date.now() + 5000;

      const cli = await execute({
        ...(await claudeProbeInvocation(cwd, deadline, signal)),
        cwd,
        signal,
        deadline,
      });

      if (cli.code !== 0 || !cli.stdout.trim()) {
        throw new AdeError(
          "sandbox",
          /^bwrap:/m.test(cli.stderr)
            ? "The Claude Code discovery sandbox could not start. Check Bubblewrap and Linux user namespaces."
            : "Claude Code could not report its version inside the discovery sandbox.",
        );
      }

      detection.version = cli.stdout.trim();
      detection.installed = true;
      if (!supportedClaudeVersion(detection.version)) {
        throw new AdeError(
          "provider_unavailable",
          `Update Claude Code to ${minimumClaudeVersion} or newer in the Vibestar Core environment.`,
        );
      }

      const authDeadline = Date.now() + 5000;

      const auth = await execute({
        ...(await claudeProbeInvocation(cwd, authDeadline, signal, "auth-status")),
        cwd,
        signal,
        deadline: authDeadline,
      });

      if (auth.code !== 0 && /^bwrap:/m.test(auth.stderr)) {
        throw new AdeError("sandbox", "The Claude Code sign-in check sandbox could not start.");
      }

      const status = object(JSON.parse(auth.stdout));
      if (status.loggedIn === false) {
        throw new AdeError("authentication", claudeLoginInstructions);
      }

      if (auth.code !== 0 || status.loggedIn !== true) {
        throw new AdeError(
          "provider_unavailable",
          "Claude Code could not report its sign-in status.",
        );
      }

      const automaticEffort = ["default"];
      const standardEfforts = ["low", "medium", "high", "max", "default"];
      const allEfforts = ["low", "medium", "high", "xhigh", "max", "default"];

      // Auth status does not report Fable access for managed organizations.
      const showFable =
        status.apiProvider === "firstParty" &&
        status.authMethod === "claude.ai" &&
        (status.planTier === "pro" || status.planTier === "max" || status.planTier === "ultra");

      detection.models = [
        { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
        { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
        { id: "claude-fable-5-2", label: "Claude Fable 5.2 (may use credits)" },
        { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
        { id: "claude-fable-5-1", label: "Claude Fable 5.1 (may use credits)" },
        { id: "claude-fable-5", label: "Claude Fable 5 (may use credits)" },
        { id: "claude-opus-5", label: "Claude Opus 5" },
        { id: "claude-opus-4-8", label: "Claude Opus 4.8" },
        { id: "claude-opus-4-7", label: "Claude Opus 4.7" },
        {
          id: "claude-opus-4-6",
          label: "Claude Opus 4.6",
          supportedEfforts: standardEfforts,
        },
        {
          id: "claude-opus-4-5",
          label: "Claude Opus 4.5",
          supportedEfforts: automaticEffort,
        },
        { id: "claude-sonnet-5", label: "Claude Sonnet 5" },
        {
          id: "claude-sonnet-4-6",
          label: "Claude Sonnet 4.6",
          supportedEfforts: standardEfforts,
        },
        {
          id: "claude-haiku-4-5",
          label: "Claude Haiku 4.5",
          supportedEfforts: automaticEffort,
        },
        // Existing selections still pass these aliases through to Claude Code.
        { id: "default", label: "Claude Code default", isDefault: true, hidden: true },
        { id: "opus", label: "Opus", hidden: true },
        { id: "sonnet", label: "Sonnet", hidden: true },
        {
          id: "haiku",
          label: "Haiku",
          hidden: true,
          supportedEfforts: status.apiProvider === "firstParty" ? allEfforts : automaticEffort,
        },
        { id: "sonnet[1m]", label: "Sonnet (1M context)", hidden: true },
        { id: "opus[1m]", label: "Opus (1M context)", hidden: true },
      ]
        .filter(({ id }) => showFable || !id.startsWith("claude-fable-"))
        .map((model) => ({
          ...model,
          supportedEfforts: model.supportedEfforts ?? allEfforts,
        }));

      detection.connected = true;
      detection.efforts = detection.models[0].supportedEfforts ?? [];
      detection.capabilities = ["official-cli", "native-conversations"];
    } catch (error) {
      signal?.throwIfAborted();

      detection.error =
        error instanceof AdeError
          ? error.message
          : detection.installed
            ? "Claude Code could not report its sign-in status."
            : "The Claude Code discovery sandbox could not start. Check Bubblewrap in the Vibestar Core environment.";
    }

    return detection;
  };

  invocation = (request: AgentRunRequest) => {
    const threadId = request.conversation?.threadId;
    let accepted = false;

    const receive = (line: string) => {
      const raw = object(JSON.parse(line));
      if (raw.type === "accepted" && typeof raw.session_id === "string" && !accepted) {
        accepted = true;
        request.preload?.onInjected?.(raw.session_id);
      }
    };

    return {
      ...worker,
      claudeCli: true as const,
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
            prompt,
            model: request.config.model,
            effort: request.config.effort,
            resume: threadId,
            access: request.access,
            background: request.background,
            sharedComputer: request.sharedComputer,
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
        receiveCancellation: receive,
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

  conversationId = (raw: Record<string, unknown>) =>
    raw.type === "accepted" && typeof raw.session_id === "string" ? raw.session_id : null;
}
