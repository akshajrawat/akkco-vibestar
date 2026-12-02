import { constants } from "node:fs";
import { lstat, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { AdeError, type NormalizedEvent } from "../../domain";
import { execute } from "../runtime/process";
import {
  object,
  withMemoryReference,
  withSystemInstructions,
  type AgentProvider,
  type AgentRunRequest,
  type ProviderDetection,
} from "./contracts";

export const claudeConfig = "/tmp/vibestar-claude";

export const claudeKeyPath = (home: string) =>
  join(home, ".config", "akkco-vibestar", "claude-api-key");

const setup = `Configure a Claude Console API key at ~/.config/akkco-vibestar/claude-api-key (mode 0600) in the Vibestar Core environment. Usage is billed through Claude Console.`;

const readApiKey = async () => {
  const path = claudeKeyPath(homedir());

  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      return null;
    }

    throw error;
  });

  if (
    !entry?.isFile() ||
    entry.uid !== process.getuid?.() ||
    entry.mode & 0o077 ||
    entry.size > 4096
  ) {
    throw new AdeError("authentication", setup);
  }

  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const identity = await file.stat();
    if (identity.dev !== entry.dev || identity.ino !== entry.ino) {
      throw new AdeError("authentication", setup);
    }

    const key = (await file.readFile("utf8")).trim();
    if (!/^sk-ant-api[\w-]+$/.test(key)) {
      throw new AdeError("authentication", setup);
    }

    return key;
  } finally {
    await file.close();
  }
};

const worker = {
  program: process.execPath,
  args: [__filename, "--claude-agent"],
};

export interface ClaudeTurn {
  kind: "turn";
  apiKey: string;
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

  detect = async (_cwd: string, signal?: AbortSignal): Promise<ProviderDetection> => {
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
      const info = JSON.parse(
        await readFile(
          join(
            dirname(__filename),
            "node_modules",
            "@anthropic-ai",
            "claude-agent-sdk",
            "package.json",
          ),
          "utf8",
        ),
      );

      detection.version = `Agent SDK ${info.version}`;
      detection.installed = true;
      const apiKey = await readApiKey();

      const response = await fetch("https://api.anthropic.com/v1/models?limit=1", {
        headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
        redirect: "error",
        signal: AbortSignal.any([AbortSignal.timeout(8000), ...(signal ? [signal] : [])]),
      }).catch(() => {
        signal?.throwIfAborted();
        throw new AdeError("network", "Vibestar Core could not reach the Claude API.");
      });

      await response.body?.cancel();
      if (!response.ok) {
        throw new AdeError(
          "authentication",
          response.status === 401 || response.status === 403
            ? "Claude Console rejected the configured API key."
            : `Claude Console could not verify the API key (HTTP ${response.status}).`,
        );
      }

      const temporary = await mkdtemp(join(tmpdir(), "vibestar-claude-"));

      const output = await execute({
        ...worker,
        cwd: temporary,
        signal,
        timeoutMs: 12000,
        input: JSON.stringify({ kind: "detect", apiKey }) + "\n",
      }).finally(() => rm(temporary, { recursive: true, force: true }));

      if (output.code !== 0) {
        throw new AdeError(
          "authentication",
          "Claude Agent SDK could not initialize with the configured API key.",
        );
      }

      const models: ProviderDetection["models"] = JSON.parse(output.stdout);
      detection.models = models;
      detection.efforts = models.find((model) => model.isDefault)?.supportedEfforts ?? [];
      detection.connected = models.length > 0;
      detection.capabilities = ["agent-sdk", "native-conversations"];
      detection.accountLabel = "Claude Console API billing";
      if (!detection.connected) {
        detection.error = "Claude Agent SDK did not report any models.";
      }
    } catch (error) {
      signal?.throwIfAborted();

      detection.error =
        error instanceof AdeError ? error.message : "Claude Agent SDK is unavailable.";
    }

    return detection;
  };

  invocation = async (request: AgentRunRequest) => {
    const apiKey = await readApiKey();
    const threadId = request.conversation?.threadId;
    let accepted = false;

    return {
      ...worker,
      claudeSdk: true as const,
      inputProtocol: {
        stdoutFormat: "jsonl" as const,
        start: (send: (message: ClaudeTurn) => void) => {
          const memory = request.viberMemory?.recall?.(threadId);

          const prompt = withSystemInstructions(
            withMemoryReference({ prompt: request.prompt, memory }),
            request.preload?.context
              ? [request.preload.instructions, request.preload.context].filter(Boolean).join("\n\n")
              : request.preload?.instructions,
          );

          send({
            kind: "turn",
            apiKey,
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
            throw new AdeError(
              "thread_resume_rejected",
              "Claude could not find the saved session.",
            );
          }
        },
        receive: (line: string) => {
          const raw = object(JSON.parse(line));
          if (raw.type === "accepted" && typeof raw.session_id === "string" && !accepted) {
            accepted = true;
            request.preload?.onInjected?.(raw.session_id);
            request.viberMemory?.onInputAccepted?.(raw.session_id);
          }

          if (raw.type === "compact" && typeof raw.session_id === "string") {
            request.viberMemory?.compact?.(raw.session_id);
          }
        },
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
    raw.type === "session" && typeof raw.session_id === "string" ? raw.session_id : null;
}
