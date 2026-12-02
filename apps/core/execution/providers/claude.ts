import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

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

export const claudeConfig = "/tmp/vibestar-claude";

export const claudeLoginPath = (home: string) =>
  join(home, ".config", "akkco-vibestar", "claude-code");

export const claudeSubscriptionBlocked =
  "Claude Code is unavailable in Vibestar pending an Anthropic-supported third-party subscription flow.";

export const assertClaudeSubscriptionSupported = () => {
  throw new AdeError("provider_unavailable", claudeSubscriptionBlocked);
};

export const claudeLoginDirectory = async () => {
  const directory = claudeLoginPath(await realpath(homedir()));

  const entry = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      throw new AdeError("authentication", "Claude Code sign-in is missing.");
    }

    throw error;
  });

  if (
    !entry.isDirectory() ||
    entry.uid !== process.getuid?.() ||
    entry.mode & 0o077 ||
    (await realpath(directory)) !== directory
  ) {
    throw new AdeError(
      "authentication",
      "Claude Code sign-in needs a private local configuration directory.",
    );
  }

  return directory;
};

const worker = {
  program: process.execPath,
  args: [__filename, "--claude-agent"],
};

export interface ClaudeTurn {
  kind: "turn";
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
      detection.error = claudeSubscriptionBlocked;
    } catch (error) {
      signal?.throwIfAborted();

      detection.error =
        error instanceof AdeError
          ? error.message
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
      claudeSdk: true as const,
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
            kind: "turn",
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
        ? { summary: raw.summary }
        : raw.structured_output
      : undefined;

  conversationId = (raw: Record<string, unknown>) =>
    raw.type === "accepted" && typeof raw.session_id === "string" ? raw.session_id : null;
}
