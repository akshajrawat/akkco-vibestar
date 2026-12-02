import { randomUUID } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";

import type {
  AccountInfo,
  Options,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { sharedFilesMount } from "../../computers/contracts";
import { StreamRedactor } from "../output/stream-redactor";
import { inside } from "../../workspace/paths";
import { assertClaudeSubscriptionSupported, claudeConfig, type ClaudeTurn } from "./claude";
import type { ProviderDetection } from "./contracts";

const write = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");

const existingPath = async (path: string, create: boolean) => {
  let current = path;
  while (create) {
    try {
      await lstat(current);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }

      current = dirname(current);
    }
  }

  return realpath(current);
};

export const findClaudeTranscript = async (configDir: string, sessionId: string) => {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(sessionId)) {
    throw new Error("Invalid Claude native session ID.");
  }

  const projects = join(configDir, "projects");

  const stat = (path: string) =>
    lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        return undefined;
      }

      throw error;
    });

  const directory = await stat(projects);
  if (!directory) {
    return undefined;
  }

  if (!directory.isDirectory()) {
    throw new Error("Claude transcript directory is unavailable.");
  }

  let transcript: string | undefined;
  for (const project of await readdir(projects, { withFileTypes: true })) {
    if (!project.isDirectory()) {
      continue;
    }

    const path = join(projects, project.name, `${sessionId}.jsonl`);
    const entry = await stat(path);
    if (!entry) {
      continue;
    }

    if (transcript || !entry.isFile() || entry.nlink !== 1 || (await realpath(path)) !== path) {
      throw new Error("Claude transcript could not be safely identified.");
    }

    transcript = path;
  }

  return transcript && (await stat(transcript))?.size ? transcript : undefined;
};

export const claudeSdkOptions = (
  configDir: string,
  abortController: AbortController,
  cwd: string,
  turn?: ClaudeTurn,
): Options => {
  const tools =
    turn && !turn.background
      ? ["Read", "Glob", "Grep", ...(turn.access === "workspace-write" ? ["Edit", "Write"] : [])]
      : [];

  const nativeTools = turn?.nativeTools
    ? (turn.nativeToolNames ?? []).map((name) => `mcp__vibestar__${name}`)
    : [];

  const shared = turn?.sharedComputer && cwd !== sharedFilesMount ? [sharedFilesMount] : [];
  const scopes = [cwd, ...shared];

  return {
    cwd,
    pathToClaudeCodeExecutable: process.env.VIBESTAR_CLAUDE_EXECUTABLE,
    additionalDirectories: shared,
    env: {
      PATH: process.env.PATH,
      HOME: configDir,
      LANG: process.env.LANG,
      CLAUDE_CONFIG_DIR: configDir,
      DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_AGENT_SDK_CLIENT_APP: "vibestar",
    },
    abortController,
    settingSources: [],
    strictMcpConfig: true,
    tools,
    allowedTools: [...tools, ...nativeTools, ...(turn?.schema ? ["StructuredOutput"] : [])],
    permissionMode: "dontAsk",
    hooks: {
      PreToolUse: [
        {
          hooks: [
            async (input) => {
              if (input.hook_event_name !== "PreToolUse") {
                return {};
              }

              const name = input.tool_name;
              const args = input.tool_input as Record<string, unknown>;
              if (nativeTools.includes(name) || (turn?.schema && name === "StructuredOutput")) {
                return {};
              }

              if (tools.includes(name)) {
                const path = ["Glob", "Grep"].includes(name) ? (args.path ?? cwd) : args.file_path;
                if (typeof path === "string" && path.length <= 4096) {
                  const absolute = resolve(cwd, path);
                  const target = await existingPath(absolute, name === "Write").catch(() => null);

                  if (target && scopes.some((scope) => target === scope || inside(scope, target))) {
                    return {};
                  }
                }
              }

              return {
                hookSpecificOutput: {
                  hookEventName: "PreToolUse",
                  permissionDecision: "deny",
                  permissionDecisionReason:
                    "The requested tool or path is outside the Viber workspace policy.",
                },
              };
            },
          ],
        },
      ],
    },
    persistSession: Boolean(turn && !turn.background && !turn.schema),
    includePartialMessages: true,
    extraArgs: { "replay-user-messages": null, "disable-slash-commands": null },
    resume: turn?.resume,
    model: turn?.model,
    effort: turn && turn.effort !== "default" ? (turn.effort as Options["effort"]) : undefined,
    systemPrompt: {
      type: "preset",
      preset: "claude_code",
      append: turn?.systemInstructions,
      snapshot: false,
    },
    mcpServers: turn?.nativeTools ? { vibestar: turn.nativeTools } : {},
    outputFormat: turn?.schema ? { type: "json_schema", schema: turn.schema } : undefined,
  };
};

export const claudeEvents = (emit: (value: unknown) => void, promptId: string) => {
  let answerId = "";
  let streamed = false;
  let accepted = false;
  let assistantError: string | undefined;
  const structuredCalls = new Set<string>();
  let redactor = new StreamRedactor();

  const emitText = (text: string) => {
    if (text) {
      emit({ type: "text", call_id: answerId, text_delta: text });
    }
  };

  const finish = () => {
    emitText(redactor.finish(true));
    redactor = new StreamRedactor();
  };

  const observe = (message: SDKMessage) => {
    if (message.type === "system" && message.subtype === "init") {
      emit({ type: "session", session_id: message.session_id, model: message.model });
    }

    if (
      !accepted &&
      !assistantError &&
      ((message.type === "user" && message.uuid === promptId) ||
        (message.type === "stream_event" && !message.parent_tool_use_id) ||
        (message.type === "assistant" && !message.parent_tool_use_id && !message.error) ||
        (message.type === "result" && !message.is_error))
    ) {
      emit({ type: "accepted", session_id: message.session_id });
      accepted = true;
    }

    if (message.type === "stream_event" && !message.parent_tool_use_id) {
      const event = message.event;
      if (event.type === "message_start") {
        finish();
        answerId = event.message.id;
        streamed = false;
      } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        emitText(redactor.push(event.delta.text));
        streamed = true;
      } else if (event.type === "message_stop") {
        finish();
      }
    }

    if (message.type === "assistant" && !message.parent_tool_use_id) {
      assistantError = message.error;
      if (assistantError) {
        return;
      }

      finish();
      const useFullText = !streamed || answerId !== message.message.id;
      answerId = message.message.id;
      for (const block of message.message.content) {
        if (block.type === "text" && useFullText) {
          emitText(redactor.push(block.text));
        } else if (block.type === "tool_use") {
          if (block.name === "StructuredOutput") {
            structuredCalls.add(block.id);
          } else {
            emit({ type: "tool", call_id: block.id, tool: block.name, arguments: block.input });
          }
        }
      }
    }

    if (message.type === "user" && Array.isArray(message.message.content)) {
      for (const block of message.message.content) {
        if (block.type === "tool_result" && !structuredCalls.delete(block.tool_use_id)) {
          emit({
            type: "tool",
            call_id: block.tool_use_id,
            finished: true,
            status: block.is_error ? "failed" : "completed",
          });
        }
      }
    }

    if (message.type === "result") {
      finish();
      const { usage } = message;
      const cached = usage?.cache_read_input_tokens ?? 0;

      const input = usage
        ? usage.input_tokens + cached + (usage.cache_creation_input_tokens ?? 0)
        : 0;

      const tokens = usage && {
        input_tokens: input,
        cached_input_tokens: cached,
        output_tokens: usage.output_tokens,
        total_tokens: input + usage.output_tokens,
      };

      if (message.subtype !== "success" || message.is_error || assistantError) {
        emit({
          type: "failure",
          message: `Claude Agent SDK reported ${assistantError ?? message.subtype}.`,
          usage: tokens,
        });

        return;
      }

      emit({
        type: "complete",
        summary: message.result,
        structured_output: message.structured_output,
        usage: tokens,
      });
    }
  };

  return Object.assign(observe, { finish });
};

export const usesClaudeSubscription = (account: AccountInfo) =>
  account.apiProvider === "firstParty" &&
  Boolean(account.subscriptionType) &&
  (!account.apiKeySource || account.apiKeySource === "none" || account.apiKeySource === "oauth");

export const runClaudeWorker = async () => {
  assertClaudeSubscriptionSupported();

  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const abortController = new AbortController();
  const reader = lines[Symbol.asyncIterator]();
  const first = await reader.next();
  if (first.done) {
    throw new Error("Claude Code worker input is unavailable.");
  }

  const request: ClaudeTurn | { kind: "detect" } = JSON.parse(first.value);
  const turn = request.kind === "turn" ? request : undefined;
  const cwd = await realpath(process.cwd());
  const configDir = claudeConfig;
  process.env.CLAUDE_CONFIG_DIR = configDir;

  try {
    const { query } = await import("@anthropic-ai/claude-agent-sdk");
    const transcript = turn?.resume && (await findClaudeTranscript(configDir, turn.resume));
    if (turn?.resume && !transcript) {
      write({ type: "resume_missing" });
      return;
    }

    const promptId = randomUUID();
    const sessionId = turn?.resume ?? randomUUID();
    let release!: (allowed: boolean) => void;

    const ready = new Promise<boolean>((resolve) => {
      release = resolve;
    });

    let dispatched = false;

    const prompt = async function* (): AsyncGenerator<SDKUserMessage> {
      if (turn && (await ready)) {
        dispatched = true;

        yield {
          type: "user",
          uuid: promptId,
          session_id: sessionId,
          parent_tool_use_id: null,
          client_composed: true,
          message: { role: "user", content: turn.prompt },
        };
      }
    };

    const session = query({
      prompt: prompt(),
      options: {
        ...claudeSdkOptions(configDir, abortController, cwd, turn),
        // A UUID-only resume searches relative to cwd. Passing the transcript preserves cwd.
        ...(transcript ? { resume: transcript } : turn ? { sessionId } : {}),
      },
    });

    if (turn) {
      void reader
        .next()
        .then(async ({ done, value }) => {
          if (done || JSON.parse(value).kind === "cancel") {
            release(false);
            await session.interrupt();
            if (!dispatched) {
              abortController.abort();
            }
          }
        })
        .catch(() => abortController.abort());
    }

    try {
      const account = await session.accountInfo();
      if (!usesClaudeSubscription(account)) {
        throw new Error("Claude Code did not select subscription authentication.");
      }

      if (!turn) {
        const models: ProviderDetection["models"] = (await session.supportedModels()).map(
          (model) => ({
            id: model.value,
            label: model.displayName,
            supportedEfforts: ["default", ...(model.supportedEffortLevels ?? [])],
            isDefault: model.value === "default",
          }),
        );

        write(models);
        return;
      }

      const observe = claudeEvents(write, promptId);
      release(true);
      try {
        for await (const message of session) {
          if ("session_id" in message && message.session_id !== sessionId) {
            throw new Error("Claude returned an unexpected native session ID.");
          }

          observe(message);
          if (message.type === "result") {
            break;
          }
        }
      } finally {
        observe.finish();
      }
    } finally {
      release(false);
      session.close();
    }
  } finally {
    lines.close();
    process.stdin.destroy();
  }
};
