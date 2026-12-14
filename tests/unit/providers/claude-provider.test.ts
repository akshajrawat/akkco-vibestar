import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { configurationError } from "../../../apps/core/execution/providers/contracts";

import {
  ClaudeProvider,
  claudeApiKeyInstructions,
  claudeAuthPath,
  claudeKeyPath,
  claudeLoginInstructions,
  claudeNativeDirectory,
  claudeSubscriptionLogout,
  clearClaudeApiKey,
  readClaudeApiKey,
  readClaudeAuthMode,
  saveClaudeApiKey,
  saveClaudeAuthMode,
  type ClaudeTurn,
} from "../../../apps/core/execution/providers/claude/claude";
import {
  claudeEvents,
  claudeArguments,
  claudePermissionMode,
  claudeToolAllowed,
  findClaudeTranscript,
  runClaudeWorker,
} from "../../../apps/core/execution/providers/claude/claude-worker";
import { AuthSessions } from "../../../apps/core/execution/terminals/auth";
import { callSystem } from "../../../apps/core/rpc/system";
import type { RpcServices } from "../../../apps/core/rpc/services";
import { defined } from "../../helpers/defined";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const turn: ClaudeTurn = {
  authMode: "api_key",
  apiKey: "sk-ant-api03-fixture-test-key",
  prompt: "Read the worktree",
  model: "sonnet",
  effort: "high",
  resume: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa",
  access: "read-only",
  systemInstructions: "Use the current Viber instructions.",
  nativeTools: { command: "node", args: ["tools.cjs"] },
  nativeToolNames: ["check"],
};

it("runs the CLI with the workspace tool allowlist and an explicit permission hook", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vibestar-claude-policy-"));
  try {
    const args = claudeArguments(dir, turn, turn.resume!, "/saved/session.jsonl");
    expect(args).toContain("--model=sonnet");
    expect(claudeArguments(dir, { ...turn, model: "" }, turn.resume!)).not.toContain("--model=");
    expect(args).toContain("--restricted");
    expect(args[args.indexOf("--resume") + 1]).toBe("/saved/session.jsonl");
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Glob,Grep,Bash");
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("default");
    expect(args).not.toContain("--permission-prompt-tool");
    const settings = JSON.parse(defined(args[args.indexOf("--settings") + 1], "--settings value"));
    expect(settings.permissions.allow).toEqual(["Read", "Glob", "Grep", "mcp__vibestar__check"]);
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toContain("--claude-tool-policy");
    expect(settings.hooks.PreToolUse[0].hooks[0].onFailure).toBe("block");
    expect(settings.hooks.PreToolUse[0].hooks[0].timeout).toBe(1800);

    const prompted = claudeArguments(
      dir,
      { ...turn, permissionMode: "full", nativeToolNames: ["check", "permission_prompt"] },
      turn.resume!,
    );

    expect(prompted[prompted.indexOf("--permission-mode") + 1]).toBe("bypassPermissions");

    expect(prompted[prompted.indexOf("--permission-prompt-tool") + 1]).toBe(
      "mcp__vibestar__permission_prompt",
    );

    for (const [mode, expected] of [
      ["supervised", "default"],
      ["edits", "acceptEdits"],
      ["auto", "auto"],
      ["full", "bypassPermissions"],
    ] as const) {
      expect(claudePermissionMode(mode, false, true)).toBe(expected);
      expect(claudePermissionMode(mode, true, true)).toBe("dontAsk");
      // Without the broker's prompt tool Claude never approves edits or commands on its own.
      expect(claudePermissionMode(mode)).toBe("default");
    }

    const edits = claudeArguments(
      dir,
      { ...turn, permissionMode: "edits", nativeToolNames: ["check", "permission_prompt"] },
      turn.resume!,
    );

    expect(edits[edits.indexOf("--permission-mode") + 1]).toBe("acceptEdits");

    const check = async (
      tool_name: string,
      tool_input: Record<string, unknown>,
      tools = ["Read", "Bash"],
    ) =>
      (
        await claudeToolAllowed(
          { hook_event_name: "PreToolUse", tool_name, tool_input },
          dir,
          [dir],
          tools,
          ["mcp__vibestar__check"],
        )
      ).decision;

    await writeFile(join(dir, "inside.txt"), "example");
    await symlink("/etc/passwd", join(dir, "outside.txt"));
    await symlink("/tmp/vibestar-claude-unmounted/location", join(dir, "dangling.txt"));
    await expect(check("Read", { file_path: "inside.txt" })).resolves.toBe("allow");
    await expect(check("Read", { file_path: "outside.txt" })).resolves.toBe("ask");
    await expect(check("Read", { file_path: "~/.ssh/id_ed25519" })).resolves.toBe("ask");
    await expect(check("Write", { file_path: "inside.txt" })).resolves.toBe("block");
    await expect(check("Bash", { command: "npm test" })).resolves.toBe("allow");
    await expect(check("Bash", { command: "sudo rm -rf /" })).resolves.toBe("ask");
    await expect(check("mcp__vibestar__other", {})).resolves.toBe("block");
    await expect(check("mcp__vibestar__check", {})).resolves.toBe("allow");
    await expect(check("Write", { file_path: "dangling.txt" }, ["Write"])).resolves.toBe("ask");
    await expect(check("Write", { file_path: "new/nested.txt" }, ["Write"])).resolves.toBe("allow");

    const background = claudeArguments(dir, { ...turn, background: true }, turn.resume!);
    expect(background[background.indexOf("--tools") + 1]).toBe("");
    expect(background).toContain("--no-session-persistence");
    expect(background[background.indexOf("--permission-mode") + 1]).toBe("dontAsk");

    // A writable background turn keeps its tools and asks through the Vibestar prompt tool.
    const writable = claudeArguments(
      dir,
      {
        ...turn,
        background: true,
        access: "workspace-write",
        permissionMode: "edits",
        nativeTools: { command: "node", args: [] },
        nativeToolNames: ["permission_prompt"],
      },
      turn.resume!,
    );

    expect(writable[writable.indexOf("--tools") + 1]).toBe("Read,Glob,Grep,Bash,Edit,Write");
    expect(writable[writable.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
    expect(writable).toContain("--no-session-persistence");

    // Without the prompt tool nobody can answer, so it fails closed.
    const unanswerable = claudeArguments(
      dir,
      { ...turn, background: true, access: "workspace-write", permissionMode: "full" },
      turn.resume!,
    );

    expect(unanswerable[unanswerable.indexOf("--permission-mode") + 1]).toBe("dontAsk");
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

const withClaudeFixture = async (
  script: string,
  run: (running: Promise<void>, emit: ReturnType<typeof vi.fn>, stop: () => void) => Promise<void>,
  resume?: string,
  overrideTurn?: Partial<ClaudeTurn>,
) => {
  const directory = await mkdtemp(join(tmpdir(), "vibestar-claude-exit-"));
  try {
    const executable = join(directory, "claude");

    await writeFile(
      executable,
      `#!/usr/bin/env node
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { prompt += chunk; });
process.stdin.on("end", () => {
  const { session_id, uuid } = JSON.parse(prompt);
  ${script}
});
`,
      { mode: 0o700 },
    );

    vi.stubEnv("VIBESTAR_CLAUDE_EXECUTABLE", executable);
    if (resume) {
      const project = join(directory, "projects", "fixture");
      await mkdir(project, { recursive: true });
      await writeFile(join(project, `${resume}.jsonl`), "{}\n");
    }

    const input = new PassThrough();
    input.write(JSON.stringify({ ...turn, resume, ...overrideTurn }) + "\n");
    const emit = vi.fn();

    const running = runClaudeWorker(input, emit, directory);

    const stop = () => {
      if (!input.destroyed && !input.writableEnded) {
        input.end(JSON.stringify({ kind: "cancel" }) + "\n");
      }
    };

    try {
      await run(running, emit, stop);
    } finally {
      stop();
      await running.catch(() => {});
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
};

it.each([
  { name: "exits successfully", code: 0, extraOutput: false, error: undefined },
  { name: "exits with an error", code: 1, extraOutput: false, error: /did not finish the turn/ },
  {
    name: "exceeds the capture limit",
    code: 0,
    extraOutput: true,
    error: { kind: "output_limit" },
  },
])(
  "checks process status after a result when Claude Code $name",
  async ({ code, extraOutput, error }) => {
    await withClaudeFixture(
      `console.log(JSON.stringify({ type: "result", subtype: "success", result: "Hello", session_id }));
    if (${extraOutput}) {
      process.stdout.write(Buffer.alloc(32 * 1024 * 1024, 32));
    }
    process.exitCode = ${code};`,
      async (running, emit) => {
        const complete = expect.objectContaining({ type: "complete", summary: "Hello" });
        if (error) {
          if (error instanceof RegExp) {
            await expect(running).rejects.toThrow(error);
          } else {
            await expect(running).rejects.toMatchObject(error);
          }

          expect(emit).not.toHaveBeenCalledWith(complete);
        } else {
          await running;
          expect(emit).toHaveBeenCalledWith(complete);
        }
      },
    );
  },
);

it.each([false, true])(
  "handles resume rejection with prompt acknowledgement = %s",
  async (accepted) => {
    await withClaudeFixture(
      `if (process.env.CLAUDE_CODE_STARTUP_FAILURE_RESULTS !== "1") {
      throw new Error("Structured startup results are required");
    }
    if (${accepted}) {
      console.log(JSON.stringify({ type: "user", session_id, uuid, message: { content: "prompt" } }));
    }
    console.log(JSON.stringify({
      type: "result", subtype: "error_during_execution", is_error: true,
      startup_failure_reason: "resume_target_not_found",
      session_id: "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb"
    }));
    process.exitCode = 1;`,
      async (running, emit) => {
        if (accepted) {
          await expect(running).rejects.toThrow("unexpected native session ID");
          expect(emit).toHaveBeenCalledWith({ type: "accepted", session_id: turn.resume });
          expect(emit).not.toHaveBeenCalledWith({ type: "resume_missing" });
        } else {
          await running;

          expect(emit.mock.calls).toEqual([
            [{ type: "prompt_dispatched" }],
            [{ type: "resume_missing" }],
          ]);
        }
      },
      turn.resume,
    );
  },
);

it("forwards reconnect guidance for a CLI authentication failure on stdout", async () => {
  await withClaudeFixture(
    `console.log(JSON.stringify({ type: "assistant", error: "authentication_failed", session_id }));
    console.log(JSON.stringify({ type: "result", subtype: "success", is_error: true, session_id }));
    process.exitCode = 1;`,
    async (running, emit) => {
      await expect(running).rejects.toThrow();

      const [failure] = defined(
        emit.mock.calls.filter(([frame]) => frame.type === "failure")[0],
        "failure call",
      );

      expect(new ClaudeProvider().normalize(failure)).toEqual([
        { kind: "run.failed", data: { message: claudeApiKeyInstructions } },
      ]);
    },
  );
});

it.each([
  { lost: ["transcript"], affected: undefined, transcriptLost: true },
  { lost: ["transcript"], affected: ["other-session"], transcriptLost: false },
  { lost: ["global_config"], affected: undefined, transcriptLost: false },
])(
  "checks whether the completed Claude turn lost its transcript ($lost, $affected)",
  async ({ lost, affected, transcriptLost }) => {
    await withClaudeFixture(
      `console.log(JSON.stringify({ type: "result", subtype: "success", result: "Hello", session_id }));
    console.log(JSON.stringify({
      type: "system", subtype: "session_writes_lost", lost: ${JSON.stringify(lost)},
      transcript_session_ids: ${JSON.stringify(affected)}, session_id
    }));`,
      async (running, emit) => {
        await running;
        const completed = emit.mock.calls.find(([event]) => event.type === "complete")?.[0];

        expect(new ClaudeProvider().result(completed, true)).toEqual(
          transcriptLost ? { summary: "Hello", transcriptLost: true } : { summary: "Hello" },
        );
      },
    );
  },
);

it("reports a lost transcript to Core even when the turn also fails", async () => {
  await withClaudeFixture(
    `console.log(JSON.stringify({ type: "system", subtype: "session_writes_lost", lost: ["transcript"], session_id }));
    console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, session_id }));
    process.exitCode = 1;`,
    async (running, emit) => {
      await expect(running).rejects.toThrow();
      const events = emit.mock.calls.map(([event]) => event);
      const lost = events.find((event) => event.type === "transcript_lost");
      expect(lost).toEqual({ type: "transcript_lost", session_id: expect.any(String) });
      expect(events.indexOf(lost)).toBeLessThan(events.findIndex(({ type }) => type === "failure"));
    },
  );

  const home = await mkdtemp(join(tmpdir(), "vibestar-claude-transcript-"));
  try {
    vi.stubEnv("HOME", home);
    await saveClaudeApiKey("sk-ant-api03-fixture-test-key");
    const onTranscriptLost = vi.fn();

    const invocation = await new ClaudeProvider().invocation({
      runId: "test",
      cwd: "/isolated",
      stage: 0,
      access: "read-only",
      config: { model: "claude-sonnet-5-5", effort: "high", timeout_secs: 10 },
      prompt: "Test",
      schemaPath: "",
      schema: {},
      conversation: { threadId: turn.resume },
      onTranscriptLost,
    });

    invocation.inputProtocol.receive(JSON.stringify({ type: "failure", message: "Failed" }));
    expect(onTranscriptLost).not.toHaveBeenCalled();

    invocation.inputProtocol.receive(
      JSON.stringify({ type: "transcript_lost", session_id: turn.resume }),
    );

    expect(onTranscriptLost).toHaveBeenCalledWith(turn.resume);
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

it("reports other structured startup failures without trying to resume", async () => {
  await withClaudeFixture(
    `console.log(JSON.stringify({
      type: "result", subtype: "error_during_execution", is_error: true,
      startup_failure_reason: "settings_error",
      session_id: "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb"
    }));
    process.exitCode = 1;`,
    async (running, emit) => {
      await expect(running).rejects.toThrow("did not finish the turn");

      expect(emit.mock.calls).toEqual([
        [{ type: "prompt_dispatched" }],
        [
          {
            type: "failure",
            message: "Claude Code reported error_during_execution.",
            usage: undefined,
          },
        ],
      ]);
    },
    turn.resume,
  );
});

it("recognizes a sign-in error after verbose stderr even across writes", async () => {
  await withClaudeFixture(
    `process.stderr.write("warning ".repeat(2000) + "\\nPlease run ", () => {
      process.stderr.write("/login\\n");
    });
    process.exitCode = 1;`,
    async (running) => {
      await expect(running).rejects.toMatchObject({
        kind: "authentication",
        message: claudeApiKeyInstructions,
      });
    },
  );
});

it("normalizes CLI streaming messages and counts only the current turn's tokens", () => {
  const frames: Record<string, unknown>[] = [];
  const observe = claudeEvents((value) => frames.push(value as Record<string, unknown>), "prompt");
  const provider = new ClaudeProvider();
  const session_id = turn.resume!;

  const input = (message: Record<string, unknown>) =>
    observe({ session_id, ...message } as Parameters<typeof observe>[0]);

  input({ type: "system", subtype: "init", model: "sonnet" });
  input({ type: "user", uuid: "prompt", message: { content: "Private prompt" } });
  input({ type: "stream_event", event: { type: "message_start", message: { id: "answer" } } });

  input({
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } },
  });

  input({
    type: "assistant",
    message: {
      id: "answer",
      content: [
        { type: "text", text: "Hello" },
        { type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "inside.txt" } },
      ],
    },
  });

  input({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-1" }] } });

  input({
    type: "result",
    subtype: "success",
    result: "Hello",
    usage: {
      input_tokens: 2,
      cache_read_input_tokens: 3,
      cache_creation_input_tokens: 5,
      output_tokens: 7,
    },
  });

  const events = frames.flatMap((frame) => provider.normalize(frame));

  expect(
    events
      .filter(({ kind }) => kind === "message")
      .map(({ data }) => (data as { text_delta: string }).text_delta)
      .join(""),
  ).toBe("Hello");

  expect(events.filter(({ kind }) => kind !== "message").map((event) => event.kind)).toEqual([
    "run.started",
    "command.started",
    "command.finished",
    "run.completed",
  ]);

  expect(provider.conversationId(defined(frames[0], "first frame"))).toBeNull();
  expect(provider.conversationId(defined(frames[1], "second frame"))).toBe(session_id);
  expect(provider.result(frames.at(-1)!, true)).toEqual({ summary: "Hello" });

  expect(frames.at(-1)?.usage).toEqual({
    input_tokens: 10,
    cached_input_tokens: 3,
    output_tokens: 7,
    total_tokens: 17,
  });

  expect(JSON.stringify(frames)).not.toContain("Private prompt");
});

it("enforces API key authentication in the worker without native credential fallback", async () => {
  await withClaudeFixture(
    `console.log(JSON.stringify({ type: "result", subtype: "success", result: "unreachable", session_id }));`,
    async (running) => {
      await expect(running).rejects.toMatchObject({
        kind: "authentication",
        message: claudeApiKeyInstructions,
      });
    },
    undefined,
    { apiKey: "" },
  );

  await withClaudeFixture(
    `console.log(JSON.stringify({ type: "result", subtype: "success", result: "unreachable", session_id }));`,
    async (running) => {
      await expect(running).rejects.toMatchObject({
        kind: "authentication",
        message: claudeApiKeyInstructions,
      });
    },
    undefined,
    { apiKey: "sk-ant-oat01-subscription-token" },
  );

  await withClaudeFixture(
    `if (process.env.ANTHROPIC_API_KEY !== ${JSON.stringify(turn.apiKey)}) {
      throw new Error("Expected ANTHROPIC_API_KEY in worker env");
    }
    console.log(JSON.stringify({ type: "system", subtype: "init", apiKeySource: "none", session_id }));`,
    async (running) => {
      await expect(running).rejects.toMatchObject({
        kind: "authentication",
        message: expect.stringContaining("configured API key"),
      });
    },
  );
});

it("runs subscription turns on the native CLI login without an API key", async () => {
  await withClaudeFixture(
    `if (process.env.ANTHROPIC_API_KEY !== undefined) {
      throw new Error("Unexpected ANTHROPIC_API_KEY in subscription worker env");
    }
    console.log(JSON.stringify({ type: "system", subtype: "init", apiKeySource: "none", session_id }));
    console.log(JSON.stringify({ type: "result", subtype: "success", result: "done", session_id }));`,
    async (running, emit) => {
      await running;
      expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "complete" }));
    },
    undefined,
    { authMode: "subscription", apiKey: undefined, resume: undefined },
  );

  await withClaudeFixture(
    `process.stderr.write("Not logged in · Please run /login\\n"); process.exit(1);`,
    async (running) => {
      await expect(running).rejects.toMatchObject({
        kind: "authentication",
        message: claudeLoginInstructions,
      });
    },
    undefined,
    { authMode: "subscription", apiKey: undefined, resume: undefined },
  );
});

it("handles explicit Claude API key vs subscription discovery and native CLI status", async () => {
  const home = await mkdtemp(join(tmpdir(), "vibestar-claude-discovery-"));
  try {
    vi.stubEnv("HOME", home);
    const bin = join(home, ".local", "bin");
    await mkdir(bin, { recursive: true });
    await mkdir(join(home, ".claude"), { recursive: true });

    await writeFile(
      join(bin, "claude"),
      `#!/bin/sh
case "$1" in
  --version)
    printf '2.1.334 (Claude fixture)\\n'
    ;;
  auth)
    if [ "$2 $3" = "status --json" ]; then
      if [ -f "$CLAUDE_CONFIG_DIR/signed-in" ]; then
        cat "$CLAUDE_CONFIG_DIR/signed-in"
      else
        printf '{"loggedIn":false,"authMethod":"none"}\n'
        exit 1
      fi
    elif [ "$2" = "logout" ]; then
      rm -f "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/signed-in"
    fi
    ;;
esac
`,
      { mode: 0o700 },
    );

    const provider = new ClaudeProvider();
    await expect(readClaudeAuthMode()).resolves.toBe("api_key");

    // Seed native subscription credentials to prove API key mode fails closed with no fallback.
    const statusFile = join(home, ".claude", "signed-in");

    const personalStatus = {
      loggedIn: true,
      apiProvider: "firstParty",
      authMethod: "claude.ai",
      planTier: "pro",
      email: "user@example.com",
      orgName: "Personal",
    };

    await writeFile(statusFile, JSON.stringify(personalStatus));

    expect(await provider.detect(home)).toMatchObject({
      installed: true,
      connected: false,
      version: "2.1.334 (Claude fixture)",
      models: [],
      capabilities: [],
      error: claudeApiKeyInstructions,
      claudeAuth: { mode: "api_key", apiKeyConfigured: false },
    });

    await expect(
      provider.invocation({
        runId: "test",
        cwd: home,
        stage: 0,
        access: "read-only",
        config: { model: "claude-opus-5-5", effort: "high", timeout_secs: 10 },
        prompt: "Test",
        schemaPath: "",
        schema: {},
      }),
    ).rejects.toMatchObject({ kind: "authentication", message: claudeApiKeyInstructions });

    await expect(saveClaudeApiKey("sk-ant-oat01-oauth-token")).rejects.toMatchObject({
      kind: "invalid_input",
    });

    await saveClaudeApiKey("sk-ant-api03-valid-test-key");
    await expect(readClaudeApiKey()).resolves.toBe("sk-ant-api03-valid-test-key");

    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ error: { message: "invalid" } }), { status: 401 }),
    );

    vi.stubGlobal("fetch", fetchMock);

    expect(await provider.detect(home)).toMatchObject({
      installed: true,
      connected: false,
      models: [],
      error: "Claude Console rejected the configured API key.",
      claudeAuth: { mode: "api_key", apiKeyConfigured: true },
    });

    expect(fetchMock).toHaveBeenCalledWith(
      expect.objectContaining({ href: "https://api.anthropic.com/v1/models?limit=100" }),
      expect.objectContaining({
        headers: {
          "x-api-key": "sk-ant-api03-valid-test-key",
          "anthropic-version": "2023-06-01",
        },
        redirect: "error",
      }),
    );

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: [
            { id: "claude-opus-5-5", display_name: "Claude Opus 5.5" },
            { id: "claude-sonnet-5-5", display_name: "Claude Sonnet 5.5" },
            { id: "claude-haiku-5-5", display_name: "Claude Haiku 5.5" },
            { id: "claude-haiku-4-5-20251001", display_name: "Claude Haiku 4.5" },
            { id: "claude-future-model", display_name: "Claude Future Model" },
            { id: "claude-opus-5-preview", display_name: "Claude Opus 5 Preview" },
          ],
          has_more: false,
        }),
        { status: 200 },
      ),
    );

    const apiDetection = await provider.detect(home);

    expect(apiDetection).toMatchObject({
      installed: true,
      connected: true,
      version: "2.1.334 (Claude fixture)",
      accountLabel: "Claude Console API key",
      error: null,
      claudeAuth: { mode: "api_key", apiKeyConfigured: true },
    });

    expect(apiDetection.models.some(({ id }) => id.startsWith("claude-fable-"))).toBe(false);

    expect(apiDetection.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "claude-opus-5-5",
          label: "Claude Opus 5.5",
          supportedEfforts: ["low", "medium", "high", "xhigh", "max", "default"],
        }),
        expect.objectContaining({
          id: "claude-future-model",
          supportedEfforts: ["default"],
        }),
        expect.objectContaining({
          id: "claude-haiku-4-5-20251001",
          label: "Claude Haiku 4.5",
          supportedEfforts: ["default"],
        }),
        expect.objectContaining({
          id: "claude-opus-5-preview",
          label: "Claude Opus 5 Preview",
          supportedEfforts: ["default"],
        }),
      ]),
    );

    for (const model of [
      "",
      "default",
      "opus",
      "sonnet",
      "haiku",
      "opus[1m]",
      "sonnet[1m]",
      "claude-opus-5-5",
      "claude-haiku-4-5-20251001",
    ]) {
      expect(
        configurationError(apiDetection, { model, effort: "default", timeout_secs: 30 }),
      ).toBeNull();
    }

    // Unsafe API key permissions must fail closed.
    await chmod(claudeKeyPath(home), 0o644);

    expect(await provider.detect(home)).toMatchObject({
      installed: true,
      connected: false,
      error: expect.stringContaining("0600 regular file"),
    });

    await saveClaudeApiKey("sk-ant-api03-valid-test-key");

    // Switching to subscription discovers models through the native CLI login, like Codex.
    await saveClaudeAuthMode("subscription");
    await expect(readClaudeAuthMode()).resolves.toBe("subscription");
    fetchMock.mockClear();

    const subDetection = await provider.detect(home);
    expect(fetchMock).not.toHaveBeenCalled();

    expect(subDetection).toMatchObject({
      installed: true,
      connected: true,
      accountLabel: "pro · user@example.com",
      capabilities: ["official-cli", "native-conversations"],
      error: null,
      claudeAuth: {
        mode: "subscription",
        apiKeyConfigured: true,
        subscription: {
          loggedIn: true,
          authMethod: "claude.ai",
          apiProvider: "firstParty",
          planTier: "pro",
          email: "user@example.com",
          orgName: "Personal",
        },
      },
    });

    expect(subDetection.models.map((model) => model.id)).toContain("claude-opus-5-5");

    const subInvocation = await provider.invocation({
      runId: "test",
      cwd: home,
      stage: 0,
      access: "read-only",
      config: { model: "claude-opus-5-5", effort: "high", timeout_secs: 10 },
      prompt: "Test",
      schemaPath: "",
      schema: {},
    });

    expect(subInvocation).toMatchObject({ claudeCli: true, claudeSubscription: true });
    const sent = vi.fn();
    subInvocation.inputProtocol?.start(sent);
    expect(sent).toHaveBeenCalledWith(expect.objectContaining({ authMode: "subscription" }));
    expect(defined(sent.mock.calls[0], "sent call")[0]).not.toHaveProperty("apiKey");

    await claudeSubscriptionLogout(home);

    expect(await provider.detect(home)).toMatchObject({
      installed: true,
      connected: false,
      models: [],
      error: claudeLoginInstructions,
      claudeAuth: {
        mode: "subscription",
        apiKeyConfigured: true,
        subscription: { loggedIn: false, authMethod: "none" },
      },
    });

    await writeFile(statusFile, "not json");

    expect(await provider.detect(home)).toMatchObject({
      installed: true,
      connected: false,
      error: "Claude Code could not report its sign-in status.",
      claudeAuth: {
        mode: "subscription",
        subscription: {
          loggedIn: false,
          error: "Claude Code could not report its sign-in status.",
        },
      },
    });

    await rm(statusFile);

    // Corrupt auth mode file fails closed.
    await writeFile(claudeAuthPath(home), '{"mode":"unexpected"}', { mode: 0o600 });

    expect(await provider.detect(home)).toMatchObject({
      installed: false,
      connected: false,
      error: "Claude authentication configuration is invalid.",
    });

    await saveClaudeAuthMode("api_key");
    await clearClaudeApiKey();
    await expect(readClaudeApiKey()).rejects.toMatchObject({ kind: "authentication" });

    await writeFile(join(bin, "claude"), "#!/bin/sh\nprintf '2.1.333 (Claude Code)\\n'\n", {
      mode: 0o700,
    });

    expect(await provider.detect(home)).toMatchObject({
      installed: true,
      connected: false,
      error: expect.stringContaining("Update Claude Code to 2.1.334"),
    });

    await writeFile(
      join(bin, "claude"),
      '#!/bin/sh\nprintf "synthetic private diagnostic\\n" >&2\nexit 1\n',
      { mode: 0o700 },
    );

    const failed = await provider.detect(home);
    expect(failed).toMatchObject({ installed: false, connected: false });
    expect(failed.error).toBe("Claude Code could not report its version.");
    expect(failed.error).not.toMatch(/sign-in|synthetic private diagnostic/i);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

it("gates native CLI browser login to subscription mode and signs in to the shared CLI login", async () => {
  const home = await mkdtemp(join(tmpdir(), "vibestar-claude-login-mode-"));
  const auth = new AuthSessions(home, vi.fn());
  try {
    vi.stubEnv("HOME", home);
    vi.stubEnv("CLAUDE_CONFIG_DIR", "");
    const bin = join(home, ".local", "bin");
    await mkdir(bin, { recursive: true });

    await writeFile(
      join(bin, "claude"),
      `#!/bin/sh
if [ "$1 $2" = "auth login" ] && [ -z "$CLAUDE_CONFIG_DIR" ]; then
  mkdir -p "$HOME/.claude" && : > "$HOME/.claude/login-started"
fi
`,
      { mode: 0o700 },
    );

    await expect(auth.connect("claude")).rejects.toMatchObject({
      kind: "invalid_state",
      message: expect.stringContaining("Claude Code subscription"),
    });

    await saveClaudeAuthMode("subscription");
    const session = await auth.connect("claude");
    expect(session.session_id).toBeTruthy();

    await vi.waitFor(() => lstat(join(home, ".claude", "login-started")));
    auth.close(session.session_id);
  } finally {
    auth.dispose();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

it("resolves the native Claude Code directory the CLI uses directly", async () => {
  const home = await mkdtemp(join(tmpdir(), "vibestar-claude-auth-"));
  try {
    vi.stubEnv("HOME", home);

    await expect(claudeNativeDirectory()).rejects.toMatchObject({
      kind: "authentication",
      message: claudeLoginInstructions,
    });

    await writeFile(join(home, ".claude"), "");
    await expect(claudeNativeDirectory()).rejects.toMatchObject({ kind: "authentication" });

    await rm(join(home, ".claude"));
    await mkdir(join(home, ".claude"));
    await expect(claudeNativeDirectory()).resolves.toBe(join(await realpath(home), ".claude"));
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

it("only treats missing-session frames as recoverable before acceptance", async () => {
  const home = await mkdtemp(join(tmpdir(), "vibestar-claude-invocation-"));
  try {
    vi.stubEnv("HOME", home);
    await saveClaudeApiKey("sk-ant-api03-fixture-test-key");
    const provider = new ClaudeProvider();

    const invocation = await provider.invocation({
      runId: "test",
      cwd: "/isolated",
      stage: 0,
      access: "read-only",
      config: { model: "claude-sonnet-5-5", effort: "high", timeout_secs: 10 },
      prompt: "Test",
      schemaPath: "",
      schema: {},
      conversation: { threadId: turn.resume },
    });

    const missing = JSON.stringify({ type: "resume_missing" });

    expect(() => invocation.inputProtocol.validate(missing)).toThrow(
      expect.objectContaining({ kind: "thread_resume_rejected" }),
    );

    invocation.inputProtocol.receive(JSON.stringify({ type: "accepted", session_id: turn.resume }));

    expect(() => invocation.inputProtocol.validate(missing)).toThrow(
      expect.objectContaining({ kind: "provider_failed" }),
    );
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

it("acknowledges handoff only after Claude accepts this turn's input", () => {
  const frames: unknown[] = [];
  const promptId = randomUUID();
  const observe = claudeEvents((frame) => frames.push(frame), promptId);
  const session_id = turn.resume!;
  observe({ type: "system", subtype: "init", session_id } as Parameters<typeof observe>[0]);

  observe({
    type: "user",
    uuid: randomUUID(),
    parent_tool_use_id: null,
    session_id,
    message: { role: "user", content: "Earlier prompt" },
  });

  expect(frames).toEqual([expect.objectContaining({ type: "session" })]);

  observe({
    type: "user",
    uuid: promptId,
    parent_tool_use_id: null,
    session_id,
    message: { role: "user", content: "Current prompt" },
  });

  expect(frames.at(-1)).toEqual({ type: "accepted", session_id });
});

it("finds a saved transcript in another project inside the Viber’s private mount", async () => {
  const root = await mkdtemp(join(tmpdir(), "vibestar-claude-resume-"));
  try {
    const id = randomUUID();
    const config = join(root, "viber");
    const original = join(config, "projects", "old-workspace");
    const current = join(config, "projects", "current-workspace");
    const other = join(root, "another-viber");
    await mkdir(original, { recursive: true });
    await mkdir(current);
    await mkdir(other);

    const saved = join(original, `${id}.jsonl`);
    const outside = join(other, `${id}.jsonl`);
    await writeFile(saved, "saved transcript");
    await writeFile(outside, "another Viber’s transcript");
    const link = join(current, `${id}.jsonl`);
    await symlink(outside, link);

    await expect(findClaudeTranscript(config, id)).rejects.toThrow("safely identified");
    await rm(link);
    await expect(findClaudeTranscript(config, id)).resolves.toBe(saved);
    await writeFile(saved, "");
    await expect(findClaudeTranscript(config, id)).resolves.toBeUndefined();
    await rm(saved);
    await expect(findClaudeTranscript(config, id)).resolves.toBeUndefined();

    await expect(findClaudeTranscript(config, "../another-viber")).rejects.toThrow(
      "Invalid Claude",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["unaccepted", "missing", "lost", "usable"] as const)(
  "interrupts Claude and confirms a stopped session only when its transcript is usable (%s)",
  async (state) => {
    await withClaudeFixture(
      `const fs = require("node:fs");
      process.on("SIGINT", () => process.exit(0));
      if (${state === "usable" || state === "lost"}) {
        const directory = process.env.CLAUDE_CONFIG_DIR + "/projects/fixture";
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(directory + "/" + session_id + ".jsonl", "{}\\n");
      }
      console.log(JSON.stringify({ type: "system", subtype: "init", session_id }));
      if (${state !== "unaccepted"}) {
        console.log(JSON.stringify({ type: "user", uuid, session_id, message: { content: "prompt" } }));
      }
      if (${state === "lost"}) {
        console.log(JSON.stringify({ type: "system", subtype: "session_writes_lost", lost: ["transcript"], session_id }));
      }
      setInterval(() => {}, 1000);`,
      async (running, emit, stop) => {
        await expect
          .poll(() =>
            emit.mock.calls.some(
              ([frame]) => frame.type === (state === "unaccepted" ? "session" : "accepted"),
            ),
          )
          .toBe(true);

        stop();
        await running;

        const evidence = emit.mock.calls.filter(
          ([frame]) => frame.type === "stopped_session" && frame.usable,
        );

        expect(evidence).toHaveLength(state === "usable" ? 1 : 0);
        if (state === "usable") {
          expect(defined(evidence[0], "usable stopped session")[0].session_id).toBe(
            emit.mock.calls.find(([frame]) => frame.type === "session")?.[0].session_id,
          );
        }

        expect(emit.mock.calls.some(([frame]) => frame.type === "failure")).toBe(false);
      },
    );
  },
);

it.each([
  ["Fable requires usage credits. Resets Friday.", true],
  ["Insufficient usage credits for this model.", true],
  ["You reached your weekly limit. Resets Friday.", false],
])("distinguishes a Fable usage-credit error from usage limits: %s", (detail, credits) => {
  const emit = vi.fn();
  const observe = claudeEvents(emit, "prompt", "claude-fable-5-2");

  observe({
    type: "result",
    session_id: turn.resume!,
    subtype: "error_during_execution",
    is_error: true,
    errors: [detail],
  } as Parameters<typeof observe>[0]);

  expect(emit).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "failure",
      message: credits
        ? expect.stringContaining("requires usage credits")
        : "Claude Code reported error_during_execution.",
    }),
  );

  expect(JSON.stringify(emit.mock.calls)).not.toContain("Resets Friday");
});

it("handles Claude auth mode, API key, and subscription logout RPC methods", async () => {
  const home = await mkdtemp(join(tmpdir(), "vibestar-claude-rpc-"));
  try {
    vi.stubEnv("HOME", home);
    const bin = join(home, ".local", "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });

    const clearProviderDetection = vi.fn();
    const changed = vi.fn();

    const services = {
      engine: {
        root: home,
        clearProviderDetection,
        changed,
      },
      auth: new AuthSessions(home, vi.fn()),
      github: { client: { detect: vi.fn() } },
    } as unknown as Pick<RpcServices, "engine" | "auth" | "github">;

    await expect(
      callSystem(services, "claude.apiKey.set", { apiKey: "sk-ant-oat01-wrong" }),
    ).rejects.toMatchObject({ kind: "invalid_input" });

    await expect(
      callSystem(services, "claude.apiKey.set", { apiKey: "sk-ant-api03-rpc-key" }),
    ).resolves.toEqual({ configured: true });

    await expect(readClaudeApiKey()).resolves.toBe("sk-ant-api03-rpc-key");

    await expect(
      callSystem(services, "claude.auth.setMode", { mode: "subscription" }),
    ).resolves.toEqual({ mode: "subscription" });

    await expect(readClaudeAuthMode()).resolves.toBe("subscription");

    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(join(home, ".claude", "signed-in"), "{}");
    await expect(callSystem(services, "claude.subscription.logout", {})).resolves.toBeNull();

    await expect(callSystem(services, "claude.apiKey.clear", {})).resolves.toEqual({
      configured: false,
    });

    await expect(readClaudeApiKey()).rejects.toMatchObject({ kind: "authentication" });
    expect(clearProviderDetection).toHaveBeenCalledTimes(4);
    expect(changed).toHaveBeenCalledTimes(4);
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

it("reports a Fable Console balance rejection without forwarding provider details", () => {
  const emit = vi.fn();
  const observe = claudeEvents(emit, "prompt", "claude-fable-5-2", "api_key");

  observe({
    type: "result",
    session_id: turn.resume!,
    subtype: "error_during_execution",
    is_error: true,
    errors: ["Your credit balance is too low. Add credits from the billing page."],
  } as Parameters<typeof observe>[0]);

  expect(emit).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "failure",
      message: "Claude Console reported insufficient API credits for Fable.",
    }),
  );
});

it("maps a Fable Console balance failure written to stderr into chat", async () => {
  await withClaudeFixture(
    `process.stderr.write("Your credit balance is too low."); process.exitCode = 1;`,
    async (running, emit) => {
      await expect(running).rejects.toMatchObject({ kind: "provider_failed" });

      expect(emit).toHaveBeenCalledWith({
        type: "failure",
        message: "Claude Console reported insufficient API credits for Fable.",
      });
    },
    undefined,
    { model: "claude-fable-5-2" },
  );
});

it("reports the last top-level model call's context occupancy against the model's window", () => {
  const frames: Record<string, unknown>[] = [];
  const observe = claudeEvents((value) => frames.push(value as Record<string, unknown>), "prompt");
  const provider = new ClaudeProvider();
  const session_id = "session";

  const input = (message: Record<string, unknown>) =>
    observe({ session_id, ...message } as Parameters<typeof observe>[0]);

  const call = (id: string, input_tokens: number) =>
    input({
      type: "assistant",
      message: {
        id,
        model: "claude-sonnet",
        content: [{ type: "text", text: id }],
        usage: { input_tokens, cache_read_input_tokens: 1000, output_tokens: 50 },
      },
    });

  call("first", 10);
  call("second", 400);

  input({
    type: "result",
    subtype: "success",
    result: "second",
    usage: { input_tokens: 410, cache_read_input_tokens: 2000, output_tokens: 100 },
    modelUsage: {
      "claude-haiku": { contextWindow: 200000 },
      "claude-sonnet": { contextWindow: 1000000 },
    },
  });

  expect(frames.flatMap((frame) => provider.contextTelemetry(frame) ?? [])).toEqual([
    { kind: "reading", threadId: session_id, usedTokens: 1450, contextWindow: 1000000 },
  ]);

  frames.length = 0;
  input({ type: "system", subtype: "compact_boundary" });
  input({ type: "result", subtype: "success", result: "", modelUsage: {} });

  expect(frames.flatMap((frame) => provider.contextTelemetry(frame) ?? [])).toEqual([
    { kind: "reset", threadId: session_id },
  ]);
});

it("asks the broker for outside edits and credential writes in claudeToolAllowed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vibestar-claude-edit-policy-"));
  try {
    const check = (tool_name: string, tool_input: Record<string, unknown>) =>
      claudeToolAllowed(
        { hook_event_name: "PreToolUse", tool_name, tool_input },
        dir,
        [dir],
        ["Read", "Edit", "Write", "Bash"],
        [],
      );

    await expect(check("Edit", { file_path: "../outside.txt" })).resolves.toMatchObject({
      decision: "ask",
    });

    await expect(check("Write", { file_path: "~/.ssh/authorized_keys" })).resolves.toMatchObject({
      decision: "ask",
    });

    await expect(check("Edit", { file_path: "src/inside.ts" })).resolves.toMatchObject({
      decision: "allow",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
