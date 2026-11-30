import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { NormalizedEvent } from "../../apps/core/domain";
import type { AgentRunRequest } from "../../apps/core/execution/providers/contracts";
import { openCodeAcpConversation } from "../../apps/core/execution/providers/opencode-acp";
import { detectOpenCode } from "../../apps/core/execution/providers/opencode-models";
import { execute } from "../../apps/core/execution/runtime/process";

const live = process.env.OPENCODE_LIVE === "1" ? it : it.skip;

describe("OpenCode live ACP smoke", () => {
  live(
    "detects an authenticated Go catalog, streams a turn, and resumes the same session",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "vibestar-opencode-live-"));
      const home = process.env.HOME;
      // The test harness isolates HOME; the live smoke must use the real OpenCode login.
      if (process.env.OPENCODE_LIVE_HOME) {
        process.env.HOME = process.env.OPENCODE_LIVE_HOME;
      }

      try {
        const detection = await detectOpenCode(directory);
        expect(detection.installed).toBe(true);
        expect(detection.connected, detection.error ?? "").toBe(true);
        expect(detection.models.some((model) => model.id.startsWith("opencode-go/"))).toBe(true);

        const model = detection.models.find(
          (entry) => entry.id === "opencode-go/deepseek-v4.1-flash",
        );

        if (!model) {
          return;
        }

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
          config: { model: model.id, effort: "high", timeout_secs: 120 },
          prompt: "Reply with exactly: OPENCODE-OK",
          schemaPath: join(directory, "schema.json"),
          schema: { type: "object" },
          conversation: {},
        });

        expect(first.output.code).toBe(0);
        expect(first.thread).toMatch(/^ses_/);
        expect(first.events.some((event) => event.kind === "run.completed")).toBe(true);

        expect(
          first.events.some(
            (event) =>
              event.kind === "message" &&
              typeof (event.data as { text_delta?: string }).text_delta === "string" &&
              (event.data as { text_delta: string }).text_delta.includes("OPENCODE-OK"),
          ),
        ).toBe(true);

        const second = await run({
          runId: "live-2",
          cwd: directory,
          stage: 1,
          access: "read-only",
          config: { model: model.id, effort: "high", timeout_secs: 120 },
          prompt: "Reply with exactly: RESUME-OK",
          schemaPath: join(directory, "schema.json"),
          schema: { type: "object" },
          conversation: { threadId: first.thread!, confirmResume: true },
        });

        expect(second.output.code).toBe(0);
        expect(second.thread).toBe(first.thread);
        expect(second.events.some((event) => event.kind === "run.completed")).toBe(true);
      } finally {
        await rm(directory, { recursive: true, force: true });
        process.env.HOME = home;
      }
    },
    300_000,
  );

  live(
    "sends session/cancel and does not report a completed turn when stopped",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "vibestar-opencode-stop-"));
      const home = process.env.HOME;
      if (process.env.OPENCODE_LIVE_HOME) {
        process.env.HOME = process.env.OPENCODE_LIVE_HOME;
      }

      try {
        const detection = await detectOpenCode(directory);
        if (!detection.connected) {
          return;
        }

        const model = detection.models.find(
          (entry) => entry.id === "opencode-go/deepseek-v4.1-flash",
        );

        if (!model) {
          return;
        }

        const invocation = openCodeAcpConversation({
          runId: "live-stop",
          cwd: directory,
          stage: 1,
          access: "read-only",
          config: { model: model.id, effort: "high", timeout_secs: 120 },
          prompt: "Count slowly from 1 to 500, one number per line.",
          schemaPath: join(directory, "schema.json"),
          schema: { type: "object" },
          conversation: {},
        });

        const events: NormalizedEvent[] = [];
        let cancelled = false;
        const cancel = invocation.inputProtocol.cancel;

        invocation.inputProtocol.cancel = (send) => {
          cancelled = true;
          cancel?.(send);
        };

        const controller = new AbortController();
        setTimeout(() => controller.abort(), 1000);

        await execute({
          ...invocation,
          cwd: directory,
          signal: controller.signal,
          timeoutMs: 120_000,
          onLine: (stream, line) => {
            if (stream === "stdout") {
              events.push(...invocation.normalize(JSON.parse(line)));
            }
          },
        }).catch(() => undefined);

        expect(cancelled).toBe(true);
        expect(events.some((event) => event.kind === "run.completed")).toBe(false);
      } finally {
        await rm(directory, { recursive: true, force: true });
        process.env.HOME = home;
      }
    },
    300_000,
  );
});
