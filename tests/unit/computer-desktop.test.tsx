// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import RFB from "@novnc/novnc";
import { ComputerDesktop } from "../../apps/desktop/features/computer/ComputerDesktop";

vi.mock("@novnc/novnc", () => {
  class Viewer extends EventTarget {
    static instances: Viewer[] = [];

    viewOnly = false;

    focusOnClick = false;

    clipViewport = false;

    scaleViewport = false;

    resizeSession = false;

    background = "";

    disconnect = vi.fn(() => {
      this.dispatchEvent(new CustomEvent("disconnect", { detail: { clean: true } }));
    });

    sendCredentials = vi.fn();

    clipboardPasteFrom = vi.fn();

    focus = vi.fn();

    blur = vi.fn();

    constructor(
      readonly target: HTMLElement,
      readonly url: string,
      readonly options: unknown,
    ) {
      super();
      Viewer.instances.push(this);
    }
  }

  return { default: Viewer };
});

type Viewer = InstanceType<typeof RFB> & {
  viewOnly: boolean;
  url: string;
  options: unknown;
};

const viewers = () => (RFB as unknown as { instances: Viewer[] }).instances;

const install = (rpc: ReturnType<typeof vi.fn>) => {
  Object.defineProperty(window, "vibestar", { configurable: true, value: { rpc } });
};

beforeEach(() => {
  viewers().length = 0;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("streams the desktop, toggles human takeover, and releases the controller", async () => {
  const rpc = vi.fn(async (method: string) => {
    if (method === "computer.desktop.connect") {
      return { url: "ws://127.0.0.1:4000/token", password: "secret" };
    }

    return null;
  });

  install(rpc);
  const { unmount } = render(<ComputerDesktop />);

  await waitFor(() => expect(viewers()).toHaveLength(1));

  expect(rpc).toHaveBeenCalledWith("computer.desktop.connect", {
    controller_id: expect.any(String),
  });

  const viewer = viewers()[0];
  expect(viewer.url).toBe("ws://127.0.0.1:4000/token");
  expect(viewer.options).toMatchObject({ credentials: { password: "secret" }, shared: true });
  expect(viewer.viewOnly).toBe(true);

  act(() => {
    viewer.dispatchEvent(new CustomEvent("connect"));
    viewer.dispatchEvent(new CustomEvent("clipboard", { detail: { text: "from computer" } }));
  });

  fireEvent.click(screen.getByRole("button", { name: "Take control" }));

  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith("computer.desktop.takeover", {
      controller_id: expect.any(String),
      active: true,
    }),
  );

  expect(viewer.viewOnly).toBe(false);
  expect(screen.getByRole("button", { name: "Release control" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Desktop clipboard" }));

  expect((screen.getByLabelText("Shared Computer clipboard") as HTMLTextAreaElement).value).toBe(
    "from computer",
  );

  fireEvent.click(screen.getByRole("button", { name: "Release control" }));

  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith("computer.desktop.takeover", {
      controller_id: expect.any(String),
      active: false,
    }),
  );

  expect(viewer.viewOnly).toBe(true);

  unmount();
  expect(viewer.disconnect).toHaveBeenCalled();

  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith("computer.desktop.release", {
      controller_id: expect.any(String),
    }),
  );
});

it("reconnects after an unexpected stream disconnect", async () => {
  let connects = 0;

  const rpc = vi.fn(async (method: string) => {
    if (method === "computer.desktop.connect") {
      connects++;
      return { url: `ws://127.0.0.1:400${connects}/token`, password: "secret" };
    }

    return null;
  });

  install(rpc);
  render(<ComputerDesktop />);
  await waitFor(() => expect(viewers()).toHaveLength(1));

  act(() => {
    viewers()[0].dispatchEvent(new CustomEvent("disconnect", { detail: { clean: false } }));
  });

  await waitFor(() => expect(viewers()).toHaveLength(2), { timeout: 2000 });
  expect(connects).toBe(2);
  expect(screen.getByRole("status").textContent).toContain("Connecting desktop…");
});

it("keeps takeover state when the stream drops while the request is pending", async () => {
  let resolveTakeover!: (value: null) => void;

  const rpc = vi.fn((method: string) => {
    if (method === "computer.desktop.connect") {
      return Promise.resolve({ url: "ws://127.0.0.1:4000/token", password: "secret" });
    }

    if (method === "computer.desktop.takeover") {
      return new Promise<null>((resolve) => {
        resolveTakeover = resolve;
      });
    }

    return Promise.resolve(null);
  });

  install(rpc);
  render(<ComputerDesktop />);
  await waitFor(() => expect(viewers()).toHaveLength(1));

  act(() => {
    viewers()[0].dispatchEvent(new CustomEvent("connect"));
  });

  fireEvent.click(screen.getByRole("button", { name: "Take control" }));

  act(() => {
    viewers()[0].dispatchEvent(new CustomEvent("disconnect", { detail: { clean: false } }));
  });

  await act(async () => resolveTakeover(null));
  expect(screen.queryByText(/Cannot set properties/)).toBeNull();

  await waitFor(() => expect(viewers()).toHaveLength(2), { timeout: 2000 });

  act(() => {
    viewers()[1].dispatchEvent(new CustomEvent("connect"));
  });

  expect(viewers()[1].viewOnly).toBe(false);
  expect(screen.getByRole("button", { name: "Release control" })).toBeTruthy();
});

it("stops reconnecting when the desktop rejects authentication", async () => {
  const rpc = vi.fn(async (method: string) =>
    method === "computer.desktop.connect"
      ? { url: "ws://127.0.0.1:4000/token", password: "secret" }
      : null,
  );

  install(rpc);
  render(<ComputerDesktop />);
  await waitFor(() => expect(viewers()).toHaveLength(1));

  act(() => {
    viewers()[0].dispatchEvent(new CustomEvent("securityfailure"));
    viewers()[0].dispatchEvent(new CustomEvent("disconnect", { detail: { clean: false } }));
  });

  await new Promise((resolve) => setTimeout(resolve, 700));

  expect(rpc.mock.calls.filter(([method]) => method === "computer.desktop.connect")).toHaveLength(
    1,
  );

  expect(screen.getByRole("alert").textContent).toContain("rejected the connection");
});

it("releases control and returns focus on F6", async () => {
  const rpc = vi.fn(async (method: string) =>
    method === "computer.desktop.connect"
      ? { url: "ws://127.0.0.1:4000/token", password: "secret" }
      : null,
  );

  install(rpc);
  render(<ComputerDesktop />);
  await waitFor(() => expect(viewers()).toHaveLength(1));

  act(() => {
    viewers()[0].dispatchEvent(new CustomEvent("connect"));
  });

  fireEvent.click(screen.getByRole("button", { name: "Take control" }));

  await waitFor(() => expect(screen.getByRole("button", { name: "Release control" })).toBeTruthy());

  fireEvent.keyDown(screen.getByRole("application"), { key: "F6" });

  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith("computer.desktop.takeover", {
      controller_id: expect.any(String),
      active: false,
    }),
  );

  expect(viewers()[0].viewOnly).toBe(true);
  expect(screen.getByRole("button", { name: "Take control" })).toBeTruthy();
});

it("shows the connection error and reconnects on demand", async () => {
  let connects = 0;

  const rpc = vi.fn(async (method: string) => {
    if (method === "computer.desktop.connect" && ++connects === 1) {
      throw new Error("Shared Computer is unavailable.");
    }

    if (method === "computer.desktop.connect") {
      return { url: "ws://127.0.0.1:4000/token", password: "secret" };
    }

    return null;
  });

  install(rpc);
  render(<ComputerDesktop />);

  expect((await screen.findByRole("alert")).textContent).toContain(
    "Shared Computer is unavailable.",
  );

  fireEvent.click(screen.getByRole("button", { name: "Reconnect desktop" }));
  await waitFor(() => expect(viewers()).toHaveLength(1));
});
