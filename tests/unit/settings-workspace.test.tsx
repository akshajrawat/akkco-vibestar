// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

import { defaultSettings } from "../../apps/core/domain";
import { SettingsPage } from "../../apps/desktop/features/settings/SettingsPage";
import { AuthDialog } from "../../apps/desktop/features/providers/AuthDialog";
import { ProvidersPage } from "../../apps/desktop/features/providers/ProvidersPage";
import { useProviders } from "../../apps/desktop/hooks/useWorkspace";
import { GlobalNotifications } from "../../apps/desktop/app/GlobalNotifications";
import { notifications } from "../../apps/desktop/lib/notifications";
import toast from "react-hot-toast";
import { ConnectLocalRepository } from "../../apps/desktop/features/repositories/ConnectLocalRepository";
import { CreateViberDialog } from "../../apps/desktop/features/vibers/CreateViberDialog";
import { viberProfile } from "../helpers/viber-fixtures";
import { selectValue } from "../helpers/select";
import { mockDialog } from "../helpers/dialog";

vi.mock("../../apps/desktop/hooks/useWorkspace", () => ({
  useProviders: vi.fn(),
}));

const rpc = vi.fn();
const saveDesktop = vi.fn();
const refresh = vi.fn();
const close = vi.fn();
const closeWindow = vi.fn();

beforeEach(() => {
  // Toast removal timers outlive an unmounted Toaster and would remove a later test's toast.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  mockDialog();

  vi.mocked(useProviders).mockReturnValue({
    providers: [],
    loading: false,
    error: "",
    refresh: async () => {},
  });

  notifications.dismiss("settings:settings");
  notifications.dismiss("settings:execution settings");
  notifications.setPreference("necessary");

  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({ matches: false })),
  );

  rpc.mockImplementation(async (method: string) =>
    method === "editors.list" ? { editors: [] } : method === "profile.list" ? [viberProfile] : {},
  );

  refresh.mockResolvedValue(undefined);

  Object.defineProperty(window, "electronWindow", {
    configurable: true,
    value: { close: closeWindow },
  });

  saveDesktop.mockResolvedValue(undefined);

  Object.defineProperty(window, "vibestar", {
    configurable: true,
    value: {
      rpc,
      subscribe: () => () => {},
      saveDesktopSettings: saveDesktop,
      desktopSettings: async () => ({
        config: { distro: "", data_home: "", helper_path: "" },
        distros: [],
        native_windows: false,
      }),
    },
  });
});

afterEach(() => {
  cleanup();
  toast.remove();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

const open = () =>
  render(
    <>
      <GlobalNotifications />
      <SettingsPage settings={defaultSettings} refresh={refresh} close={close} />
    </>,
  );

it("filters category groups, clears search with Escape and excludes unsupported categories and Usage", async () => {
  open();
  const search = screen.getByRole("searchbox", { name: "Search settings" });
  fireEvent.change(search, { target: { value: "system" } });
  expect(screen.getByRole("button", { name: "Storage" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Models" })).toBeNull();
  fireEvent.change(search, { target: { value: "unknown category" } });
  expect(screen.getByText("No settings found.")).toBeTruthy();
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  fireEvent(search, event);
  expect(event.defaultPrevented).toBe(true);
  expect(screen.getByRole("button", { name: "General" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Usage" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Appearance" })).toBeNull();
  await screen.findByLabelText("Concurrency");
});

it("saves setting changes automatically across categories", async () => {
  open();
  await screen.findByLabelText("Concurrency");
  selectValue(screen.getByLabelText("Concurrency"), "4");

  await waitFor(() => {
    expect(rpc).toHaveBeenCalledWith("settings.save", expect.objectContaining({ concurrency: 4 }));
  });

  expect(screen.queryByText("Settings saved")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Repositories" }));
  fireEvent.click(screen.getByRole("button", { name: "General" }));
  expect(screen.getByLabelText("Concurrency").getAttribute("data-value")).toBe("4");
  fireEvent.click(screen.getByRole("button", { name: "Repositories" }));

  expect(screen.queryByText("Local repository discovery")).toBeNull();
});

it("uses switches for Viber sharing and Memory under Viber Workspaces without provider recall controls", async () => {
  vi.mocked(useProviders).mockReturnValue({
    providers: ["codex", "antigravity", "opencode", "claude"].map((provider) => ({
      provider,
      installed: true,
      connected: provider !== "claude",
      version: "fixture",
      models: [],
      efforts: [],
      capabilities: [],
      error: provider === "claude" ? "Connect Claude Code in Settings → Providers." : null,
    })),
    loading: false,
    error: "",
    refresh: async () => {},
  });

  open();
  expect(screen.queryByRole("heading", { name: "Enable Memory" })).toBeNull();
  expect(screen.getByRole("heading", { name: "Viber Workspaces" })).toBeTruthy();

  const permission = screen.getByLabelText("Permission");
  expect(permission.getAttribute("data-value")).toBe("always-ask");
  selectValue(permission, "full-permission");

  await waitFor(() =>
    expect(rpc).toHaveBeenLastCalledWith(
      "settings.save",
      expect.objectContaining({ viber_workspace_permission: "full-permission" }),
    ),
  );

  const talk = screen.getByRole("switch", { name: "Allow Vibers to talk with each other" });
  expect(talk.getAttribute("aria-checked")).toBe("true");
  await act(async () => fireEvent.click(talk));
  expect(talk.getAttribute("aria-checked")).toBe("false");

  expect(rpc).toHaveBeenLastCalledWith(
    "settings.save",
    expect.objectContaining({
      viber_workspace_permission: "full-permission",
      allow_viber_communication: false,
    }),
  );

  const memory = screen.getByRole("switch", { name: "Enable Memory" });
  expect(screen.getAllByRole("switch")).toHaveLength(2);
  expect(memory.getAttribute("aria-checked")).toBe("false");
  expect(screen.queryByRole("checkbox", { name: /share recalled memories/i })).toBeNull();
  await act(async () => fireEvent.click(memory));
  expect(memory.getAttribute("aria-checked")).toBe("true");

  expect(rpc).toHaveBeenLastCalledWith(
    "settings.save",
    expect.objectContaining({
      viber_memory: expect.objectContaining({ automatic_saving: true }),
    }),
  );

  fireEvent.click(screen.getByRole("button", { name: "AI Providers" }));

  expect(screen.getByRole("heading", { name: "OpenAI Codex" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Google Antigravity" })).toBeTruthy();

  expect(screen.getByRole("heading", { name: "Claude Code" })).toBeTruthy();
  expect(screen.getByText("Connect Claude Code in Settings → Providers.")).toBeTruthy();
  const claudeSection = screen.getByRole("heading", { name: "Claude Code" }).closest("section")!;
  expect(within(claudeSection).getByLabelText("Claude API key")).toBeTruthy();
  expect(within(claudeSection).queryByRole("button", { name: /Connect/i })).toBeNull();

  expect(screen.queryByRole("checkbox", { name: /share recalled memories/i })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "General" }));
  await act(async () => fireEvent.click(memory));
  expect(memory.getAttribute("aria-checked")).toBe("false");

  expect(rpc).toHaveBeenLastCalledWith(
    "settings.save",
    expect.objectContaining({
      viber_memory: expect.objectContaining({ automatic_saving: false }),
    }),
  );
});

it("separates GitHub from AI providers and saves model toggles per provider", async () => {
  const detection = (provider: string, models: string[]) => ({
    provider,
    installed: true,
    connected: true,
    version: "fixture",
    models: models.map((id) => ({ id, supportedEfforts: ["high"] })),
    efforts: [],
    capabilities: [],
    error: null,
  });

  vi.mocked(useProviders).mockReturnValue({
    providers: [
      detection("codex", ["shared-id", "sol"]),
      detection("opencode", ["shared-id"]),
      detection("github", []),
    ],
    loading: false,
    error: "",
    refresh: async () => {},
  });

  open();
  fireEvent.click(screen.getByRole("button", { name: "AI Providers" }));
  expect(screen.getByRole("heading", { name: "OpenAI Codex" })).toBeTruthy();
  const aiPanel = document.getElementById("settings-AI-Providers")!;
  expect(within(aiPanel).queryByRole("heading", { name: "GitHub" })).toBeNull();
  expect(screen.getByText("2 of 2 models enabled")).toBeTruthy();

  const codex = screen.getByRole("list", { name: "Codex models" });
  const opencode = screen.getByRole("list", { name: "OpenCode models" });
  await act(async () => fireEvent.click(within(codex).getByRole("switch", { name: "shared-id" })));

  expect(rpc).toHaveBeenLastCalledWith(
    "settings.save",
    expect.objectContaining({ disabled_models: { codex: ["shared-id"] } }),
  );

  expect(
    within(codex).getByRole("switch", { name: "shared-id" }).getAttribute("aria-checked"),
  ).toBe("false");

  expect(
    within(opencode).getByRole("switch", { name: "shared-id" }).getAttribute("aria-checked"),
  ).toBe("true");

  expect(screen.getByText("1 of 2 models enabled")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "GitHub" }));
  const githubPanel = document.getElementById("settings-GitHub")!;
  expect(within(githubPanel).getByRole("heading", { name: "GitHub", level: 2 })).toBeTruthy();
  expect(within(githubPanel).getByRole("button", { name: "Reconnect" })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "OpenAI Codex" })).toBeNull();
  expect(screen.queryByRole("switch", { name: "shared-id" })).toBeNull();
});

it("tracks desktop changes automatically and displays error if core save fails", async () => {
  await act(async () => {
    open();
  });

  fireEvent.click(screen.getByRole("button", { name: "Execution" }));
  const path = await screen.findByPlaceholderText("Default: ~/.akkco-vibestar");
  fireEvent.change(path, { target: { value: "/new/data" } });
  fireEvent.blur(path);

  await waitFor(() => {
    expect(saveDesktop).toHaveBeenCalledWith(expect.objectContaining({ data_home: "/new/data" }));
  });

  rpc.mockImplementation(async (method: string) => {
    if (method === "settings.save") {
      throw new Error("Core save failed");
    }

    return {};
  });

  fireEvent.click(screen.getByRole("button", { name: "General" }));
  await screen.findByLabelText("Concurrency");
  selectValue(screen.getByLabelText("Concurrency"), "3");
  await screen.findByText("Could not save settings: Core save failed");
  expect(screen.getByLabelText("Concurrency").getAttribute("data-value")).toBe("2");
  rpc.mockResolvedValue({});
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  selectValue(screen.getByLabelText("Concurrency"), "3");

  await waitFor(() =>
    expect(screen.getByLabelText("Concurrency").getAttribute("data-value")).toBe("3"),
  );
});

it("opens settings dropdowns in the overlay and restores focus when they close", async () => {
  open();
  const trigger = await screen.findByLabelText("Concurrency");
  fireEvent.click(trigger);
  const list = screen.getByRole("listbox");

  expect(list.closest(".select-popover")?.parentElement).toBe(
    screen.getByRole("dialog", { name: "Settings" }),
  );

  fireEvent.keyDown(list, { key: "Escape" });
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it("waits for pending saves before closing the Settings overlay", async () => {
  let finish!: () => void;

  rpc.mockImplementation((method: string) => {
    if (method === "settings.save") {
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    }

    return Promise.resolve(method === "editors.list" ? { editors: [] } : {});
  });

  open();
  selectValue(await screen.findByLabelText("Concurrency"), "4");
  fireEvent.click(screen.getByRole("button", { name: "Execution" }));

  fireEvent.change(await screen.findByPlaceholderText("Default: ~/.akkco-vibestar"), {
    target: { value: "/changed/data" },
  });

  fireEvent.click(screen.getByRole("button", { name: "Close Settings" }));
  expect(close).not.toHaveBeenCalled();
  expect(saveDesktop).not.toHaveBeenCalled();

  await act(async () => finish());
  expect(saveDesktop).toHaveBeenCalledWith(expect.objectContaining({ data_home: "/changed/data" }));
  expect(close).toHaveBeenCalledOnce();
  expect(closeWindow).not.toHaveBeenCalled();
});

it("keeps settings open and shows the error if a pending save fails during close", async () => {
  let rejectSave!: (reason: Error) => void;

  rpc.mockImplementation((method: string) => {
    if (method === "settings.save") {
      return new Promise((_resolve, reject) => {
        rejectSave = reject;
      });
    }

    return Promise.resolve(method === "editors.list" ? { editors: [] } : {});
  });

  open();
  selectValue(await screen.findByLabelText("Concurrency"), "3");

  fireEvent(
    screen.getByRole("dialog", { name: "Settings" }),
    new Event("cancel", { cancelable: true }),
  );

  await waitFor(() => expect(rejectSave).toBeTypeOf("function"));
  await act(async () => rejectSave(new Error("Disk unavailable")));

  await screen.findByText("Could not save settings: Disk unavailable");
  expect(closeWindow).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Concurrency").getAttribute("data-value")).toBe("2");
});

it("continues newer saves after a failure without replaying a failed field", async () => {
  let rejectFirst!: (error: Error) => void;
  let finishSecond!: () => void;
  const attempts: unknown[] = [];

  rpc.mockImplementation((method: string, input: unknown) => {
    if (method === "editors.list") {
      return Promise.resolve({ editors: [] });
    }

    if (method !== "settings.save") {
      return Promise.resolve({});
    }

    attempts.push(input);
    return attempts.length === 1
      ? new Promise((_resolve, reject) => {
          rejectFirst = reject;
        })
      : attempts.length === 2
        ? new Promise<void>((resolve) => {
            finishSecond = resolve;
          })
        : Promise.resolve();
  });

  open();
  selectValue(await screen.findByLabelText("Concurrency"), "3");
  await waitFor(() => expect(attempts).toHaveLength(1));
  selectValue(screen.getByLabelText("Notification preference"), "all");

  await act(async () => {
    rejectFirst(new Error("First save failed"));
  });

  await waitFor(() => expect(attempts).toHaveLength(2));
  expect(attempts[1]).toMatchObject({ concurrency: 2, notification_preference: "all" });

  await act(async () => {
    finishSecond();
  });

  expect(screen.getByLabelText("Concurrency").getAttribute("data-value")).toBe("2");
  expect(screen.getByLabelText("Notification preference").getAttribute("data-value")).toBe("all");
  expect(screen.queryByText("Settings saved")).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  selectValue(screen.getByLabelText("Concurrency"), "3");
  await waitFor(() => expect(attempts).toHaveLength(3));
  expect(attempts[2]).toMatchObject({ concurrency: 3, notification_preference: "all" });
  expect(await screen.findByText("Settings saved")).toBeTruthy();
});

it("serializes rapid edits and rolls a later failure back to the newest acknowledged value", async () => {
  let complete!: () => void;
  let fail!: (error: Error) => void;
  const attempts: unknown[] = [];

  rpc.mockImplementation((method: string, input: unknown) => {
    if (method === "editors.list") {
      return Promise.resolve({ editors: [] });
    }

    if (method !== "settings.save") {
      return Promise.resolve({});
    }

    attempts.push(input);
    return attempts.length === 1
      ? new Promise<void>((resolve) => {
          complete = resolve;
        })
      : new Promise((_resolve, reject) => {
          fail = reject;
        });
  });

  open();
  selectValue(await screen.findByLabelText("Concurrency"), "3");
  await waitFor(() => expect(attempts).toHaveLength(1));
  selectValue(screen.getByLabelText("Concurrency"), "4");
  expect(attempts).toHaveLength(1);

  await act(async () => {
    complete();
  });

  await waitFor(() => expect(attempts).toHaveLength(2));

  await act(async () => {
    fail(new Error("Second save failed"));
  });

  expect(screen.getByLabelText("Concurrency").getAttribute("data-value")).toBe("3");
});

it("restores desktop configuration when saving fails or restart confirmation is cancelled", async () => {
  saveDesktop.mockRejectedValueOnce(new Error("Disk unavailable")).mockResolvedValueOnce(false);
  open();
  fireEvent.click(screen.getByRole("button", { name: "Execution" }));
  const path = await screen.findByPlaceholderText("Default: ~/.akkco-vibestar");
  await waitFor(() => expect(rpc).toHaveBeenCalledWith("editors.list", {}));
  fireEvent.change(path, { target: { value: "/failed" } });
  fireEvent.blur(path);
  await screen.findByText("Could not save execution settings: Disk unavailable");
  expect((path as HTMLInputElement).value).toBe("");
  fireEvent.change(path, { target: { value: "/cancelled" } });
  fireEvent.blur(path);
  await waitFor(() => expect(saveDesktop).toHaveBeenCalledTimes(2));
  await waitFor(() => expect((path as HTMLInputElement).value).toBe(""));
  expect(screen.queryByText(/Environment change cancelled/)).toBeNull();
  expect(screen.queryByText("Execution settings saved")).toBeNull();
});

it("announces success only after all rapid changes have persisted with All notifications enabled", async () => {
  const finish: (() => void)[] = [];

  rpc.mockImplementation((method: string) => {
    if (method === "editors.list") {
      return Promise.resolve({ editors: [] });
    }

    if (method !== "settings.save") {
      return Promise.resolve({});
    }

    return new Promise<void>((resolve) => {
      finish.push(resolve);
    });
  });

  open();
  selectValue(await screen.findByLabelText("Notification preference"), "all");
  await waitFor(() => expect(finish).toHaveLength(1));
  selectValue(screen.getByLabelText("Concurrency"), "4");
  expect(screen.queryByText("Settings saved")).toBeNull();

  await act(async () => {
    finish[0]();
  });

  await waitFor(() => expect(finish).toHaveLength(2));
  expect(screen.queryByText("Settings saved")).toBeNull();

  await act(async () => {
    finish[1]();
  });

  expect(await screen.findAllByText("Settings saved")).toHaveLength(1);
  expect(screen.getByRole("status").textContent).toContain("Settings saved");
});

it("protects unsaved Viber creation drafts on Escape and preserves them when continuing", () => {
  render(
    <CreateViberDialog
      profiles={[viberProfile]}
      profile={{ ...viberProfile, revision: 0 }}
      close={close}
      saved={vi.fn()}
    />,
  );

  fireEvent.change(screen.getByLabelText("Name"), {
    target: { value: "Unsaved name" },
  });

  fireEvent(
    screen.getByRole("dialog", { name: "Create Viber profile" }),
    new Event("cancel", { cancelable: true }),
  );

  expect(screen.getByRole("dialog", { name: "Discard unsaved changes?" })).toBeTruthy();
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));

  expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Unsaved name");
});

it("protects a repository connection draft without changing its connection RPC", () => {
  render(<ConnectLocalRepository distro="fixture" close={close} connected={refresh} />);
  const path = screen.getByPlaceholderText(/projects/);
  fireEvent.change(path, { target: { value: "/unsaved/repository" } });
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
  expect((path as HTMLInputElement).value).toBe("/unsaved/repository");
  expect(rpc).not.toHaveBeenCalled();
});

it("manages explicit Claude API key vs subscription auth modes in Providers", async () => {
  const refreshProviders = vi.fn(async () => {});
  let authMode: "api_key" | "subscription" = "api_key";
  let apiKeyConfigured = false;
  let loggedIn = false;

  const setMockProviders = () => {
    vi.mocked(useProviders).mockReturnValue({
      providers: [
        {
          provider: "claude",
          installed: true,
          connected: authMode === "api_key" && apiKeyConfigured,
          version: "2.1.335 (Claude Code)",
          accountLabel:
            authMode === "api_key" && apiKeyConfigured ? "Claude Console API key" : undefined,
          claudeAuth: {
            mode: authMode,
            apiKeyConfigured,
            ...(authMode === "subscription"
              ? {
                  subscription: {
                    loggedIn,
                    ...(loggedIn
                      ? {
                          authMethod: "claude.ai",
                          planTier: "pro",
                          email: "user@example.com",
                        }
                      : {}),
                  },
                }
              : {}),
          },
          models: [],
          efforts: [],
          capabilities: [],
          error:
            authMode === "subscription"
              ? "Claude Code subscription discovery and Vibestar turns are disabled without Anthropic approval."
              : apiKeyConfigured
                ? null
                : "Configure a Claude Console API key in Settings → Providers.",
        },
      ],
      loading: false,
      error: "",
      refresh: refreshProviders,
    });
  };

  rpc.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "claude.apiKey.set") {
      if (!String(params.apiKey).startsWith("sk-ant-api")) {
        throw new Error("Enter a valid Claude Console API key starting with sk-ant-api.");
      }

      apiKeyConfigured = true;
      setMockProviders();
      return { configured: true };
    }

    if (method === "claude.apiKey.clear") {
      apiKeyConfigured = false;
      setMockProviders();
      return { configured: false };
    }

    if (method === "claude.auth.setMode") {
      authMode = params.mode as "api_key" | "subscription";
      setMockProviders();
      return { mode: authMode };
    }

    if (method === "claude.subscription.logout") {
      loggedIn = false;
      setMockProviders();
      return null;
    }

    return {};
  });

  setMockProviders();
  const { rerender } = render(<ProvidersPage />);

  expect(screen.getByRole("button", { name: "Claude API key" }).getAttribute("aria-pressed")).toBe(
    "true",
  );

  expect(screen.queryByRole("button", { name: "Connect Claude Code" })).toBeNull();

  const input = screen.getByLabelText("Claude API key");
  fireEvent.change(input, { target: { value: "sk-ant-oat01-token" } });
  fireEvent.click(screen.getByRole("button", { name: "Save API key" }));
  await screen.findByRole("alert");
  expect(screen.getByRole("alert").textContent).toContain("sk-ant-api");

  fireEvent.change(input, { target: { value: "sk-ant-api03-test-key" } });
  fireEvent.click(screen.getByRole("button", { name: "Save API key" }));

  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith("claude.apiKey.set", { apiKey: "sk-ant-api03-test-key" }),
  );

  rerender(<ProvidersPage />);
  expect(screen.getByText("Connected")).toBeTruthy();
  expect(screen.getByText("Claude Console API key")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Remove API key" }));
  await waitFor(() => expect(rpc).toHaveBeenCalledWith("claude.apiKey.clear", {}));
  rerender(<ProvidersPage />);
  expect(screen.queryByRole("button", { name: "Remove API key" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Claude Code subscription" }));

  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith("claude.auth.setMode", { mode: "subscription" }),
  );

  rerender(<ProvidersPage />);
  expect(screen.getByText("Subscription gated")).toBeTruthy();
  expect(screen.getByText("Native CLI: Not signed in")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Connect Claude Code" })).toBeTruthy();

  loggedIn = true;
  setMockProviders();
  rerender(<ProvidersPage />);

  expect(
    screen.getByText("Native CLI: Signed in · claude.ai · pro · user@example.com"),
  ).toBeTruthy();

  expect(screen.getByRole("button", { name: "Reconnect" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  await waitFor(() => expect(rpc).toHaveBeenCalledWith("claude.subscription.logout", {}));
});

it("recognizes native Claude CLI sign-in completion in AuthDialog while subscription stays gated", async () => {
  let listener:
    ((event: { event: string; session_id?: string; text?: string }) => void) | undefined;

  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({
      matches: false,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
    })),
  );

  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = () => {};

      disconnect = () => {};
    },
  );

  Object.defineProperty(window, "vibestar", {
    configurable: true,
    value: {
      rpc,
      subscribe: (cb: typeof listener) => {
        listener = cb;
        return Promise.resolve(() => {});
      },
      saveDesktopSettings: saveDesktop,
      desktopSettings: async () => ({
        config: { distro: "", data_home: "", helper_path: "" },
        distros: [],
        native_windows: false,
      }),
    },
  });

  const sessionId = "11111111-1111-4111-8111-111111111111";

  rpc.mockImplementation(async (method: string) => {
    if (method === "auth.connect") {
      return { session_id: sessionId };
    }

    if (method === "providers.detect") {
      return [
        {
          provider: "claude",
          installed: true,
          connected: false,
          version: "2.1.335 (Claude Code)",
          models: [],
          efforts: [],
          capabilities: [],
          claudeAuth: {
            mode: "subscription",
            apiKeyConfigured: false,
            subscription: { loggedIn: true, authMethod: "claude.ai", planTier: "pro" },
          },
          error:
            "Claude Code subscription discovery and Vibestar turns are disabled without Anthropic approval.",
        },
      ];
    }

    return null;
  });

  const done = vi.fn();
  render(<AuthDialog provider="claude" initiallyConnected={false} done={done} />);
  await waitFor(() => expect(rpc).toHaveBeenCalledWith("auth.connect", { provider: "claude" }));

  act(() => {
    listener?.({ event: "auth.closed", session_id: sessionId });
  });

  await screen.findByText("✓ Native CLI login completed. Select Done to continue.");
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  expect(done).toHaveBeenCalledOnce();
});

it("starts fresh provider detection after an in-flight request predating an auth change", async () => {
  const { useProviders: useLiveProviders } = await vi.importActual<
    typeof import("../../apps/desktop/hooks/useWorkspace")
  >("../../apps/desktop/hooks/useWorkspace");

  let completeStale!: (providers: unknown) => void;

  const stale = new Promise((resolve) => {
    completeStale = resolve;
  });

  const fresh = [{ provider: "claude", connected: true }];

  rpc.mockReset();
  rpc.mockReturnValueOnce(stale).mockResolvedValueOnce(fresh);

  const { result } = renderHook(() => useLiveProviders());
  await waitFor(() => expect(rpc).toHaveBeenCalledTimes(1));
  let refreshed!: Promise<void>;

  act(() => {
    refreshed = result.current.refresh(true, true);
  });

  expect(rpc).toHaveBeenCalledTimes(1);

  await act(async () => {
    completeStale([{ provider: "claude", connected: false }]);
    await refreshed;
  });

  expect(rpc.mock.calls.map(([method]) => method)).toEqual([
    "providers.detect",
    "providers.detect",
  ]);

  expect(result.current.providers).toEqual(fresh);
});
