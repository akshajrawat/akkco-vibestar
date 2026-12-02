import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";

import {
  ClaudeProvider,
  claudeKeyPath,
  type ClaudeTurn,
} from "../../apps/core/execution/providers/claude";
import {
  claudeEvents,
  claudeSdkOptions,
  findClaudeTranscript,
} from "../../apps/core/execution/providers/claude-worker";

const turn: ClaudeTurn = {
  kind: "turn",
  apiKey: "sk-ant-api03-test-only",
  prompt: "Read the worktree",
  model: "sonnet",
  effort: "high",
  resume: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa",
  access: "read-only",
  nativeTools: { command: "node", args: ["tools.cjs"] },
  nativeToolNames: ["check"],
};

it("uses the explicit Console key and denies extra permissions and ambient settings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vibestar-claude-policy-"));
  try {
    const api = claudeSdkOptions("/isolated", turn.apiKey, new AbortController(), dir, turn);

    expect(api).toMatchObject({
      model: "sonnet",
      effort: "high",
      resume: turn.resume,
      settingSources: [],
      strictMcpConfig: true,
      tools: ["Read", "Glob", "Grep"],
      allowedTools: ["Read", "Glob", "Grep", "mcp__vibestar__check"],
    });

    expect(api.env?.ANTHROPIC_API_KEY).toBe(turn.apiKey);
    expect(api.env?.ANTHROPIC_BASE_URL).toBe("https://api.anthropic.com");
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

    const writable = claudeSdkOptions("/isolated", turn.apiKey, new AbortController(), dir, {
      ...turn,
      access: "workspace-write",
    });

    await symlink("/tmp/vibestar-claude-unmounted/location", join(dir, "dangling.txt"));

    await expect(check("Write", { file_path: "dangling.txt" }, writable)).resolves.toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });

    await expect(check("Write", { file_path: "new/nested.txt" }, writable)).resolves.toEqual({});

    expect(
      claudeSdkOptions("/isolated", turn.apiKey, new AbortController(), dir, {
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

  expect(provider.conversationId(frames[0])).toBe(session_id);
  expect(provider.result(frames.at(-1)!, true)).toEqual({ summary: "Hello" });

  expect(frames.at(-1)?.usage).toEqual({
    input_tokens: 10,
    cached_input_tokens: 3,
    output_tokens: 7,
    total_tokens: 17,
  });

  expect(JSON.stringify(frames)).not.toContain("Private prompt");
});

it("requires a private provider-specific key file even when ambient credentials exist", async () => {
  const home = await mkdtemp(join(tmpdir(), "vibestar-claude-auth-"));
  try {
    vi.stubEnv("HOME", home);
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-api03-ambient-test");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "ambient-login-test");
    const provider = new ClaudeProvider();

    const prepare = () =>
      provider.invocation({
        runId: "test",
        cwd: home,
        stage: 0,
        access: "read-only",
        config: { model: "sonnet", effort: "default", timeout_secs: 10 },
        prompt: "Test",
        schemaPath: "",
        schema: {},
        conversation: {},
      });

    await expect(prepare()).rejects.toMatchObject({ kind: "authentication" });
    const path = claudeKeyPath(home);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, turn.apiKey, { mode: 0o644 });
    await expect(prepare()).rejects.toMatchObject({ kind: "authentication" });
    await chmod(path, 0o600);
    const invocation = await prepare();
    expect(invocation.args.join(" ")).not.toContain(turn.apiKey);
    const send = vi.fn();
    invocation.inputProtocol.start(send);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ apiKey: turn.apiKey }));
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

it("checks memory consent at dispatch and forwards compaction for the affected session", async () => {
  const home = await mkdtemp(join(tmpdir(), "vibestar-claude-memory-"));
  try {
    vi.stubEnv("HOME", home);
    const path = claudeKeyPath(home);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, turn.apiKey, { mode: 0o600 });
    let sharing = true;
    const recordShares = vi.fn();
    let recalled: string[] = [];

    const recall = vi.fn(() => {
      recalled = sharing ? ["remembered fact"] : [];
      return recalled;
    });

    const compact = vi.fn();
    const provider = new ClaudeProvider();

    const prepare = () =>
      provider.invocation({
        runId: "test",
        cwd: home,
        stage: 0,
        access: "read-only",
        config: { model: "sonnet", effort: "default", timeout_secs: 10 },
        prompt: "Question",
        schemaPath: "",
        schema: {},
        conversation: { threadId: turn.resume },
        viberMemory: {
          recall,
          onInputAccepted: (id) => recordShares(id, recalled),
          compact,
        },
      });

    const revoked = await prepare();
    expect(recall).not.toHaveBeenCalled();
    sharing = false;
    const send = vi.fn<(turn: ClaudeTurn) => void>();
    revoked.inputProtocol.start(send);
    const accepted = JSON.stringify({ type: "accepted", session_id: turn.resume });
    revoked.inputProtocol.receive(accepted);
    expect(send.mock.lastCall?.[0].prompt).toBe("Question");
    expect(recordShares).toHaveBeenLastCalledWith(turn.resume, []);

    sharing = true;
    const allowed = await prepare();
    allowed.inputProtocol.start(send);
    allowed.inputProtocol.receive(accepted);
    expect(send.mock.lastCall?.[0].prompt).toContain("remembered fact");
    expect(recordShares).toHaveBeenLastCalledWith(turn.resume, ["remembered fact"]);
    expect(compact).not.toHaveBeenCalled();

    const observe = claudeEvents(
      (frame) => allowed.inputProtocol.receive(JSON.stringify(frame)),
      "prompt",
    );

    observe({
      type: "system",
      subtype: "compact_boundary",
      session_id: turn.resume!,
      uuid: randomUUID(),
      compact_metadata: { trigger: "auto", pre_tokens: 10 },
    });

    expect(compact).toHaveBeenCalledExactlyOnceWith(turn.resume);
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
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

    await expect(findClaudeTranscript(config, id)).resolves.toBe(saved);
    await writeFile(saved, "");
    await expect(findClaudeTranscript(config, id)).resolves.toBeUndefined();
    await rm(saved);
    await expect(findClaudeTranscript(config, id)).resolves.toBeUndefined();
    await expect(findClaudeTranscript(config, "../another-viber")).resolves.toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
