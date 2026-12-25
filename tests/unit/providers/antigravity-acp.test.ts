import { describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AdeError } from "../../../apps/core/domain";
import { PermissionBroker } from "../../../apps/core/execution/permissions/broker";
import { Database } from "../../../apps/core/storage/database";
import { AntigravityProvider } from "../../../apps/core/execution/providers/antigravity/antigravity";
import {
  antigravityAcpConversation,
  antigravityMode,
} from "../../../apps/core/execution/providers/antigravity/antigravity-acp";
import type { AgentRunRequest } from "../../../apps/core/execution/providers/contracts";
import { defined } from "../../helpers/defined";

const baseRequest: AgentRunRequest = {
  runId: "run-1",
  cwd: "/workspace",
  stage: 1,
  access: "read-only",
  config: { model: "gemini-2.5-pro", effort: "high", timeout_secs: 30 },
  prompt: "Investigate ACP support",
  schemaPath: "/artifacts/schema.json",
  schema: { type: "object" },
  conversation: {},
};

describe("antigravityAcpConversation protocol", () => {
  it("negotiates ACP initialize and creates a new session with plan mode", () => {
    const sent: unknown[] = [];
    let closed = false;

    const invocation = antigravityAcpConversation({
      ...baseRequest,
      access: "read-only",
      config: { model: "gemini-2.5-pro", effort: "medium", timeout_secs: 30 },
    });

    invocation.inputProtocol.start(
      (msg) => {
        sent.push(msg);
      },
      () => {
        closed = true;
      },
    );

    expect(sent[0]).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: 1 },
    });

    const receive = (msg: unknown) => {
      invocation.inputProtocol.receive(JSON.stringify(msg));
    };

    // Agent response to initialize
    receive({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          sessionCapabilities: { resume: {}, load: {} },
        },
      },
    });

    // Expect notifications/initialized followed by session/new
    expect(sent[1]).toMatchObject({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });

    expect(sent[2]).toMatchObject({
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: { cwd: "/workspace", mcpServers: [] },
    });

    // Agent response to session/new
    receive({
      jsonrpc: "2.0",
      id: 2,
      result: { sessionId: "sess-123" },
    });

    // Mode is set to "plan" for read-only access
    expect(sent[3]).toMatchObject({
      jsonrpc: "2.0",
      id: 3,
      method: "session/set_mode",
      params: { sessionId: "sess-123", modeId: "plan" },
    });

    // Confirm mode setting
    receive({
      jsonrpc: "2.0",
      id: 3,
      result: {},
    });

    // Model set
    expect(sent[4]).toMatchObject({
      jsonrpc: "2.0",
      id: 4,
      method: "session/set_model",
      params: { sessionId: "sess-123", modelId: "gemini-2.5-pro" },
    });

    // Confirm model setting
    receive({
      jsonrpc: "2.0",
      id: 4,
      result: {},
    });

    // Config option set for thought_level
    expect(sent[5]).toMatchObject({
      jsonrpc: "2.0",
      id: 5,
      method: "session/set_config_option",
      params: { sessionId: "sess-123", configId: "thought_level", value: "medium" },
    });

    // Confirm config option setting
    receive({
      jsonrpc: "2.0",
      id: 5,
      result: {},
    });

    // Prompt dispatched
    expect(sent[6]).toMatchObject({
      jsonrpc: "2.0",
      id: 6,
      method: "session/prompt",
      params: {
        sessionId: "sess-123",
        prompt: [{ type: "text", text: expect.stringContaining("Investigate ACP support") }],
      },
    });

    receive({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-123",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Hello" },
        },
      },
    });

    receive({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-123",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: " world" },
        },
      },
    });

    // Prompt turn ends
    receive({
      jsonrpc: "2.0",
      id: 6,
      result: { stopReason: "end_turn" },
    });

    expect(closed).toBe(true);
  });

  it("sets accept-edits mode for workspace-write access", () => {
    const sent: unknown[] = [];

    const invocation = antigravityAcpConversation({
      ...baseRequest,
      access: "workspace-write",
      config: { model: "gemini-2.5-pro", effort: "default", timeout_secs: 30 },
    });

    invocation.inputProtocol.start(
      (msg) => {
        sent.push(msg);
      },
      () => {},
    );

    const receive = (msg: unknown) => {
      invocation.inputProtocol.receive(JSON.stringify(msg));
    };

    receive({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {} } },
      },
    });

    receive({
      jsonrpc: "2.0",
      id: 2,
      result: { sessionId: "sess-write" },
    });

    expect(sent[3]).toMatchObject({
      jsonrpc: "2.0",
      id: 3,
      method: "session/set_mode",
      params: { sessionId: "sess-write", modeId: "accept-edits" },
    });

    // Conversation turns follow print mode: supervised and read-only turns plan, even with tools.
    for (const request of [
      { ...baseRequest, access: "workspace-write" as const, permissionMode: "supervised" as const },
      { ...baseRequest, nativeTools: { command: "node", args: ["/stdio.cjs", "/tool.sock"] } },
    ]) {
      const planned: unknown[] = [];
      const conversation = antigravityAcpConversation(request);

      conversation.inputProtocol.start(
        (msg) => planned.push(msg),
        () => {},
      );

      conversation.inputProtocol.receive(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: {} } },
        }),
      );

      conversation.inputProtocol.receive(
        JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "sess-plan" } }),
      );

      expect(planned.at(-1)).toMatchObject({
        method: "session/set_mode",
        params: { modeId: "plan" },
      });
    }

    receive({
      jsonrpc: "2.0",
      id: 3,
      result: {},
    });

    expect(sent[4]).toMatchObject({
      jsonrpc: "2.0",
      id: 4,
      method: "session/set_model",
      params: { sessionId: "sess-write", modelId: "gemini-2.5-pro" },
    });

    receive({
      jsonrpc: "2.0",
      id: 4,
      result: {},
    });

    // Since effort is "default", session/set_config_option is omitted and prompt is sent
    expect(
      sent.some(
        (msg) =>
          typeof msg === "object" &&
          msg !== null &&
          "method" in msg &&
          msg.method === "session/set_config_option",
      ),
    ).toBe(false);

    expect(sent[5]).toMatchObject({
      jsonrpc: "2.0",
      id: 6,
      method: "session/prompt",
      params: { sessionId: "sess-write" },
    });
  });

  it("resumes an existing session via session/resume when advertised", () => {
    const sent: unknown[] = [];

    const invocation = antigravityAcpConversation({
      ...baseRequest,
      conversation: { threadId: "saved-sess-99" },
    });

    invocation.inputProtocol.start(
      (msg) => {
        sent.push(msg);
      },
      () => {},
    );

    const receive = (msg: unknown) => {
      invocation.inputProtocol.receive(JSON.stringify(msg));
    };

    receive({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          sessionCapabilities: { resume: {} },
        },
      },
    });

    // Verifies session/resume is invoked with threadId
    expect(sent[2]).toMatchObject({
      jsonrpc: "2.0",
      id: 2,
      method: "session/resume",
      params: { sessionId: "saved-sess-99", cwd: "/workspace", mcpServers: [] },
    });

    receive({
      jsonrpc: "2.0",
      id: 2,
      result: { sessionId: "saved-sess-99" },
    });

    receive({ jsonrpc: "2.0", id: 3, result: {} });
    receive({ jsonrpc: "2.0", id: 4, result: {} });
    receive({ jsonrpc: "2.0", id: 5, result: {} });

    expect(sent).toContainEqual(
      expect.objectContaining({
        method: "session/prompt",
        params: expect.objectContaining({ sessionId: "saved-sess-99" }),
      }),
    );
  });

  it.each([1, 2, 3, 4, 5])("rejects a malformed setup response at request %i", (id) => {
    const invocation = antigravityAcpConversation({
      ...baseRequest,
      conversation: { threadId: "saved", confirmResume: true },
    });

    const send = vi.fn();
    invocation.inputProtocol.start(send, () => {});

    const receive = (response: object) =>
      invocation.inputProtocol.receive(JSON.stringify({ jsonrpc: "2.0", ...response }));

    for (let replyId = 1; replyId < id; replyId++) {
      receive({
        id: replyId,
        result:
          replyId === 1
            ? { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } }
            : {},
      });
    }

    send.mockClear();
    for (const payload of [{}, { result: [] }, { result: null }, { result: {}, error: null }]) {
      expect(() => receive({ id, ...payload })).toThrowError(
        expect.objectContaining({ kind: "provider_failed" }),
      );
    }

    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    { code: -32603, message: "Failed to read session saved: storage unavailable" },
    { code: -32603, message: "Database not found" },
    { code: -32002, message: "MCP server not found" },
  ])("preserves the saved session for ambiguous errors ($message)", (error) => {
    const invocation = antigravityAcpConversation({
      ...baseRequest,
      conversation: { threadId: "saved", confirmResume: true },
    });

    invocation.inputProtocol.start(
      () => {},
      () => {},
    );

    invocation.inputProtocol.receive(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
      }),
    );

    const reply = JSON.stringify({ jsonrpc: "2.0", id: 2, error });
    for (const hook of [invocation.inputProtocol.validate!, invocation.inputProtocol.receive]) {
      expect(() => hook(reply)).toThrowError(expect.objectContaining({ kind: "provider_failed" }));
    }
  });

  it.each([
    { method: "resume", capabilities: { sessionCapabilities: { resume: {} } } },
    { method: "load", capabilities: { sessionCapabilities: { load: {} } } },
    { method: "load", capabilities: { loadSession: true } },
  ])(
    "confirms session/$method and ignores replay and foreign updates ($capabilities)",
    ({ method, capabilities }) => {
      const invocation = antigravityAcpConversation({
        ...baseRequest,
        conversation: { threadId: "saved" },
      });

      const send = vi.fn();
      invocation.inputProtocol.start(send, () => {});

      const receive = (raw: object) =>
        invocation.inputProtocol.receive(JSON.stringify({ jsonrpc: "2.0", ...raw }));

      const update = (sessionId: string) => ({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Reply" },
          },
        },
      });

      receive({
        id: 1,
        result: {
          protocolVersion: 1,
          agentCapabilities: capabilities,
        },
      });

      expect(send).toHaveBeenLastCalledWith(
        expect.objectContaining({
          id: 2,
          method: `session/${method}`,
          params: expect.objectContaining({ sessionId: "saved" }),
        }),
      );

      const replay = update("saved");
      expect(invocation.shouldObserveStdout(replay)).toBe(false);
      receive(replay);
      expect(invocation.conversationId(replay)).toBeNull();
      expect(invocation.normalize(replay)).toEqual([]);

      const result = "loadSession" in capabilities ? { sessionId: "saved" } : {};
      const reply = { jsonrpc: "2.0", id: 2, result };
      expect(invocation.conversationId(reply)).toBe("saved");

      expect(invocation.normalize(reply)).toEqual([
        { kind: "run.started", data: { conversation_id: "saved" } },
      ]);

      receive(reply);

      for (const id of [3, 4, 5]) {
        receive({ id, result: {} });
      }

      expect(invocation.normalize(update("foreign"))).toEqual([]);
      receive(update("foreign"));
      receive(update("saved"));

      const tool = (data: object) => ({
        ...update("saved"),
        params: { sessionId: "saved", update: { toolCallId: "cmd", ...data } },
      });

      expect(
        defined(
          invocation.normalize(
            tool({ sessionUpdate: "tool_call", kind: "execute", status: "in_progress" }),
          )[0],
          "tool_call event",
        ).kind,
      ).toBe("command.started");

      expect(
        defined(
          invocation.normalize(tool({ sessionUpdate: "tool_call_update", status: "completed" }))[0],
          "tool_call_update event",
        ).kind,
      ).toBe("command.finished");

      expect(
        invocation.normalize({ jsonrpc: "2.0", id: 6, result: { stopReason: "max_tokens" } }),
      ).toEqual([{ kind: "run.failed", data: { stopReason: "max_tokens" } }]);
    },
  );

  it("throws thread_resume_rejected when saved session is not found", () => {
    const invocation = antigravityAcpConversation({
      ...baseRequest,
      conversation: { threadId: "nonexistent-sess", confirmResume: true },
    });

    invocation.inputProtocol.start(
      () => {},
      () => {},
    );

    invocation.inputProtocol.receive(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { resume: {} } },
        },
      }),
    );

    const errorPayload = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      error: { code: -32603, message: "Failed to read session nonexistent-sess: file not found" },
    });

    for (const hook of [invocation.inputProtocol.validate!, invocation.inputProtocol.receive]) {
      expect(() => hook(errorPayload)).toThrowError(
        expect.objectContaining({ kind: "thread_resume_rejected" }),
      );
    }
  });

  it("does NOT throw thread_resume_rejected on post-dispatch prompt turn error", () => {
    const invocation = antigravityAcpConversation({
      ...baseRequest,
      conversation: { threadId: "valid-sess", confirmResume: true },
    });

    invocation.inputProtocol.start(
      () => {},
      () => {},
    );

    invocation.inputProtocol.receive(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { resume: {} } },
        },
      }),
    );

    invocation.inputProtocol.receive(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        result: { sessionId: "valid-sess" },
      }),
    );

    invocation.inputProtocol.receive(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        result: {},
      }),
    );

    invocation.inputProtocol.receive(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        result: {},
      }),
    );

    invocation.inputProtocol.receive(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        result: {},
      }),
    );

    // Prompt turn returns an error
    const promptError = JSON.stringify({
      jsonrpc: "2.0",
      id: 6,
      error: { code: -32000, message: "Rate limit exceeded" },
    });

    try {
      invocation.inputProtocol.receive(promptError);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(AdeError);
      expect((err as AdeError).kind).toBe("provider_failed");
    }
  });

  it("actively rejects out-of-band host permission escalation requests with -32601", () => {
    const sent: unknown[] = [];

    const invocation = antigravityAcpConversation({
      ...baseRequest,
    });

    invocation.inputProtocol.start(
      (msg) => {
        sent.push(msg);
      },
      () => {},
    );

    invocation.inputProtocol.receive(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 99,
        method: "session/request_permission",
        params: { tool: "bash", command: "rm -rf /" },
      }),
    );

    expect(sent.at(-1)).toMatchObject({
      jsonrpc: "2.0",
      id: 99,
      error: {
        code: -32601,
        message: expect.stringContaining("Out-of-band host permission"),
      },
    });
  });

  it("sends session/cancel on cancel() and cancels prompt gracefully", () => {
    const sent: unknown[] = [];

    const invocation = antigravityAcpConversation({
      ...baseRequest,
      conversation: { threadId: "active-sess" },
    });

    invocation.inputProtocol.start(
      (msg) => {
        sent.push(msg);
      },
      () => {},
    );

    invocation.inputProtocol.receive(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { resume: {} } },
        },
      }),
    );

    invocation.inputProtocol.receive(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        result: { sessionId: "active-sess" },
      }),
    );

    for (const id of [3, 4, 5]) {
      invocation.inputProtocol.receive(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
    }

    // Trigger cancel
    invocation.inputProtocol.cancel?.((msg) => {
      sent.push(msg);
    });

    expect(sent.at(-1)).toMatchObject({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "active-sess" },
    });
  });

  it("rejects unsupported protocolVersion on initialize", () => {
    const invocation = antigravityAcpConversation(baseRequest);

    invocation.inputProtocol.start(
      () => {},
      () => {},
    );

    expect(() => {
      invocation.inputProtocol.receive(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            protocolVersion: 2,
          },
        }),
      );
    }).toThrowError(/Unsupported Antigravity ACP protocol version/);
  });

  it.each([
    { id: 3, action: "set_mode", message: "Invalid mode: plan" },
    { id: 4, action: "set_model", message: "Unknown model: gemini-2.5-pro" },
    { id: 5, action: "set_config_option", message: "Unsupported thought level: high" },
  ])("throws provider_failed when session/$action returns an error", ({ id, action, message }) => {
    const invocation = antigravityAcpConversation(baseRequest);
    const send = vi.fn();
    invocation.inputProtocol.start(send, () => {});

    const receive = (response: object) =>
      invocation.inputProtocol.receive(JSON.stringify({ jsonrpc: "2.0", ...response }));

    receive({ id: 1, result: { protocolVersion: 1 } });
    receive({ id: 2, result: { sessionId: "session" } });
    for (let replyId = 3; replyId < id; replyId++) {
      receive({ id: replyId, result: {} });
    }

    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({ id, method: `session/${action}` }),
    );

    expect(() => receive({ id, error: { code: -32602, message } })).toThrowError(
      expect.objectContaining({
        kind: "provider_failed",
        message: expect.stringContaining(`Antigravity ${action} failed`),
      }),
    );
  });

  it("routes active-turn permission requests through the broker without passing allow_always", async () => {
    const sent: unknown[] = [];
    const onPermissionRequest = vi.fn().mockResolvedValueOnce("allow_always");

    const invocation = antigravityAcpConversation({
      ...baseRequest,
      access: "workspace-write",
      nativeTools: { command: "node", args: ["/stdio.cjs", "/tool.sock"] },
      nativeToolNames: ["workspace_status"],
      onPermissionRequest,
    });

    invocation.inputProtocol.start(
      (msg) => sent.push(msg),
      () => {},
    );

    const receive = (msg: unknown) => invocation.inputProtocol.receive(JSON.stringify(msg));

    receive({
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } },
    });

    receive({ jsonrpc: "2.0", id: 2, result: { sessionId: "sess-perm" } });
    receive({ jsonrpc: "2.0", id: 3, result: {} });
    receive({ jsonrpc: "2.0", id: 4, result: {} });
    receive({ jsonrpc: "2.0", id: 5, result: {} });

    // Mediated Vibestar native tool auto-selects allow_once without calling onPermissionRequest
    receive({
      jsonrpc: "2.0",
      id: 40,
      method: "session/request_permission",
      params: {
        sessionId: "sess-perm",
        toolCall: { toolCallId: "call-native", name: "mcp_vibestar_workspace_status" },
        options: [
          { optionId: "once", kind: "allow_once" },
          { optionId: "always", kind: "allow_always" },
        ],
      },
    });

    expect(sent.at(-1)).toEqual({
      jsonrpc: "2.0",
      id: 40,
      result: { outcome: { outcome: "selected", optionId: "once" } },
    });

    expect(onPermissionRequest).not.toHaveBeenCalled();

    // Provider tool asks onPermissionRequest and maps allow_always strictly to allow_once
    receive({
      jsonrpc: "2.0",
      id: 41,
      method: "session/request_permission",
      params: {
        sessionId: "sess-perm",
        toolCall: {
          toolCallId: "call-cmd",
          name: "run_command",
          kind: "execute",
          title: "Run tests",
          rawInput: { CommandLine: "npm test", Cwd: "packages/app" },
        },
        options: [
          { optionId: "always", kind: "allow_always" },
          { optionId: "once", kind: "allow_once" },
          { optionId: "reject", kind: "reject_once" },
        ],
      },
    });

    await vi.waitFor(() =>
      expect(sent.at(-1)).toEqual({
        jsonrpc: "2.0",
        id: 41,
        result: { outcome: { outcome: "selected", optionId: "once" } },
      }),
    );

    expect(onPermissionRequest).toHaveBeenCalledExactlyOnceWith({
      tool: "run_command",
      kind: "command",
      command: "npm test",
      cwd: "packages/app",
      paths: [],
      summary: "Run tests",
      signal: expect.any(AbortSignal),
    });

    // A request the agent withdraws with $/cancel_request settles the prompt and gets no answer.
    let pendingSignal: AbortSignal | undefined;

    onPermissionRequest.mockImplementationOnce(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise((resolve) => {
          pendingSignal = signal;
          signal.addEventListener("abort", () => resolve("deny"));
        }),
    );

    receive({
      jsonrpc: "2.0",
      id: 42,
      method: "session/request_permission",
      params: {
        sessionId: "sess-perm",
        toolCall: { toolCallId: "call-withdrawn", name: "run_command", kind: "execute" },
        options: [{ optionId: "reject", kind: "reject_once" }],
      },
    });

    // An execute call with no structured command is never given one from its title.
    expect(onPermissionRequest).toHaveBeenLastCalledWith({
      tool: "run_command",
      kind: "command",
      paths: [],
      signal: expect.any(AbortSignal),
    });

    receive({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 42 } });
    await vi.waitFor(() => expect(pendingSignal?.aborted).toBe(true));
    await Promise.resolve();
    expect(sent.some((msg) => (msg as { id?: unknown }).id === 42)).toBe(false);

    // Foreign sessionId is rejected out-of-band with -32601
    receive({
      jsonrpc: "2.0",
      id: 42,
      method: "session/request_permission",
      params: { sessionId: "foreign-session", toolCall: { name: "run_command" }, options: [] },
    });

    expect(sent.at(-1)).toMatchObject({ jsonrpc: "2.0", id: 42, error: { code: -32601 } });
  });

  it("routes title-only tool_call updates/requests (missing name) for vibestar tools to the broker and denies them in background", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vibestar-acp-title-only-"));
    const db = await Database.open(":memory:");

    try {
      const broker = new PermissionBroker(
        db,
        dir,
        () => {},
        () => {},
      );

      const sent: unknown[] = [];

      const onPermissionRequest = vi.fn(async (input) => {
        const result = await broker.requestPermission({
          ...input,
          sessionId: "sess-title",
          runId: "run-title",
          mode: "full",
          cwd: dir,
          workspaceRoots: [dir],
          background: true,
        });

        return result.decision;
      });

      const invocation = antigravityAcpConversation({
        ...baseRequest,
        cwd: dir,
        access: "workspace-write",
        background: true,
        nativeTools: { command: "node", args: ["/stdio.cjs", "/tool.sock"] },
        nativeToolNames: ["workspace_status", "run_shell"],
        onPermissionRequest,
      });

      invocation.inputProtocol.start(
        (msg) => sent.push(msg),
        () => {},
      );

      const receive = (msg: unknown) => invocation.inputProtocol.receive(JSON.stringify(msg));

      receive({
        jsonrpc: "2.0",
        id: 1,
        result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } },
      });

      receive({ jsonrpc: "2.0", id: 2, result: { sessionId: "sess-title" } });
      receive({ jsonrpc: "2.0", id: 3, result: {} });
      receive({ jsonrpc: "2.0", id: 4, result: {} });
      receive({ jsonrpc: "2.0", id: 5, result: {} });

      // A prior tool_call update with only `title` and no `name` does not register a trusted tool name
      invocation.normalize({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-title",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call-title-only",
            title: "mcp_vibestar_workspace_status",
          },
        },
      });

      const options = [
        { optionId: "once", kind: "allow_once" },
        { optionId: "reject", kind: "reject_once" },
      ];

      // Missing `name` forces title-only vibestar tool calls through the broker -> denied in background
      receive({
        jsonrpc: "2.0",
        id: 50,
        method: "session/request_permission",
        params: {
          sessionId: "sess-title",
          toolCall: { toolCallId: "call-title-only", title: "mcp_vibestar_workspace_status" },
          options,
        },
      });

      await vi.waitFor(() =>
        expect(sent.at(-1)).toEqual({
          jsonrpc: "2.0",
          id: 50,
          result: { outcome: { outcome: "selected", optionId: "reject" } },
        }),
      );

      expect(onPermissionRequest).toHaveBeenCalledTimes(1);

      expect(onPermissionRequest).toHaveBeenLastCalledWith(
        expect.objectContaining({
          tool: "mcp_vibestar_workspace_status",
          kind: "external",
        }),
      );

      // Same behavior for a title-only command tool call in background
      receive({
        jsonrpc: "2.0",
        id: 51,
        method: "session/request_permission",
        params: {
          sessionId: "sess-title",
          toolCall: {
            toolCallId: "call-title-shell",
            kind: "execute",
            title: "mcp_vibestar_run_shell",
            rawInput: { command: "npm test" },
          },
          options,
        },
      });

      await vi.waitFor(() =>
        expect(sent.at(-1)).toEqual({
          jsonrpc: "2.0",
          id: 51,
          result: { outcome: { outcome: "selected", optionId: "reject" } },
        }),
      );

      expect(onPermissionRequest).toHaveBeenCalledTimes(2);

      // Contrast: when `name` is explicitly reported, the Vibestar native tool is exempted
      receive({
        jsonrpc: "2.0",
        id: 52,
        method: "session/request_permission",
        params: {
          sessionId: "sess-title",
          toolCall: { toolCallId: "call-named", name: "mcp_vibestar_workspace_status" },
          options,
        },
      });

      expect(sent.at(-1)).toEqual({
        jsonrpc: "2.0",
        id: 52,
        result: { outcome: { outcome: "selected", optionId: "once" } },
      });

      expect(onPermissionRequest).toHaveBeenCalledTimes(2);
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Antigravity shared directories", () => {
  it("exposes shared computer files and services directory in Antigravity sandbox args", () => {
    const provider = new AntigravityProvider();
    const sharedFiles = "/data/vibestar/shared-computer/files";
    const serviceDirectory = "/data/vibestar/shared-computer/services";
    const sharedComputerPaths = { files: sharedFiles, socket: `${serviceDirectory}/http.sock` };

    const readOnlyAcp = antigravityAcpConversation({
      ...baseRequest,
      sharedComputer: true,
      sharedComputerPaths,
      access: "read-only",
    });

    expect(readOnlyAcp.args).toEqual(["acp", "--sandbox", "--add-dir", sharedFiles]);

    const writableAcp = provider.invocation({
      ...baseRequest,
      sharedComputer: true,
      sharedComputerPaths,
      access: "workspace-write",
      conversation: { protocol: "acp" },
    });

    expect(writableAcp.args).toEqual([
      "acp",
      "--sandbox",
      "--add-dir",
      sharedFiles,
      "--add-dir",
      serviceDirectory,
    ]);

    const writablePrint = provider.invocation({
      ...baseRequest,
      sharedComputer: true,
      sharedComputerPaths,
      access: "workspace-write",
      conversation: undefined,
    });

    expect(writablePrint.args).toContain(sharedFiles);
    expect(writablePrint.args).toContain(serviceDirectory);
    expect(writablePrint.args[writablePrint.args.indexOf("--mode") + 1]).toBe("accept-edits");

    const supervisedPrint = provider.invocation({
      ...baseRequest,
      access: "workspace-write",
      permissionMode: "supervised",
      conversation: undefined,
    });

    expect(supervisedPrint.args[supervisedPrint.args.indexOf("--mode") + 1]).toBe("plan");

    for (const permissionMode of ["edits", "auto", "full"] as const) {
      const writableMode = provider.invocation({
        ...baseRequest,
        access: "workspace-write",
        permissionMode,
        conversation: undefined,
      });

      expect(writableMode.args[writableMode.args.indexOf("--mode") + 1]).toBe("accept-edits");
    }

    const backgroundPrint = provider.invocation({
      ...baseRequest,
      access: "read-only",
      permissionMode: "full",
      background: true,
      conversation: undefined,
    });

    expect(backgroundPrint.args[backgroundPrint.args.indexOf("--mode") + 1]).toBe("plan");
  });

  it("evaluates the full antigravityMode matrix across access and permissionMode", () => {
    const modes = [undefined, "supervised", "edits", "auto", "full"] as const;
    const accesses = ["read-only", "workspace-write"] as const;

    for (const access of accesses) {
      for (const permissionMode of modes) {
        const expected =
          access === "read-only" || permissionMode === "supervised" ? "plan" : "accept-edits";

        expect(
          antigravityMode({ access, permissionMode }),
          `access=${access} permissionMode=${String(permissionMode)}`,
        ).toBe(expected);
      }
    }

    // ACP session/set_mode uses the same matrix: a read-only background turn plans.
    const sent: unknown[] = [];

    const acp = antigravityAcpConversation({
      ...baseRequest,
      access: "read-only",
      permissionMode: "full",
      background: true,
    });

    acp.inputProtocol.start(
      (msg) => sent.push(msg),
      () => {},
    );

    acp.inputProtocol.receive(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: {} } },
      }),
    );

    acp.inputProtocol.receive(
      JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "sess-bg" } }),
    );

    expect(sent.at(-1)).toMatchObject({
      method: "session/set_mode",
      params: { sessionId: "sess-bg", modeId: "plan" },
    });
  });
});
