// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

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
