import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { once } from "node:events";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";

import { AdeError } from "../../../domain";
import { sharedFilesMount } from "../../../computers/contracts";
import { StreamRedactor } from "../../output/stream-redactor";
import { inside } from "../../../workspace/paths";
import {
  claudeApiKeyInstructions,
  claudeConfig,
  claudeLoginInstructions,
  isValidClaudeApiKey,
  type ClaudeTurn,
} from "./claude";
import {
  claudeConsoleCreditsMessage,
  claudeFableCreditsMessage,
  object,
  type ClaudeAuthMode,
} from "../contracts";
import { OutputBudget } from "../../output/bounded-output";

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
    throw new AdeError("thread_resume_rejected", "Claude transcript directory is unavailable.");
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
      throw new AdeError(
        "thread_resume_rejected",
        "Claude transcript could not be safely identified.",
      );
    }

    transcript = path;
  }

  return transcript && (await stat(transcript))?.size ? transcript : undefined;
};

const usableClaudeTranscript = (configDir: string, sessionId: string) =>
  findClaudeTranscript(configDir, sessionId).catch((error) => {
    if (!(error instanceof AdeError) || error.kind !== "thread_resume_rejected") {
      throw error;
    }

    return undefined;
  });

export const claudeToolAllowed = async (
  input: Record<string, unknown>,
  cwd: string,
  scopes: string[],
  tools: string[],
  nativeTools: string[],
) => {
  const name = input.tool_name;
  if (input.hook_event_name !== "PreToolUse" || typeof name !== "string") {
    return false;
  }

  if (nativeTools.includes(name)) {
    return true;
  }

  if (!tools.includes(name)) {
    return false;
  }

  const args = object(input.tool_input);
  const path = name === "Glob" || name === "Grep" ? (args.path ?? cwd) : args.file_path;
  if (typeof path !== "string" || path.length > 4096) {
    return false;
  }

  const target = await existingPath(resolve(cwd, path), name === "Write").catch(() => null);
  return target !== null && scopes.some((scope) => target === scope || inside(scope, target));
};

export const runClaudeToolPolicy = async () => {
  // Claude Code treats exit 2 as a blocking PreToolUse decision.
  process.exitCode = 2;
  const budget = new OutputBudget(4 * 1024 * 1024);
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    budget.consume(chunk);
    input += chunk;
  }

  const { cwd, scopes, tools, nativeTools } = JSON.parse(process.argv[3]);
  if (await claudeToolAllowed(object(JSON.parse(input)), cwd, scopes, tools, nativeTools)) {
    process.exitCode = 0;
  } else {
    process.stderr.write("The requested tool or path is outside the Viber workspace policy.\n");
  }
};

export const claudeArguments = (
  cwd: string,
  turn: ClaudeTurn,
  sessionId: string,
  transcript?: string,
) => {
  const tools = turn.background
    ? []
    : ["Read", "Glob", "Grep", ...(turn.access === "workspace-write" ? ["Edit", "Write"] : [])];

  const nativeTools = turn.nativeTools
    ? (turn.nativeToolNames ?? []).map((name) => `mcp__vibestar__${name}`)
    : [];

  if (turn.schema) {
    nativeTools.push("StructuredOutput");
  }

  const shared = turn.sharedComputer && cwd !== sharedFilesMount ? [sharedFilesMount] : [];
  const policy = { cwd, scopes: [cwd, ...shared], tools, nativeTools };

  const command = [process.execPath, __filename, "--claude-tool-policy", JSON.stringify(policy)]
    .map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'")
    .join(" ");

  return [
    "--print",
    "--verbose",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--replay-user-messages",
    "--restricted",
    "--disable-slash-commands",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--permission-mode",
    "dontAsk",
    "--tools",
    tools.join(","),
    "--settings",
    JSON.stringify({
      disableClaudeAiConnectors: true,
      autoMemoryEnabled: false,
      permissions: { allow: [...tools, ...nativeTools] },
      hooks: { PreToolUse: [{ hooks: [{ type: "command", command, onFailure: "block" }] }] },
    }),
    ...(turn.nativeTools
      ? ["--mcp-config", JSON.stringify({ mcpServers: { vibestar: turn.nativeTools } })]
      : []),
    ...(shared.length ? ["--add-dir", ...shared] : []),
    ...(turn.schema ? ["--json-schema", JSON.stringify(turn.schema)] : []),
    ...(turn.background || turn.schema ? ["--no-session-persistence"] : []),
    ...(transcript ? ["--resume", transcript] : ["--session-id", sessionId]),
    ...(turn.model ? ["--model=" + turn.model] : []),
    ...(turn.effort !== "default" ? ["--effort=" + turn.effort] : []),
    "--system-prompt-snapshot",
    "off",
    ...(turn.systemInstructions ? ["--append-system-prompt=" + turn.systemInstructions] : []),
  ];
};

type ClaudeContent =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; is_error?: boolean };

type ClaudeStreamEvent =
  | { type: "message_start"; message: { id: string } }
  | { type: "content_block_delta"; delta: { type: string; text: string }; index?: number }
  | { type: "message_stop" };

type ClaudeUsage = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
};

const promptTokens = (usage: ClaudeUsage) =>
  usage.input_tokens +
  (usage.cache_read_input_tokens ?? 0) +
  (usage.cache_creation_input_tokens ?? 0);

type ClaudeMessage = {
  session_id: string;
  uuid?: string;
  parent_tool_use_id?: string | null;
} & (
  | {
      type: "system";
      subtype: string;
      model?: string;
      apiKeySource?: string;
      lost?: string[];
      transcript_session_ids?: string[];
    }
  | { type: "stream_event"; event: ClaudeStreamEvent }
  | {
      type: "assistant";
      error?: string;
      message: { id: string; model?: string; content: ClaudeContent[]; usage?: ClaudeUsage };
    }
  | { type: "user"; message: { role?: string; content: string | ClaudeContent[] } }
  | {
      type: "result";
      subtype: string;
      is_error?: boolean;
      startup_failure_reason?: string;
      result?: string;
      errors?: string[];
      structured_output?: unknown;
      usage?: ClaudeUsage;
      modelUsage?: Record<string, { contextWindow?: number }>;
    }
);

const isFableModel = (model: string) => /^(?:claude-)?fable(?:-|$)/i.test(model);

const isCreditsError = (text: string) =>
  /credit balance (?:is )?too low/i.test(text) ||
  (/(?:usage|extra) credits?|extra usage/i.test(text) &&
    /requir|enable|insufficien|not enough|out of|needs?|top up|exhaust|balance|deplet|spend limit|disabled/i.test(
      text,
    ));

export const claudeEvents = (
  emit: (value: unknown) => void,
  promptId: string,
  model = "",
  authMode: ClaudeAuthMode = "subscription",
) => {
  let answerId = "";
  let streamed = false;
  let accepted = false;
  let assistantError: string | undefined;
  let assistantCreditError = false;
  const structuredCalls = new Set<string>();
  let redactor = new StreamRedactor();
  let lastCall: { model?: string; usage: ClaudeUsage } | undefined;

  const emitText = (text: string) => {
    if (text) {
      emit({ type: "text", call_id: answerId, text_delta: text });
    }
  };

  const finish = () => {
    emitText(redactor.finish(true));
    redactor = new StreamRedactor();
  };

  const observe = (message: ClaudeMessage) => {
    if (message.type === "system" && message.subtype === "init") {
      emit({ type: "session", session_id: message.session_id, model: message.model });
    }

    if (message.type === "system" && message.subtype === "compact_boundary") {
      lastCall = undefined;
      emit({ type: "context_reset", session_id: message.session_id });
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
        assistantCreditError ||=
          message.message?.content?.some(
            (block) => block.type === "text" && isCreditsError(block.text),
          ) ?? false;

        return;
      }

      finish();
      if (message.message.usage) {
        lastCall = { model: message.message.model, usage: message.message.usage };
      }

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
      const input = usage ? promptTokens(usage) : 0;

      // The final model call's prompt and reply are what the session carries into the next turn.
      const models = Object.entries(message.modelUsage ?? {});

      const contextWindow = (models.find(([model]) => model === lastCall?.model) ??
        (models.length === 1 ? models[0] : undefined))?.[1].contextWindow;

      if (lastCall && contextWindow) {
        emit({
          type: "context",
          session_id: message.session_id,
          used_tokens: promptTokens(lastCall.usage) + lastCall.usage.output_tokens,
          context_window: contextWindow,
        });
      }

      const tokens = usage && {
        input_tokens: input,
        cached_input_tokens: cached,
        output_tokens: usage.output_tokens,
        total_tokens: input + usage.output_tokens,
      };

      if (message.subtype !== "success" || message.is_error || assistantError) {
        const creditsError =
          isFableModel(model) &&
          (assistantCreditError ||
            [message.result, ...(message.errors ?? [])].some(
              (detail) => typeof detail === "string" && isCreditsError(detail),
            ));

        emit({
          type: "failure",
          message: creditsError
            ? authMode === "api_key"
              ? claudeConsoleCreditsMessage
              : claudeFableCreditsMessage
            : assistantError === "authentication_failed"
              ? claudeAuthInstructions(authMode)
              : `Claude Code reported ${assistantError ?? message.subtype}.`,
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

const claudeAuthInstructions = (authMode: ClaudeAuthMode) =>
  authMode === "api_key" ? claudeApiKeyInstructions : claudeLoginInstructions;

const claudeStartupError = (stderr: string, model: string, authMode: ClaudeAuthMode) => {
  if (isFableModel(model) && isCreditsError(stderr)) {
    return new AdeError(
      "provider_failed",
      authMode === "api_key" ? claudeConsoleCreditsMessage : claudeFableCreditsMessage,
    );
  }

  if (/unknown (?:option|argument)|unsupported option/i.test(stderr)) {
    return new AdeError(
      "provider_unavailable",
      "Update Claude Code in the Vibestar Core environment.",
    );
  }

  if (/not logged in|please run \/login|login required/i.test(stderr)) {
    return new AdeError("authentication", claudeAuthInstructions(authMode));
  }

  if (/invalid settings|failed to (?:load|parse) settings/i.test(stderr)) {
    return new AdeError(
      "provider_unavailable",
      "Claude Code could not load Vibestar’s run settings.",
    );
  }

  return undefined;
};

export const runClaudeWorker = async (
  input: Readable = process.stdin,
  emit: (value: unknown) => void = write,
  configDir = claudeConfig,
) => {
  const executable = process.env.VIBESTAR_CLAUDE_EXECUTABLE;
  if (!executable) {
    throw new Error("Claude Code executable is unavailable.");
  }

  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    const reader = lines[Symbol.asyncIterator]();
    const first = await reader.next();
    if (first.done) {
      throw new Error("Claude Code worker input is unavailable.");
    }

    const turn: ClaudeTurn = JSON.parse(first.value);
    if (turn.authMode !== "subscription" && !isValidClaudeApiKey(turn.apiKey)) {
      throw new AdeError("authentication", claudeApiKeyInstructions);
    }

    const authMode: ClaudeAuthMode = turn.authMode === "subscription" ? "subscription" : "api_key";

    const cancellation = new AbortController();

    void reader
      .next()
      .then(({ done, value }) => {
        if (done || JSON.parse(value).kind === "cancel") {
          cancellation.abort();
        }
      })
      .catch(() => cancellation.abort());

    const cwd = await realpath(process.cwd());

    const transcript = turn.resume
      ? await usableClaudeTranscript(configDir, turn.resume)
      : undefined;

    if (cancellation.signal.aborted) {
      return;
    }

    if (turn.resume && !transcript) {
      emit({ type: "resume_missing" });
      return;
    }

    const promptId = randomUUID();
    const sessionId = turn.resume ?? randomUUID();

    const child = spawn(executable, claudeArguments(cwd, turn, sessionId, transcript), {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: configDir,
        LANG: process.env.LANG,
        TZ: process.env.TZ,
        CLAUDE_CONFIG_DIR: configDir,
        ...(authMode === "api_key" ? { ANTHROPIC_API_KEY: turn.apiKey } : {}),
        CLAUDE_CODE_STARTUP_FAILURE_RESULTS: "1",
        DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let startupError: AdeError | undefined;
    let stderrTail = "";

    child.stderr.setEncoding("utf8");

    child.stderr.on("data", (chunk: string) => {
      const stderr = stderrTail + chunk;
      startupError ??= claudeStartupError(stderr, turn.model, authMode);
      stderrTail = stderr.slice(-256);
    });

    const closed = once(child, "close");
    // Observe failed spawn even if stdout closes before the final await.
    void closed.catch(() => {});
    child.stdin.on("error", () => child.kill());

    emit({ type: "prompt_dispatched" });

    child.stdin.end(
      JSON.stringify({
        type: "user",
        uuid: promptId,
        session_id: sessionId,
        parent_tool_use_id: null,
        message: { role: "user", content: turn.prompt },
      }) + "\n",
    );

    cancellation.signal.addEventListener("abort", () => child.kill("SIGINT"), { once: true });

    let completion: unknown;
    let accepted = false;

    const observe = claudeEvents(
      (value) => {
        const type = object(value).type;
        if (type === "complete") {
          completion = value;
        } else {
          accepted ||= type === "accepted";
          emit(value);
        }
      },
      promptId,
      turn.model,
      authMode,
    );

    const budget = new OutputBudget();
    let outputError: unknown;
    let resulted = false;
    let resumeRejected = false;
    let transcriptLost = false;
    const output = createInterface({ input: child.stdout, crlfDelay: Infinity });

    child.stdout.on("data", (chunk) => {
      try {
        budget.consume(chunk);
      } catch (error) {
        outputError ??= error;
        output.close();
        child.kill("SIGKILL");
      }
    });

    try {
      for await (const line of output) {
        if (outputError) {
          break;
        }

        const message: ClaudeMessage = JSON.parse(line);

        const startupFailure =
          !accepted &&
          message.type === "result" &&
          message.subtype === "error_during_execution" &&
          message.is_error &&
          typeof message.startup_failure_reason === "string";

        if (
          startupFailure &&
          transcript &&
          message.startup_failure_reason === "resume_target_not_found"
        ) {
          resumeRejected = true;
          continue;
        }

        // A structured startup failure can report an ID generated before the session loads.
        if (
          !startupFailure &&
          message.session_id !== undefined &&
          message.session_id !== sessionId
        ) {
          throw new Error("Claude returned an unexpected native session ID.");
        }

        if (
          authMode === "api_key" &&
          message.type === "system" &&
          message.subtype === "init" &&
          typeof message.apiKeySource === "string" &&
          message.apiKeySource !== "ANTHROPIC_API_KEY"
        ) {
          throw new AdeError(
            "authentication",
            "Claude Code did not authenticate with the configured API key.",
          );
        }

        if (
          message.type === "system" &&
          message.subtype === "session_writes_lost" &&
          message.lost?.includes("transcript") &&
          (!message.transcript_session_ids || message.transcript_session_ids.includes(sessionId)) &&
          !transcriptLost
        ) {
          transcriptLost = true;
          // Reported before the result so Core sees it even when the turn fails.
          emit({ type: "transcript_lost", session_id: sessionId });
        }

        observe(message);
        resulted ||= message.type === "result";
      }

      const [code] = await closed;
      const cancelled = cancellation.signal.aborted;
      if (outputError) {
        throw outputError;
      }

      if (!cancelled && !accepted && !resulted && code === 1 && resumeRejected) {
        emit({ type: "resume_missing" });
        return;
      }

      if (!cancelled && (code !== 0 || !resulted)) {
        if (
          startupError?.message === claudeConsoleCreditsMessage ||
          startupError?.message === claudeFableCreditsMessage
        ) {
          emit({ type: "failure", message: startupError.message });
        }

        throw startupError ?? new Error("Claude Code did not finish the turn.");
      }

      if (cancelled && (accepted || (turn.resume && transcriptLost))) {
        const usable = !transcriptLost && !!(await usableClaudeTranscript(configDir, sessionId));
        emit({ type: "stopped_session", session_id: sessionId, usable });
      }

      if (!cancelled && completion) {
        emit(transcriptLost ? { ...object(completion), transcriptLost: true } : completion);
      }
    } finally {
      output.close();
      child.kill();
      observe.finish();
    }
  } finally {
    lines.close();
    input.destroy();
  }
};
