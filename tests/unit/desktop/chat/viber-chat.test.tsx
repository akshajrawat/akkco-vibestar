// @vitest-environment jsdom
import { setComposerValue } from "../../../helpers/composer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { defaultSettings } from "../../../../apps/core/domain";
import { ViberChat } from "../../../../apps/desktop/features/vibers/conversation/ViberChat";
import { TitleBarSlot } from "../../../../apps/desktop/components/ui/TitleBarSlot";
import { getTaskView, updateTaskView } from "../../../../apps/desktop/features/chat/drafts";
import { mockDialog } from "../../../helpers/dialog";
import { defined } from "../../../helpers/defined";
import { viberProfile } from "../../../helpers/viber-fixtures";

vi.mock("../../../../apps/desktop/features/vibers/conversation/ViberSessionChat", () => ({
  ViberSessionChat: () => <p>Existing conversation view</p>,
}));

vi.mock("../../../../apps/desktop/features/vibers/ViberModelPicker", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../../apps/desktop/features/vibers/ViberModelPicker")
  >()),
  ViberModelPicker: ({
    execution,
    change,
  }: {
    execution: typeof viberProfile.execution;
    change: (value: typeof viberProfile.execution) => void;
  }) => (
    <button onClick={() => change({ ...execution, model: "session-only" })}>
      Model {execution.model}
    </button>
  ),
}));

vi.mock("../../../../apps/desktop/hooks/useWorkspace", () => ({
  useProviders: () => ({ providers: [] }),
}));

const rpc = vi.fn();

beforeEach(mockDialog);

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  localStorage.clear();
});

it("retries a failed conversation lookup before offering to start a conversation", async () => {
  rpc.mockRejectedValueOnce(new Error("Lookup failed")).mockResolvedValueOnce([{ id: "existing" }]);
  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  render(<ViberChat profile={viberProfile} revision={0} />);

  expect((await screen.findByRole("alert")).textContent).toContain("Lookup failed");
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));

  await screen.findByText("Existing conversation view");
  expect(screen.queryByRole("alert")).toBeNull();

  expect(rpc.mock.calls.map(([method]) => method)).toEqual([
    "viber.session.list",
    "viber.session.list",
  ]);
});

it("offers Retry after an empty lookup and hides refresh errors when a conversation is open", async () => {
  rpc
    .mockResolvedValueOnce([])
    .mockRejectedValueOnce(new Error("Refresh failed"))
    .mockResolvedValueOnce([{ id: "existing" }])
    .mockRejectedValueOnce(new Error("Background refresh failed"));

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  const { rerender } = render(<ViberChat profile={viberProfile} revision={0} />);
  await screen.findByRole("textbox");

  rerender(<ViberChat profile={viberProfile} revision={1} />);
  expect((await screen.findByRole("alert")).textContent).toContain("Refresh failed");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));

  await screen.findByText("Existing conversation view");
  await act(async () => rerender(<ViberChat profile={viberProfile} revision={2} />));

  expect(screen.getByText("Existing conversation view")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(rpc.mock.calls.map(([method]) => method)).toEqual(Array(4).fill("viber.session.list"));
});

it("opens a Viber without execution and uses standalone sessions on explicit send, retaining a failed request for retry", async () => {
  const session = {
    id: crypto.randomUUID(),
    profile_id: viberProfile.id,
    title: "Explain this idea",
    selection: { provider: "codex", model: "session-only", effort: "low" },
  };

  let fail = true;

  rpc.mockImplementation(async (method: string) => {
    if (method === "viber.session.list") {
      return [];
    }

    if (method === "viber.session.create") {
      return session;
    }

    if (method === "viber.session.send" && fail) {
      fail = false;
      throw new Error("Try again");
    }

    return {};
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  render(<ViberChat profile={viberProfile} revision={0} />);

  expect(screen.getByRole("status").textContent).toBe("Opening conversation…");
  expect(screen.queryByRole("textbox")).toBeNull();

  expect(
    (await screen.findByText(viberProfile.name, { selector: "strong" })).parentElement?.textContent,
  ).toBe(`Hello, I’m ${viberProfile.name}. What can I help you with?`);

  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith("viber.session.list", { profile_id: viberProfile.id }),
  );

  expect(rpc).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("button", { name: "Edit Viber" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Model fixture-model" }));

  setComposerValue(
    screen.getByRole("textbox", { name: `Message ${viberProfile.name}` }),
    "Explain this idea",
  );

  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Try again");
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Existing conversation view");
  expect(screen.queryByText(viberProfile.name, { selector: "strong" })).toBeNull();
  expect(rpc.mock.calls.filter(([method]) => method === "viber.session.create")).toHaveLength(1);

  expect(rpc).toHaveBeenCalledWith("viber.session.create", {
    request_id: expect.any(String),
    profile_id: viberProfile.id,
    selection: session.selection,
  });

  const sends = rpc.mock.calls.filter(([method]) => method === "viber.session.send");
  expect(sends).toHaveLength(2);
  expect(sends[0]).toEqual(sends[1]);

  expect(defined(sends[0], "first send call")[1]).toMatchObject({
    session_id: session.id,
    profile_id: viberProfile.id,
    content: "Explain this idea",
    selection: { provider: "codex", model: "session-only", effort: "low" },
    history_ids: [],
  });

  expect(
    rpc.mock.calls.some(([method]) =>
      ["flow.start", "profile.save", "task.createGeneral", "flow.workspace", "viber.chat"].includes(
        method,
      ),
    ),
  ).toBe(false);

  expect(screen.queryByRole("button", { name: "New chat" })).toBeNull();
  expect(screen.queryByRole("combobox", { name: "Chat history" })).toBeNull();
});

it("opens an existing repository-linked conversation without changing its workspace", async () => {
  rpc.mockResolvedValue([{ id: crypto.randomUUID(), repository_id: crypto.randomUUID() }]);
  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  render(<ViberChat profile={viberProfile} revision={0} />);
  await screen.findByText("Existing conversation view");
  expect(rpc.mock.calls).toEqual([["viber.session.list", { profile_id: viberProfile.id }]]);
});

it("keeps a saved request ID for an unlinked draft and retains text attachments", async () => {
  const sessionId = crypto.randomUUID();

  rpc.mockImplementation(async (method: string) =>
    method === "viber.session.list" ? [] : { id: sessionId },
  );

  const profile = { ...viberProfile, id: crypto.randomUUID() };
  const draftId = `viber:${profile.id}:new-chat`;
  const content = "Hello";
  const { provider, model, effort } = profile.execution;
  const selection = { provider, model, effort };

  updateTaskView(draftId, {
    draft: content,
    messageRequest: {
      id: sessionId,
      signature: JSON.stringify({ content, profile_id: profile.id, selection, repositoryId: "" }),
    },
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  render(<ViberChat profile={profile} revision={0} />);
  fireEvent.click(await screen.findByRole("button", { name: "Add context" }));
  fireEvent.click(screen.getByRole("button", { name: "Text" }));

  fireEvent.change(screen.getByRole("textbox", { name: "Context text" }), {
    target: { value: "Sample context" },
  });

  fireEvent.click(screen.getByRole("button", { name: "Attach context" }));
  await screen.findByText("Attached text");
  fireEvent.click(screen.getByRole("button", { name: "Remove Attached text" }));
  expect(screen.queryByText("Attached text")).toBeNull();

  const message = screen.getByRole("textbox", { name: `Message ${profile.name}` });
  fireEvent.keyDown(message, { key: "Enter", shiftKey: true });
  fireEvent.keyDown(message, { key: "Enter", isComposing: true });
  expect(rpc.mock.calls.some(([method]) => method === "viber.session.create")).toBe(false);
  fireEvent.keyDown(message, { key: "Enter" });

  await screen.findByText("Existing conversation view");

  expect(rpc).toHaveBeenCalledWith("viber.session.create", {
    request_id: sessionId,
    profile_id: profile.id,
    selection,
  });
});

it("applies Viber Workspace sharing permissions to sends", async () => {
  const sessionId = crypto.randomUUID();

  rpc.mockImplementation(async (method: string) =>
    method === "viber.session.list" ? [] : { id: sessionId },
  );

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });

  const view = render(
    <ViberChat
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

  const input = await screen.findByRole("textbox", { name: `Message ${viberProfile.name}` });
  setComposerValue(input, "Share via computer");
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  expect(screen.getByRole("dialog", { name: "Shared workspace permission" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog", { name: "Shared workspace permission" })).toBeNull();
  expect(rpc.mock.calls.some(([method]) => method === "viber.session.send")).toBe(false);

  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  fireEvent.click(screen.getByRole("button", { name: "Allow for this turn" }));
  await screen.findByText("Existing conversation view");

  expect(rpc).toHaveBeenCalledWith(
    "viber.session.send",
    expect.objectContaining({
      content: "Share via computer",
      shared_computer: true,
    }),
  );

  rpc.mockClear();
  const autoProfile = { ...viberProfile, id: crypto.randomUUID() };

  view.rerender(
    <ViberChat
      key={autoProfile.id}
      profile={autoProfile}
      revision={0}
      computerSupported
      settings={defaultSettings}
    />,
  );

  setComposerValue(
    await screen.findByRole("textbox", { name: `Message ${autoProfile.name}` }),
    "Auto share",
  );

  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  expect(screen.queryByRole("dialog", { name: "Shared workspace permission" })).toBeNull();
  await screen.findByText("Existing conversation view");

  expect(rpc).toHaveBeenCalledWith(
    "viber.session.send",
    expect.objectContaining({
      content: "Auto share",
      shared_computer: true,
    }),
  );
});

it("shows an empty context ring and explains a disabled provider only after a send attempt", async () => {
  rpc.mockImplementation(async (method: string) => (method === "viber.session.list" ? [] : {}));
  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  const slot = document.createElement("div");
  document.body.append(slot);

  render(
    <TitleBarSlot.Provider value={slot}>
      <ViberChat
        profile={viberProfile}
        revision={0}
        settings={{ ...defaultSettings, disabled_providers: ["codex"] }}
      />
    </TitleBarSlot.Provider>,
  );

  const draft = await screen.findByRole("textbox", { name: `Message ${viberProfile.name}` });
  expect(slot.querySelector(".context-meter-empty")).toBeTruthy();
  expect(screen.queryByText(/Codex is disabled/)).toBeNull();
  expect(screen.queryByText("The response couldn't finish.")).toBeNull();

  setComposerValue(draft, "Hello");
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));

  expect((await screen.findByRole("status")).textContent).toMatch(/Codex is disabled/);
  expect(screen.queryByText("The response couldn't finish.")).toBeNull();
  expect(rpc.mock.calls.map(([method]) => method)).toEqual(["viber.session.list"]);
  slot.remove();
});

it("selects a connected repository on the first turn while leaving the default managed workspace intact", async () => {
  const connected = {
    id: crypto.randomUUID(),
    owner: "acme",
    name: "web-app",
    upstream_url: "https://github.com/acme/web-app.git",
    origin_url: null,
    base_branch: "main",
    path: "/tmp/web-app",
    last_fetched: null,
    created_at: "2026-01-01T00:00:00.000Z",
    connected: true,
    clone_status: "ready" as const,
  };

  const disconnected = {
    ...connected,
    id: crypto.randomUUID(),
    name: "disconnected-app",
    connected: false,
  };

  const cloning = {
    ...connected,
    id: crypto.randomUUID(),
    name: "cloning-app",
    clone_status: "cloning" as const,
  };

  const sessionId = crypto.randomUUID();

  rpc.mockImplementation(async (method: string) =>
    method === "viber.session.list" ? [] : { id: sessionId },
  );

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  const repositories = [connected, disconnected, cloning];

  const view = render(
    <ViberChat profile={viberProfile} repositories={repositories} revision={0} />,
  );

  const message = await screen.findByRole("textbox", { name: `Message ${viberProfile.name}` });
  const workspace = screen.getByRole("combobox", { name: "Chat workspace" });
  expect(workspace.textContent).toBe("Private workspace");

  fireEvent.click(workspace);
  expect(screen.getByRole("option", { name: "acme/web-app" })).toBeTruthy();
  expect(screen.queryByRole("option", { name: "acme/disconnected-app" })).toBeNull();
  expect(screen.queryByRole("option", { name: "acme/cloning-app" })).toBeNull();

  fireEvent.click(screen.getByRole("option", { name: "acme/web-app" }));
  expect(workspace.textContent).toBe("acme/web-app");

  setComposerValue(message, "Inspect repo");

  view.rerender(
    <ViberChat
      profile={viberProfile}
      repositories={[{ ...connected, connected: false }]}
      revision={0}
    />,
  );

  expect(screen.getByRole("combobox", { name: "Chat workspace" }).textContent).toBe(
    "Repository unavailable",
  );

  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  expect(screen.getByText(/This repository is unavailable/)).toBeTruthy();
  expect(rpc.mock.calls.some(([method]) => method === "viber.session.create")).toBe(false);

  view.rerender(<ViberChat profile={viberProfile} repositories={repositories} revision={0} />);
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Existing conversation view");

  const { provider, model, effort } = viberProfile.execution;

  expect(rpc).toHaveBeenCalledWith("viber.session.create", {
    request_id: expect.any(String),
    profile_id: viberProfile.id,
    selection: { provider, model, effort },
    repository_id: connected.id,
  });

  rpc.mockClear();
  const defaultProfile = { ...viberProfile, id: crypto.randomUUID() };

  view.rerender(
    <ViberChat
      key={defaultProfile.id}
      profile={defaultProfile}
      repositories={repositories}
      revision={0}
    />,
  );

  const defaultMessage = await screen.findByRole("textbox", {
    name: `Message ${defaultProfile.name}`,
  });

  expect(screen.getByRole("combobox", { name: "Chat workspace" }).textContent).toBe(
    "Private workspace",
  );

  setComposerValue(defaultMessage, "Managed turn");
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Existing conversation view");

  expect(rpc).toHaveBeenCalledWith("viber.session.create", {
    request_id: expect.any(String),
    profile_id: defaultProfile.id,
    selection: { provider, model, effort },
  });
});

it("restores the selected workspace with a retained new-chat draft after the Viber remounts", async () => {
  const repository = {
    id: crypto.randomUUID(),
    owner: "acme",
    name: "api",
    upstream_url: "https://github.com/acme/api.git",
    origin_url: null,
    base_branch: "main",
    path: "/tmp/api",
    last_fetched: null,
    created_at: "2026-01-01T00:00:00.000Z",
    connected: true,
    clone_status: "ready" as const,
  };

  const profile = { ...viberProfile, id: crypto.randomUUID() };
  const other = { ...viberProfile, id: crypto.randomUUID(), name: "Other Viber" };
  const sessionId = crypto.randomUUID();

  rpc.mockImplementation(async (method: string) =>
    method === "viber.session.list" ? [] : { id: sessionId },
  );

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });

  const view = render(
    <ViberChat key={profile.id} profile={profile} repositories={[repository]} revision={0} />,
  );

  const message = await screen.findByRole("textbox", { name: `Message ${profile.name}` });
  fireEvent.click(screen.getByRole("combobox", { name: "Chat workspace" }));
  fireEvent.click(screen.getByRole("option", { name: "acme/api" }));
  setComposerValue(message, "Draft for the API repo");

  view.rerender(
    <ViberChat key={other.id} profile={other} repositories={[repository]} revision={0} />,
  );

  await screen.findByRole("textbox", { name: `Message ${other.name}` });

  expect(screen.getByRole("combobox", { name: "Chat workspace" }).textContent).toBe(
    "Private workspace",
  );

  view.rerender(<ViberChat key={profile.id} profile={profile} repositories={[]} revision={0} />);
  await screen.findByRole("textbox", { name: `Message ${profile.name}` });

  expect(screen.getByRole("combobox", { name: "Chat workspace" }).textContent).toBe(
    "Repository unavailable",
  );

  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  expect(screen.getByText(/This repository is unavailable/)).toBeTruthy();
  expect(rpc.mock.calls.some(([method]) => method === "viber.session.create")).toBe(false);

  view.rerender(
    <ViberChat key={profile.id} profile={profile} repositories={[repository]} revision={0} />,
  );

  expect(screen.getByRole("combobox", { name: "Chat workspace" }).textContent).toBe("acme/api");
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Existing conversation view");

  expect(rpc).toHaveBeenCalledWith(
    "viber.session.create",
    expect.objectContaining({ profile_id: profile.id, repository_id: repository.id }),
  );
});

it("keeps a repository chosen for the next message while the first message was still sending", async () => {
  const repository = (name: string) => ({
    id: crypto.randomUUID(),
    owner: "acme",
    name,
    upstream_url: `https://github.com/acme/${name}.git`,
    origin_url: null,
    base_branch: "main",
    path: `/tmp/${name}`,
    last_fetched: null,
    created_at: "2026-01-01T00:00:00.000Z",
    connected: true,
    clone_status: "ready" as const,
  });

  const api = repository("api");
  const web = repository("web");
  const profile = { ...viberProfile, id: crypto.randomUUID() };
  const draftId = `viber:${profile.id}:new-chat`;
  let finishSend!: () => void;

  rpc.mockImplementation(async (method: string) => {
    if (method === "viber.session.list") {
      return [];
    }

    if (method === "viber.session.send") {
      await new Promise<void>((resolve) => {
        finishSend = resolve;
      });
    }

    return { id: crypto.randomUUID() };
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  render(<ViberChat profile={profile} repositories={[api, web]} revision={0} />);

  const message = await screen.findByRole("textbox", { name: `Message ${profile.name}` });
  fireEvent.click(screen.getByRole("combobox", { name: "Chat workspace" }));
  fireEvent.click(screen.getByRole("option", { name: "acme/api" }));
  setComposerValue(message, "First message");
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(finishSend).toBeTypeOf("function"));

  // A remounted composer can pick the next message's repository before this send completes.
  act(() => updateTaskView(draftId, { draftRepositoryId: web.id }));
  await act(async () => finishSend());

  expect(getTaskView(draftId).draftRepositoryId).toBe(web.id);
});

it("includes chosen permission_mode in viber.session.create and viber.session.send selection", async () => {
  const session = {
    id: crypto.randomUUID(),
    profile_id: viberProfile.id,
    title: "Permission test",
    selection: { ...viberProfile.execution, permission_mode: "supervised" },
  };

  rpc.mockImplementation(async (method: string) => {
    if (method === "viber.session.list") {
      return [];
    }

    if (method === "viber.session.create") {
      return session;
    }

    return {};
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  render(<ViberChat profile={viberProfile} revision={0} />);

  const field = await screen.findByRole("textbox", { name: `Message ${viberProfile.name}` });
  fireEvent.click(screen.getByRole("button", { name: "Permissions" }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: /Supervised/ }));

  setComposerValue(field, "Check permissions");
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));

  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith(
      "viber.session.create",
      expect.objectContaining({
        selection: expect.objectContaining({ permission_mode: "supervised" }),
      }),
    ),
  );

  expect(rpc).toHaveBeenCalledWith(
    "viber.session.send",
    expect.objectContaining({
      selection: expect.objectContaining({ permission_mode: "supervised" }),
    }),
  );
});
