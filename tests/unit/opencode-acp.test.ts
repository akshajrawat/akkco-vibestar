import { describe, expect, it, vi } from "vitest";

import { openCodeAcpConversation } from "../../apps/core/execution/providers/opencode/opencode-acp";
import type { AgentRunRequest } from "../../apps/core/execution/providers/contracts";

const baseRequest: AgentRunRequest = {
  runId: "run-1",
  cwd: "/workspace",
  stage: 1,
  access: "read-only",
  config: { model: "opencode-go/deepseek-v4.1-flash", effort: "high", timeout_secs: 30 },
  prompt: "Investigate OpenCode ACP",
  schemaPath: "/artifacts/schema.json",
  schema: { type: "object" },
  conversation: {},
};

const initialize = (sessionCapabilities: object = { resume: {}, additionalDirectories: {} }) => ({
  jsonrpc: "2.0",
  id: 1,
  result: {
    protocolVersion: 1,
    agentCapabilities: { loadSession: true, sessionCapabilities },
  },
});

const session = (id = "sess-1") => ({
  jsonrpc: "2.0",
  id: 2,
  result: {
    sessionId: id,
    configOptions: [
      {
        id: "model",
        currentValue: "opencode-go/step-5",
        options: [
          { value: "opencode-go/step-5", name: "OpenCode Go / Step 5" },
          {
            value: "opencode-go/deepseek-v4.1-flash",
            name: "OpenCode Go / DeepSeek V4.1 Flash 1017",
          },
        ],
      },
      { id: "mode", currentValue: "build", options: [{ value: "build" }, { value: "plan" }] },
    ],
  },
});

const modelReply = (model: string, effort: string) => ({
  jsonrpc: "2.0",
  id: 3,
  result: {
    configOptions: [
      {
        id: "model",
        currentValue: model,
        options: [{ value: model }],
      },
      {
        id: "effort",
        currentValue: "default",
        options: [{ value: "low" }, { value: "high" }, { value: "max" }, { value: "default" }],
      },
      { id: "mode", currentValue: "build", options: [{ value: "build" }, { value: "plan" }] },
    ],
  },
  effort,
});

const modeReply = (mode: string) => ({
  jsonrpc: "2.0",
  id: 5,
  result: {
    configOptions: [
      { id: "model", currentValue: "opencode-go/deepseek-v4.1-flash" },
      { id: "effort", currentValue: "high" },
      { id: "mode", currentValue: mode, options: [{ value: "build" }, { value: "plan" }] },
    ],
  },
});

describe("openCodeAcpConversation", () => {
  it("applies the exact model, effort and read-only mode before prompting", () => {
    const sent: unknown[] = [];
    let closed = false;

    const invocation = openCodeAcpConversation(baseRequest);

    invocation.inputProtocol.start(
      (message) => sent.push(message),
      () => {
        closed = true;
      },
    );

    const receive = (message: unknown) => invocation.inputProtocol.receive(JSON.stringify(message));

    receive(initialize());
    expect(sent[1]).toMatchObject({ method: "notifications/initialized" });

    expect(sent[2]).toMatchObject({
      id: 2,
      method: "session/new",
      params: { cwd: "/workspace", mcpServers: [] },
    });

    receive(session());

    expect(sent[3]).toMatchObject({
      id: 3,
      method: "session/set_config_option",
      params: {
        sessionId: "sess-1",
        configId: "model",
        value: "opencode-go/deepseek-v4.1-flash",
      },
    });

    receive(modelReply("opencode-go/deepseek-v4.1-flash", "high"));

    expect(sent[4]).toMatchObject({
      id: 4,
      method: "session/set_config_option",
      params: { sessionId: "sess-1", configId: "effort", value: "high" },
    });

    receive({
      jsonrpc: "2.0",
      id: 4,
      result: {
        configOptions: [
          { id: "effort", currentValue: "high" },
          { id: "mode", currentValue: "build", options: [{ value: "build" }, { value: "plan" }] },
        ],
      },
    });

    expect(sent[5]).toMatchObject({
      id: 5,
      method: "session/set_config_option",
      params: { sessionId: "sess-1", configId: "mode", value: "plan" },
    });

    receive(modeReply("plan"));

    expect(sent[6]).toMatchObject({
      id: 6,
      method: "session/prompt",
      params: { sessionId: "sess-1", prompt: [{ type: "text", text: "Investigate OpenCode ACP" }] },
    });

    receive({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "message",
          content: { type: "text", text: "Hello" },
        },
      },
    });

    const completed = invocation.normalize({
      jsonrpc: "2.0",
      id: 6,
      result: { stopReason: "end_turn" },
    });

    receive({
      jsonrpc: "2.0",
      id: 6,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 12, outputTokens: 2, totalTokens: 14, cachedReadTokens: 0 },
      },
    });

    expect(closed).toBe(true);
    expect(completed[0]).toMatchObject({ kind: "run.completed" });
  });

  it.each(["resume", "load"] as const)(
    "uses session/%s and ignores historical updates before the prompt",
    (method) => {
      const sent: unknown[] = [];

      const invocation = openCodeAcpConversation({
        ...baseRequest,
        conversation: { threadId: "saved-session", confirmResume: true },
      });

      invocation.inputProtocol.start(
        (message) => sent.push(message),
        () => {},
      );

      const receive = (message: unknown) =>
        invocation.inputProtocol.receive(JSON.stringify(message));

      receive(initialize(method === "resume" ? { resume: {} } : {}));

      expect(sent[2]).toMatchObject({
        id: 2,
        method: `session/${method}`,
        params: { sessionId: "saved-session", cwd: "/workspace", mcpServers: [] },
      });

      const activity = {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "saved-session",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi" } },
        },
      };

      if (method === "load") {
        expect(invocation.shouldObserveStdout(activity)).toBe(false);
        receive(activity);
        expect(sent).toHaveLength(3);
      }

      const reply = session("saved-session");
      expect(invocation.shouldObserveStdout(reply)).toBe(true);
      expect(invocation.conversationId(reply)).toBe("saved-session");
      receive(reply);

      receive(modelReply("opencode-go/deepseek-v4.1-flash", "high"));

      receive({
        jsonrpc: "2.0",
        id: 4,
        result: { configOptions: [{ id: "effort", currentValue: "high" }] },
      });

      receive(modeReply("plan"));

      expect(sent[6]).toMatchObject({
        method: "session/prompt",
        params: { sessionId: "saved-session" },
      });

      expect(invocation.shouldObserveStdout(activity)).toBe(true);
    },
  );

  it.each([
    "Invalid params: session not found: missing-session",
    "Invalid params: session missing-session does not belong to cwd: /other/checkout",
  ])("maps a saved session OpenCode cannot resume to thread_resume_rejected: %s", (message) => {
    const invocation = openCodeAcpConversation({
      ...baseRequest,
      conversation: { threadId: "missing-session", confirmResume: true },
    });

    invocation.inputProtocol.start(
      () => {},
      () => {},
    );

    invocation.inputProtocol.receive(JSON.stringify(initialize({ resume: {}, load: {} })));

    const reply = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      error: {
        code: -32602,
        message,
        data: { sessionId: "missing-session" },
      },
    });

    for (const hook of [invocation.inputProtocol.validate!, invocation.inputProtocol.receive]) {
      expect(() => hook(reply)).toThrowError(
        expect.objectContaining({ kind: "thread_resume_rejected" }),
      );
    }
  });

  it("cancels the active prompt and closes input", () => {
    const sent: unknown[] = [];
    let closed = false;

    const invocation = openCodeAcpConversation(baseRequest);

    invocation.inputProtocol.start(
      (message) => sent.push(message),
      () => {
        closed = true;
      },
    );

    const receive = (message: unknown) => invocation.inputProtocol.receive(JSON.stringify(message));

    receive(initialize());
    receive(session());
    receive(modelReply("opencode-go/deepseek-v4.1-flash", "high"));

    receive({
      jsonrpc: "2.0",
      id: 4,
      result: { configOptions: [{ id: "effort", currentValue: "high" }] },
    });

    receive(modeReply("plan"));

    invocation.inputProtocol.cancel?.((message) => sent.push(message));

    expect(sent.at(-1)).toMatchObject({
      method: "session/cancel",
      params: { sessionId: "sess-1" },
    });

    const cancelled = JSON.stringify({
      jsonrpc: "2.0",
      id: 6,
      result: { stopReason: "cancelled" },
    });

    invocation.inputProtocol.receiveCancellation?.(cancelled, (message) => sent.push(message));
    expect(closed).toBe(true);
  });

  it("allows only registered native tools and rejects unknown host requests", () => {
    const sent: unknown[] = [];

    const invocation = openCodeAcpConversation({
      ...baseRequest,
      access: "workspace-write",
      nativeTools: { command: "node", args: ["/stdio.cjs", "/tool.sock"] },
      nativeToolNames: ["save_scheduled_result"],
    });

    invocation.inputProtocol.start(
      (message) => sent.push(message),
      () => {},
    );

    const receive = (message: unknown) => invocation.inputProtocol.receive(JSON.stringify(message));

    const permission = (id: number, sessionId: string, name: string) => ({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId: "call-1", name },
        options: [{ optionId: "allow", kind: "allow_once" }],
      },
    });

    const expectDenied = (id: number, sessionId: string, name: string) => {
      receive(permission(id, sessionId, name));

      expect(sent.at(-1)).toEqual({
        jsonrpc: "2.0",
        id,
        result: { outcome: { outcome: "cancelled" } },
      });
    };

    expectDenied(90, "sess-1", "vibestar_save_scheduled_result");
    receive(initialize());
    receive(session());
    expectDenied(91, "sess-1", "vibestar_save_scheduled_result");
    receive(modelReply("opencode-go/deepseek-v4.1-flash", "high"));

    receive({
      jsonrpc: "2.0",
      id: 4,
      result: { configOptions: [{ id: "effort", currentValue: "high" }] },
    });

    receive(modeReply("build"));

    expectDenied(92, "different-session", "vibestar_save_scheduled_result");
    expectDenied(93, "sess-1", "vibestar_other_save_scheduled_result");
    expectDenied(94, "sess-1", "save_scheduled_result");
    receive(permission(99, "sess-1", "vibestar_save_scheduled_result"));

    expect(sent.at(-1)).toMatchObject({
      id: 99,
      result: { outcome: { outcome: "selected", optionId: "allow" } },
    });

    receive({
      jsonrpc: "2.0",
      id: 100,
      method: "session/request_permission",
      params: {
        sessionId: "sess-1",
        toolCall: { toolCallId: "call-2", name: "bash" },
        options: [{ optionId: "allow", kind: "allow_once" }],
      },
    });

    expect(sent.at(-1)).toMatchObject({ id: 100, result: { outcome: { outcome: "cancelled" } } });

    receive({ jsonrpc: "2.0", id: 101, method: "fs/read_text_file", params: {} });

    expect(sent.at(-1)).toMatchObject({
      id: 101,
      error: { code: -32601 },
    });
  });

  it("rejects an unavailable model instead of substituting another", () => {
    const invocation = openCodeAcpConversation(baseRequest);
    const send = vi.fn();
    invocation.inputProtocol.start(send, () => {});

    const receive = (message: unknown) => invocation.inputProtocol.receive(JSON.stringify(message));

    receive(initialize());
    receive(session());

    expect(() => receive(modelReply("opencode-go/other-model", "high"))).toThrowError(
      expect.objectContaining({ kind: "model" }),
    );
  });

  it("adds shared-computer directories to session setup when advertised", () => {
    const sent: unknown[] = [];

    const invocation = openCodeAcpConversation({
      ...baseRequest,
      sharedComputer: true,
      access: "workspace-write",
    });

    invocation.inputProtocol.start(
      (message) => sent.push(message),
      () => {},
    );

    invocation.inputProtocol.receive(JSON.stringify(initialize()));

    expect(sent[2]).toMatchObject({
      method: "session/new",
      params: {
        additionalDirectories: ["/mnt/vibestar-shared", "/mnt/vibestar-computer"],
      },
    });
  });

  it("normalizes OpenCode tool updates with locations and output", () => {
    const invocation = openCodeAcpConversation(baseRequest);

    invocation.inputProtocol.start(
      () => {},
      () => {},
    );

    const receive = (message: unknown) => invocation.inputProtocol.receive(JSON.stringify(message));

    receive(initialize());
    receive(session());
    receive(modelReply("opencode-go/deepseek-v4.1-flash", "high"));

    receive({
      jsonrpc: "2.0",
      id: 4,
      result: { configOptions: [{ id: "effort", currentValue: "high" }] },
    });

    receive(modeReply("plan"));

    const update = (value: object) =>
      invocation.normalize({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "sess-1", update: value },
      });

    expect(
      update({
        sessionUpdate: "tool_call",
        toolCallId: "call-read",
        name: "read",
        kind: "read",
        status: "in_progress",
        locations: [{ path: "/workspace/source.ts" }],
        rawInput: { path: "source.ts" },
      })[0],
    ).toMatchObject({
      kind: "file.read",
      data: { path: "/workspace/source.ts", tool: "read" },
    });

    expect(
      update({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-shell",
        name: "shell",
        kind: "execute",
        status: "completed",
        rawInput: { command: "npm test" },
        content: [{ type: "content", content: { type: "text", text: "passed" } }],
      })[0],
    ).toMatchObject({
      kind: "command.finished",
      data: { command: "npm test", stdout: "passed" },
    });
  });

  it("surfaces rate-limit errors distinctly", () => {
    const invocation = openCodeAcpConversation(baseRequest);

    invocation.inputProtocol.start(
      () => {},
      () => {},
    );

    const receive = (message: unknown) => invocation.inputProtocol.receive(JSON.stringify(message));

    receive(initialize());
    receive(session());
    receive(modelReply("opencode-go/deepseek-v4.1-flash", "high"));

    receive({
      jsonrpc: "2.0",
      id: 4,
      result: { configOptions: [{ id: "effort", currentValue: "high" }] },
    });

    receive(modeReply("plan"));

    expect(() =>
      receive({
        jsonrpc: "2.0",
        id: 6,
        error: { code: -32000, message: "429 rate limit exceeded" },
      }),
    ).toThrowError(expect.objectContaining({ kind: "rate_limit" }));
  });

  it("requires protocol version 1", () => {
    const invocation = openCodeAcpConversation(baseRequest);

    invocation.inputProtocol.start(
      () => {},
      () => {},
    );

    expect(() =>
      invocation.inputProtocol.receive(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 2 } }),
      ),
    ).toThrowError(/Unsupported OpenCode ACP protocol version/);
  });

  it("rejects a malformed session response", () => {
    const invocation = openCodeAcpConversation(baseRequest);

    invocation.inputProtocol.start(
      () => {},
      () => {},
    );

    const receive = (message: unknown) => invocation.inputProtocol.receive(JSON.stringify(message));
    receive(initialize());

    expect(() => receive({ jsonrpc: "2.0", id: 2, result: {} })).toThrowError(
      expect.objectContaining({ kind: "provider_failed" }),
    );
  });
});
