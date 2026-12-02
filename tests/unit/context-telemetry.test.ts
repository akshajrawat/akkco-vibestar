import { expect, it } from "vitest";

import { acpContextTelemetry } from "../../apps/core/execution/providers/antigravity/antigravity-acp";
import { codexContextTelemetry } from "../../apps/core/execution/providers/codex/codex-conversation";

it("reads Codex occupancy from the last request against the effective window", () => {
  const usage = (tokenUsage: object) => ({
    method: "thread/tokenUsage/updated",
    params: { threadId: "thread", turnId: "turn", tokenUsage },
  });

  expect(
    codexContextTelemetry(
      usage({
        total: { totalTokens: 900000 },
        last: { totalTokens: 41000 },
        modelContextWindow: 258400,
      }),
    ),
  ).toEqual({ kind: "reading", threadId: "thread", usedTokens: 41000, contextWindow: 258400 });

  expect(
    codexContextTelemetry(usage({ last: { totalTokens: 41000 }, modelContextWindow: null })),
  ).toEqual({ kind: "reset", threadId: "thread" });

  expect(
    codexContextTelemetry(usage({ total: { totalTokens: 41000 }, modelContextWindow: 1 })),
  ).toEqual({
    kind: "reset",
    threadId: "thread",
  });

  for (const compaction of [
    { method: "thread/compacted", params: { threadId: "thread", turnId: "turn" } },
    {
      method: "item/completed",
      params: { threadId: "thread", item: { id: "c", type: "contextCompaction" } },
    },
  ]) {
    expect(codexContextTelemetry(compaction)).toEqual({ kind: "reset", threadId: "thread" });
  }

  expect(codexContextTelemetry({ method: "thread/compacted", params: { threadId: "" } })).toEqual({
    kind: "reset",
  });

  expect(codexContextTelemetry({ method: "item/completed", params: { item: {} } })).toBeNull();
  expect(codexContextTelemetry({ type: "turn.completed" })).toBeNull();
});

it("reads ACP usage_update occupancy and ignores billing-only usage", () => {
  const update = (fields: object) => ({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "session", update: { sessionUpdate: "usage_update", ...fields } },
  });

  expect(acpContextTelemetry(update({ used: 53000, size: 200000, cost: {} }))).toEqual({
    kind: "reading",
    threadId: "session",
    usedTokens: 53000,
    contextWindow: 200000,
  });

  expect(acpContextTelemetry(update({ used: 53000 }))).toEqual({
    kind: "reset",
    threadId: "session",
  });

  expect(acpContextTelemetry(update({ used: 1.5, size: 0 }))).toEqual({
    kind: "reset",
    threadId: "session",
  });

  expect(acpContextTelemetry(update({ inputTokens: 999, outputTokens: 7 }))).toBeNull();

  expect(
    acpContextTelemetry({ jsonrpc: "2.0", id: 6, result: { usage: { totalTokens: 5 } } }),
  ).toBeNull();
});
