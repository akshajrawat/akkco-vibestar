import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { NormalizedEvent } from "../../../apps/core/domain";
import type { AgentRunRequest } from "../../../apps/core/execution/providers/contracts";
import { openCodeAcpConversation } from "../../../apps/core/execution/providers/opencode/opencode-acp";
import { detectOpenCode } from "../../../apps/core/execution/providers/opencode/opencode-models";
import { execute } from "../../../apps/core/execution/runtime/process";

const live = process.env.OPENCODE_LIVE === "1" ? it : it.skip;

const useLiveHome = () => {
  const previous = process.env.HOME;
  const configured = process.env.OPENCODE_LIVE_HOME;

  // The harness isolates HOME. Opted-in tests can use an explicitly selected login.
  if (configured) {
    process.env.HOME = configured;
  }

  return () => {
    if (previous === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previous;
    }
  };
};

const liveConfig = async (directory: string): Promise<AgentRunRequest["config"]> => {
  const detection = await detectOpenCode(directory);
  if (!detection.connected) {
    throw new Error(`OpenCode live smoke requires an authenticated Go account: ${detection.error}`);
  }

  const model = detection.models.find(
    (entry) => entry.id.startsWith("opencode-go/") && entry.supportedEfforts?.length,
  );

  const effort = model?.supportedEfforts?.includes("high") ? "high" : model?.supportedEfforts?.[0];
  if (!model || !effort) {
    throw new Error("OpenCode live smoke requires an available Go model with a supported effort.");
  }

  return { model: model.id, effort, timeout_secs: 120 };
};

describe("OpenCode live ACP smoke", () => {
  live(
    "detects an authenticated Go catalog, streams a turn, and resumes the same session",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "vibestar-opencode-live-"));
      const restoreHome = useLiveHome();

      try {
        const config = await liveConfig(directory);

        const run = async (request: AgentRunRequest) => {
          const invocation = openCodeAcpConversation(request);
          const events: NormalizedEvent[] = [];
          let thread: string | null = null;

          const output = await execute({
            ...invocation,
            cwd: directory,
            timeoutMs: 120_000,
            onLine: (stream, line) => {
              if (stream !== "stdout") {
                return;
              }

              const raw = JSON.parse(line);
              thread = invocation.conversationId(raw) ?? thread;
              events.push(...invocation.normalize(raw));
            },
          });

          return { output, events, thread };
        };

        const first = await run({
          runId: "live-1",
          cwd: directory,
          stage: 1,
          access: "read-only",
          config,
          prompt: "Reply with exactly: OPENCODE-OK",
          schemaPath: join(directory, "schema.json"),
          schema: { type: "object" },
          conversation: {},
        });

        expect(first.output.code).toBe(0);
        expect(first.thread).toMatch(/^ses_/);
        expect(first.events.some((event) => event.kind === "run.completed")).toBe(true);

        const message = first.events
          .filter((event) => event.kind === "message")
          .map((event) => (event.data as { text_delta?: string }).text_delta ?? "")
          .join("");

        expect(message).toContain("OPENCODE-OK");

        const second = await run({
          runId: "live-2",
          cwd: directory,
          stage: 1,
          access: "read-only",
          config,
          prompt: "Reply with exactly: RESUME-OK",
          schemaPath: join(directory, "schema.json"),
          schema: { type: "object" },
          conversation: { threadId: first.thread!, confirmResume: true },
        });

        expect(second.output.code).toBe(0);
        expect(second.thread).toBe(first.thread);
        expect(second.events.some((event) => event.kind === "run.completed")).toBe(true);
      } finally {
        restoreHome();
        await rm(directory, { recursive: true, force: true });
      }
    },
    300_000,
  );

  live(
    "sends session/cancel and does not report a completed turn when stopped",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "vibestar-opencode-stop-"));
      const restoreHome = useLiveHome();

      try {
        const config = await liveConfig(directory);

        const invocation = openCodeAcpConversation({
          runId: "live-stop",
          cwd: directory,
          stage: 1,
          access: "read-only",
          config,
          prompt: "Count slowly from 1 to 500, one number per line.",
          schemaPath: join(directory, "schema.json"),
          schema: { type: "object" },
          conversation: {},
        });

        const events: NormalizedEvent[] = [];
        const cancellations: unknown[] = [];
        let thread: string | null = null;
        const cancel = invocation.inputProtocol.cancel;

        invocation.inputProtocol.cancel = (send) => {
          cancel?.((message) => {
            cancellations.push(message);
            send(message);
          });
        };

        const controller = new AbortController();

        await expect(
          execute({
            ...invocation,
            cwd: directory,
            signal: controller.signal,
            timeoutMs: 120_000,
            onLine: (stream, line) => {
              if (stream !== "stdout") {
                return;
              }

              const raw = JSON.parse(line);
              thread = invocation.conversationId(raw) ?? thread;
              const updates = invocation.normalize(raw);
              events.push(...updates);
              if (updates.some((event) => event.kind === "message")) {
                controller.abort();
              }
            },
          }),
        ).rejects.toMatchObject({ kind: "cancelled", message: "Run cancelled" });

        expect(thread).toMatch(/^ses_/);

        expect(cancellations).toEqual([
          { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: thread } },
        ]);

        expect(events.some((event) => event.kind === "run.completed")).toBe(false);
      } finally {
        restoreHome();
        await rm(directory, { recursive: true, force: true });
      }
    },
    300_000,
  );
});
