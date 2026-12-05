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

it("streams an interactive desktop and releases only its connection on close", async () => {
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
  expect(viewer.viewOnly).toBe(false);

  act(() => {
    viewer.dispatchEvent(new CustomEvent("connect"));
  });

  expect(screen.queryByRole("button", { name: /take control|release control/i })).toBeNull();
  expect(screen.queryByText(/viewing only/i)).toBeNull();
  expect(screen.queryByRole("button", { name: "Desktop clipboard" })).toBeNull();
  expect(screen.queryByText(/Press F6/)).toBeNull();

  unmount();
  expect(viewer.disconnect).toHaveBeenCalled();

  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith("computer.desktop.release", {
      controller_id: expect.any(String),
    }),
  );

  expect(rpc.mock.calls.map(([method]) => method)).toEqual([
    "computer.desktop.connect",
    "computer.desktop.release",
  ]);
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

it("returns keyboard focus to Vibestar on F6", async () => {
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

  fireEvent.keyDown(screen.getByRole("application"), { key: "F6" });

  expect(viewers()[0].blur).toHaveBeenCalled();
  expect(viewers()[0].viewOnly).toBe(false);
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
