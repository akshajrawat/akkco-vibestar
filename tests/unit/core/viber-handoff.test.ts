import { expect, it, vi } from "vitest";
import { contextTool, type MemoryMatch } from "../../../apps/core/vibers/continuity/context";
import {
  handoffBudget,
  handoffPrompt,
  selectHistory,
  type HistoryItem,
} from "../../../apps/core/vibers/continuity/handoff";

const message = (id: string, role: HistoryItem["role"], content: string): HistoryItem => ({
  id,
  role,
  kind: "message",
  status: "completed",
  content,
});

it("keeps the newest prompt, newest assistant item and original request in chronological order", () => {
  const items = [
    message("original", "user", "First request " + "a".repeat(680)),
    message("older-reply", "assistant", "Earlier reply " + "b".repeat(640)),
    message("oversize", "user", "é".repeat(4000)),
    message("other-recent", "assistant", "Other reply " + "c".repeat(1900)),
    message("latest-user", "user", "Latest user request " + "d".repeat(690)),
    message("latest-reply", "assistant", "Latest answer " + "e".repeat(760)),
  ];

  const budget = handoffBudget("1024");
  const context = selectHistory(items, budget)!;

  expect(Buffer.byteLength(JSON.stringify(context))).toBeLessThanOrEqual(budget);
  expect(context).toContain("Selected 4 items; omitted 2.");
  expect(context).toContain("Omitted item IDs: oversize, other-recent.");
  expect(context).toContain("get_context");
  const included = items.filter(({ id }) => id !== "oversize" && id !== "other-recent");
  expect(included.every(({ content }) => context.includes(content))).toBe(true);

  expect(context.match(/^\[(?:user|assistant).* · ([^\]]+)\]$/gm)).toEqual([
    "[user message · completed · original]",
    "[assistant message · completed · older-reply]",
    "[user message · completed · latest-user]",
    "[assistant message · completed · latest-reply]",
  ]);

  const userText = "A new request\n" + "👋".repeat(9000);
  const fresh = handoffPrompt(userText, context, "Viber instructions");

  expect(JSON.parse(fresh.slice(fresh.indexOf("\n\n") + 2)).inputs.at(-1)).toEqual({
    role: "user",
    content: userText,
  });

  expect(handoffPrompt(userText, context).endsWith(userText)).toBe(true);
});

it("applies the default budget and clamps configured budgets to the supported range", () => {
  expect(handoffBudget("bad")).toBe(64_000);
  expect(handoffBudget("100")).toBe(4_096);
  expect(handoffBudget("32_000")).toBe(64_000);
  expect(handoffBudget("32000")).toBe(128_000);
  expect(handoffBudget("90000")).toBe(256_000);
});

it("keeps omitted history discoverable when no item fits", () => {
  const history = [message("oversized", "user", "🙂".repeat(1500))];
  const context = selectHistory(history, handoffBudget("1024"))!;
  expect(context).toContain("Selected 0 items; omitted 1.");
  expect(context).toContain("Omitted item IDs: oversized.");
  expect(context).not.toContain("🙂");
});

it("finds the latest Continue's target even after it scrolls off the first history page", async () => {
  const earlier = message("old", "user", "Pick a third sushi dish");
  const recent = message("recent", "user", "niceone");

  const newerMessages = Array.from({ length: 21 }, (_, index) =>
    message(`new-${index}`, "user", `Later message ${index}`),
  );

  const tool = contextTool({
    history: () => [
      earlier,
      {
        ...message("old-play", "user", "Continue where you left off."),
        continue_message_id: earlier.id,
      },
      recent,
      {
        ...message("recent-play", "user", "Continue where you left off."),
        continue_message_id: recent.id,
      },
      ...newerMessages,
    ],
    search: () => [],
  });

  const signal = new AbortController().signal;

  await expect(tool.run({}, signal)).resolves.toMatchObject({
    history: {
      latest_continuation: { id: "recent-play", continue_message_id: recent.id },
      next_offset: 5,
    },
  });

  await expect(tool.run({ item_id: "recent-play", surrounding: 1 }, signal)).resolves.toMatchObject(
    {
      history: {
        continue_message_id: recent.id,
        surrounding: [
          { id: "recent", content: "niceone" },
          { id: "new-0", content: "Later message 0" },
        ],
      },
    },
  );

  await expect(tool.run({ item_id: recent.id }, signal)).resolves.toMatchObject({
    history: { content: "niceone" },
  });
});

it("routes get_context across history, memory, both, and rejects conflicting arguments", async () => {
  const activity = vi.fn();

  const search = vi.fn(() => [
    {
      id: "m1",
      session_id: "s1",
      role: "user" as const,
      created_at: "2026-01-01T00:00:00.000Z",
      passage: "alpha beta",
    },
    {
      id: "m2",
      session_id: "s1",
      role: "assistant" as const,
      created_at: "2026-01-01T00:01:00.000Z",
      passage: "gamma delta",
    },
  ]);

  const recall = vi.fn(async (): Promise<{ items: MemoryMatch[]; available: boolean }> => ({
    items: [
      {
        id: "mem-1",
        text: "Use TypeScript",
        scope: "repository",
        source_message_id: "m1",
        source_session_id: "s1",
        created_at: "2026-01-01T00:00:00.000Z",
      },
    ],
    available: true,
  }));

  const tool = contextTool({
    history: () => [message("m1", "user", "alpha beta")],
    search,
    recall,
    activity,
  });

  const signal = new AbortController().signal;
  expect(tool.name).toBe("get_context");

  await expect(tool.run({ query: "alpha", item_id: "m1" }, signal)).resolves.toEqual({
    error: "Use a query for search or item_id for exact history.",
  });

  await expect(tool.run({ source: "memory", item_id: "m1" }, signal)).resolves.toEqual({
    error: "Use a query for search or item_id for exact history.",
  });

  await expect(tool.run({ source: "memory" }, signal)).resolves.toEqual({
    error: "Use a query for search or item_id for exact history.",
  });

  const both = await tool.run({ query: "alpha", limit: 1 }, signal);

  expect(both).toMatchObject({
    history: { items: [{ id: "m1" }], next_offset: 1 },
    memory: { items: [{ id: "mem-1", scope: "repository" }], next_offset: null, available: true },
  });

  expect(search).toHaveBeenCalledWith("alpha", 0, 2);
  expect(recall).toHaveBeenCalledWith("alpha", 0, 2, signal);

  expect(activity).toHaveBeenLastCalledWith({
    source: "both",
    query: "alpha",
    item_id: undefined,
    count: 2,
    memory_available: true,
  });

  const memOnly = await tool.run({ source: "memory", query: "typescript" }, signal);
  expect(memOnly).not.toHaveProperty("history");

  expect(memOnly).toMatchObject({
    memory: { items: [{ id: "mem-1" }], available: true },
  });
});
