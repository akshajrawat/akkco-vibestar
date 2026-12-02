import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import {
  ClaudeProvider,
  claudeLoginInstructions,
  claudeLoginDirectory,
  type ClaudeTurn,
} from "../../apps/core/execution/providers/claude";
import {
  claudeEvents,
  claudeArguments,
  claudeToolAllowed,
  findClaudeTranscript,
} from "../../apps/core/execution/providers/claude-worker";

const turn: ClaudeTurn = {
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
    expect(args).toContain("--restricted");
    expect(args[args.indexOf("--resume") + 1]).toBe("/saved/session.jsonl");
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Glob,Grep");
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
    expect(settings.permissions.allow).toEqual(["Read", "Glob", "Grep", "mcp__vibestar__check"]);
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toContain("--claude-tool-policy");

    const check = (tool_name: string, tool_input: Record<string, unknown>, tools = ["Read"]) =>
      claudeToolAllowed(
        { hook_event_name: "PreToolUse", tool_name, tool_input },
        dir,
        [dir],
        tools,
        ["mcp__vibestar__check"],
      );

    await writeFile(join(dir, "inside.txt"), "example");
    await symlink("/etc/passwd", join(dir, "outside.txt"));
    await symlink("/tmp/vibestar-claude-unmounted/location", join(dir, "dangling.txt"));
    await expect(check("Read", { file_path: "inside.txt" })).resolves.toBe(true);
    await expect(check("Read", { file_path: "outside.txt" })).resolves.toBe(false);
    await expect(check("Write", { file_path: "inside.txt" })).resolves.toBe(false);
    await expect(check("Bash", { command: "true" })).resolves.toBe(false);
    await expect(check("mcp__vibestar__other", {})).resolves.toBe(false);
    await expect(check("mcp__vibestar__check", {})).resolves.toBe(true);
    await expect(check("Write", { file_path: "dangling.txt" }, ["Write"])).resolves.toBe(false);
    await expect(check("Write", { file_path: "new/nested.txt" }, ["Write"])).resolves.toBe(true);

    const background = claudeArguments(dir, { ...turn, background: true }, turn.resume!);
    expect(background[background.indexOf("--tools") + 1]).toBe("");
    expect(background).toContain("--no-session-persistence");
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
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

it("checks native sign-in separately from sandbox startup", async () => {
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
    [ "$PWD" = /tmp ] && [ ! -e "$HOME/.claude" ] && printf '2.1.334 (Claude fixture)\\n'
    ;;
  auth)
    [ "$2 $3" = "status --json" ] && [ -f "$CLAUDE_CONFIG_DIR/signed-in" ] &&
      printf '{"loggedIn":true}\\n'
    ;;
esac
`,
      { mode: 0o700 },
    );

    const provider = new ClaudeProvider();

    expect(await provider.detect(home)).toMatchObject({
      installed: true,
      connected: false,
      version: "2.1.334 (Claude fixture)",
      models: [],
      error: claudeLoginInstructions,
    });

    const login = await claudeLoginDirectory(true);
    await writeFile(join(login, "signed-in"), "");

    expect(await provider.detect(home)).toMatchObject({
      installed: true,
      connected: true,
      version: "2.1.334 (Claude fixture)",
      error: null,
      models: expect.arrayContaining([expect.objectContaining({ id: "default", isDefault: true })]),
    });

    await writeFile(
      join(bin, "bwrap"),
      `#!/bin/sh
case " $* " in
  *" auth status --json "*) printf 'bwrap: synthetic auth mount failure\\n' >&2; exit 1 ;;
  *) printf '2.1.334 (Claude fixture)\\n' ;;
esac
`,
      { mode: 0o700 },
    );

    expect(await provider.detect(home)).toMatchObject({
      installed: true,
      connected: false,
      error: "The Claude Code sign-in check sandbox could not start.",
    });

    await rm(join(bin, "bwrap"));

    await writeFile(join(bin, "claude"), "#!/bin/sh\nprintf '2.1.333 (Claude Code)\\n'\n", {
      mode: 0o700,
    });

    expect(await provider.detect(home)).toMatchObject({
      installed: true,
      connected: false,
      error: expect.stringContaining("Update Claude Code to 2.1.334"),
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
