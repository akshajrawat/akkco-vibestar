import { describe, expect, it } from "vitest";

import { acpNormalize } from "../../../apps/core/execution/providers/acp/protocol";
import { defined } from "../../helpers/defined";

describe("acpNormalize", () => {
  it("normalizes agent message and thought chunks with nested content", () => {
    const msgEvents = acpNormalize({
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Streaming answer chunk" },
          messageId: "msg-1",
        },
      },
    });

    expect(msgEvents).toEqual([
      {
        kind: "message",
        data: {
          call_id: "msg-1",
          text_delta: "Streaming answer chunk",
        },
      },
    ]);

    const thoughtEvents = acpNormalize({
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Reflecting on options" },
        },
      },
    });

    expect(thoughtEvents).toEqual([
      {
        kind: "analysis.status",
        data: {
          text_delta: "Reflecting on options",
        },
      },
    ]);
  });

  it("normalizes tool calls and tool updates", () => {
    const toolCallEvents = acpNormalize({
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          name: "read_file",
          kind: "read",
          args: { Path: "/repo/package.json" },
        },
      },
    });

    expect(toolCallEvents[0]).toMatchObject({
      kind: "file.read",
      data: {
        call_id: "call-1",
        tool: "read_file",
        path: "/repo/package.json",
        status: "running",
      },
    });

    const toolDoneEvents = acpNormalize({
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-2",
          name: "run_command",
          kind: "execute",
          status: "completed",
          args: { CommandLine: "npm test" },
          output: "All tests passed",
          exitCode: 0,
        },
      },
    });

    expect(toolDoneEvents[0]).toMatchObject({
      kind: "command.finished",
      data: {
        call_id: "call-2",
        tool: "run_command",
        command: "npm test",
        status: "completed",
        stdout: "All tests passed",
        exit_code: 0,
      },
    });
  });

  it.each(["tool_call", "tool_call_update"])("maps command statuses for %s", (sessionUpdate) => {
    const normalize = (status: string) =>
      acpNormalize({
        method: "session/update",
        params: { update: { sessionUpdate, toolCallId: "cmd", kind: "execute", status } },
      });

    expect(normalize("pending")).toMatchObject([
      { kind: "command.output", data: { status: "pending" } },
    ]);

    expect(normalize("in_progress")).toMatchObject([
      { kind: "command.started", data: { status: "in_progress" } },
    ]);

    expect(normalize("completed")).toMatchObject([
      { kind: "command.finished", data: { status: "completed" } },
    ]);

    expect(normalize("failed")).toMatchObject([
      { kind: "command.finished", data: { status: "failed" } },
    ]);
  });

  it("excludes cancelled stopReason from run.completed", () => {
    const cancelledEvents = acpNormalize({
      jsonrpc: "2.0",
      id: 6,
      result: {
        stopReason: "cancelled",
      },
    });

    expect(cancelledEvents).toEqual([]);

    const completedEvents = acpNormalize({
      jsonrpc: "2.0",
      id: 6,
      result: {
        stopReason: "end_turn",
      },
    });

    expect(completedEvents).toHaveLength(1);
    expect(defined(completedEvents[0], "completed event").kind).toBe("run.completed");
  });

  it("normalizes tool calls with rawInput and tool updates with rawOutput", () => {
    const toolCallEvents = acpNormalize({
      method: "session/update",
      params: {
        sessionId: "sess-raw",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-raw-1",
          name: "write_file",
          kind: "edit",
          rawInput: { Path: "/repo/src/index.ts" },
        },
      },
    });

    expect(toolCallEvents[0]).toMatchObject({
      kind: "file.changed",
      data: {
        call_id: "call-raw-1",
        tool: "write_file",
        path: "/repo/src/index.ts",
      },
    });

    const toolDoneEvents = acpNormalize({
      method: "session/update",
      params: {
        sessionId: "sess-raw",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-raw-1",
          name: "write_file",
          status: "completed",
          rawOutput: "File written successfully",
        },
      },
    });

    expect(defined(toolDoneEvents[0], "tool done event").data).toMatchObject({
      stdout: "File written successfully",
    });
  });

  it("preserves standard ACP content on a completed command", () => {
    const update = {
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd",
      kind: "execute",
      status: "completed",
      content: [
        { type: "content", content: { type: "text", text: "Tests passed" } },
        { type: "terminal", terminalId: "terminal-1" },
        { type: "content", content: { type: "text", text: "Build passed" } },
      ],
    };

    const normalize = (fields = {}) =>
      acpNormalize({
        method: "session/update",
        params: { update: { ...update, ...fields } },
      });

    const expected = [{ kind: "command.finished", data: { stdout: "Tests passed\nBuild passed" } }];
    expect(normalize()).toMatchObject(expected);
    expect(normalize({ rawOutput: "Tests passed\nBuild passed" })).toMatchObject(expected);

    expect(normalize({ content: [], rawOutput: "Raw fallback" })).toMatchObject([
      { kind: "command.finished", data: { stdout: "Raw fallback" } },
    ]);
  });
});
