// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import RFB from "@novnc/novnc";
import { ComputerDesktop } from "../../../../apps/desktop/features/computer/ComputerDesktop";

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
  expect(viewer.viewOnly).toBe(true);

  act(() => {
    viewer.dispatchEvent(new CustomEvent("connect"));
  });

  expect(screen.getByRole("button", { name: "Take control" }).getAttribute("aria-pressed")).toBe(
    "false",
  );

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
  expect(screen.getByText("Connecting desktop…")).toBeTruthy();
});

it("releases a pending desktop connection when the viewer closes", async () => {
  let resolveConnect!: (session: { url: string; password: string }) => void;

  const session = new Promise<{ url: string; password: string }>((resolve) => {
    resolveConnect = resolve;
  });

  const rpc = vi.fn<(method: string, scope: unknown) => Promise<unknown>>(async (method) =>
    method === "computer.desktop.connect" ? session : null,
  );

  install(rpc);
  const { unmount } = render(<ComputerDesktop />);

  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith("computer.desktop.connect", expect.anything()),
  );

  const scope = rpc.mock.calls[0]?.[1];
  unmount();
  await waitFor(() => expect(rpc).toHaveBeenCalledWith("computer.desktop.release", scope));

  await act(async () => {
    resolveConnect({ url: "ws://127.0.0.1:4000/token", password: "secret" });
  });

  expect(viewers()).toHaveLength(0);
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

it.each([true, false])("offers keyboard entry and F6 exit (expandable: %s)", async (expandable) => {
  const rpc = vi.fn(async (method: string) =>
    method === "computer.desktop.connect"
      ? { url: "ws://127.0.0.1:4000/token", password: "secret" }
      : null,
  );

  install(rpc);
  render(<ComputerDesktop expandable={expandable} />);
  await waitFor(() => expect(viewers()).toHaveLength(1));
  expect(screen.queryByRole("button", { name: "Take control" })).toBeNull();

  act(() => {
    viewers()[0].dispatchEvent(new CustomEvent("connect"));
  });

  const focus = screen.getByRole("button", { name: "Take control" });
  expect(screen.queryByText("You have control")).toBeNull();
  fireEvent.click(focus);
  expect(viewers()[0].focus).toHaveBeenCalledOnce();
  expect(viewers()[0].viewOnly).toBe(false);
  expect(screen.getByText("You have control")).toBeTruthy();

  fireEvent.keyDown(screen.getByRole("application"), { key: "F6" });
  expect(viewers()[0].blur).toHaveBeenCalledOnce();
  expect(viewers()[0].viewOnly).toBe(true);
  expect(screen.queryByText("You have control")).toBeNull();
  expect(document.activeElement).toBe(focus);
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

it.each([
  ["Linux", false],
  ["Windows", true],
])(
  "explains a stalled noVNC handshake and offers manual retry on %s",
  async (platform, expectWslGuidance) => {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(platform);
    vi.useFakeTimers();

    try {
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

      await act(async () => {});
      expect(viewers()).toHaveLength(1);
      expect(screen.getByText("Connecting desktop…")).toBeTruthy();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(11_999);
      });

      expect(viewers()[0].disconnect).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Reconnect desktop" })).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });

      expect(viewers()[0].disconnect).toHaveBeenCalledOnce();
      const failure = screen.getByRole("alert").textContent;
      expect(failure).toContain("timed out");
      expect(failure?.includes("WSL localhost forwarding")).toBe(expectWslGuidance);

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Reconnect desktop" }));
      });

      await act(async () => {});

      expect(viewers()).toHaveLength(2);
      expect(connects).toBe(2);

      act(() => {
        viewers()[1].dispatchEvent(new CustomEvent("connect"));
      });

      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByRole("button", { name: "Reconnect desktop" })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  },
);

it("reconnects after an unexpected clean stream disconnect", async () => {
  vi.useFakeTimers();

  try {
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

    await act(async () => {});
    expect(viewers()).toHaveLength(1);

    act(() => {
      viewers()[0].dispatchEvent(new CustomEvent("connect"));
    });

    expect(screen.queryByText("Connecting desktop…")).toBeNull();

    act(() => {
      viewers()[0].dispatchEvent(new CustomEvent("disconnect", { detail: { clean: true } }));
    });

    expect(screen.getByRole("alert").textContent).toContain("Reconnecting…");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    await act(async () => {});

    expect(viewers()).toHaveLength(2);
    expect(connects).toBe(2);
    expect(screen.getByText("Connecting desktop…")).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});
