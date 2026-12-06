import { expect, it } from "vitest";
import {
  handoffBudget,
  handoffPrompt,
  historyTool,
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
  expect(context).toContain("read_conversation_history");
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

it("finds the latest Continue's target even after it scrolls off the first history page", () => {
  const earlier = message("old", "user", "Pick a third sushi dish");
  const recent = message("recent", "user", "niceone");

  const newerMessages = Array.from({ length: 21 }, (_, index) =>
    message(`new-${index}`, "user", `Later message ${index}`),
  );

  const tool = historyTool(() => [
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
  ]);

  const signal = new AbortController().signal;

  expect(tool.run({}, signal)).toMatchObject({
    latest_continuation: { id: "recent-play", continue_message_id: recent.id },
    next_offset: 20,
  });

  expect(tool.run({ item_id: "recent-play" }, signal)).toMatchObject({
    continue_message_id: recent.id,
  });

  expect(tool.run({ item_id: recent.id }, signal)).toMatchObject({ content: "niceone" });
});
