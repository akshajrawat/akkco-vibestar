// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import { defaultSettings } from "../../apps/core/domain";
import { continueLabel } from "../../apps/core/vibers/contracts";
import {
  claudeConsoleCreditsMessage,
  claudeFableCreditsMessage,
} from "../../apps/core/execution/providers/contracts";
import { RunError } from "../../apps/desktop/features/chat/RunError";
import { ViberSessionChat } from "../../apps/desktop/features/vibers/ViberSessionChat";
import { TitleBarSlot } from "../../apps/desktop/components/ui/TitleBarSlot";
import { viberProfile } from "../helpers/viber-fixtures";
import { mockDialog } from "../helpers/dialog";

vi.mock("../../apps/desktop/hooks/useWorkspace", () => ({
  useProviders: () => ({
    providers: [
      {
        provider: "codex",
        connected: true,
        models: [{ id: "persisted-model", supportedEfforts: ["low"] }],
      },
      {
        provider: "antigravity",
        connected: true,
        models: [
          {
            id: "gemini-3.8-flash-medium",
            label: "Gemini 3.8 Flash (Medium)",
            supportedEfforts: ["medium"],
          },
          {
            id: "gemini-3.8-flash-high",
            label: "Gemini 3.8 Flash (High)",
            supportedEfforts: ["high"],
          },
        ],
      },
    ],
  }),
}));

beforeEach(mockDialog);

const rpc = vi.fn();
const sessionId = crypto.randomUUID();
const userId = crypto.randomUUID();
const answerId = crypto.randomUUID();
const createdAt = "2026-11-17T00:00:00.000Z";

const stored = {
  session: {
    id: sessionId,
    profile_id: viberProfile.id,
    selection: { provider: "codex", model: "persisted-model", effort: "low" },
  },
  messages: [
    {
      id: userId,
      role: "user",
      content: "Previous question",
      status: "completed",
      created_at: createdAt,
    },
    {
      id: answerId,
      role: "assistant",
      content: "Previous answer",
      status: "completed",
      created_at: createdAt,
    },
  ],
  runs: [],
  events: [],
};

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  localStorage.clear();
});

it("closes browser sign-in when the turn resumes even if reloading the chat fails", async () => {
  let resumed = false;
  const action = { id: crypto.randomUUID(), hostname: "github.com" };

  rpc.mockImplementation(async (method: string) => {
    switch (method) {
      case "viber.session.detail":
        if (resumed) {
          throw new Error("Could not refresh the conversation.");
        }

        return { ...stored, user_actions: [action] };
      case "viber.userAction.resolve":
        resumed = true;
        return null;
      default:
        return null;
    }
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  render(<ViberSessionChat sessionId={sessionId} profile={viberProfile} revision={0} />);
  fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
  const signIn = await screen.findByRole("dialog", { name: "Sign in to github.com" });

  fireEvent.click(within(signIn).getByRole("button", { name: "Continue" }));

  expect(await screen.findByText("Could not refresh the conversation.")).toBeTruthy();
  expect(screen.queryByRole("dialog", { name: "Sign in to github.com" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();

  expect(rpc).toHaveBeenCalledWith("viber.userAction.resolve", {
    session_id: sessionId,
    profile_id: viberProfile.id,
    action_id: action.id,
    dismiss: false,
  });
});

it("allows a local context reset when the saved provider model is unavailable", async () => {
  const id = crypto.randomUUID();

  rpc.mockImplementation(async (method: string) =>
    method === "viber.session.detail"
      ? {
          ...stored,
          session: {
            ...stored.session,
            id,
            selection: { ...stored.session.selection, model: "retired-model" },
          },
        }
      : {},
  );

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  render(<ViberSessionChat sessionId={id} profile={viberProfile} revision={0} />);
  await screen.findByText("Previous answer");

  const draft = screen.getByRole("textbox", { name: `Message ${viberProfile.name}` });
  const send = screen.getByRole<HTMLButtonElement>("button", { name: "Send message" });
  fireEvent.change(draft, { target: { value: "Ordinary prompt" } });
  fireEvent.click(send);
  expect((await screen.findByRole("status")).textContent).toMatch(/retired-model/);
  expect(rpc.mock.calls.map(([method]) => method)).not.toContain("viber.session.send");

  fireEvent.change(draft, { target: { value: " /clear " } });
  expect(send.disabled).toBe(false);
  fireEvent.click(send);

  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith(
      "viber.session.send",
      expect.objectContaining({ session_id: id, content: "/clear" }),
    ),
  );
});

it("keeps a chat whose model was disabled and explains the choice only when sending or continuing", async () => {
  const id = crypto.randomUUID();
  const interruptedId = crypto.randomUUID();

  rpc.mockImplementation(async (method: string) =>
    method === "viber.session.detail"
      ? {
          ...stored,
          session: { ...stored.session, id },
          continuable_message_id: interruptedId,
          messages: [
            ...stored.messages,
            {
              id: interruptedId,
              role: "user",
              content: "Interrupted question",
              created_at: createdAt,
              status: "interrupted",
              error: "Execution interrupted",
            },
          ],
        }
      : {},
  );

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });

  render(
    <ViberSessionChat
      sessionId={id}
      profile={viberProfile}
      revision={0}
      settings={{ ...defaultSettings, disabled_models: { codex: ["persisted-model"] } }}
    />,
  );

  await screen.findByText("Previous answer");
  expect(screen.queryByText(/All Codex models are disabled/)).toBeNull();
  expect(screen.queryByText("The response couldn't finish.")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Continue where you left off." }));
  expect((await screen.findByRole("status")).textContent).toMatch(/All Codex models are disabled/);

  const draft = screen.getByRole("textbox", { name: `Message ${viberProfile.name}` });
  fireEvent.change(draft, { target: { value: "Ordinary prompt" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));

  expect(screen.getByRole("status").textContent).toMatch(/All Codex models are disabled/);
  expect(rpc.mock.calls.filter(([method]) => method === "viber.session.send")).toHaveLength(0);
  expect(screen.getByRole("combobox", { name: "Model" }).textContent).toMatch(/Persisted Model/);
});

it("restores the saved model and retries a send with the picker selection and no history replay", async () => {
  let fail = true;

  rpc.mockImplementation(async (method: string) => {
    if (method === "viber.session.detail") {
      return stored;
    }

    if (method === "viber.session.send" && fail) {
      fail = false;
      throw new Error("Retry this send");
    }

    return {};
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  render(<ViberSessionChat sessionId={sessionId} profile={viberProfile} revision={0} />);
  await screen.findByText("Previous answer");
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();

  const draft = screen.getByRole("textbox", {
    name: `Message ${viberProfile.name}`,
  }) as HTMLTextAreaElement;

  const picker = screen.getByRole("combobox", { name: "Model" });
  expect(picker.textContent).toBe("Persisted Model Low");
  fireEvent.change(draft, { target: { value: "Follow up" } });
  fireEvent.click(picker);
  fireEvent.click(screen.getByRole("button", { name: "Antigravity" }));
  fireEvent.click(screen.getByRole("option", { name: "Gemini 3.8 Flash" }));
  fireEvent.click(screen.getByRole("button", { name: "High" }));
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Search model" }), { key: "Escape" });

  expect(picker.getAttribute("aria-expanded")).toBe("false");
  expect(draft.value).toBe("Follow up");

  // Picking a model saves it so team members following this chat switch too.
  expect(rpc).toHaveBeenLastCalledWith("viber.session.select", {
    session_id: expect.any(String),
    profile_id: viberProfile.id,
    selection: {
      provider: "antigravity",
      model: expect.stringContaining("gemini"),
      effort: "high",
    },
  });

  expect(
    rpc.mock.calls.map(([method]) => method).filter((method) => method !== "viber.session.select"),
  ).toEqual(["viber.session.detail"]);

  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Retry this send");
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));

  await waitFor(() =>
    expect(rpc.mock.calls.filter(([method]) => method === "viber.session.send")).toHaveLength(2),
  );

  const sends = rpc.mock.calls.filter(([method]) => method === "viber.session.send");
  expect(sends[0]).toEqual(sends[1]);

  expect(sends[0][1]).toMatchObject({
    session_id: sessionId,
    profile_id: viberProfile.id,
    content: "Follow up",
    history_ids: [],
    selection: { provider: "antigravity", model: "gemini-3.8-flash-high", effort: "high" },
  });

  await waitFor(() => expect(draft.value).toBe(""));
});

it("keeps the draft when model validation blocks a send", async () => {
  const session = crypto.randomUUID();

  rpc.mockResolvedValue({
    ...stored,
    session: {
      ...stored.session,
      id: session,
      selection: { ...stored.session.selection, effort: "high" },
    },
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  render(<ViberSessionChat sessionId={session} profile={viberProfile} revision={0} />);
  await screen.findByText("Previous answer");
  expect(screen.queryByText(/does not support 'high' effort/)).toBeNull();

  const draft = screen.getByRole("textbox", {
    name: `Message ${viberProfile.name}`,
  }) as HTMLTextAreaElement;

  fireEvent.change(draft, { target: { value: "Keep this until the model is corrected" } });
  fireEvent.keyDown(draft, { key: "Enter" });

  expect((await screen.findByRole("status")).textContent).toMatch(/does not support 'high' effort/);

  expect(
    rpc.mock.calls.map(([method]) => method).filter((method) => method !== "viber.session.select"),
  ).toEqual(["viber.session.detail"]);

  expect(draft.value).toBe("Keep this until the model is corrected");
});

it("keeps an unsent draft when the provider fails an accepted turn", async () => {
  const session = crypto.randomUUID();

  const turn = {
    id: crypto.randomUUID(),
    role: "user",
    content: "Submitted question",
    created_at: createdAt,
  };

  const detail = { ...stored, session: { ...stored.session, id: session } };

  rpc
    .mockResolvedValueOnce({ ...detail, messages: [{ ...turn, status: "pending" }] })
    .mockResolvedValueOnce({
      ...detail,
      messages: [{ ...turn, status: "failed", error: "Provider exited unexpectedly" }],
    });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  const view = render(<ViberSessionChat sessionId={session} profile={viberProfile} revision={0} />);
  await screen.findByText("Working…");

  const draft = screen.getByRole("textbox", {
    name: `Message ${viberProfile.name}`,
  }) as HTMLTextAreaElement;

  fireEvent.change(draft, { target: { value: "A separate unsent question" } });
  view.rerender(<ViberSessionChat sessionId={session} profile={viberProfile} revision={1} />);
  await screen.findByText("Provider exited unexpectedly");

  expect(screen.getByText("Submitted question")).toBeTruthy();
  expect(draft.value).toBe("A separate unsent question");
});

it("disables overlapping turns, shows interrupted errors and stops only the current session", async () => {
  const session = crypto.randomUUID();

  const pending = {
    ...stored,
    messages: [
      ...stored.messages,
      {
        id: crypto.randomUUID(),
        role: "user",
        content: "Running question",
        created_at: createdAt,
        status: "pending",
        error: null,
      },
    ],
  };

  rpc.mockImplementation(async (method: string) =>
    method === "viber.session.detail" || method === "viber.session.cancel" ? pending : {},
  );

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });

  const view = render(<ViberSessionChat sessionId={session} profile={viberProfile} revision={0} />);

  await screen.findByText("Running question");

  fireEvent.change(screen.getByRole("textbox", { name: `Message ${viberProfile.name}` }), {
    target: { value: "Do not overlap" },
  });

  expect(screen.queryByRole("button", { name: "Send message" })).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("Working…");
  fireEvent.click(screen.getByRole("button", { name: "Stop response" }));

  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith("viber.session.cancel", {
      session_id: session,
      profile_id: viberProfile.id,
    }),
  );

  const interruptedId = crypto.randomUUID();

  rpc.mockImplementation(async () => ({
    ...stored,
    continuable_message_id: interruptedId,
    messages: [
      ...stored.messages,
      {
        id: interruptedId,
        role: "user",
        content: "Interrupted question",
        created_at: createdAt,
        status: "interrupted",
        error: "Execution interrupted",
      },
    ],
  }));

  view.rerender(<ViberSessionChat sessionId={session} profile={viberProfile} revision={1} />);
  await screen.findByText("Execution interrupted");
  expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull();

  expect(screen.queryAllByRole("checkbox")).toHaveLength(0);

  fireEvent.change(screen.getByRole("textbox", { name: `Message ${viberProfile.name}` }), {
    target: { value: "" },
  });

  fireEvent.click(screen.getByRole("button", { name: "Continue where you left off." }));

  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith(
      "viber.session.send",
      expect.objectContaining({
        content: "Continue where you left off.",
        continue_message_id: interruptedId,
        acknowledge_uncertain: true,
      }),
    ),
  );
});

const runningTurn = {
  id: crypto.randomUUID(),
  role: "user",
  content: "Edit the fixture workspace",
  created_at: createdAt,
  status: "pending",
} as const;

// Detail served while a turn runs, and after Stop once cancellation settles.
const stoppable = (continuable: boolean) => {
  const session = crypto.randomUUID();
  const scope = { session_id: session, profile_id: viberProfile.id };
  let settle!: () => void;

  const cancelled = new Promise<void>((resolve) => {
    settle = resolve;
  });

  let detail: Record<string, unknown> = {
    ...stored,
    session: { ...stored.session, id: session },
    continuable_message_id: null,
    messages: [runningTurn],
  };

  rpc.mockImplementation(async (method: string, input: { request_id: string }) => {
    if (method === "viber.session.cancel") {
      await cancelled;

      detail = {
        ...detail,
        continuable_message_id: continuable ? runningTurn.id : null,
        messages: [{ ...runningTurn, status: "cancelled", effects: "possible" }],
      };
    }

    if (method === "viber.session.send") {
      detail = {
        ...detail,
        continuable_message_id: null,
        messages: [...(detail.messages as object[]), { ...runningTurn, id: input.request_id }],
      };
    }

    return detail;
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  const sends = () => rpc.mock.calls.filter(([method]) => method === "viber.session.send");
  return { session, scope, settle, sends };
};

const composer = () =>
  screen.getByRole<HTMLTextAreaElement>("textbox", { name: `Message ${viberProfile.name}` });

it("offers Continue without review after Stop settles and sends it once on click", async () => {
  const { session, scope, settle, sends } = stoppable(true);
  render(<ViberSessionChat sessionId={session} profile={viberProfile} revision={0} />);

  fireEvent.click(await screen.findByRole("button", { name: "Stop response" }));
  const stopping = screen.getByRole<HTMLButtonElement>("button", { name: "Stop response" });
  expect(stopping.disabled).toBe(true);
  expect(stopping.getAttribute("aria-busy")).toBe("true");
  expect(screen.queryByRole("button", { name: "Continue where you left off." })).toBeNull();
  expect(screen.queryByRole("button", { name: "Send message" })).toBeNull();

  settle();
  const resume = await screen.findByRole("button", { name: "Continue where you left off." });
  expect(rpc).toHaveBeenCalledWith("viber.session.cancel", scope);
  expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull();
  expect(sends()).toHaveLength(0);

  fireEvent.click(resume);
  fireEvent.click(resume);
  await screen.findByRole("button", { name: "Stop response" });
  expect(screen.queryByRole("dialog")).toBeNull();

  expect(sends()).toEqual([
    [
      "viber.session.send",
      {
        ...scope,
        content: "Continue where you left off.",
        history_ids: [],
        acknowledge_uncertain: true,
        continue_message_id: runningTurn.id,
        request_id: expect.any(String),
      },
    ],
  ]);

  expect(sends()[0][1].request_id).not.toBe(runningTurn.id);
});

it("keeps a draft through Stop and switches between Send and Continue as it changes", async () => {
  const { session, settle, sends } = stoppable(true);
  render(<ViberSessionChat sessionId={session} profile={viberProfile} revision={0} />);
  fireEvent.click(await screen.findByRole("button", { name: "Stop response" }));
  fireEvent.change(composer(), { target: { value: "Try a different approach" } });

  settle();
  await screen.findByRole("button", { name: "Send message" });
  expect(composer().value).toBe("Try a different approach");
  expect(screen.queryByRole("button", { name: "Continue where you left off." })).toBeNull();

  fireEvent.change(composer(), { target: { value: "" } });
  expect(screen.getByRole("button", { name: "Continue where you left off." })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Send message" })).toBeNull();

  fireEvent.change(composer(), { target: { value: "Try a different approach" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByRole("button", { name: "Stop response" });
  expect(screen.queryByRole("dialog")).toBeNull();

  expect(sends()).toEqual([
    [
      "viber.session.send",
      expect.objectContaining({ content: "Try a different approach", history_ids: [] }),
    ],
  ]);

  expect(sends()[0][1]).not.toHaveProperty("continue_message_id");
  expect(sends()[0][1].acknowledge_uncertain).toBe(true);
});

it("shows ordinary Send after Stop when the stopped turn has no usable session", async () => {
  const { session, settle } = stoppable(false);
  const view = render(<ViberSessionChat sessionId={session} profile={viberProfile} revision={0} />);

  fireEvent.click(await screen.findByRole("button", { name: "Stop response" }));
  settle();
  const sendButton = await screen.findByRole<HTMLButtonElement>("button", { name: "Send message" });
  expect(sendButton.disabled).toBe(true);
  expect(screen.queryByRole("button", { name: "Continue where you left off." })).toBeNull();

  view.unmount();

  rpc.mockResolvedValue({
    ...stored,
    continuable_message_id: runningTurn.id,
    messages: [{ ...runningTurn, status: "cancelled" }],
  });

  render(<ViberSessionChat sessionId={session} profile={viberProfile} revision={1} />);
  expect(await screen.findByRole("button", { name: "Continue where you left off." })).toBeTruthy();
});

it("hides a definitively rejected Continue until a fresh detail confirms eligibility", async () => {
  const session = crypto.randomUUID();

  const detail = {
    ...stored,
    session: { ...stored.session, id: session },
    continuable_message_id: runningTurn.id,
    messages: [{ ...runningTurn, status: "cancelled" }],
  };

  let rejectRefresh!: (error: Error) => void;

  const refresh = new Promise<never>((_, reject) => {
    rejectRefresh = reject;
  });

  rpc
    .mockResolvedValueOnce(detail)
    .mockRejectedValueOnce({
      kind: "recovery",
      message: "The stopped turn's session is no longer available.",
    })
    .mockReturnValueOnce(refresh);

  rpc.mockResolvedValueOnce({ ...detail, continuable_message_id: null }).mockResolvedValue(detail);

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });

  const chat = (revision: number) => (
    <ViberSessionChat sessionId={session} profile={viberProfile} revision={revision} />
  );

  const { rerender } = render(chat(0));
  const continueButton = { name: continueLabel };
  fireEvent.click(await screen.findByRole("button", continueButton));

  await screen.findByText("The stopped turn's session is no longer available.");
  await screen.findByRole("button", { name: "Send message" });
  expect(screen.queryByRole("button", continueButton)).toBeNull();
  await act(async () => rejectRefresh(new Error("Detail unavailable")));
  expect(screen.queryByRole("button", continueButton)).toBeNull();
  expect(rpc).toHaveBeenCalledTimes(3);

  await act(async () => rerender(chat(1)));
  expect(screen.queryByRole("button", continueButton)).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: "Send message" }));
  expect(rpc.mock.calls.filter(([method]) => method === "viber.session.send")).toHaveLength(1);

  rerender(chat(2));
  fireEvent.click(await screen.findByRole("button", continueButton));
  const sends = rpc.mock.calls.filter(([method]) => method === "viber.session.send");
  expect(sends).toHaveLength(2);
  expect(sends[1][1].request_id).not.toBe(sends[0][1].request_id);
});

it("retries Continue with the same request ID and payload after a lost response", async () => {
  const session = crypto.randomUUID();
  let attempts = 0;

  rpc.mockImplementation(async (method: string) => {
    if (method === "viber.session.send") {
      if (++attempts === 1) {
        throw { kind: "helper_disconnected", message: "Connection lost" };
      }

      return {};
    }

    return {
      ...stored,
      session: { ...stored.session, id: session },
      continuable_message_id: runningTurn.id,
      messages: [{ ...runningTurn, status: "cancelled" }],
    };
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  render(<ViberSessionChat sessionId={session} profile={viberProfile} revision={0} />);
  fireEvent.click(await screen.findByRole("button", { name: continueLabel }));
  await screen.findByText("Connection lost");
  fireEvent.click(await screen.findByRole("button", { name: continueLabel }));
  await waitFor(() => expect(attempts).toBe(2));
  const sends = rpc.mock.calls.filter(([method]) => method === "viber.session.send");
  expect(sends[1]).toEqual(sends[0]);
});

it("shows the reopen notice in the same chat until the user sends a new message", async () => {
  const session = crypto.randomUUID();
  const requestId = crypto.randomUUID();

  const messages = [
    ...stored.messages,
    { ...runningTurn, status: "cancelled" },
    {
      ...runningTurn,
      id: requestId,
      content: continueLabel,
      status: "failed",
      continue_message_id: runningTurn.id,
    },
  ];

  let sent = false;

  rpc.mockImplementation(async (method: string, input: { content: string; request_id: string }) => {
    if (method === "viber.session.send") {
      sent = true;
      return { ...runningTurn, id: input.request_id, content: input.content, status: "completed" };
    }

    if (sent) {
      throw new Error("Detail unavailable");
    }

    return {
      ...stored,
      session: { ...stored.session, id: session },
      messages,
      native_session_lost: true,
      continuable_message_id: null,
    };
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  render(<ViberSessionChat sessionId={session} profile={viberProfile} revision={0} />);

  const notice =
    "Couldn’t reopen the previous session. Your next message will start a new session.";

  expect(await screen.findByText(notice)).toBeTruthy();
  expect(screen.getByText("Previous answer")).toBeTruthy();
  expect(screen.queryByRole("button", { name: continueLabel })).toBeNull();
  expect(rpc.mock.calls.filter(([method]) => method === "viber.session.send")).toHaveLength(0);

  fireEvent.change(screen.getByRole("textbox", { name: `Message ${viberProfile.name}` }), {
    target: { value: "Check what’s already there" },
  });

  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Check what’s already there");
  expect(screen.queryByText(notice)).toBeNull();
  expect(screen.getByText("Previous answer")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Edit original prompt" })).toBeNull();

  expect(rpc.mock.calls.filter(([method]) => method === "viber.session.send")).toEqual([
    [
      "viber.session.send",
      expect.objectContaining({ session_id: session, content: "Check what’s already there" }),
    ],
  ]);
});

it.each([true, false])(
  "switches providers on Play only if the original prompt was unsent (%s)",
  async (unsent) => {
    const turn = {
      id: userId,
      role: "user",
      content: "Stopped question",
      status: "interrupted",
      created_at: createdAt,
    };

    rpc.mockResolvedValue({
      ...stored,
      continuable_message_id: turn.id,
      continuation_provider: unsent ? undefined : "antigravity",
      session: {
        ...stored.session,
        selection: { provider: "antigravity", model: "gemini-3.8-flash-high", effort: "high" },
      },
      recovery_required: false,
      messages: [turn],
    });

    Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
    render(<ViberSessionChat sessionId={sessionId} profile={viberProfile} revision={0} />);
    await screen.findByText(turn.content);
    fireEvent.click(screen.getByRole("combobox", { name: "Model" }));
    fireEvent.click(screen.getByRole("button", { name: "Medium" }));
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Search model" }), { key: "Escape" });
    expect(screen.queryByText("Context handoff pending")).toBeNull();

    fireEvent.click(screen.getByRole("combobox", { name: "Model" }));
    fireEvent.click(screen.getByRole("button", { name: "Codex" }));
    fireEvent.click(screen.getByRole("option", { name: "Persisted Model" }));
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Search model" }), { key: "Escape" });

    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Context handoff pending");
    expect(status.textContent).toContain("Gemini 3.8 Flash (High)");
    expect(status.textContent).toContain("Persisted Model");

    expect(
      rpc.mock.calls
        .map(([method]) => method)
        .filter((method) => method !== "viber.session.select"),
    ).toEqual(["viber.session.detail"]);

    if (!unsent) {
      expect(screen.queryByRole("button", { name: "Continue where you left off." })).toBeNull();
      return;
    }

    fireEvent.click(screen.getByRole("button", { name: "Continue where you left off." }));
    expect(screen.queryByText("Context handoff pending")).toBeNull();

    expect(rpc).toHaveBeenCalledWith("viber.session.send", {
      session_id: sessionId,
      profile_id: viberProfile.id,
      request_id: expect.any(String),
      content: "Continue where you left off.",
      history_ids: [],
      continue_message_id: turn.id,
      acknowledge_uncertain: true,
      selection: stored.session.selection,
    });
  },
);

it("sends beyond 50 saved messages using native context", async () => {
  const messages = Array.from({ length: 60 }, (_, index) => ({
    id: crypto.randomUUID(),
    role: "assistant",
    content: `Answer ${index}`,
    created_at: createdAt,
    status: "completed",
  }));

  rpc.mockImplementation(async (method: string) =>
    method === "viber.session.detail" ? { ...stored, messages } : {},
  );

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  render(<ViberSessionChat sessionId={sessionId} profile={viberProfile} revision={0} />);
  await screen.findByText("Answer 59");

  fireEvent.change(screen.getByRole("textbox", { name: `Message ${viberProfile.name}` }), {
    target: { value: "Continue" },
  });

  fireEvent.click(screen.getByRole("button", { name: "Send message" }));

  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith(
      "viber.session.send",
      expect.objectContaining({
        history_ids: [],
        content: "Continue",
      }),
    ),
  );
});

it("sends an explicit instruction directly after a provider failure", async () => {
  rpc.mockImplementation(async () => ({
    ...stored,
    messages: [
      {
        id: crypto.randomUUID(),
        role: "user",
        content: "Invalid model request",
        created_at: createdAt,
        status: "failed",
        error: "Model not supported",
      },
    ],
  }));

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  render(<ViberSessionChat sessionId={crypto.randomUUID()} profile={viberProfile} revision={0} />);
  await screen.findByText("Invalid model request");
  expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();

  fireEvent.change(screen.getByRole("textbox", { name: `Message ${viberProfile.name}` }), {
    target: { value: "Invalid model request" },
  });

  fireEvent.click(screen.getByRole("button", { name: "Send message" }));

  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith(
      "viber.session.send",
      expect.objectContaining({ content: "Invalid model request" }),
    ),
  );

  expect(screen.queryByRole("dialog")).toBeNull();

  expect(
    rpc.mock.calls.find(([method]) => method === "viber.session.send")?.[1].acknowledge_uncertain,
  ).toBe(true);
});

it("retains request identity across remounts after a lost transport response", async () => {
  const session = crypto.randomUUID();

  rpc.mockImplementation(async (method: string) => {
    if (method === "viber.session.send") {
      throw Error("Connection lost");
    }

    return stored;
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });

  const first = render(
    <ViberSessionChat sessionId={session} profile={viberProfile} revision={0} />,
  );

  await screen.findByText("Previous answer");

  const draft = screen.getByRole("textbox", {
    name: `Message ${viberProfile.name}`,
  }) as HTMLTextAreaElement;

  fireEvent.change(draft, { target: { value: "One explicit request" } });

  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Connection lost");
  expect(draft.value).toBe("One explicit request");

  first.unmount();
  render(<ViberSessionChat sessionId={session} profile={viberProfile} revision={0} />);
  await screen.findByText("Previous answer");

  expect(
    (screen.getByRole("textbox", { name: `Message ${viberProfile.name}` }) as HTMLTextAreaElement)
      .value,
  ).toBe("One explicit request");

  fireEvent.click(screen.getByRole("button", { name: "Send message" }));

  await waitFor(() =>
    expect(rpc.mock.calls.filter(([method]) => method === "viber.session.send")).toHaveLength(2),
  );

  const sends = rpc.mock.calls.filter(([method]) => method === "viber.session.send");
  expect(sends[0]).toEqual(sends[1]);
});

it("shows the failure beside its prompt and starts a new request when the retained draft is sent", async () => {
  const session = crypto.randomUUID();
  let failedRequest: { request_id: string; content: string } | undefined;

  rpc.mockImplementation(async (method: string, input: { request_id: string; content: string }) => {
    if (method === "viber.session.send") {
      if (!failedRequest) {
        failedRequest = input;
        throw Error("Connection lost");
      }

      return {};
    }

    return failedRequest
      ? {
          ...stored,
          messages: [
            {
              id: failedRequest.request_id,
              role: "user",
              content: failedRequest.content,
              created_at: createdAt,
              status: "failed",
              error: "Failed before invocation",
            },
          ],
        }
      : stored;
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  const view = render(<ViberSessionChat sessionId={session} profile={viberProfile} revision={0} />);
  await screen.findByText("Previous answer");

  fireEvent.change(screen.getByRole("textbox", { name: `Message ${viberProfile.name}` }), {
    target: { value: "Retry explicitly" },
  });

  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Connection lost");
  view.rerender(<ViberSessionChat sessionId={session} profile={viberProfile} revision={1} />);
  await screen.findByText("Failed before invocation");
  expect(screen.queryByText("Connection lost")).toBeNull();

  expect(screen.getAllByText("The response couldn't finish.")).toHaveLength(1);

  const bubble = screen
    .getByText("Retry explicitly", { selector: ".user-message p" })
    .closest(".user-message");

  expect(bubble?.previousElementSibling).toBe(screen.getByText("Failed", { exact: true }));
  expect(bubble?.nextElementSibling?.textContent).toContain("Failed before invocation");
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));

  await waitFor(() =>
    expect(rpc.mock.calls.filter(([method]) => method === "viber.session.send")).toHaveLength(2),
  );

  const sends = rpc.mock.calls.filter(([method]) => method === "viber.session.send");
  expect(sends[0][1].request_id).not.toBe(sends[1][1].request_id);
  expect(sends[1][1].content).toBe(sends[0][1].content);
});

it("resends the identical request after a lost response and remount", async () => {
  const session = crypto.randomUUID();

  rpc.mockImplementation(async (method: string) => {
    if (method === "viber.session.send") {
      throw Error("Connection lost");
    }

    return stored;
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });

  const first = render(
    <ViberSessionChat sessionId={session} profile={viberProfile} revision={0} />,
  );

  await screen.findByText("Previous answer");

  fireEvent.change(screen.getByRole("textbox", { name: `Message ${viberProfile.name}` }), {
    target: { value: "One request with retained flags" },
  });

  fireEvent.click(screen.getByRole("button", { name: "Send message" }));

  await screen.findByText("Connection lost");
  first.unmount();
  render(<ViberSessionChat sessionId={session} profile={viberProfile} revision={0} />);
  await screen.findByText("Previous answer");
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));

  await waitFor(() =>
    expect(rpc.mock.calls.filter(([method]) => method === "viber.session.send")).toHaveLength(2),
  );

  const sends = rpc.mock.calls.filter(([method]) => method === "viber.session.send");
  expect(sends[0]).toEqual(sends[1]);
  expect(sends[0][1].acknowledge_uncertain).toBe(true);
});

it("enforces Viber Workspace sharing permissions without re-prompting on lost-response retry", async () => {
  const session = crypto.randomUUID();
  let failSend = true;

  rpc.mockImplementation(async (method: string) => {
    if (method === "viber.session.send") {
      if (failSend) {
        failSend = false;
        throw new Error("Connection lost");
      }

      return {};
    }

    return { ...stored, session: { ...stored.session, id: session } };
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });

  const view = render(
    <ViberSessionChat
      sessionId={session}
      profile={viberProfile}
      revision={0}
      computerSupported
      settings={{
        ...defaultSettings,
        allow_viber_communication: true,
        viber_workspace_permission: "always-ask",
      }}
    />,
  );

  await screen.findByText("Previous answer");
  expect(screen.queryByRole("button", { name: /Computer/i })).toBeNull();

  fireEvent.change(screen.getByRole("textbox", { name: `Message ${viberProfile.name}` }), {
    target: { value: "Collaborate" },
  });

  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  expect(screen.getByRole("dialog", { name: "Shared workspace permission" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Allow for this turn" }));
  await screen.findByText("Connection lost");

  // Lost-response retry preserves both flags without opening either dialog again.
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));

  await waitFor(() =>
    expect(rpc.mock.calls.filter(([method]) => method === "viber.session.send")).toHaveLength(2),
  );

  const sends = rpc.mock.calls.filter(([method]) => method === "viber.session.send");
  expect(sends[0]).toEqual(sends[1]);

  expect(sends[0][1]).toMatchObject({
    acknowledge_uncertain: true,
    shared_computer: true,
  });

  // Full permission sends shared_computer automatically, while /clear stays isolated.
  rpc.mockClear();

  view.rerender(
    <ViberSessionChat
      sessionId={session}
      profile={viberProfile}
      revision={1}
      computerSupported
      settings={{
        ...defaultSettings,
        allow_viber_communication: true,
        viber_workspace_permission: "full-permission",
      }}
    />,
  );

  fireEvent.change(screen.getByRole("textbox", { name: `Message ${viberProfile.name}` }), {
    target: { value: "/clear" },
  });

  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(rpc).toHaveBeenCalledWith("viber.session.send", expect.any(Object)));

  expect(
    rpc.mock.calls.find(([method]) => method === "viber.session.send")?.[1].shared_computer,
  ).toBeUndefined();
});

it("shows one user bubble and a Stop button before the send RPC resolves", async () => {
  const session = crypto.randomUUID();
  const detail = { ...stored, session: { ...stored.session, id: session } };
  let complete!: () => void;

  const sending = new Promise<void>((resolve) => {
    complete = resolve;
  });

  rpc.mockImplementation(
    (
      method: string,
      input: { request_id: ReturnType<typeof crypto.randomUUID>; content: string },
    ) => {
      if (method === "viber.session.send") {
        return sending.then(() => {
          detail.messages = [
            ...detail.messages,
            {
              id: input.request_id,
              role: "user",
              content: input.content,
              created_at: createdAt,
              status: "completed",
            },
          ];
        });
      }

      return Promise.resolve(detail);
    },
  );

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  render(<ViberSessionChat sessionId={session} profile={viberProfile} revision={0} />);
  await screen.findByText("Previous answer");

  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Remind me tomorrow at nine" },
  });

  fireEvent.click(screen.getByRole("button", { name: "Send message" }));

  expect(screen.getAllByText("Remind me tomorrow at nine", { selector: "article *" })).toHaveLength(
    1,
  );

  expect(screen.getByRole("button", { name: "Stop response" })).toBeTruthy();
  expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("");
  complete();
  await waitFor(() => expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull());
  expect(screen.getAllByText("Remind me tomorrow at nine")).toHaveLength(1);
});

it("keeps the same expandable activity row as the provider starts", async () => {
  const turn = {
    id: crypto.randomUUID(),
    role: "user",
    content: "Check my workspace",
    status: "pending",
    created_at: createdAt,
  };

  const runId = crypto.randomUUID();

  rpc.mockResolvedValueOnce({ ...stored, queued: true, messages: [turn] }).mockResolvedValueOnce({
    ...stored,
    messages: [{ ...turn, run_id: runId }],
    runs: [{ id: runId, provider: "codex", started_at: createdAt, status: "running" }],
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });

  const view = render(
    <ViberSessionChat sessionId={sessionId} profile={viberProfile} revision={0} />,
  );

  const pending = await screen.findByText("Waiting for an execution slot…");
  const activity = pending.closest(".typing-bubble")!;
  fireEvent.click(screen.getByRole("button", { name: "Show activity" }));

  view.rerender(<ViberSessionChat sessionId={sessionId} profile={viberProfile} revision={1} />);
  const working = await screen.findByText("Working…");
  expect(working.closest(".typing-bubble")).toBe(activity);
  expect(activity.getAttribute("data-open")).toBe("true");
  expect(screen.getAllByRole("status")).toHaveLength(1);
});

it("clears a stopped send cleanly when Electron rejects with a serialized cancelled error", async () => {
  const session = crypto.randomUUID();
  const detail = { ...stored, session: { ...stored.session, id: session } };
  let rejectSend!: (reason: unknown) => void;

  rpc.mockImplementation((method: string) => {
    if (method === "viber.session.send") {
      return new Promise((_, reject) => {
        rejectSend = reject;
      });
    }

    if (method === "viber.session.cancel") {
      rejectSend({ kind: "cancelled", message: "The message was stopped." });
      return Promise.resolve(detail);
    }

    return Promise.resolve(detail);
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  render(<ViberSessionChat sessionId={session} profile={viberProfile} revision={0} />);
  await screen.findByText("Previous answer");

  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Keep an eye on my PRs" },
  });

  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  fireEvent.click(await screen.findByRole("button", { name: "Stop response" }));

  await waitFor(() => expect(screen.queryByRole("button", { name: "Stop response" })).toBeNull());
  expect(screen.queryByText("The message was stopped.")).toBeNull();
  expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("");
});

it("keeps a stopped Claude prompt editable when no native session can continue", async () => {
  rpc.mockResolvedValue({
    ...stored,
    claude_can_continue: false,
    messages: [{ ...stored.messages[0], status: "cancelled" }],
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  render(<ViberSessionChat sessionId={sessionId} profile={viberProfile} revision={0} />);

  await screen.findByText(/send a new message to continue/i);
  expect(screen.queryByRole("button", { name: /continue where you left off/i })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Edit original prompt" }));

  expect(
    screen.getByRole<HTMLTextAreaElement>("textbox", { name: `Message ${viberProfile.name}` })
      .value,
  ).toBe(stored.messages[0].content);

  expect(rpc.mock.calls.map(([method]) => method)).not.toContain("viber.session.send");
});

it("keeps the original prompt editable after a Claude resume fails", async () => {
  const original = { ...stored.messages[0], status: "cancelled" };

  rpc.mockResolvedValue({
    ...stored,
    messages: [
      original,
      {
        ...original,
        id: crypto.randomUUID(),
        content: continueLabel,
        status: "failed",
        continue_message_id: original.id,
      },
    ],
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  render(<ViberSessionChat sessionId={sessionId} profile={viberProfile} revision={0} />);

  fireEvent.click(await screen.findByRole("button", { name: "Edit original prompt" }));
  expect(screen.queryByRole("button", { name: /continue where you left off/i })).toBeNull();

  expect(
    screen.getByRole<HTMLTextAreaElement>("textbox", { name: `Message ${viberProfile.name}` })
      .value,
  ).toBe(original.content);
});

it("asks for a new message without recovery actions after Claude loses its session", async () => {
  const original = { ...stored.messages[0], status: "cancelled" };

  const failed = {
    ...original,
    id: crypto.randomUUID(),
    content: continueLabel,
    status: "failed",
    continue_message_id: original.id,
  };

  rpc.mockResolvedValue({ ...stored, claude_session_lost: true, messages: [original, failed] });
  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });

  const view = render(
    <ViberSessionChat sessionId={sessionId} profile={viberProfile} revision={0} />,
  );

  expect((await screen.findByRole("alert")).textContent).toMatch(/send a new message/i);
  expect(screen.queryByRole("button", { name: "Edit original prompt" })).toBeNull();
  expect(screen.queryByRole("button", { name: /continue where you left off/i })).toBeNull();

  rpc.mockResolvedValue({
    ...stored,
    messages: [original, failed, { ...stored.messages[0], id: crypto.randomUUID() }],
  });

  view.rerender(<ViberSessionChat sessionId={sessionId} profile={viberProfile} revision={1} />);
  await waitFor(() => expect(screen.queryByText(/couldn’t save this session/i)).toBeNull());
});

it("shows Fable credits recovery in chat without a reset timer", () => {
  render(<RunError error={claudeFableCreditsMessage} />);
  expect(screen.getByText(/fable needs usage credits/i)).toBeTruthy();
  expect(screen.getByText(/choose another model/i)).toBeTruthy();

  expect(screen.getByRole("link", { name: "manage usage credits" }).getAttribute("href")).toBe(
    "https://claude.ai/settings/usage",
  );

  expect(screen.queryByText(/reset/i)).toBeNull();
});

it("sends the next message after a Fable credit rejection", async () => {
  rpc.mockResolvedValue({
    ...stored,
    messages: [
      {
        ...stored.messages[0],
        status: "failed",
        error: claudeFableCreditsMessage,
        effects: "none",
      },
    ],
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  render(<ViberSessionChat sessionId={sessionId} profile={viberProfile} revision={0} />);
  await screen.findByText("Fable needs usage credits.");

  fireEvent.change(screen.getByRole("textbox", { name: `Message ${viberProfile.name}` }), {
    target: { value: "Send with the selected model" },
  });

  fireEvent.click(screen.getByRole("button", { name: "Send message" }));

  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith(
      "viber.session.send",
      expect.objectContaining({
        content: "Send with the selected model",
        selection: stored.session.selection,
      }),
    ),
  );
});

it("links a Fable Console credit error to Console billing", () => {
  render(<RunError error={claudeConsoleCreditsMessage} />);
  expect(screen.getByText(/fable needs claude console credits/i)).toBeTruthy();

  expect(
    screen.getByRole("link", { name: "manage Claude Console billing" }).getAttribute("href"),
  ).toBe("https://platform.claude.com/settings/billing");
});

it("shows who a suspended Viber waits for, keeps sending open and stops waiting on request", async () => {
  let waiting = ["Reviewer"];

  rpc.mockImplementation(async (method: string) =>
    method === "viber.session.cancel"
      ? ((waiting = []), {})
      : method === "viber.session.detail"
        ? { ...stored, waiting_for: waiting }
        : {},
  );

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  render(<ViberSessionChat sessionId={sessionId} profile={viberProfile} revision={0} />);

  expect(await screen.findByText("Waiting for Reviewer to return")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Send message" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Stop waiting" }));

  await waitFor(() => expect(screen.queryByText("Waiting for Reviewer to return")).toBeNull());

  expect(rpc).toHaveBeenCalledWith("viber.session.cancel", {
    session_id: sessionId,
    profile_id: viberProfile.id,
  });
});

it("shows the selected native session's context reading as a title bar ring", async () => {
  const thread = (provider: string, context?: object) => ({
    thread_id: `${provider}-thread`,
    provider,
    model: "",
    configuration: "configuration",
    status: "ready",
    ...(context ? { context } : {}),
  });

  rpc.mockImplementation(async (method: string) =>
    method === "viber.session.detail"
      ? {
          ...stored,
          session: {
            ...stored.session,
            thread: thread("codex"),
            threads: {
              codex: thread("codex", {
                model: "persisted-model",
                used_tokens: 51200,
                context_window: 256000,
                observed_at: createdAt,
              }),
              antigravity: thread("antigravity"),
            },
          },
        }
      : {},
  );

  const slot = document.createElement("div");
  document.body.append(slot);
  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });

  render(
    <TitleBarSlot.Provider value={slot}>
      <ViberSessionChat sessionId={sessionId} profile={viberProfile} revision={0} />
    </TitleBarSlot.Provider>,
  );

  const ring = await screen.findByRole("button", { name: /^Context usage: 20% of context used/ });
  expect(slot.contains(ring)).toBe(true);
  expect(ring.closest(".context-meter-low")).toBeTruthy();
  expect(screen.queryByText(/context usage unavailable/i)).toBeNull();

  fireEvent.click(ring);
  const details = screen.getByRole("region", { name: "Context usage" });
  expect(details.textContent).toContain("204,800 tokens");

  expect(screen.getByRole("meter", { name: "Context used" }).getAttribute("aria-valuenow")).toBe(
    "20",
  );

  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("region", { name: "Context usage" })).toBeNull();

  const picker = screen.getByRole("combobox", { name: "Model" });

  const choose = (provider: string, model: string, effort: string) => {
    fireEvent.click(picker);
    fireEvent.click(screen.getByRole("button", { name: provider }));
    fireEvent.click(screen.getByRole("option", { name: model }));
    fireEvent.click(screen.getByRole("button", { name: effort }));
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Search model" }), { key: "Escape" });
  };

  choose("Antigravity", "Gemini 3.8 Flash", "High");
  const empty = screen.getByRole("button", { name: "Context usage: No context reading yet" });
  expect(empty.closest(".context-meter-empty")).toBeTruthy();
  fireEvent.click(empty);

  expect(screen.getByRole("region", { name: "Context usage" }).textContent).toContain(
    "No reading yet",
  );

  fireEvent.click(empty);

  choose("Codex", "Persisted Model", "Low");
  expect(screen.getByRole("button", { name: /^Context usage: 20%/ })).toBeTruthy();

  expect(
    rpc.mock.calls.map(([method]) => method).filter((method) => method !== "viber.session.select"),
  ).toEqual(["viber.session.detail"]);

  slot.remove();
});
