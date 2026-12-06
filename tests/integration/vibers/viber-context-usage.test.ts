import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { AntigravityProvider } from "../../../apps/core/execution/providers/antigravity/antigravity";
import { CodexProvider } from "../../../apps/core/execution/providers/codex/codex";
import type { AgentRunRequest } from "../../../apps/core/execution/providers/contracts";
import { Rpc } from "../../../apps/core/rpc";
import {
  threadContextUsage,
  type ViberSession,
  type ViberSessionDetail,
} from "../../../apps/core/vibers/contracts";
import { createFixtureEngine, detectFixtureProvider } from "../../helpers/fixtures";
import { testProfileIds } from "../../helpers/viber-fixtures";

const model = "next-model";

/** Prompt directives make the fake Codex thread emit app-server context telemetry in order. */
const codexTelemetry = (prompt: string, threadId: string) =>
  [...prompt.matchAll(/\[(usage|foreign|no-window|compact) ?(\d*)\/?(\d*)\]/g)].map(
    ([, kind, used, window]) =>
      kind === "compact"
        ? { method: "thread/compacted", params: { threadId, turnId: "turn" } }
        : {
            method: "thread/tokenUsage/updated",
            params: {
              threadId: kind === "foreign" ? "another-thread" : threadId,
              turnId: "turn",
              tokenUsage: {
                total: { totalTokens: 999999 },
                last: { totalTokens: Number(used) },
                modelContextWindow: kind === "no-window" ? null : Number(window),
              },
            },
          },
  );

it("follows the bound native session's provider-reported context through switches, compaction and /clear", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibestar-context-usage-"));
  const requests: AgentRunRequest[] = [];
  const adapters = { codex: new CodexProvider(), antigravity: new AntigravityProvider() };

  const engine = await createFixtureEngine(join(directory, "data"), (_stage, name = "codex") => ({
    ...adapters[name as "codex" | "antigravity"],
    detect: async () => {
      const detection = { ...(await detectFixtureProvider()), provider: name };
      detection.models.push({ id: "other-model", supportedEfforts: ["high"] });
      return detection;
    },
    invocation: (request) => {
      requests.push(request);
      const threadId = request.conversation?.threadId ?? request.runId;
      const response = `Answer from ${name}`;

      // Antigravity print mode reports billing usage only, never context occupancy.
      const events =
        name === "codex"
          ? [
              { type: "thread.started", thread_id: threadId },
              ...codexTelemetry(request.prompt, threadId),
              { type: "item.completed", item: { type: "agent_message", text: response } },
              { type: "turn.completed" },
            ]
          : [
              {
                event: "result",
                result: {
                  status: "SUCCESS",
                  conversation_id: threadId,
                  response,
                  usage: { input_tokens: 4000, output_tokens: 50 },
                },
              },
            ];

      return {
        program: process.execPath,
        args: [
          "-e",
          `for (const event of ${JSON.stringify(events)}) console.log(JSON.stringify(event));`,
        ],
      };
    },
  }));

  const rpc = new Rpc(engine);

  try {
    const session = (await rpc.call("viber.session.create", {
      profile_id: testProfileIds.implementer,
      request_id: randomUUID(),
      selection: { provider: "antigravity", model, effort: "high" },
    })) as ViberSession;

    const scope = { session_id: session.id, profile_id: session.profile_id };

    const detail = async () =>
      ((await rpc.call("viber.session.detail", scope)) as ViberSessionDetail).session;

    const meter = async (provider: "codex" | "antigravity", selected = model) =>
      threadContextUsage((await detail()).threads[provider], selected);

    const turn = async (content: string, provider: "codex" | "antigravity", selected = model) => {
      await rpc.call("viber.session.send", {
        ...scope,
        request_id: randomUUID(),
        content,
        history_ids: [],
        selection: { provider, model: selected, effort: "high" },
      });

      await expect.poll(() => engine.isActive(`viber:${session.id}`)).toBe(false);
      return requests.at(-1)!;
    };

    // A provider without context telemetry stays unavailable instead of using billing totals.
    await turn("Plan the change", "antigravity");
    expect(await meter("antigravity")).toBeNull();

    // A fresh thread receiving the handoff reports occupancy that already includes it.
    // Late telemetry for another native thread is ignored.
    const handoff = await turn("Implement it [usage 41000/258400] [foreign 900/1000]", "codex");
    expect(handoff.conversation).toEqual({});
    expect(handoff.prompt).toContain("Plan the change");
    const codexThread = (await detail()).threads.codex!.thread_id;

    expect(await meter("codex")).toMatchObject({
      model,
      used_tokens: 41000,
      context_window: 258400,
    });

    // Another model on the same thread makes the reading incompatible.
    expect(await meter("codex", "other-model")).toBeNull();

    // Switching away shows the other session; switching back restores this one before sending.
    await turn("Review it", "antigravity");
    expect(await meter("antigravity")).toBeNull();
    expect(await meter("codex")).toMatchObject({ used_tokens: 41000 });

    // Compaction without a usable value clears the reading until the provider reports again.
    const resumed = await turn("Continue [usage 230000/258400] [compact]", "codex");
    expect(resumed.conversation).toEqual({ threadId: codexThread, confirmResume: true });
    expect(await meter("codex")).toBeNull();

    await turn("Continue [compact] [usage 52000/258400]", "codex");
    expect(await meter("codex")).toMatchObject({ used_tokens: 52000, context_window: 258400 });

    // A turn under another model advances the thread, so the earlier model's reading is dropped.
    await turn("Continue with another model", "codex", "other-model");
    expect((await detail()).threads.codex!.thread_id).toBe(codexThread);
    expect(await meter("codex")).toBeNull();
    await turn("Continue [usage 56000/258400]", "codex");
    expect(await meter("codex")).toMatchObject({ used_tokens: 56000 });

    // Telemetry without an effective window represents an unavailable reading.
    await turn("Continue [no-window 60000/]", "codex");
    expect(await meter("codex")).toBeNull();
    const last = await turn("Continue [usage 61000/258400]", "codex");

    // Late telemetry from a finished run cannot overwrite the saved reading.
    const finished = engine.db.all<{ id: string; viber_message_id: string }>(
      "SELECT id,viber_message_id FROM utility_runs WHERE id=?",
      last.runId,
    )[0]!;

    engine.viberSessions.store.recordContext(
      session.id,
      finished.viber_message_id,
      finished.id,
      codexThread,
      { model, used_tokens: 1, context_window: 2, observed_at: new Date().toISOString() },
    );

    expect(await meter("codex")).toMatchObject({ used_tokens: 61000 });

    // /clear starts fresh bindings that never inherit a previous reading.
    await rpc.call("viber.session.send", {
      ...scope,
      request_id: randomUUID(),
      content: "/clear",
      history_ids: [],
    });

    expect((await detail()).threads).toEqual({});
    expect(await meter("codex")).toBeNull();

    const fresh = await turn("Start again", "codex");
    expect(fresh.conversation).toEqual({});
    expect((await detail()).threads.codex!.thread_id).not.toBe(codexThread);
    expect(await meter("codex")).toBeNull();
  } finally {
    await engine.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 30000);
