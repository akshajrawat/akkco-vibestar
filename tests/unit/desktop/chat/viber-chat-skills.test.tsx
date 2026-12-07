// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { defaultSettings } from "../../../../apps/core/domain";
import { pendingViberMessage, type ViberMessage } from "../../../../apps/core/vibers/contracts";
import { ViberChat } from "../../../../apps/desktop/features/vibers/conversation/ViberChat";
import { ViberSessionChat } from "../../../../apps/desktop/features/vibers/conversation/ViberSessionChat";
import { mockDialog } from "../../../helpers/dialog";
import { viberProfile } from "../../../helpers/viber-fixtures";

vi.mock("../../../../apps/desktop/hooks/useWorkspace", () => ({
  useProviders: () => ({
    providers: [
      {
        provider: "codex",
        connected: true,
        models: [{ id: "fixture-model", supportedEfforts: ["low"] }],
      },
    ],
  }),
}));

const rpc = vi.fn();
const sessionId = crypto.randomUUID();
const createdAt = "2026-12-07T00:00:00.000Z";

const installedSkills = [
  {
    id: "claude:example",
    name: "example",
    description: "Example Claude skill",
    provider: "claude",
    scope: "personal",
  },
  {
    id: "claude:other",
    name: "other",
    description: "Other helper skill",
    provider: "claude",
    scope: "personal",
  },
];

beforeEach(mockDialog);

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  localStorage.clear();
});

it("lazily lists skills on /ex in a new chat, adds a skill chip on Enter, and sends its reference", async () => {
  const createdSession = {
    id: sessionId,
    profile_id: viberProfile.id,
    title: "Skill test",
    selection: viberProfile.execution,
  };

  rpc.mockImplementation(async (method: string) => {
    switch (method) {
      case "viber.session.list":
        return [];
      case "viber.skill.list":
        return installedSkills;
      case "viber.session.create":
        return createdSession;
      case "viber.session.send":
        return {
          id: crypto.randomUUID(),
          session_id: sessionId,
          role: "user",
          content: "/skill:claude:example please help",
          status: "completed",
          created_at: createdAt,
        };
      case "viber.session.detail":
        return {
          session: createdSession,
          messages: [],
          runs: [],
          events: [],
        };
      default:
        return null;
    }
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
  render(<ViberChat profile={viberProfile} revision={0} />);

  const field = (await screen.findByRole("textbox", {
    name: `Message ${viberProfile.name}`,
  })) as HTMLTextAreaElement;

  expect(rpc.mock.calls.some(([method]) => method === "viber.skill.list")).toBe(false);

  fireEvent.change(field, { target: { value: "/ex", selectionStart: 3 } });

  const listbox = await screen.findByRole("listbox", { name: "Skills" });
  expect(rpc).toHaveBeenCalledWith("viber.skill.list", {});
  expect(await screen.findByRole("option", { name: /example/i })).toBeTruthy();
  expect(listbox.querySelectorAll('[role="option"]')).toHaveLength(1);

  fireEvent.keyDown(field, { key: "Enter" });

  expect(field.value).toBe("");
  expect(screen.getByRole("button", { name: "Remove skill example" })).toBeTruthy();
  expect(screen.queryByRole("listbox", { name: "Skills" })).toBeNull();

  fireEvent.change(field, {
    target: { value: "please help", selectionStart: 11 },
  });

  fireEvent.click(screen.getByRole("button", { name: "Send message" }));

  await waitFor(() => {
    expect(rpc).toHaveBeenCalledWith(
      "viber.session.send",
      expect.objectContaining({
        session_id: sessionId,
        profile_id: viberProfile.id,
        content: "/skill:claude:example please help",
      }),
    );
  });
});

it("passes repository_id to viber.skill.list in a new chat when a workspace repository is selected", async () => {
  const repoId = crypto.randomUUID();
  // The selected workspace persists with this Viber's draft, so use a Viber no other test opens.
  const profile = { ...viberProfile, id: crypto.randomUUID() };

  rpc.mockImplementation(async (method: string) => {
    switch (method) {
      case "viber.session.list":
        return [];
      case "viber.skill.list":
        return installedSkills;
      default:
        return null;
    }
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });

  render(
    <ViberChat
      profile={profile}
      revision={0}
      repositories={[
        {
          id: repoId,
          owner: "acme",
          name: "widget",
          upstream_url: "/tmp/widget",
          origin_url: null,
          base_branch: "main",
          path: "/tmp/widget",
          last_fetched: null,
          created_at: createdAt,
          connected: true,
        },
      ]}
    />,
  );

  const field = (await screen.findByRole("textbox", {
    name: `Message ${profile.name}`,
  })) as HTMLTextAreaElement;

  fireEvent.click(screen.getByRole("combobox", { name: "Chat workspace" }));
  fireEvent.click(await screen.findByRole("option", { name: "acme/widget" }));

  expect(rpc.mock.calls.some(([method]) => method === "viber.skill.list")).toBe(false);

  fireEvent.change(field, { target: { value: "$ex", selectionStart: 3 } });

  await screen.findByRole("listbox", { name: "Skills" });
  expect(rpc).toHaveBeenCalledWith("viber.skill.list", { repository_id: repoId });
  expect(await screen.findByRole("option", { name: /example/i })).toBeTruthy();

  fireEvent.keyDown(field, { key: "Enter" });
  expect(field.value).toBe("");
  fireEvent.click(screen.getByRole("button", { name: "Remove skill example" }));
  expect(screen.queryByRole("group", { name: "Selected skills" })).toBeNull();

  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send message" }).disabled).toBe(
    true,
  );
});

it("lazily lists skills on $ex in an existing chat with session_id and profile_id, and keeps /clear working", async () => {
  const stored = {
    session: {
      id: sessionId,
      profile_id: viberProfile.id,
      selection: viberProfile.execution,
    },
    messages: [] as ViberMessage[],
    runs: [],
    events: [],
  };

  rpc.mockImplementation(async (method: string, input?: { content: string }) => {
    switch (method) {
      case "viber.session.detail":
        return stored;
      case "viber.skill.list":
        return installedSkills;
      case "viber.session.send": {
        const message = pendingViberMessage(crypto.randomUUID(), sessionId, input?.content ?? "");
        message.status = "completed";
        stored.messages.push(message);
        return message;
      }

      default:
        return null;
    }
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });

  render(
    <ViberSessionChat
      sessionId={sessionId}
      profile={viberProfile}
      revision={0}
      settings={{ ...defaultSettings, disabled_providers: [] }}
    />,
  );

  const field = (await screen.findByRole("textbox", {
    name: `Message ${viberProfile.name}`,
  })) as HTMLTextAreaElement;

  await waitFor(() => {
    expect(rpc).toHaveBeenCalledWith("viber.session.detail", {
      session_id: sessionId,
      profile_id: viberProfile.id,
    });
  });

  expect(rpc.mock.calls.some(([method]) => method === "viber.skill.list")).toBe(false);

  fireEvent.change(field, { target: { value: "$ex", selectionStart: 3 } });

  await screen.findByRole("listbox", { name: "Skills" });

  expect(rpc).toHaveBeenCalledWith("viber.skill.list", {
    session_id: sessionId,
    profile_id: viberProfile.id,
  });

  expect(await screen.findByRole("option", { name: /example/i })).toBeTruthy();

  fireEvent.keyDown(field, { key: "Enter" });
  expect(field.value).toBe("");
  expect(screen.getByRole("button", { name: "Remove skill example" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Send message" }));

  await waitFor(() => {
    expect(rpc).toHaveBeenCalledWith(
      "viber.session.send",
      expect.objectContaining({
        session_id: sessionId,
        profile_id: viberProfile.id,
        content: "/skill:claude:example",
      }),
    );
  });

  const sentSkills = await screen.findByRole("group", { name: "Skills used" });
  expect(sentSkills.textContent).toBe("example");
  expect(screen.queryByText("/skill:claude:example")).toBeNull();

  fireEvent.change(field, { target: { value: "/clear", selectionStart: 6 } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));

  await waitFor(() => {
    expect(rpc).toHaveBeenCalledWith(
      "viber.session.send",
      expect.objectContaining({
        session_id: sessionId,
        profile_id: viberProfile.id,
        content: "/clear",
      }),
    );
  });
});

it("keeps /clear working in a new chat even when the provider is disabled", async () => {
  const createdSession = {
    id: sessionId,
    profile_id: viberProfile.id,
    title: "Clear",
    selection: viberProfile.execution,
  };

  rpc.mockImplementation(async (method: string) => {
    switch (method) {
      case "viber.session.list":
        return [];
      case "viber.skill.list":
        return installedSkills;
      case "viber.session.create":
        return createdSession;
      case "viber.session.send":
        return {
          id: crypto.randomUUID(),
          session_id: sessionId,
          role: "user",
          content: "/clear",
          status: "completed",
          created_at: createdAt,
        };
      case "viber.session.detail":
        return {
          session: createdSession,
          messages: [],
          runs: [],
          events: [],
        };
      default:
        return null;
    }
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });

  render(
    <ViberChat
      profile={viberProfile}
      revision={0}
      settings={{ ...defaultSettings, disabled_providers: ["codex"] }}
    />,
  );

  const field = (await screen.findByRole("textbox", {
    name: `Message ${viberProfile.name}`,
  })) as HTMLTextAreaElement;

  fireEvent.change(field, { target: { value: "/clear", selectionStart: 6 } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));

  await waitFor(() => {
    expect(rpc).toHaveBeenCalledWith(
      "viber.session.send",
      expect.objectContaining({
        session_id: sessionId,
        profile_id: viberProfile.id,
        content: "/clear",
      }),
    );
  });
});
