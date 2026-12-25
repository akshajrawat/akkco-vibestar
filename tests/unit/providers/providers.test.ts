import { it, expect } from "vitest";

import { CodexProvider } from "../../../apps/core/execution/providers/codex/codex";
import { AntigravityProvider } from "../../../apps/core/execution/providers/antigravity/antigravity";
import { defined } from "../../helpers/defined";

const codex = new CodexProvider();
const agy = new AntigravityProvider();

it("normalizes official Codex JSONL and conversation identity", () => {
  expect(
    defined(
      codex.normalize({
        type: "item.started",
        item: { type: "command_execution", command: "git status" },
      })[0],
      "command_execution started event",
    ).kind,
  ).toBe("command.started");

  expect(
    defined(
      codex.normalize({
        type: "item.completed",
        item: { type: "file_change" },
      })[0],
      "file_change completed event",
    ).kind,
  ).toBe("file.changed");

  expect(
    defined(codex.normalize({ type: "turn.failed", error: "quota" })[0], "failed event").kind,
  ).toBe("run.failed");

  expect(codex.conversationId({ thread_id: "thread" })).toBe("thread");

  expect(
    codex.result({
      type: "item.completed",
      item: { type: "agent_message", text: '{"goal":"x"}' },
    }),
  ).toEqual({ goal: "x" });
});

it("normalizes observed Antigravity event envelopes and nested output", () => {
  expect(
    agy.normalize({
      event: "step_update",
      step_update: { step_type: "user_input", state: "DONE" },
    }),
  ).toEqual([]);

  expect(
    defined(agy.normalize({ event: "init", init: { model: "chosen" } })[0], "init event").kind,
  ).toBe("run.started");

  expect(
    defined(
      agy.normalize({
        event: "step_update",
        step_update: { step_type: "agent_response", text_delta: "plan" },
      })[0],
      "agent_response event",
    ).kind,
  ).toBe("message");

  const final = {
    event: "result",
    result: {
      status: "SUCCESS",
      conversation_id: "session",
      structured_output: { summary: "plan" },
    },
  };

  expect(agy.result(final)).toEqual({ summary: "plan" });
  expect(defined(agy.normalize(final)[0], "final event").kind).toBe("run.completed");

  expect(
    agy.normalize({
      event: "step_update",
      step_update: {
        step_type: "tool",
        tool_name: "run_command",
        step_index: 2,
        state: "ERROR",
        tool_info: {
          parameters: { CommandLine: "ls -la" },
          error: { message: "sandbox connection failed" },
        },
      },
    })[0],
  ).toMatchObject({
    kind: "command.finished",
    data: {
      status: "failed",
      stderr: "sandbox connection failed",
      command: "ls -la",
    },
  });

  expect(agy.conversationId(final)).toBe("session");

  expect(
    defined(
      agy.normalize({
        event: "result",
        result: { status: "ERROR", error: "quota" },
      })[0],
      "error result event",
    ).kind,
  ).toBe("run.failed");
});

it("does not disable real Antigravity plan mode or bypass permissions", () => {
  const request = {
    runId: "run",
    cwd: "/worktree",
    stage: 1,
    access: "read-only" as const,
    config: { model: "chosen", effort: "high", timeout_secs: 60 },
    prompt: "plan",
    schemaPath: "/artifact",
    schema: {},
  };

  const invocation = agy.invocation(request);

  expect(agy.invocation({ ...request, stage: 1, access: "workspace-write" }).args).toContain(
    "accept-edits",
  );

  expect(agy.invocation({ ...request, stage: 3 }).args).toContain("plan");
  expect(invocation.args).toContain("plan");
  expect(invocation.args).not.toContain("--disable-slash-commands");
  expect(invocation.args).not.toContain("--dangerously-skip-permissions");
  const args = codex.invocation({ ...request, stage: 2 }).args;
  expect(args).toContain("read-only");
  expect(args).not.toContain("--dangerously-bypass-approvals-and-sandbox");

  // One-shot exec never consults the broker, so it writes only in foreground full mode.
  const fullWrite = {
    ...request,
    stage: 1,
    access: "workspace-write",
    permissionMode: "full",
  } as const;

  expect(codex.invocation(fullWrite).args).toContain("workspace-write");
  expect(codex.invocation(fullWrite).args).toContain("sandbox_workspace_write.network_access=true");

  for (const permissionMode of ["supervised", "edits", "auto"] as const) {
    const args = codex.invocation({ ...fullWrite, permissionMode }).args;
    expect(args).toContain("read-only");
    expect(args).not.toContain("workspace-write");
  }

  expect(codex.invocation({ ...fullWrite, background: true }).args).toContain("read-only");
  expect(codex.invocation({ ...request, stage: 3 }).args).toContain("read-only");

  expect(codex.invocation({ ...request, stage: 2 }).args).toContain(
    "sandbox_workspace_write.network_access=false",
  );
});

it("sends complete Antigravity prompts as one stdin message and references the mounted schema", () => {
  const prompt = 'Quoted "context"\n第二行 🪐\n'.repeat(12000);

  const invocation = agy.invocation({
    runId: "run",
    cwd: "/worktree",
    stage: 1,
    access: "read-only",
    config: { model: "chosen", effort: "high", timeout_secs: 60 },
    prompt,
    schemaPath: "/artifacts/schema.json",
    schema: { type: "object" },
  });

  expect(invocation.args).toContain("--input-format");
  expect(invocation.args[invocation.args.indexOf("--input-format") + 1]).toBe("stream-json");

  expect(invocation.args[invocation.args.indexOf("--json-schema") + 1]).toBe(
    "/artifacts/schema.json",
  );

  expect(invocation.args).not.toContain("-p");
  expect(invocation.args).not.toContain(prompt);
  const input = "input" in invocation ? (invocation.input ?? "") : "";
  const lines = input.trimEnd().split("\n");
  expect(lines).toHaveLength(1);

  expect(JSON.parse(defined(lines[0], "first stdin line"))).toEqual({
    event: "user",
    message: { content: prompt },
  });
});

it("retains exact tool arguments and distinguishes provider aggregates from separately emitted command streams", () => {
  const command = defined(
    codex.normalize({
      type: "item.completed",
      item: {
        id: "command",
        type: "command_execution",
        command: "npm test",
        arguments: { cwd: "src" },
        aggregated_output: "provider aggregate",
        stderr: "explicit stderr",
        exit_code: 0,
      },
    })[0],
    "command event",
  );

  expect(command.data).toMatchObject({
    arguments: { cwd: "src" },
    output_source: "aggregate",
    stdout: "provider aggregate",
    stderr: "explicit stderr",
  });

  const read = agy.normalize({
    event: "step_update",
    step_update: {
      step_index: 1,
      step_type: "tool",
      state: "DONE",
      tool_info: {
        name: "view_file",
        parameters: { AbsolutePath: "source.ts", StartLine: 5 },
        output: "file contents",
      },
    },
  })[0];

  expect(read).toMatchObject({
    kind: "file.read",
    data: {
      tool: "view_file",
      path: "source.ts",
      arguments: { AbsolutePath: "source.ts", StartLine: 5 },
      output_source: "provider",
    },
  });
});

it("resumes only the explicit Antigravity conversation identity supplied by the owned chat", () => {
  const request = {
    runId: "chat",
    cwd: "/owned/task",
    stage: 1,
    access: "read-only" as const,
    config: { model: "chosen", effort: "high", timeout_secs: 60 },
    prompt: "hello",
    schemaPath: "/schema",
    schema: {},
    conversation: { threadId: "owned-conversation" },
  };

  expect(agy.invocation(request).args).toContain("--conversation");
  expect(agy.invocation(request).args).toContain("owned-conversation");
  expect(agy.invocation(request).args).not.toContain("--json-schema");
  expect(agy.invocation(request).args).not.toContain("--continue");
});

it("configures scheduled Codex turns with scoped native tools and without shell", () => {
  const invocation = codex.invocation({
    runId: "scheduled",
    cwd: "/worktree",
    stage: 0,
    access: "read-only",
    config: { model: "chosen", effort: "high", timeout_secs: 60 },
    prompt: "Check the target",
    schemaPath: "/schema.json",
    schema: {},
    background: true,
    conversation: {},
    nativeTools: { command: "node", args: ["/tmp/stdio.cjs", "/tmp/tool.sock"] },
  });

  expect(invocation).toMatchObject({ isolateProviderConfig: true });
  expect(invocation.args).toContain("features.shell_tool=false");
  expect(invocation.args).toContain("features.unified_exec=false");
  expect(invocation.args.join(" ")).toContain("mcp_servers.vibestar.command=");
  expect(invocation.args.join(" ")).toMatch(/mcp_servers\.vibestar\.args=.*\/tmp\/tool\.sock/);
});
