import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import {
  ClaudeProvider,
  claudeSubscriptionBlocked,
  claudeLoginDirectory,
  type ClaudeTurn,
} from "../../apps/core/execution/providers/claude";
import {
  claudeEvents,
  claudeSdkOptions,
  findClaudeTranscript,
  runClaudeWorker,
  usesClaudeSubscription,
} from "../../apps/core/execution/providers/claude-worker";

const turn: ClaudeTurn = {
  kind: "turn",
  prompt: "Read the worktree",
  model: "sonnet",
  effort: "high",
  resume: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa",
  access: "read-only",
  systemInstructions: "Use the current Viber instructions.",
  nativeTools: { command: "node", args: ["tools.cjs"] },
  nativeToolNames: ["check"],
};

it("uses native sign-in and denies extra permissions and ambient settings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vibestar-claude-policy-"));
  try {
    const api = claudeSdkOptions("/isolated", new AbortController(), dir, turn);

    expect(api).toMatchObject({
      model: "sonnet",
      effort: "high",
      resume: turn.resume,
      settingSources: [],
      strictMcpConfig: true,
      permissionMode: "dontAsk",
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        append: turn.systemInstructions,
        snapshot: false,
      },
      tools: ["Read", "Glob", "Grep"],
      allowedTools: ["Read", "Glob", "Grep", "mcp__vibestar__check"],
    });

    expect(api).not.toHaveProperty("canUseTool");
    expect(api.env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(api.env).not.toHaveProperty("ANTHROPIC_BASE_URL");
    expect(api.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    const signal = new AbortController().signal;

    const check = (tool_name: string, tool_input: Record<string, unknown>, options = api) =>
      options.hooks?.PreToolUse?.[0].hooks[0](
        {
          hook_event_name: "PreToolUse",
          tool_name,
          tool_input,
          tool_use_id: "example",
          session_id: turn.resume!,
          transcript_path: "",
          cwd: dir,
        },
        "example",
        { signal },
      );

    await writeFile(join(dir, "inside.txt"), "example");
    await symlink("/etc/passwd", join(dir, "outside.txt"));
    await expect(check("Read", { file_path: "inside.txt" })).resolves.toEqual({});
    await expect(check("mcp__vibestar__check", {})).resolves.toEqual({});
    for (const attempt of [
      check("Read", { file_path: "outside.txt" }),
      check("Write", { file_path: "inside.txt" }),
      check("Bash", { command: "true" }),
      check("mcp__vibestar__other", {}),
    ]) {
      await expect(attempt).resolves.toMatchObject({
        hookSpecificOutput: { permissionDecision: "deny" },
      });
    }

    const writable = claudeSdkOptions("/isolated", new AbortController(), dir, {
      ...turn,
      access: "workspace-write",
    });

    await symlink("/tmp/vibestar-claude-unmounted/location", join(dir, "dangling.txt"));

    await expect(check("Write", { file_path: "dangling.txt" }, writable)).resolves.toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });

    await expect(check("Write", { file_path: "new/nested.txt" }, writable)).resolves.toEqual({});

    expect(
      claudeSdkOptions("/isolated", new AbortController(), dir, {
        ...turn,
        background: true,
      }),
    ).toMatchObject({ tools: [], persistSession: false });
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

it("normalizes typed SDK streaming messages and counts only the current turn's tokens", () => {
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

  expect(frames.flatMap((frame) => provider.normalize(frame)).map((event) => event.kind)).toEqual([
    "run.started",
    "message",
    "command.started",
    "command.finished",
    "run.completed",
  ]);

  expect(provider.conversationId(frames[0])).toBeNull();
  expect(provider.conversationId(frames[1])).toBe(session_id);
  expect(provider.result(frames.at(-1)!, true)).toEqual({ summary: "Hello" });

  expect(frames.at(-1)?.usage).toEqual({
    input_tokens: 10,
    cached_input_tokens: 3,
    output_tokens: 7,
    total_tokens: 17,
  });

  expect(JSON.stringify(frames)).not.toContain("Private prompt");
});

it("blocks the SDK before accessing sign-in and diagnoses a failed discovery sandbox", async () => {
  await expect(runClaudeWorker()).rejects.toMatchObject({ message: claudeSubscriptionBlocked });
  const home = await mkdtemp(join(tmpdir(), "vibestar-claude-discovery-"));
  try {
    vi.stubEnv("HOME", home);
    const bin = join(home, ".local", "bin");
    await mkdir(bin, { recursive: true });
    await mkdir(join(home, ".claude"), { recursive: true });

    await writeFile(
      join(bin, "claude"),
      '#!/bin/sh\n[ "$1" = --version ] && [ "$PWD" = /tmp ] && [ ! -e "$HOME/.claude" ] && printf "Claude fixture\\n"\n',
      { mode: 0o700 },
    );

    const provider = new ClaudeProvider();

    expect(await provider.detect(home)).toMatchObject({
      installed: true,
      connected: false,
      version: "Claude fixture",
      models: [],
      error: claudeSubscriptionBlocked,
    });

    await writeFile(
      join(bin, "bwrap"),
      '#!/bin/sh\nprintf "bwrap: synthetic private diagnostic\\n" >&2\nexit 1\n',
      { mode: 0o700 },
    );

    const failed = await provider.detect(home);
    expect(failed).toMatchObject({ installed: false, connected: false });
    expect(failed.error).toContain("discovery sandbox could not start");
    expect(failed.error).not.toMatch(/sign-in|synthetic private diagnostic/i);
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

it("requires a private app-owned login directory and ignores the regular Claude configuration", async () => {
  const home = await mkdtemp(join(tmpdir(), "vibestar-claude-auth-"));
  try {
    vi.stubEnv("HOME", home);
    await mkdir(join(home, ".claude"));
    await expect(claudeLoginDirectory()).rejects.toMatchObject({ kind: "authentication" });

    const directory = join(home, ".config", "akkco-vibestar", "claude-code");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await expect(claudeLoginDirectory()).resolves.toBe(directory);
    await chmod(directory, 0o755);
    await expect(claudeLoginDirectory()).rejects.toMatchObject({ kind: "authentication" });
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

it("requires subscription authentication even on an account with a subscription", () => {
  const account = { apiProvider: "firstParty", subscriptionType: "pro" } as const;
  expect(usesClaudeSubscription(account)).toBe(true);
  expect(usesClaudeSubscription({ ...account, apiKeySource: "oauth" })).toBe(true);
  expect(usesClaudeSubscription({ ...account, apiKeySource: "ANTHROPIC_API_KEY" })).toBe(false);
  expect(usesClaudeSubscription({ ...account, apiKeySource: "/login managed key" })).toBe(false);
  expect(usesClaudeSubscription({ apiProvider: "firstParty" })).toBe(false);
});

it("only treats missing-session frames as recoverable before acceptance", () => {
  const provider = new ClaudeProvider();

  const invocation = provider.invocation({
    runId: "test",
    cwd: "/isolated",
    stage: 0,
    access: "read-only",
    config: { model: "sonnet", effort: "default", timeout_secs: 10 },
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
