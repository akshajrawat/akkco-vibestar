import { expect, it, vi } from "vitest";

import { codexConversation } from "../../../apps/core/execution/providers/codex/codex-conversation";
import { CodexProvider } from "../../../apps/core/execution/providers/codex/codex";
import { execute } from "../../../apps/core/execution/runtime/process";
import type { AgentRunRequest } from "../../../apps/core/execution/providers/contracts";
import { defined } from "../../helpers/defined";

const request: AgentRunRequest = {
  runId: "run",
  cwd: process.cwd(),
  stage: 1,
  access: "read-only",
  config: { model: "requested-model", effort: "low", timeout_secs: 10 },
  prompt: "hello",
  schemaPath: "/schema",
  schema: { type: "object" },
  conversation: {},
};

it.each([undefined, "saved-thread"])(
  "starts or resumes exactly one authorized chat turn (%s)",
  (threadId) => {
    const messages: Record<string, unknown>[] = [];
    let ended = false;
    const invocation = codexConversation({ ...request, conversation: { threadId } });
    expect(invocation.args).toContain("app-server");
    expect(invocation.isolateProviderConfig).toBe(true);

    invocation.inputProtocol.start(
      (message) => messages.push(message as Record<string, unknown>),
      () => {
        ended = true;
      },
    );

    expect(messages.map((message) => message.method)).toEqual(["initialize"]);
    invocation.inputProtocol.receive(JSON.stringify({ id: 0, result: {} }));

    expect(messages[2]).toMatchObject({
      method: threadId ? "thread/resume" : "thread/start",
      params: { cwd: request.cwd, sandbox: "read-only", approvalPolicy: "untrusted" },
    });

    expect(defined(messages[2], "thread start message").params).not.toHaveProperty("dynamicTools");

    invocation.inputProtocol.receive(
      JSON.stringify({ id: 1, result: { thread: { id: threadId || "real-thread" } } }),
    );

    expect(messages[3]).toMatchObject({
      method: "turn/start",
      params: {
        threadId: threadId || "real-thread",
        model: "requested-model",
        sandboxPolicy: { type: "readOnly" },
        input: [{ type: "text", text: "hello" }],
      },
    });

    expect(defined(messages[3], "turn start message").params).not.toHaveProperty("outputSchema");

    invocation.inputProtocol.receive(
      JSON.stringify({ method: "item/commandExecution/requestApproval", id: 99, params: {} }),
    );

    expect(messages.at(-1)).toEqual({ id: 99, result: { decision: "decline" } });

    invocation.inputProtocol.receive(
      JSON.stringify({ method: "item/tool/requestUserInput", id: 98, params: {} }),
    );

    expect(messages.at(-1)).toMatchObject({ id: 98, error: { code: -32601 } });

    invocation.inputProtocol.receive(
      JSON.stringify({ method: "turn/completed", params: { turn: { status: "completed" } } }),
    );

    expect(ended).toBe(true);
    const length = messages.length;

    invocation.inputProtocol.receive(
      JSON.stringify({ id: 1, result: { thread: { id: "another" } } }),
    );

    expect(messages).toHaveLength(length);
  },
);

it("streams official app-server events through existing persisted provider contracts", () => {
  const provider = new CodexProvider();
  expect(provider.conversationId({ id: 1, result: { thread: { id: "thread" } } })).toBe("thread");

  expect(
    provider.normalize({
      method: "item/agentMessage/delta",
      params: { itemId: "message", delta: "hello" },
    }),
  ).toMatchObject([{ kind: "message", data: { call_id: "message", text_delta: "hello" } }]);

  expect(
    provider.normalize({
      method: "item/completed",
      params: {
        item: {
          id: "command",
          type: "commandExecution",
          command: "npm test",
          exitCode: 1,
          status: "failed",
          aggregatedOutput: "assertion failure",
        },
      },
    }),
  ).toMatchObject([
    {
      kind: "command.finished",
      data: { exit_code: 1, stdout: "assertion failure", status: "failed" },
    },
  ]);

  expect(
    provider.result({
      method: "item/completed",
      params: { item: { type: "agentMessage", text: '{"summary":"hello"}' } },
    }),
  ).toEqual({ summary: "hello" });

  expect(
    defined(
      provider.normalize({
        method: "turn/completed",
        params: { turn: { status: "interrupted" } },
      })[0],
      "interrupted turn event",
    ).kind,
  ).toBe("run.failed");
});

it("fails closed on protocol errors and unknown turn outcomes", () => {
  const protocol = codexConversation(request).inputProtocol;

  protocol.start(
    () => {},
    () => {},
  );

  expect(() => protocol.receive('{"id":0,"error":{"message":"authentication revoked"}}')).toThrow(
    "authentication revoked",
  );

  protocol.receive('{"id":0,"result":{}}');
  protocol.receive('{"id":1,"result":{"thread":{"id":"thread"}}}');

  expect(() =>
    protocol.receive('{"method":"turn/completed","params":{"turn":{"status":"unknown"}}}'),
  ).toThrow("unknown turn outcome");
});

it("never dispatches a turn or starts a fallback when resume returns a different thread", () => {
  const messages: unknown[] = [];

  const protocol = codexConversation({
    ...request,
    conversation: { threadId: "saved" },
  }).inputProtocol;

  protocol.start(
    (message) => messages.push(message),
    () => {},
  );

  protocol.receive('{"id":0,"result":{}}');

  expect(() => protocol.receive('{"id":1,"result":{"thread":{"id":"foreign"}}}')).toThrow(
    "different thread",
  );

  expect(messages).toHaveLength(3);

  expect(messages).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ method: "turn/start" })]),
  );
});

it("keeps a provider's reported transport retry separate from a failed turn", () => {
  const provider = new CodexProvider();

  expect(
    provider.normalize({
      method: "error",
      params: { willRetry: true, error: { message: "Connection interrupted; retrying" } },
    }),
  ).toMatchObject([
    {
      kind: "analysis.status",
      data: { status: "retrying", text: "Connection interrupted; retrying" },
    },
  ]);

  expect(
    defined(
      provider.normalize({
        method: "error",
        params: { willRetry: false, error: { message: "Request failed" } },
      })[0],
      "error event",
    ).kind,
  ).toBe("run.failed");
});

it("keeps stdin open through the real process transport and closes after one completed turn", async () => {
  const conversation = codexConversation(request);
  const lines: string[] = [];

  const output = await execute({
    program: process.execPath,
    cwd: process.cwd(),
    timeoutMs: 5000,
    inputProtocol: conversation.inputProtocol,
    args: [
      "-e",
      `
      const readline=require('node:readline');
      readline.createInterface({input:process.stdin}).on('line',line=>{
        const r=JSON.parse(line);
        if(r.method==='initialize')console.log(JSON.stringify({id:r.id,result:{}}));
        else if(r.method==='thread/start')console.log(JSON.stringify({id:r.id,result:{thread:{id:'inert-thread'}}}));
        else if(r.method==='turn/start'){
          console.log(JSON.stringify({method:'item/agentMessage/delta',params:{itemId:'answer',delta:'hello'}}));
          console.log(JSON.stringify({method:'turn/completed',params:{turn:{status:'completed'}}}));
        }
      });
    `,
    ],
    onLine: (stream, line) => {
      if (stream === "stdout") {
        lines.push(line);
      }
    },
  });

  expect(output.code).toBe(0);
  expect(lines.some((line) => line.includes("hello"))).toBe(true);
});

it("counts only this turn's reported usage when a resumed thread has older totals", async () => {
  const { Database } = await import("../../../apps/core/storage/database");
  const { Usage } = await import("../../../apps/core/execution/output/usage");
  const db = await Database.open(":memory:");
  try {
    const usage = new Usage(db);

    usage.start("run", {
      viber_session_id: null,
      purpose: "chat",
      provider: "codex",
      model: "fixture",
      effort: "low",
    });

    const observe = (total: number, last: number) =>
      usage.observe("run", {
        method: "thread/tokenUsage/updated",
        params: { tokenUsage: { total: { inputTokens: total }, last: { inputTokens: last } } },
      });

    observe(1000, 12);
    observe(1007, 7);
    observe(1007, 7);

    expect(usage.list()[0]).toMatchObject({
      input_tokens: 19,
      output_tokens: null,
      total_tokens: null,
    });
  } finally {
    db.close();
  }
});

it("interrupts an owned app-server process during handshake without dispatching another turn", async () => {
  const controller = new AbortController();
  const messages: string[] = [];

  await expect(
    execute({
      program: process.execPath,
      cwd: process.cwd(),
      signal: controller.signal,
      timeoutMs: 5000,
      inputProtocol: codexConversation(request).inputProtocol,
      args: [
        "-e",
        `require('node:readline').createInterface({input:process.stdin}).on('line',line=>console.log(JSON.stringify({type:'handshake',received:JSON.parse(line).method})));`,
      ],
      onLine: (_stream, line) => {
        messages.push(line);
        controller.abort();
      },
    }),
  ).rejects.toThrow("Run cancelled");

  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain("initialize");
});

it("limits writable chat turns to the task workspace in both thread and turn policy", () => {
  const messages: Record<string, unknown>[] = [];

  const protocol = codexConversation({
    ...request,
    stage: 1,
    access: "workspace-write",
  }).inputProtocol;

  protocol.start(
    (message) => messages.push(message as Record<string, unknown>),
    () => {},
  );

  protocol.receive('{"id":0,"result":{}}');
  protocol.receive('{"id":1,"result":{"thread":{"id":"chat-fix"}}}');

  expect(messages[2]).toMatchObject({
    params: { sandbox: "workspace-write", approvalPolicy: "untrusted" },
  });

  expect(messages[3]).toMatchObject({
    params: {
      sandboxPolicy: { type: "workspaceWrite", writableRoots: [request.cwd], networkAccess: true },
    },
  });

  expect(defined(messages[3], "turn start message").params).not.toHaveProperty("outputSchema");
});

it.each(["item/started", "item/completed"])(
  "keeps %s user-message echoes out of tool activity",
  (method) => {
    expect(
      new CodexProvider().normalize({
        method,
        params: {
          item: { id: "user", type: "userMessage", content: [{ type: "text", text: "hi" }] },
        },
      }),
    ).toEqual([]);
  },
);

it("includes shared computer files and services directory in writable Codex invocations", () => {
  const sharedComputerPaths = {
    files: "/data/vibestar/shared-computer/files",
    socket: "/data/vibestar/shared-computer/services/http.sock",
  };

  const serviceDirectory = "/data/vibestar/shared-computer/services";

  const execInvocation = new CodexProvider().invocation({
    ...request,
    sharedComputer: true,
    sharedComputerPaths,
    access: "workspace-write",
    conversation: undefined,
  });

  expect(execInvocation.args).toContain(sharedComputerPaths.files);
  expect(execInvocation.args).toContain(serviceDirectory);

  const messages: Record<string, unknown>[] = [];

  const protocol = codexConversation({
    ...request,
    sharedComputer: true,
    sharedComputerPaths,
    access: "workspace-write",
  }).inputProtocol;

  protocol.start(
    (message) => messages.push(message as Record<string, unknown>),
    () => {},
  );

  protocol.receive('{"id":0,"result":{}}');
  protocol.receive('{"id":1,"result":{"thread":{"id":"chat-shared"}}}');

  expect(messages[3]).toMatchObject({
    params: {
      sandboxPolicy: {
        type: "workspaceWrite",
        writableRoots: [request.cwd, sharedComputerPaths.files, serviceDirectory],
        networkAccess: true,
      },
    },
  });
});

it.each([
  ["supervised", "untrusted", "workspace-write", "workspaceWrite"],
  ["edits", "untrusted", "workspace-write", "workspaceWrite"],
  ["auto", "on-request", "workspace-write", "workspaceWrite"],
  ["full", "untrusted", "danger-full-access", "dangerFullAccess"],
] as const)(
  "maps %s permissions to Codex approval and sandbox policy",
  (permissionMode, approvalPolicy, sandbox, sandboxType) => {
    const messages: Record<string, unknown>[] = [];

    const protocol = codexConversation({
      ...request,
      access: "workspace-write",
      permissionMode,
    }).inputProtocol;

    protocol.start(
      (message) => messages.push(message as Record<string, unknown>),
      () => {},
    );

    protocol.receive('{"id":0,"result":{}}');
    protocol.receive('{"id":1,"result":{"thread":{"id":"chat-mode"}}}');
    expect(messages[2]).toMatchObject({ params: { approvalPolicy, sandbox } });

    expect(messages[3]).toMatchObject({
      params: { approvalPolicy, sandboxPolicy: { type: sandboxType } },
    });
  },
);

it.each([
  ["read-only", "never", "read-only", true],
  ["workspace-write", "untrusted", "workspace-write", false],
] as const)(
  "runs a %s background Codex turn with approval policy %s and a %s sandbox",
  (access, approvalPolicy, sandbox, shellDisabled) => {
    const messages: Record<string, unknown>[] = [];

    const invocation = codexConversation({
      ...request,
      access,
      permissionMode: "edits",
      background: true,
    });

    invocation.inputProtocol.start(
      (message) => messages.push(message as Record<string, unknown>),
      () => {},
    );

    invocation.inputProtocol.receive('{"id":0,"result":{}}');
    expect(messages[2]).toMatchObject({ params: { approvalPolicy, sandbox, ephemeral: true } });
    expect(invocation.args.includes("features.shell_tool=false")).toBe(shellDisabled);
    expect(invocation.args).toContain("features.plugins=false");
  },
);

it("routes Codex command and patch approvals through the permission broker", async () => {
  const messages: Record<string, unknown>[] = [];

  const onPermissionRequest = vi
    .fn()
    .mockResolvedValueOnce("allow_session")
    .mockResolvedValueOnce("deny")
    .mockResolvedValueOnce("allow_once")
    .mockResolvedValueOnce("deny");

  const protocol = codexConversation({
    ...request,
    access: "workspace-write",
    permissionMode: "edits",
    onPermissionRequest,
  }).inputProtocol;

  protocol.start(
    (message) => messages.push(message as Record<string, unknown>),
    () => {},
  );

  protocol.receive('{"id":0,"result":{}}');
  protocol.receive('{"id":1,"result":{"thread":{"id":"chat-approval"}}}');

  protocol.receive(
    JSON.stringify({
      id: 10,
      method: "item/commandExecution/requestApproval",
      params: { command: "npm test", cwd: "/repo/packages/app", reason: "Run the tests" },
    }),
  );

  protocol.receive(
    JSON.stringify({
      id: 11,
      method: "execCommandApproval",
      params: { command: ["bash", "-lc", "rm -rf ~"] },
    }),
  );

  protocol.receive(
    JSON.stringify({
      id: 12,
      method: "applyPatchApproval",
      params: { fileChanges: { "src/index.ts": { type: "update" } } },
    }),
  );

  // A v2 file change whose item never named its paths reaches the broker with none.
  protocol.receive(
    JSON.stringify({
      id: 13,
      method: "item/fileChange/requestApproval",
      params: { itemId: "unknown-item" },
    }),
  );

  await vi.waitFor(() =>
    expect(messages.filter((message) => [10, 11, 12, 13].includes(message.id as number))).toEqual([
      { id: 10, result: { decision: "accept" } },
      { id: 11, result: { decision: "denied" } },
      { id: 12, result: { decision: "approved" } },
      { id: 13, result: { decision: "decline" } },
    ]),
  );

  expect(onPermissionRequest.mock.calls.map(([input]) => input)).toEqual([
    {
      tool: "command",
      kind: "command",
      command: "npm test",
      cwd: "/repo/packages/app",
      paths: [],
      summary: "Run the tests",
      signal: expect.any(AbortSignal),
    },
    {
      tool: "command",
      kind: "command",
      command: "rm -rf ~",
      paths: [],
      summary: "Run: rm -rf ~",
      signal: expect.any(AbortSignal),
    },
    {
      tool: "fileChange",
      kind: "edit",
      paths: ["src/index.ts"],
      summary: "Modify workspace files",
      signal: expect.any(AbortSignal),
    },
    {
      tool: "fileChange",
      kind: "edit",
      paths: [],
      summary: "Modify workspace files",
      signal: expect.any(AbortSignal),
    },
  ]);
});

it("unwraps only real shells' -c scripts from legacy Codex argv", async () => {
  const onPermissionRequest = vi.fn().mockResolvedValue("deny");

  const protocol = codexConversation({
    ...request,
    access: "workspace-write",
    permissionMode: "supervised",
    onPermissionRequest,
  }).inputProtocol;

  protocol.start(
    () => {},
    () => {},
  );

  protocol.receive('{"id":0,"result":{}}');
  protocol.receive('{"id":1,"result":{"thread":{"id":"chat-codex-argv"}}}');

  for (const [id, command] of [
    [40, ["/bin/bash", "-lc", "npm test"]],
    [41, ["python3", "-c", "import os"]],
    [42, ["env", "-c", "sudo id"]],
  ] as const) {
    protocol.receive(JSON.stringify({ id, method: "execCommandApproval", params: { command } }));
  }

  await vi.waitFor(() => expect(onPermissionRequest).toHaveBeenCalledTimes(3));

  expect(onPermissionRequest.mock.calls.map(([input]) => input.command)).toEqual([
    "npm test",
    "python3 -c 'import os'",
    "env -c 'sudo id'",
  ]);
});

it("maps item/fileChange/requestApproval, non-shell argv, allow_always, rejections, and cancellation", async () => {
  const messages: Record<string, unknown>[] = [];

  const onPermissionRequest = vi
    .fn()
    .mockResolvedValueOnce("allow_always")
    .mockResolvedValueOnce("allow_always")
    .mockRejectedValueOnce(new Error("Broker unavailable"));

  const protocol = codexConversation({
    ...request,
    access: "workspace-write",
    permissionMode: "supervised",
    onPermissionRequest,
  }).inputProtocol;

  protocol.start(
    (message) => messages.push(message as Record<string, unknown>),
    () => {},
  );

  protocol.receive('{"id":0,"result":{}}');
  protocol.receive('{"id":1,"result":{"thread":{"id":"chat-codex-map"}}}');

  protocol.receive(
    JSON.stringify({
      method: "item/started",
      params: {
        item: {
          type: "fileChange",
          id: "item-change",
          changes: [{ path: "/repo/config.json", kind: "update" }, { path: "/repo/new.ts" }],
        },
      },
    }),
  );

  protocol.receive(
    JSON.stringify({
      id: 20,
      method: "item/fileChange/requestApproval",
      params: { itemId: "item-change", grantRoot: "/repo", reason: "Update config file" },
    }),
  );

  protocol.receive(
    JSON.stringify({
      id: 21,
      method: "execCommandApproval",
      params: { command: ["git", "commit", "-m", "it's; sudo id", ""] },
    }),
  );

  protocol.receive(
    JSON.stringify({
      id: 22,
      method: "applyPatchApproval",
      params: { fileChanges: { "README.md": { type: "update" } } },
    }),
  );

  await vi.waitFor(() =>
    expect(messages.filter((message) => [20, 21, 22].includes(message.id as number))).toEqual([
      { id: 20, result: { decision: "accept" } },
      { id: 21, result: { decision: "approved" } },
      { id: 22, result: { decision: "denied" } },
    ]),
  );

  expect(onPermissionRequest.mock.calls.map(([input]) => input)).toEqual([
    {
      tool: "fileChange",
      kind: "edit",
      paths: ["/repo", "/repo/config.json", "/repo/new.ts"],
      summary: "Update config file",
      signal: expect.any(AbortSignal),
    },
    {
      tool: "command",
      kind: "command",
      command: "git commit -m 'it'\\''s; sudo id' ''",
      paths: [],
      summary: "Run: git commit -m 'it'\\''s; sudo id' ''",
      signal: expect.any(AbortSignal),
    },
    {
      tool: "fileChange",
      kind: "edit",
      paths: ["README.md"],
      summary: "Modify workspace files",
      signal: expect.any(AbortSignal),
    },
  ]);

  // A request Codex resolves on its own settles the pending prompt and is not answered.
  let pendingSignal: AbortSignal | undefined;

  onPermissionRequest.mockImplementationOnce(
    ({ signal }: { signal: AbortSignal }) =>
      new Promise((resolve) => {
        pendingSignal = signal;
        signal.addEventListener("abort", () => resolve("deny"));
      }),
  );

  protocol.receive(
    JSON.stringify({
      id: 23,
      method: "item/commandExecution/requestApproval",
      params: { command: "npm test" },
    }),
  );

  protocol.receive(JSON.stringify({ method: "serverRequest/resolved", params: { requestId: 23 } }));
  await vi.waitFor(() => expect(pendingSignal?.aborted).toBe(true));
  await Promise.resolve();
  expect(messages.some((message) => message.id === 23)).toBe(false);

  // Cancellation declines both modern and legacy approval requests fail-closed.
  const cancelledMessages: Record<string, unknown>[] = [];
  const cancelWrite = (msg: unknown) => cancelledMessages.push(msg as Record<string, unknown>);
  protocol.cancel?.(cancelWrite);

  for (const [id, method] of [
    [30, "item/commandExecution/requestApproval"],
    [31, "item/fileChange/requestApproval"],
    [32, "execCommandApproval"],
    [33, "applyPatchApproval"],
  ] as const) {
    protocol.receiveCancellation?.(JSON.stringify({ id, method, params: {} }), cancelWrite);
  }

  expect(cancelledMessages).toEqual([
    { id: 30, result: { decision: "decline" } },
    { id: 31, result: { decision: "decline" } },
    { id: 32, result: { decision: "denied" } },
    { id: 33, result: { decision: "denied" } },
  ]);
});

it("correlates item/started fileChange paths by itemId, validates command cwd, and selectively withdraws requests", async () => {
  const messages: Record<string, unknown>[] = [];
  const signals = new Map<string, AbortSignal>();

  const onPermissionRequest = vi.fn((input: { command?: string; signal?: AbortSignal }) => {
    if (input.command === "wait-a" || input.command === "wait-b") {
      return new Promise<"allow_once" | "deny">((resolve) => {
        if (input.signal) {
          signals.set(input.command!, input.signal);
          input.signal.addEventListener("abort", () => resolve("deny"));
        }
      });
    }

    return Promise.resolve("allow_once" as const);
  });

  const protocol = codexConversation({
    ...request,
    access: "workspace-write",
    permissionMode: "supervised",
    onPermissionRequest,
  }).inputProtocol;

  protocol.start(
    (message) => messages.push(message as Record<string, unknown>),
    () => {},
  );

  protocol.receive('{"id":0,"result":{}}');
  protocol.receive('{"id":1,"result":{"thread":{"id":"chat-codex-corr"}}}');

  // Multiple item/started events keep distinct path sets and drop invalid path entries
  protocol.receive(
    JSON.stringify({
      method: "item/started",
      params: {
        item: {
          type: "fileChange",
          id: "fc-1",
          changes: [{ path: "/repo/a.ts" }, { path: "" }, { path: 123 }],
        },
      },
    }),
  );

  protocol.receive(
    JSON.stringify({
      method: "item/started",
      params: {
        item: {
          type: "fileChange",
          id: "fc-2",
          changes: [{ path: "/repo/b.ts" }],
        },
      },
    }),
  );

  // Relative or non-string cwd must not be forwarded as PermissionPromptInput.cwd
  protocol.receive(
    JSON.stringify({
      id: 40,
      method: "item/commandExecution/requestApproval",
      params: { command: "pwd", cwd: "relative/sub" },
    }),
  );

  protocol.receive(
    JSON.stringify({
      id: 41,
      method: "item/commandExecution/requestApproval",
      params: { command: "pwd", cwd: "/abs/sub" },
    }),
  );

  protocol.receive(
    JSON.stringify({
      id: 42,
      method: "item/fileChange/requestApproval",
      params: { itemId: "fc-2" },
    }),
  );

  protocol.receive(
    JSON.stringify({
      id: 43,
      method: "item/fileChange/requestApproval",
      params: { itemId: "fc-unknown" },
    }),
  );

  await vi.waitFor(() =>
    expect(messages.filter((m) => [40, 41, 42, 43].includes(m.id as number))).toHaveLength(4),
  );

  expect(onPermissionRequest.mock.calls.map(([input]) => input)).toEqual([
    {
      tool: "command",
      kind: "command",
      command: "pwd",
      paths: [],
      summary: "Run: pwd",
      signal: expect.any(AbortSignal),
    },
    {
      tool: "command",
      kind: "command",
      command: "pwd",
      cwd: "/abs/sub",
      paths: [],
      summary: "Run: pwd",
      signal: expect.any(AbortSignal),
    },
    {
      tool: "fileChange",
      kind: "edit",
      paths: ["/repo/b.ts"],
      summary: "Modify workspace files",
      signal: expect.any(AbortSignal),
    },
    {
      tool: "fileChange",
      kind: "edit",
      paths: [],
      summary: "Modify workspace files",
      signal: expect.any(AbortSignal),
    },
  ]);

  expect(onPermissionRequest.mock.calls[0]?.[0]).not.toHaveProperty("cwd");

  // serverRequest/resolved settles only the matching pending request
  protocol.receive(
    JSON.stringify({
      id: 44,
      method: "item/commandExecution/requestApproval",
      params: { command: "wait-a" },
    }),
  );

  protocol.receive(
    JSON.stringify({
      id: 45,
      method: "item/commandExecution/requestApproval",
      params: { command: "wait-b" },
    }),
  );

  await vi.waitFor(() => expect(signals.size).toBe(2));

  protocol.receive(JSON.stringify({ method: "serverRequest/resolved", params: { requestId: 44 } }));
  await vi.waitFor(() => expect(signals.get("wait-a")?.aborted).toBe(true));
  expect(signals.get("wait-b")?.aborted).toBe(false);
  await Promise.resolve();
  expect(messages.some((message) => message.id === 44)).toBe(false);
});
