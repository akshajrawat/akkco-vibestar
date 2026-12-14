import { describe, expect, it, vi } from "vitest";

import {
  openCodeAcpConversation,
  openCodePermissionEnvironment,
} from "../../../apps/core/execution/providers/opencode/opencode-acp";
import type { AgentRunRequest } from "../../../apps/core/execution/providers/contracts";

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
    "Failed to read session missing-session: invalid JSON",
  ])("rejects an unusable saved session before dispatch (%s)", (message) => {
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

  it("launches with Vibestar's ask-first permission config and plan mode for read-only access", () => {
    const readOnly = openCodeAcpConversation(baseRequest);
    const config = JSON.parse(readOnly.env.OPENCODE_CONFIG_CONTENT);
    expect(readOnly.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");

    expect(config.permission).toEqual({
      bash: "ask",
      edit: "deny",
      webfetch: "ask",
      external_directory: "ask",
    });

    expect(config.agent.build.permission).toEqual(config.permission);
    expect(config.agent.plan.permission).toEqual(config.permission);

    const writable = openCodeAcpConversation({
      ...baseRequest,
      access: "workspace-write",
      nativeTools: { command: "node", args: ["/stdio.cjs", "/tool.sock"] },
    });

    expect(JSON.parse(writable.env.OPENCODE_CONFIG_CONTENT).permission.edit).toBe("ask");

    // Native tools no longer force build mode on a read-only turn.
    const nativeReadOnly = openCodeAcpConversation({
      ...baseRequest,
      nativeTools: { command: "node", args: ["/stdio.cjs", "/tool.sock"] },
    });

    const sent: Record<string, unknown>[] = [];

    nativeReadOnly.inputProtocol.start(
      (message) => sent.push(message as Record<string, unknown>),
      () => {},
    );

    const receive = (message: unknown) =>
      nativeReadOnly.inputProtocol.receive(JSON.stringify(message));

    receive(initialize());
    receive(session());
    receive(modelReply("opencode-go/deepseek-v4.1-flash", "high"));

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

    expect(sent.at(-1)).toMatchObject({ id: 5, params: { configId: "mode", value: "plan" } });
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

  it("never exempts tools by name and rejects unknown host requests", () => {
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
    // OpenCode allows MCP tools without asking, so a request naming a Vibestar tool is external.
    expectDenied(99, "sess-1", "vibestar_save_scheduled_result");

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
      sharedComputerPaths: {
        files: "/data/vibestar/shared-computer/files",
        socket: "/data/vibestar/shared-computer/services/http.sock",
      },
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
        additionalDirectories: [
          "/data/vibestar/shared-computer/files",
          "/data/vibestar/shared-computer/services",
        ],
      },
    });
  });

  it("asks the permission broker for provider tools and answers with one-time options", async () => {
    const sent: unknown[] = [];

    const onPermissionRequest = vi
      .fn()
      .mockResolvedValueOnce("allow_always")
      .mockResolvedValueOnce("deny");

    const invocation = openCodeAcpConversation({
      ...baseRequest,
      access: "workspace-write",
      onPermissionRequest,
    });

    invocation.inputProtocol.start(
      (message) => sent.push(message),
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

    receive(modeReply("build"));

    const options = [
      { optionId: "once", kind: "allow_once" },
      { optionId: "always", kind: "allow_always" },
      { optionId: "reject", kind: "reject_once" },
    ];

    for (const id of [200, 201]) {
      receive({
        jsonrpc: "2.0",
        id,
        method: "session/request_permission",
        params: {
          sessionId: "sess-1",
          toolCall: {
            toolCallId: `call-${id}`,
            title: "npm test",
            kind: "execute",
            rawInput: { command: "npm test" },
          },
          options,
        },
      });
    }

    await vi.waitFor(() =>
      expect(sent.slice(-2)).toEqual([
        { jsonrpc: "2.0", id: 200, result: { outcome: { outcome: "selected", optionId: "once" } } },
        {
          jsonrpc: "2.0",
          id: 201,
          result: { outcome: { outcome: "selected", optionId: "reject" } },
        },
      ]),
    );

    expect(onPermissionRequest).toHaveBeenCalledWith({
      tool: "npm test",
      kind: "command",
      command: "npm test",
      paths: [],
      summary: "npm test",
      signal: expect.any(AbortSignal),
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

  it("never selects allow_always even when allow_once is absent and fails closed on broker error", async () => {
    const sent: unknown[] = [];

    const onPermissionRequest = vi
      .fn()
      .mockResolvedValueOnce("allow_always")
      .mockRejectedValueOnce(new Error("broker down"));

    const invocation = openCodeAcpConversation({
      ...baseRequest,
      access: "workspace-write",
      onPermissionRequest,
    });

    invocation.inputProtocol.start(
      (message) => sent.push(message),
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

    receive(modeReply("build"));

    // Prior tool_call update supplies name and kind; permission request supplies locations
    invocation.normalize({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-tracked",
          name: "edit_file",
          kind: "edit",
        },
      },
    });

    // Only allow_always and reject_once offered: must cancel instead of selecting allow_always
    receive({
      jsonrpc: "2.0",
      id: 300,
      method: "session/request_permission",
      params: {
        sessionId: "sess-1",
        toolCall: {
          toolCallId: "call-tracked",
          locations: [{ path: "/workspace/tracked.ts" }],
          rawInput: {},
        },
        options: [
          { optionId: "always", kind: "allow_always" },
          { optionId: "reject", kind: "reject_once" },
        ],
      },
    });

    // Rejected onPermissionRequest promise also fails closed with cancelled
    receive({
      jsonrpc: "2.0",
      id: 301,
      method: "session/request_permission",
      params: {
        sessionId: "sess-1",
        toolCall: { toolCallId: "call-other", name: "bash", kind: "execute", rawInput: {} },
        options: [{ optionId: "once", kind: "allow_once" }],
      },
    });

    await vi.waitFor(() =>
      expect(sent.slice(-2)).toEqual([
        { jsonrpc: "2.0", id: 300, result: { outcome: { outcome: "cancelled" } } },
        { jsonrpc: "2.0", id: 301, result: { outcome: { outcome: "cancelled" } } },
      ]),
    );

    expect(onPermissionRequest).toHaveBeenNthCalledWith(1, {
      tool: "edit_file",
      kind: "edit",
      paths: ["/workspace/tracked.ts"],
      signal: expect.any(AbortSignal),
    });
  });

  it("withdraws a pending OpenCode permission prompt on $/cancel_request without answering", async () => {
    const sent: unknown[] = [];
    const signals = new Map<string, AbortSignal>();

    const onPermissionRequest = vi.fn(
      ({ tool, signal }: { tool: string; signal?: AbortSignal }) =>
        new Promise<"allow_once" | "deny">((resolve) => {
          if (signal) {
            signals.set(tool, signal);
            signal.addEventListener("abort", () => resolve("deny"));
          }
        }),
    );

    const invocation = openCodeAcpConversation({
      ...baseRequest,
      access: "workspace-write",
      onPermissionRequest,
    });

    invocation.inputProtocol.start(
      (message) => sent.push(message),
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

    receive(modeReply("build"));

    receive({
      jsonrpc: "2.0",
      id: 400,
      method: "session/request_permission",
      params: {
        sessionId: "sess-1",
        toolCall: {
          toolCallId: "call-400",
          name: "bash",
          kind: "execute",
          rawInput: { command: "sleep 5" },
        },
        options: [{ optionId: "once", kind: "allow_once" }],
      },
    });

    receive({
      jsonrpc: "2.0",
      id: 401,
      method: "session/request_permission",
      params: {
        sessionId: "sess-1",
        toolCall: { toolCallId: "call-401", name: "webfetch", rawInput: {} },
        options: [{ optionId: "once", kind: "allow_once" }],
      },
    });

    await vi.waitFor(() => expect(signals.size).toBe(2));

    receive({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 400 } });
    await vi.waitFor(() => expect(signals.get("bash")?.aborted).toBe(true));
    expect(signals.get("webfetch")?.aborted).toBe(false);
    await Promise.resolve();
    expect(sent.some((msg) => (msg as { id?: unknown }).id === 400)).toBe(false);
  });

  it("builds openCodePermissionEnvironment for read-only and workspace-write access", () => {
    const readOnlyEnv = openCodePermissionEnvironment("read-only");
    expect(readOnlyEnv.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");

    expect(JSON.parse(readOnlyEnv.OPENCODE_CONFIG_CONTENT)).toEqual({
      permission: {
        bash: "ask",
        edit: "deny",
        webfetch: "ask",
        external_directory: "ask",
      },
      agent: {
        build: {
          permission: { bash: "ask", edit: "deny", webfetch: "ask", external_directory: "ask" },
        },
        plan: {
          permission: { bash: "ask", edit: "deny", webfetch: "ask", external_directory: "ask" },
        },
      },
    });

    const writeEnv = openCodePermissionEnvironment("workspace-write");
    expect(writeEnv.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");

    expect(JSON.parse(writeEnv.OPENCODE_CONFIG_CONTENT)).toEqual({
      permission: {
        bash: "ask",
        edit: "ask",
        webfetch: "ask",
        external_directory: "ask",
      },
      agent: {
        build: {
          permission: { bash: "ask", edit: "ask", webfetch: "ask", external_directory: "ask" },
        },
        plan: {
          permission: { bash: "ask", edit: "ask", webfetch: "ask", external_directory: "ask" },
        },
      },
    });
  });
});
