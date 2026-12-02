import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { NormalizedEvent } from "../../apps/core/domain";
import type { AgentRunRequest } from "../../apps/core/execution/providers/contracts";
import { openCodeAcpConversation } from "../../apps/core/execution/providers/opencode-acp";
import { execute } from "../../apps/core/execution/runtime/process";

const server = String.raw`
const readline = require("node:readline").createInterface({ input: process.stdin });
const emit = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const session = "opencode-session-1";
const expectedResumeId = process.argv[1];
let model = "opencode-go/deepseek-v4.1-flash";
let effort = "high";
let mode = "plan";

const configs = () => [
  {
    id: "model",
    currentValue: model,
    options: [{ value: "opencode-go/step-5" }, { value: "opencode-go/deepseek-v4.1-flash" }],
  },
  {
    id: "effort",
    currentValue: effort,
    options: [{ value: "low" }, { value: "high" }, { value: "max" }, { value: "default" }],
  },
  {
    id: "mode",
    currentValue: mode,
    options: [{ value: "build" }, { value: "plan" }],
  },
];

readline.on("line", (line) => {
  let request;
  try { request = JSON.parse(line); } catch { return; }

  if (request.method === "initialize") {
    emit({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, load: {}, additionalDirectories: {} },
        },
        agentInfo: { name: "Synthetic OpenCode", version: "2.4.3" },
      },
    });
  } else if (request.method === "session/new" || request.method === "session/resume") {
    const requested = request.params.sessionId;
    if (
      expectedResumeId
        ? request.method !== "session/resume" || requested !== expectedResumeId
        : request.method !== "session/new"
    ) {
      emit({
        jsonrpc: "2.0",
        id: request.id,
        error: {
          code: -32602,
          message: "Unexpected session setup request: " + request.method,
          data: { sessionId: requested },
        },
      });
      return;
    }
    emit({
      jsonrpc: "2.0",
      id: request.id,
      result: { sessionId: session, configOptions: configs() },
    });
  } else if (request.method === "session/set_config_option") {
    const value = String(request.params.value);
    if (request.params.configId === "model") model = value;
    if (request.params.configId === "effort") effort = value;
    if (request.params.configId === "mode") mode = value;
    emit({ jsonrpc: "2.0", id: request.id, result: { configOptions: configs() } });
  } else if (request.method === "session/prompt") {
    emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: session,
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Reading." } },
      },
    });
    emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: session,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-read",
          name: "read",
          kind: "read",
          status: "in_progress",
          locations: [{ path: "/workspace/source.ts" }],
          rawInput: { path: "source.ts" },
        },
      },
    });
    emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: session,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-read",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "contents" } }],
        },
      },
    });
    emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: session,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "message",
          content: { type: "text", text: "Verified." },
        },
      },
    });
    emit({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 20, outputTokens: 4, totalTokens: 24, cachedReadTokens: 0 },
      },
    });
  }
});
`;

const run = async (request: AgentRunRequest, expectedResumeId?: string) => {
  const invocation = openCodeAcpConversation(request);
  const events: NormalizedEvent[] = [];
  let thread: string | null = null;

  const output = await execute({
    program: process.execPath,
    args: ["-e", server, ...(expectedResumeId ? [expectedResumeId] : [])],
    cwd: request.cwd,
    inputProtocol: invocation.inputProtocol,
    onLine: (stream, line) => {
      if (stream !== "stdout") {
        return;
      }

      const raw = JSON.parse(line);
      thread = invocation.conversationId(raw) ?? thread;
      events.push(...invocation.normalize(raw));
    },
  });

  return { output, events, thread };
};

describe("OpenCode ACP stdio integration", () => {
  it("streams a turn, then resumes the same native session in a new process", async () => {
    const directory = await mkdtemp(join(tmpdir(), "vibestar-opencode-acp-"));
    const accepted: string[] = [];

    try {
      const request: AgentRunRequest = {
        runId: "turn-1",
        cwd: directory,
        stage: 1,
        access: "read-only",
        config: {
          model: "opencode-go/deepseek-v4.1-flash",
          effort: "high",
          timeout_secs: 20,
        },
        prompt: "Inspect source.ts",
        schemaPath: "/artifacts/schema.json",
        schema: { type: "object" },
        conversation: {},
        viberMemory: { onInputAccepted: (id) => accepted.push(id) },
      };

      const first = await run(request);
      expect(first.output.code).toBe(0);
      expect(first.thread).toBe("opencode-session-1");
      expect(accepted).toEqual(["opencode-session-1"]);
      expect(first.events.some((event) => event.kind === "file.read")).toBe(true);

      expect(
        first.events.some(
          (event) =>
            event.kind === "message" &&
            (event.data as { text_delta?: string }).text_delta === "Verified.",
        ),
      ).toBe(true);

      expect(first.events.some((event) => event.kind === "run.completed")).toBe(true);

      const second = await run(
        {
          ...request,
          runId: "turn-2",
          prompt: "Continue",
          conversation: { threadId: first.thread!, confirmResume: true },
        },
        first.thread!,
      );

      expect(second.output.code).toBe(0);
      expect(second.thread).toBe("opencode-session-1");
      expect(second.events.some((event) => event.kind === "run.completed")).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);
});
