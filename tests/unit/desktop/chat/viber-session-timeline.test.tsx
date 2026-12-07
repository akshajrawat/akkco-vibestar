// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";

import { AgentTimeline } from "../../../../apps/desktop/features/chat/AgentTimeline";
import type { AgentEvent, Run } from "../../../../apps/desktop/lib/types";

const run: Run = {
  id: "run",
  stage: 0,
  provider: "antigravity",
  model: "model",
  effort: "high",
  prompt: "Hello",
  purpose: "Orbit session",
  status: "running",
  started_at: "2026-11-17T12:00:00.000Z",
  ended_at: null,
  exit_code: null,
  pid: null,
  conversation_id: null,
  output: null,
  error: null,
};

const event: AgentEvent = {
  id: 1,
  run_id: "run",
  task_id: null,
  timestamp: run.started_at,
  kind: "command.started",
  data: JSON.stringify({ command: "npm test", call_id: "command" }),
  raw: "",
  stream: "stdout",
};

afterEach(cleanup);

it("shows animated work and tool subheadings during streaming, then collapses the completed activity", () => {
  const view = render(<AgentTimeline runs={[run]} events={[event]} />);
  expect(screen.getByRole("status").textContent).toBe("Working…");
  expect(screen.getByText("Running command")).toBeTruthy();
  expect(document.querySelector(".work-log")?.hasAttribute("open")).toBe(true);

  view.rerender(
    <AgentTimeline
      runs={[
        {
          ...run,
          status: "completed",
          ended_at: "2026-11-17T12:00:03.000Z",
          output: '{"summary":"Finished"}',
        },
      ]}
      events={[
        {
          ...event,
          kind: "command.finished",
          data: JSON.stringify({ command: "npm test", call_id: "command", exit_code: 0 }),
        },
      ]}
    />,
  );

  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.getByText("Finished")).toBeTruthy();
  expect(document.querySelector(".work-log")?.hasAttribute("open")).toBe(false);
});

it("shows one standalone error with its diagnostic visible inline", () => {
  const diagnostic =
    "antigravity model 'claude-opus-4-6-thinking' does not support 'high' effort. Supported: default.";

  render(
    <AgentTimeline
      runs={[{ ...run, status: "failed", error: diagnostic }]}
      events={[{ ...event, kind: "run.failed", data: JSON.stringify({ message: diagnostic }) }]}
    />,
  );

  expect(screen.getAllByText("This model doesn't support High reasoning.")).toHaveLength(1);
  expect(screen.getAllByText(diagnostic)).toHaveLength(1);
  expect(screen.getByText(diagnostic).closest("details")).toBeNull();
  expect(screen.queryByText("Technical details")).toBeNull();
  expect(screen.queryByRole("button", { name: "Dismiss run notice" })).toBeNull();
  expect(screen.queryByText(/preparation failed|This stage/)).toBeNull();
});

it("keeps the newest OpenCode text above Working until a newer text or the final reply replaces it", () => {
  const openCodeRun = { ...run, provider: "opencode" };

  const chunk = (id: number, call_id: string, text_delta: string): AgentEvent => ({
    ...event,
    id,
    kind: "message",
    data: JSON.stringify({ call_id, text_delta }),
    raw: JSON.stringify({
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk" } },
    }),
  });

  const placeholder = chunk(2, "progress", " ");

  const view = render(<AgentTimeline typing runs={[openCodeRun]} events={[placeholder, event]} />);

  expect(screen.getByText("Running command")).toBeTruthy();
  expect(screen.getByRole("status").textContent).toBe("Working…");
  expect(view.container.querySelector(".message-event")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Show activity" }));
  const working = screen.getByRole("status").closest(".typing-bubble");

  const events = [event, placeholder, chunk(3, "progress", "Now let me inspect the desktop.")];
  view.rerender(<AgentTimeline typing runs={[openCodeRun]} events={events} />);

  const progress = screen.getByText("Now let me inspect the desktop.");
  expect(progress.closest(".message-event")).toBeTruthy();
  expect(progress.closest(".typing-bubble")).toBeNull();

  const tool = {
    ...event,
    id: 4,
    data: JSON.stringify({ command: "ls", call_id: "inspect" }),
    raw: JSON.stringify({
      method: "session/update",
      params: { update: { sessionUpdate: "tool_call" } },
    }),
  };

  const completedEvents = [
    ...events,
    tool,
    chunk(5, "answer", "One todo"),
    chunk(6, "answer", " app."),
  ];

  view.rerender(<AgentTimeline typing runs={[openCodeRun]} events={[...events, tool]} />);
  expect(screen.getByText("Now let me inspect the desktop.")).toBe(progress);
  expect(screen.getAllByText("ls")[0].closest(".typing-bubble")).toBe(working);

  view.rerender(
    <AgentTimeline typing runs={[openCodeRun]} events={completedEvents.slice(0, -1)} />,
  );

  expect(screen.getByText("One todo").closest(".typing-bubble")).toBeNull();
  view.rerender(<AgentTimeline typing runs={[openCodeRun]} events={completedEvents} />);
  const answer = screen.getByText("One todo app.");
  expect(answer.closest(".typing-bubble")).toBeNull();

  expect(screen.getByText("Now let me inspect the desktop.").closest(".typing-bubble")).toBe(
    working,
  );

  view.rerender(
    <AgentTimeline
      typing
      runs={[
        {
          ...openCodeRun,
          status: "completed",
          output: JSON.stringify({ summary: " Now let me inspect the desktop.\n\nOne todo app." }),
        },
      ]}
      events={completedEvents}
    />,
  );

  expect(screen.getByText("One todo app.")).toBe(answer);
  expect(screen.queryByText("Now let me inspect the desktop.")).toBeNull();
  expect(screen.queryByRole("button", { name: /activity/ })).toBeNull();
});

it("keeps the streamed reply outside a collapsed Work Log when an empty thought arrives", () => {
  const reply: AgentEvent = {
    ...event,
    id: 2,
    kind: "message",
    data: JSON.stringify({ text: "Streamed reply" }),
  };

  const view = render(<AgentTimeline runs={[run]} events={[event, reply]} />);
  const workLog = view.container.querySelector<HTMLDetailsElement>(".work-log")!;
  fireEvent.click(workLog.querySelector("summary")!);
  expect(workLog.open).toBe(false);

  view.rerender(
    <AgentTimeline
      runs={[run]}
      events={[
        event,
        reply,
        { ...event, id: 3, kind: "analysis.status", data: JSON.stringify({ text_delta: " " }) },
      ]}
    />,
  );

  expect(workLog.open).toBe(false);
  expect(screen.getByText("Streamed reply").closest(".work-log")).toBeNull();
});

it("shows a typing bubble that opens and closes while working, then leaves only the reply", () => {
  const view = render(<AgentTimeline typing runs={[run]} events={[event]} />);
  const toggle = screen.getByRole("button", { name: "Show activity" });
  const activity = document.getElementById(toggle.getAttribute("aria-controls")!)!;
  expect(view.container.querySelector(".work-log")).toBeNull();
  expect(activity.hasAttribute("inert")).toBe(true);

  fireEvent.click(toggle);
  expect(activity.hasAttribute("inert")).toBe(false);

  fireEvent.pointerDown(activity);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  fireEvent.pointerDown(document.body);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  expect(activity.hasAttribute("inert")).toBe(true);

  const finished = { ...run, status: "completed", ended_at: run.started_at };

  view.rerender(
    <AgentTimeline
      typing
      runs={[{ ...finished, output: '{"summary":"Finished"}' }]}
      events={[event]}
    />,
  );

  expect(screen.getByText("Finished")).toBeTruthy();
  expect(screen.queryByText("npm test")).toBeNull();
  expect(screen.queryByRole("button", { name: /activity/ })).toBeNull();
});

it("keeps partial reply text visible when a typing turn stops during a tool call", () => {
  const reply = { ...event, kind: "message", data: JSON.stringify({ text: "Partial answer" }) };

  render(
    <AgentTimeline
      typing
      runs={[{ ...run, status: "cancelled" }]}
      events={[reply, { ...event, id: 2 }]}
    />,
  );

  expect(screen.getByText("Partial answer")).toBeTruthy();
  expect(screen.queryByText("npm test")).toBeNull();
});

it("dismisses open activity on the first final answer text and keeps the reply visible", () => {
  const codexRun = { ...run, provider: "codex" };

  const commentary = {
    ...event,
    id: 2,
    kind: "message",
    data: JSON.stringify({ phase: "commentary", text: "I’m checking the workspace." }),
  };

  const partial = {
    ...commentary,
    id: 3,
    data: JSON.stringify({ phase: "partial_answer", text: "I found a project so far." }),
  };

  const finalStart = {
    ...commentary,
    id: 4,
    data: JSON.stringify({ phase: "final_answer", call_id: "reply", text: "" }),
  };

  const finalDelta = {
    ...finalStart,
    id: 5,
    data: JSON.stringify({ call_id: "reply", text_delta: "One todo app." }),
  };

  const lateActivity = {
    ...event,
    id: 6,
    kind: "analysis.status",
    data: JSON.stringify({ text_delta: "Checking one more detail." }),
  };

  const view = render(<AgentTimeline typing runs={[codexRun]} events={[event, commentary]} />);
  fireEvent.click(screen.getByRole("button", { name: "Show activity" }));
  const bubble = screen.getByRole("button", { name: "Hide activity" }).closest(".typing-bubble");
  expect(screen.getByText("I’m checking the workspace.").closest(".typing-bubble")).toBeNull();

  const events = [event, commentary, partial, finalStart];
  view.rerender(<AgentTimeline typing runs={[codexRun]} events={events} />);

  expect(screen.getByRole("button", { name: "Hide activity" }).closest(".typing-bubble")).toBe(
    bubble,
  );

  expect(screen.getByText("I found a project so far.").closest(".typing-bubble")).toBeNull();
  expect(screen.getByText("I’m checking the workspace.").closest(".typing-bubble")).toBe(bubble);

  view.rerender(<AgentTimeline typing runs={[codexRun]} events={[...events, finalDelta]} />);
  const reply = screen.getByText("One todo app.");
  expect(screen.queryByRole("button", { name: /activity/ })).toBeNull();
  expect(screen.queryByText("I found a project so far.")).toBeNull();

  const streamed = [...events, finalDelta, lateActivity];
  view.rerender(<AgentTimeline typing runs={[codexRun]} events={streamed} />);
  expect(screen.getByText("One todo app.")).toBe(reply);
  expect(screen.queryByRole("button", { name: /activity/ })).toBeNull();

  view.rerender(
    <AgentTimeline
      typing
      runs={[{ ...codexRun, status: "completed", output: "One todo app." }]}
      events={streamed}
    />,
  );

  expect(screen.getAllByText("One todo app.")).toHaveLength(1);
  expect(screen.queryByRole("button", { name: /activity/ })).toBeNull();
});

it("labels a message another Viber sent above its bubble, and only that message", () => {
  render(
    <AgentTimeline
      runs={[]}
      events={[]}
      messages={[
        {
          id: "delegated",
          role: "user",
          content: "Review the release notes.",
          created_at: run.started_at,
          status: "completed",
          sent_by: "Bot tester 1",
        },
        {
          id: "typed",
          role: "user",
          content: "Thanks.",
          created_at: "2026-11-17T12:00:05.000Z",
          status: "completed",
        },
      ]}
    />,
  );

  const bubble = (id: string) => document.querySelector(`[data-message-id="${id}"]`)!;

  expect(screen.getAllByText(/^Sent by/)).toHaveLength(1);
  expect(bubble("delegated").textContent).toContain("Review the release notes.");
  expect(bubble("delegated").previousElementSibling?.textContent).toBe("Sent by Bot tester 1");
  expect(bubble("typed").textContent).toContain("Thanks.");
  expect(bubble("typed").previousElementSibling?.textContent ?? "").not.toContain("Sent by");
});

it("shows the sending Viber's avatar and bubble color instead of the generic label icon", () => {
  render(
    <AgentTimeline
      runs={[]}
      events={[]}
      sender={(ids) =>
        ids[0] === "reviewer"
          ? {
              avatar: <span data-testid="sender-avatar" />,
              style: { "--viber-message-bg": "#123456" } as React.CSSProperties,
            }
          : undefined
      }
      messages={[
        {
          id: "results",
          role: "user",
          content: "### Reviewer · completed\n\nLooks **good**.",
          created_at: run.started_at,
          status: "completed",
          sent_by: "Reviewer",
          sent_by_ids: ["reviewer"],
        },
      ]}
    />,
  );

  const bubble = document.querySelector<HTMLElement>('[data-message-id="results"]')!;

  expect(
    bubble.previousElementSibling?.querySelector('[data-testid="sender-avatar"]'),
  ).not.toBeNull();

  expect(bubble.style.getPropertyValue("--viber-message-bg")).toBe("#123456");
  expect(bubble.querySelector("h3")?.textContent).toBe("Reviewer · completed");
  expect(bubble.querySelector("strong")?.textContent).toBe("good");
});

it("opens per-reply native activity for context source/count and updates background memory from queued to saved", () => {
  const completedRun: Run = {
    ...run,
    status: "completed",
    ended_at: "2026-11-17T12:00:05.000Z",
    output: JSON.stringify({ summary: "Here is the summary." }),
  };

  const contextEvent: AgentEvent = {
    ...event,
    id: 1,
    kind: "context.activity",
    data: JSON.stringify({
      tool: "get_context",
      status: "completed",
      source: "both",
      count: 3,
      query: "release notes",
    }),
    stream: "host",
  };

  const queuedMemoryEvent: AgentEvent = {
    ...event,
    id: 2,
    kind: "context.activity",
    data: JSON.stringify({
      call_id: "memory-save",
      tool: "save_memory",
      status: "pending",
      count: 1,
    }),
    stream: "host",
  };

  const view = render(
    <AgentTimeline typing runs={[completedRun]} events={[contextEvent, queuedMemoryEvent]} />,
  );

  expect(screen.getByText("Here is the summary.")).toBeTruthy();

  const contextStatus = screen.getByText("Context fetched");
  const contextDetails = contextStatus.closest("details")!;
  expect(contextDetails.open).toBe(false);

  fireEvent.click(contextDetails.querySelector("summary")!);
  expect(contextDetails.open).toBe(true);
  expect(contextDetails.textContent).toContain("Memory and chat history · 3 results");
  expect(contextDetails.textContent).toContain("release notes");

  const memoryStatus = screen.getByText("Memory queued");
  const memoryDetails = memoryStatus.closest("details")!;
  expect(memoryDetails.open).toBe(false);
  fireEvent.click(memoryDetails.querySelector("summary")!);
  expect(memoryDetails.open).toBe(true);
  expect(memoryDetails.textContent).not.toContain("suggestion");

  const savedMemoryEvent: AgentEvent = {
    ...queuedMemoryEvent,
    id: 3,
    data: JSON.stringify({
      call_id: "memory-save",
      tool: "save_memory",
      status: "completed",
      outcomes: ["saved"],
      count: 1,
    }),
  };

  view.rerender(
    <AgentTimeline
      typing
      runs={[completedRun]}
      events={[contextEvent, queuedMemoryEvent, savedMemoryEvent]}
    />,
  );

  expect(screen.queryByText("Memory queued")).toBeNull();

  const savedStatus = screen.getByText("Memory saved");
  const savedDetails = savedStatus.closest("details")?.textContent;

  expect(savedDetails).toContain("1 saved");
  expect(savedDetails).not.toContain("suggestion");
  expect(savedDetails).not.toContain("0 updated");
  expect(savedDetails).not.toContain("0 already remembered");
});

it("groups multiple get_context lookups and shows memory rejection reasons without zero counters", () => {
  const completedRun: Run = {
    ...run,
    status: "completed",
    ended_at: "2026-11-17T12:00:05.000Z",
    output: JSON.stringify({ summary: "Checked memory and history." }),
  };

  const memoryLookup: AgentEvent = {
    ...event,
    id: 10,
    kind: "context.activity",
    data: JSON.stringify({
      tool: "get_context",
      status: "completed",
      source: "memory",
      count: 2,
      query: "python preference",
    }),
    stream: "host",
  };

  const historyLookup: AgentEvent = {
    ...event,
    id: 11,
    kind: "context.activity",
    data: JSON.stringify({
      tool: "get_context",
      status: "completed",
      source: "history",
      count: 1,
      query: "release notes",
    }),
    stream: "host",
  };

  const rejectedMemory: AgentEvent = {
    ...event,
    id: 12,
    kind: "context.activity",
    data: JSON.stringify({
      call_id: "memory-save",
      tool: "save_memory",
      status: "completed",
      outcomes: ["skipped"],
      reasons: ["No repository is attached to this chat."],
      count: 1,
    }),
    stream: "host",
  };

  render(
    <AgentTimeline
      typing
      runs={[completedRun]}
      events={[memoryLookup, historyLookup, rejectedMemory]}
    />,
  );

  expect(screen.getAllByText(/Context fetched/)).toHaveLength(1);
  const groupedStatus = screen.getByText("Context fetched · 2 lookups");
  const groupedDetails = groupedStatus.closest("details")!;
  fireEvent.click(groupedDetails.querySelector("summary")!);
  expect(groupedDetails.textContent).toContain("Memory · 2 results");
  expect(groupedDetails.textContent).toContain("python preference");
  expect(groupedDetails.textContent).toContain("Chat history · 1 result");
  expect(groupedDetails.textContent).toContain("release notes");

  const memoryStatus = screen.getByText("No memory saved");
  const memoryDetails = memoryStatus.closest("details")!;
  fireEvent.click(memoryDetails.querySelector("summary")!);
  expect(memoryDetails.textContent).toContain("No repository is attached to this chat.");
  expect(memoryDetails.textContent).not.toContain("suggestion");
  expect(memoryDetails.textContent).not.toContain("0 saved");
  expect(memoryDetails.textContent).not.toContain("0 updated");
  expect(memoryDetails.textContent).not.toContain("0 already remembered");
});

it("renders assistant markdown semantics, table scroll wrapper, code copy/wrap controls, and safe external links", async () => {
  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const writeText = vi.fn().mockResolvedValue(undefined);

  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });

  try {
    const markdownReply = [
      "# Heading 1",
      "",
      "## Heading 2",
      "",
      "1. First step",
      "   - Nested bullet",
      "",
      "- [x] Done task",
      "- [ ] Pending task",
      "",
      "> Quoted note",
      "",
      "Use `npm test` before shipping.",
      "",
      "| Column | Status |",
      "| --- | --- |",
      "| Build | Ready |",
      "",
      "```ts",
      "const value = 42;",
      "```",
      "",
      "See [Docs](https://example.com/docs) and [Ignore](javascript:alert(1)).",
    ].join("\n");

    render(
      <AgentTimeline
        runs={[]}
        events={[]}
        messages={[
          {
            id: "assistant-markdown",
            role: "assistant",
            content: markdownReply,
            created_at: run.started_at,
            status: "completed",
          },
        ]}
      />,
    );

    const bubble = document.querySelector<HTMLElement>('[data-message-id="assistant-markdown"]')!;
    const scoped = within(bubble);

    expect(bubble.querySelector("h1")?.textContent).toBe("Heading 1");
    expect(bubble.querySelector("h2")?.textContent).toBe("Heading 2");
    expect(bubble.querySelector("ol > li ul > li")?.textContent).toBe("Nested bullet");

    const checkboxes = bubble.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0].checked).toBe(true);
    expect(checkboxes[1].checked).toBe(false);

    expect(bubble.querySelector("blockquote")?.textContent).toContain("Quoted note");

    const inlineCode = Array.from(bubble.querySelectorAll("code")).find(
      (node) => !node.closest("pre"),
    );

    expect(inlineCode?.textContent).toBe("npm test");

    const table = bubble.querySelector("table")!;
    expect(table.querySelectorAll("thead th").length).toBe(2);
    expect(table.querySelector("tbody td")?.textContent).toBe("Build");
    const tableRegion = scoped.getByRole("region", { name: "Scrollable table" });
    expect(tableRegion.contains(table)).toBe(true);

    const codeBlock = bubble.querySelector<HTMLElement>(".code-block")!;
    expect(within(codeBlock).getByText("ts")).toBeTruthy();
    expect(codeBlock.getAttribute("data-wrap")).toBe("false");

    fireEvent.click(within(codeBlock).getByRole("button", { name: "Copy code" }));
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(String(writeText.mock.calls[0][0]).trimEnd()).toBe("const value = 42;");
    expect(await within(codeBlock).findByRole("button", { name: "Code copied" })).toBeTruthy();

    const wrapToggle = within(codeBlock).getByRole("button", { name: "Wrap code lines" });
    expect(wrapToggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(wrapToggle);
    expect(wrapToggle.getAttribute("aria-pressed")).toBe("true");
    expect(codeBlock.getAttribute("data-wrap")).toBe("true");

    const safeLink = scoped.getByRole("link", { name: "Docs" });
    expect(safeLink.getAttribute("href")).toBe("https://example.com/docs");
    expect(bubble.querySelector('a[href^="javascript:"]')).toBeNull();
  } finally {
    if (originalClipboard) {
      Object.defineProperty(navigator, "clipboard", originalClipboard);
    } else {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  }
});
