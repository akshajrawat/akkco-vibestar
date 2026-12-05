// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { AgentTimeline } from "../../apps/desktop/features/chat/AgentTimeline";
import type { AgentEvent, Run } from "../../apps/desktop/lib/types";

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

it("hides empty message events between tools and shows text when a stream has content", () => {
  const placeholder: AgentEvent = {
    ...event,
    id: 2,
    kind: "message",
    data: JSON.stringify({ call_id: "reply", text: " " }),
  };

  const view = render(<AgentTimeline runs={[run]} events={[placeholder, event]} />);

  expect(screen.getByText("Running command")).toBeTruthy();
  expect(view.container.querySelector(".message-event")).toBeNull();

  view.rerender(
    <AgentTimeline
      runs={[run]}
      events={[
        event,
        placeholder,
        { ...placeholder, id: 3, data: JSON.stringify({ call_id: "reply", text_delta: "Reply" }) },
      ]}
    />,
  );

  expect(screen.getByText("Reply")).toBeTruthy();
  expect(view.container.querySelectorAll(".message-event")).toHaveLength(1);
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

it("keeps a streaming reply and the open activity as separate turn surfaces until the run ends", () => {
  const reply = {
    ...event,
    id: 2,
    kind: "message",
    data: JSON.stringify({ text: "First line\n\nSecond line\n\n```\nlong code\n```" }),
  };

  const view = render(<AgentTimeline typing runs={[run]} events={[event, reply]} />);
  fireEvent.click(screen.getByRole("button", { name: "Show activity" }));
  const turn = view.container.querySelector(".agent-turn")!;
  const replySurface = screen.getByText("Second line").closest(".message-event")!;
  const bubble = turn.querySelector(".typing-bubble")!;

  expect([...turn.children]).toEqual([replySurface, bubble]);
  expect(bubble.contains(replySurface)).toBe(false);

  view.rerender(
    <AgentTimeline typing runs={[{ ...run, status: "cancelled" }]} events={[event, reply]} />,
  );

  expect(view.container.querySelector(".typing-bubble")).toBeNull();
  expect(screen.getByText("Second line").closest(".message-event")).toBe(replySurface);
  expect([...turn.children]).toEqual([replySurface]);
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
