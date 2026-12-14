import { it, expect, vi, beforeEach } from "vitest";

import { AntigravityProvider } from "../../../apps/core/execution/providers/antigravity/antigravity";
import { CodexProvider } from "../../../apps/core/execution/providers/codex/codex";
import { capture, checked } from "../../../apps/core/execution/runtime/process";
import { configurationError } from "../../../apps/core/execution/providers/contracts";
import { AgentRunner } from "../../../apps/core/execution/agents/agent-runner";
import { GitWorkspace } from "../../../apps/core/workspace/git/worktrees";
import { Database } from "../../../apps/core/storage/database";
import { defined } from "../../helpers/defined";

vi.mock(import("../../../apps/core/execution/runtime/process"), async (importOriginal) => ({
  ...(await importOriginal()),
  capture: vi.fn(),
  checked: vi.fn(),
}));

vi.mock("../../../apps/core/execution/providers/codex/codex-models", () => ({
  discoverCodexModels: vi.fn(async () => ({
    models: [
      {
        id: "current-model",
        isDefault: true,
        supportedEfforts: ["low", "high", "max"],
      },
    ],
  })),
}));

beforeEach(() => {
  vi.mocked(checked).mockImplementation(async (_program, args) =>
    args.includes("--version")
      ? "official CLI"
      : "--no-daemon --json --sandbox --output-schema --ignore-user-config --ignore-rules --skip-git-repo-check",
  );

  vi.mocked(capture).mockImplementation(async (_program, args) => ({
    duration_ms: 1,
    code: 0,
    stdout:
      args[0] === "models"
        ? "gemini-3.8-flash-high\tGemini 3.8 Flash High\nclaude-sonnet-4-6\tClaude Sonnet\n"
        : args[0] === "login"
          ? "Logged in using ChatGPT"
          : "--mode --sandbox --effort --input-format --output-format --json-schema --conversation",
    stderr: "",
  }));
});

it("returns a pre-refresh detection to its caller without replacing the refreshed cache", async () => {
  const db = await Database.open(":memory:");
  try {
    const provider = new AntigravityProvider();
    const runner = new AgentRunner("/tmp", db, new GitWorkspace("/tmp"), vi.fn(), () => provider);
    const current = await provider.detect("/tmp");
    const stale = { ...current, version: "stale" };
    let finish!: (detection: typeof stale) => void;

    const pending = new Promise<typeof stale>((resolve) => {
      finish = resolve;
    });

    const detect = vi
      .spyOn(provider, "detect")
      .mockReturnValueOnce(pending)
      .mockResolvedValue(current);

    const signal = new AbortController().signal;

    const beforeRefresh = runner["detect"](provider, signal);
    runner.clearProviderDetection();
    await expect(runner["detect"](provider, signal)).resolves.toBe(current);
    finish(stale);
    await expect(beforeRefresh).resolves.toBe(stale);
    await expect(runner["detect"](provider, signal)).resolves.toBe(current);
    expect(detect).toHaveBeenCalledTimes(2);
  } finally {
    db.close();
  }
});

it("marks authenticated Antigravity connected from official model discovery", async () => {
  const d = await new AntigravityProvider().detect("/tmp");
  expect(d).toMatchObject({ installed: true, connected: true, error: null });

  expect(d.models[0]).toMatchObject({
    id: "gemini-3.8-flash-high",
    supportedEfforts: ["high"],
  });

  expect(
    configurationError(d, {
      model: defined(d.models[0], "first detected model").id,
      effort: "low",
      timeout_secs: 30,
    }),
  ).toContain("does not support");
});

it("shows unavailable Antigravity authentication without fabricating an account", async () => {
  vi.mocked(capture).mockImplementation(async (_program, args) => ({
    duration_ms: 1,
    code: args[0] === "models" ? 1 : 0,
    stdout: "--mode --sandbox --effort --input-format --output-format --json-schema --conversation",
    stderr: "Sign in required",
  }));

  expect(await new AntigravityProvider().detect("/tmp")).toMatchObject({
    installed: true,
    connected: false,
    models: [],
    error: "Sign in required",
  });
});

it("rejects Antigravity versions without streamed stdin support before execution", async () => {
  vi.mocked(capture).mockClear();

  vi.mocked(capture).mockResolvedValue({
    duration_ms: 1,
    code: 0,
    stdout: "--mode --sandbox --effort --output-format --json-schema --conversation",
    stderr: "",
  });

  const detection = await new AntigravityProvider().detect("/tmp");
  expect(detection.connected).toBe(false);
  expect(detection.capabilities).toEqual([]);
  expect(detection.error).toContain("Installed CLI lacks --input-format");
  expect(capture).toHaveBeenCalledTimes(1);
});

it("requires explicit capabilities for newly discovered unsuffixed Antigravity models", async () => {
  vi.mocked(capture).mockImplementation(async (_program, args) => ({
    duration_ms: 1,
    code: 0,
    stdout:
      args[0] === "models"
        ? "future-model\tFuture model\n"
        : "--mode --sandbox --effort --input-format --output-format --json-schema --conversation",
    stderr: "",
  }));

  const d = await new AntigravityProvider().detect("/tmp");
  expect(d.connected).toBe(true);

  expect(
    configurationError(d, {
      model: "future-model",
      effort: "high",
      timeout_secs: 30,
    }),
  ).toContain("capabilities unavailable");
});

it("uses discovered Codex model efforts, including newer supported levels", async () => {
  const d = await new CodexProvider().detect("/tmp");
  expect(d.connected).toBe(true);

  expect(
    configurationError(d, {
      model: "current-model",
      effort: "max",
      timeout_secs: 30,
    }),
  ).toBeNull();

  expect(
    configurationError(d, {
      model: "current-model",
      effort: "xhigh",
      timeout_secs: 30,
    }),
  ).toContain("does not support");

  expect(
    configurationError(d, {
      model: "unknown",
      effort: "high",
      timeout_secs: 30,
    }),
  ).toContain("not available");
});

it("uses automatic reasoning for Antigravity Claude models and never sends an unsupported effort flag", async () => {
  vi.mocked(capture).mockImplementation(async (_program, args) => ({
    duration_ms: 1,
    code: 0,
    stderr: "",
    stdout:
      args[0] === "models"
        ? "claude-opus-4-6-thinking\tClaude Opus\nclaude-sonnet-4-6\tClaude Sonnet\n"
        : "--mode --sandbox --effort --input-format --output-format --json-schema --conversation",
  }));

  const provider = new AntigravityProvider();
  const detection = await provider.detect("/tmp");
  for (const model of detection.models) {
    expect(model.supportedEfforts).toEqual(["default"]);

    expect(
      configurationError(detection, { model: model.id, effort: "high", timeout_secs: 30 }),
    ).toContain("does not support");

    expect(
      configurationError(detection, { model: model.id, effort: "default", timeout_secs: 30 }),
    ).toBeNull();

    const invocation = provider.invocation({
      runId: "test",
      cwd: "/tmp",
      stage: 0,
      access: "workspace-write",
      config: { model: model.id, effort: "default", timeout_secs: 30 },
      prompt: "Hello",
      schemaPath: "",
      schema: {},
      conversation: {},
    });

    expect(invocation.args).not.toContain("--effort");
  }
});
