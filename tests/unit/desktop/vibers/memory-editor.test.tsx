// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { TitleBarSlot } from "../../../../apps/desktop/components/ui/TitleBarSlot";
import { ContextMeter } from "../../../../apps/desktop/features/vibers/conversation/ContextMeter";
import { testProfileIds } from "../../../helpers/viber-fixtures";
import { defined } from "../../../helpers/defined";

const rpc = vi.fn();
let slot: HTMLElement;
let stored: { content: string; revision: number; updated_at: string; updated_by: string };

beforeEach(() => {
  slot = document.createElement("div");
  document.body.append(slot);

  stored = {
    content: "- Prefers npm",
    revision: 1,
    updated_at: "2026-12-01T09:00:00.000Z",
    updated_by: "cycle",
  };

  rpc.mockImplementation(async (method: string, params: { content: string; revision: number }) => {
    if (method === "viber.memory.get") {
      return stored;
    }

    if (params.revision !== stored.revision) {
      throw new Error("AdeError: Memory changed since you opened it. Reload to see it.");
    }

    stored = {
      ...stored,
      content: params.content,
      revision: stored.revision + 1,
      updated_by: "user",
    };

    return stored;
  });

  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
});

afterEach(() => {
  cleanup();
  slot.remove();
});

const meter = (revision: number, enabled = true) => (
  <TitleBarSlot.Provider value={slot}>
    <ContextMeter
      usage={null}
      model="Codex"
      memory={{ profileId: testProfileIds.implementer, enabled, revision }}
    />
  </TitleBarSlot.Provider>
);

const openMemory = async () => {
  fireEvent.click(screen.getByRole("button", { name: /Context usage/ }));
  fireEvent.click(screen.getByRole("tab", { name: "Memory" }));
  return screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Memory" });
};

it("edits the Viber's memory from the context popover and keeps an unsaved draft across updates", async () => {
  const view = render(meter(1));
  const editor = await openMemory();
  expect(editor.value).toBe("- Prefers npm");
  expect(screen.getByText(/by memory sync$/)).toBeTruthy();
  expect(screen.getByRole("region", { name: "Viber memory" }).className).toContain("wide");

  fireEvent.change(editor, { target: { value: "- Prefers npm\n- Keeps commits small" } });

  // A memory sync elsewhere must not replace the text being edited.
  stored = { ...stored, content: "- Prefers npm\n- Uses Vitest", revision: 2 };
  view.rerender(meter(2));
  await screen.findByText(/Memory was updated elsewhere/);
  expect(editor.value).toBe("- Prefers npm\n- Keeps commits small");

  // Saving after the notice keeps the user's version, as the notice says.
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })));
  expect(stored).toMatchObject({ content: "- Prefers npm\n- Keeps commits small", revision: 3 });
  expect(screen.getByText(/by you$/)).toBeTruthy();

  // A sync the editor has not seen yet makes the save conflict instead of overwriting it.
  fireEvent.change(editor, { target: { value: "- Draft before sync" } });
  stored = { ...stored, content: "- Uses Vitest", revision: 4 };
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })));
  expect(screen.getByRole("alert").textContent).toContain("Memory changed since you opened it");
  expect(editor.value).toBe("- Draft before sync");

  fireEvent.click(screen.getByRole("button", { name: "Reload" }));
  await waitFor(() => expect(editor.value).toBe("- Uses Vitest"));

  fireEvent.change(editor, { target: { value: "- Uses Vitest" } });
  expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(editor, { target: { value: "- Uses Vitest and npm" } });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })));
  expect(stored).toMatchObject({ content: "- Uses Vitest and npm", revision: 5 });
  expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);

  fireEvent.change(editor, { target: { value: "- Draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Revert" }));
  expect(editor.value).toBe("- Uses Vitest and npm");
});

it("shows memory read-only while memory is turned off", async () => {
  render(meter(1, false));
  const editor = await openMemory();
  expect(editor.readOnly).toBe(true);
  expect(screen.getByText(/Memory is off/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
});

it("resets editor state when switching profiles and renders an empty memory document", async () => {
  const byProfile: Record<string, typeof stored> = {
    [testProfileIds.implementer]: stored,
    [testProfileIds.reviewer]: {
      content: "",
      revision: 0,
      updated_at: "",
      updated_by: "",
    },
  };

  rpc.mockImplementation(async (method: string, params: { profile_id: string }) => {
    if (method === "viber.memory.get") {
      const doc = defined(byProfile[params.profile_id], `memory for ${params.profile_id}`);
      return {
        ...doc,
        updated_at: doc.updated_at || null,
        updated_by: doc.updated_by || null,
      };
    }

    return stored;
  });

  const view = render(meter(1));
  const editor = await openMemory();
  fireEvent.change(editor, { target: { value: "- Unsaved draft for implementer" } });
  expect(editor.value).toBe("- Unsaved draft for implementer");

  view.rerender(
    <TitleBarSlot.Provider value={slot}>
      <ContextMeter
        usage={null}
        model="Codex"
        memory={{ profileId: testProfileIds.reviewer, enabled: true, revision: 1 }}
      />
    </TitleBarSlot.Provider>,
  );

  await waitFor(() =>
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Memory" }).value).toBe(""),
  );

  expect(screen.getByText("No memory yet")).toBeTruthy();
});

it("locks the editor while a save is pending so later typing is not discarded", async () => {
  let finishSave!: () => void;
  const respond = rpc.getMockImplementation()!;

  rpc.mockImplementation(async (method: string, params: { content: string; revision: number }) => {
    if (method === "viber.memory.get") {
      return respond(method, params);
    }

    await new Promise<void>((resolve) => {
      finishSave = resolve;
    });

    return respond(method, params);
  });

  render(meter(1));
  const editor = await openMemory();
  fireEvent.change(editor, { target: { value: "- Draft A" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));

  await waitFor(() => expect(editor.readOnly).toBe(true));
  expect(screen.getByRole("button", { name: "Saving…" })).toBeTruthy();

  await act(async () => finishSave());
  await waitFor(() => expect(editor.readOnly).toBe(false));
  expect(editor.value).toBe("- Draft A");
  expect(stored).toMatchObject({ content: "- Draft A", revision: 2 });
});
