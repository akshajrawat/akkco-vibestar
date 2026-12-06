import { createHash } from "node:crypto";
import { request } from "node:http";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ComputerDocker, type ContainerInspection } from "../../../apps/core/computers/docker";
import { ComputerActionSchema } from "../../../apps/core/computers/contracts";
import { ComputerDesktop } from "../../../apps/core/computers/desktop";
import {
  computerImage,
  desktopImageTag,
  desktopVersion,
  sharedDirectory,
  vncPasswordFile,
} from "../../../apps/core/computers/image";
import { desktopSeccomp } from "../../../apps/core/computers/seccomp";
import { openComputerServices } from "../../../apps/core/computers/services";
import { AdeError } from "../../../apps/core/domain";
import { Engine } from "../../../apps/core/execution/engine";
import { systemTimezone } from "../../../apps/core/runtime/timezone";

let directory: string;
let engine: Engine;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "vibestar-shared-computer-"));
  engine = await Engine.create(join(directory, "data"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  try {
    await engine.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const bind = (host = engine) =>
  host.db.run(
    "INSERT INTO shared_computer(singleton,socket,daemon_id,workspace_root) VALUES(1,?,?,?)",
    "/test.sock",
    "test-daemon",
    host.root,
  );

const daemon = { socket: "/test.sock", daemon_id: "test-daemon" };

it("does not auto-start the browser computer when Stop arrives during boot verification", async () => {
  bind();
  const controller = new AbortController();

  const probe = vi.spyOn(ComputerDocker.prototype, "daemon").mockImplementation(async () => {
    controller.abort(new Error("stopped"));
    throw new Error("Computer was unavailable");
  });

  await expect(
    engine.computers.runBrowser(["open", "", "https://example.org/"], controller.signal),
  ).rejects.toThrow("stopped");

  expect(probe).toHaveBeenCalledOnce();
});

it("starts Chromium for the first browser open after a cold boot but never to close a tab", async () => {
  const target = { ...daemon, id: "desktop", startedAt: "boot", filesIdentity: "files" };

  vi.spyOn(
    engine.computers as unknown as { running: () => Promise<unknown> },
    "running",
  ).mockResolvedValue({ ...target, bootToken: "verified" });

  let browserRunning = false;
  const guest: string[][] = [];

  vi.spyOn(ComputerDocker.prototype, "command").mockImplementation(async (_socket, args) => {
    const command = args.slice(args.indexOf("verified") + 1);
    guest.push(command);
    if (command[0] === "sh") {
      if (command.at(-1)?.includes("pgrep -x chromium")) {
        return browserRunning ? "running" : "absent";
      }

      expect(command.at(-1)).toContain("/usr/local/bin/vibestar-browser");
      expect(command.at(-1)).not.toContain("example.org");
      browserRunning = true;
      return "";
    }

    if (!browserRunning) {
      throw new Error("fetch failed: 127.0.0.1:9222");
    }

    return "page";
  });

  const signal = new AbortController().signal;
  await expect(engine.computers.runBrowser(["close", "tab", ""], signal, true)).resolves.toBe("");
  expect(guest.map(([command]) => command)).toEqual(["sh"]);
  expect(browserRunning).toBe(false);

  await expect(
    engine.computers.runBrowser(["open", "", "https://example.org/"], signal),
  ).resolves.toBe("page");

  // The requested URL reaches Chromium only through the policy-checked browser script.
  expect(guest.slice(1).map(([command]) => command)).toEqual(["sh", "/usr/local/bin/node"]);
  expect(guest.at(-1)).toEqual(expect.arrayContaining(["open", "https://example.org/"]));
});

it("does not reserve an execution client for a tab close and wakes the queue on release", async () => {
  bind();

  const daemon = vi
    .spyOn(ComputerDocker.prototype, "daemon")
    .mockRejectedValue(new Error("Computer is stopped"));

  const wake = vi.spyOn(engine, "startWaiting");
  const signal = new AbortController().signal;

  const closing = engine.computers.runBrowser(["close", "tab", ""], signal);
  expect(engine.computers.busy()).toBe(false);
  await expect(closing).rejects.toThrow("Shared Computer is unavailable");
  expect(engine.computers.busy()).toBe(false);
  expect(daemon).not.toHaveBeenCalled();

  const turn = engine.computers.withTurn(true, signal, async () => "response");
  expect(engine.computers.busy()).toBe(true);
  await expect(turn).rejects.toThrow("Computer is stopped");
  expect(engine.computers.busy()).toBe(false);
  expect(wake).toHaveBeenCalled();
});

it("keeps desktop controls busy until both concurrent Team turns finish", async () => {
  const files = join(engine.root, "shared-computer", "files");
  await mkdir(files, { recursive: true, mode: 0o700 });
  const info = await lstat(files, { bigint: true });

  vi.spyOn(
    engine.computers as unknown as { running: () => Promise<unknown> },
    "running",
  ).mockResolvedValue({
    ...daemon,
    id: "desktop",
    bootToken: "verified",
    filesIdentity: `${info.dev}:${info.ino}`,
  });

  const signal = new AbortController().signal;
  let finishFirst!: () => void;

  const holdFirst = new Promise<void>((resolve) => {
    finishFirst = resolve;
  });

  const first = engine.computers.withTurn(true, signal, () => holdFirst, { concurrent: true });
  void first.catch(() => {});
  try {
    const second = engine.computers.withTurn(true, signal, async (mount) => mount.files, {
      concurrent: true,
    });

    await expect(second).resolves.toBe(files);
    const release = engine.computers.reserve();
    release();
    expect(() => engine.computers.control("restart")).toThrow(/current Shared Computer operation/);
  } finally {
    finishFirst();
    await first;
  }

  expect(engine.computers.busy()).toBe(false);
});

it("refuses a service request when a user takes control during boot verification", async () => {
  const docker = new ComputerDocker(engine.root);
  const execute = vi.spyOn(docker, "run");
  let available = true;

  const services = await openComputerServices(
    engine.root,
    docker,
    { ...daemon, id: "desktop", bootToken: "verified" },
    new AbortController().signal,
    async () => {
      available = false;
      return true;
    },
    () => available,
  );

  try {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const client = request(
        {
          socketPath: services.socket,
          method: "POST",
          path: "/exec",
          headers: { host: "computer" },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      );

      client.once("error", reject);
      client.end("printf fixture");
    });

    expect(status).toBe(503);
    expect(execute).not.toHaveBeenCalled();
  } finally {
    await services.close();
  }
});

it("lets an active desktop command finish and queues later commands until sign-in ends", async () => {
  const { userActions } = engine.viberSessions;
  const docker = new ComputerDocker(engine.root);
  let finishCommand!: () => void;

  const firstCommand = new Promise<void>((resolve) => {
    finishCommand = resolve;
  });

  const result = { code: 0, stdout: "", stderr: "", duration_ms: 0 };

  const execute = vi
    .spyOn(docker, "run")
    .mockResolvedValue(result)
    .mockImplementationOnce(async () => {
      await firstCommand;
      return result;
    });

  const signIn = new AbortController();
  const abortCommand = new AbortController();

  const activate = vi.fn(async (_signal: AbortSignal, assertCurrent?: () => void) => {
    assertCurrent?.();
  });

  const scope = { teamId: "computer-team" };
  const desktopAccess = vi.fn(userActions.withDesktopAccess);

  const services = await openComputerServices(
    engine.root,
    docker,
    { ...daemon, id: "desktop", bootToken: "verified" },
    signIn.signal,
    async () => true,
    undefined,
    desktopAccess,
  );

  const command = (script: string, signal = signIn.signal) =>
    new Promise<number | Error | undefined>((resolve) => {
      const client = request(
        {
          socketPath: services.socket,
          method: "POST",
          path: "/exec",
          headers: { host: "computer" },
          signal,
        },
        (response) => {
          response.resume();
          response.once("end", () => resolve(response.statusCode));
          response.once("error", resolve);
        },
      );

      client.once("error", resolve);
      client.end(script);
    });

  try {
    const first = command("printf first");
    await expect.poll(() => execute.mock.calls.length).toBe(1);

    const authentication = userActions
      .browserAction(scope, {
        takeover: () => ({
          tab: "abcd",
          hostname: "example.org",
          initiatingHostname: "example.org",
          signInOrigin: () => undefined,
          activate,
          resume: () => {},
          close: async () => {},
        }),
      })
      .run({ action: "authenticate" }, signIn.signal);

    const [action] = userActions.listTeam(scope.teamId);
    const activation = userActions.takeControl(scope, action.id);
    void activation.catch(() => {});
    void Promise.resolve(authentication).catch(() => {});

    const queued = command("printf queued");
    const cancelled = command("printf cancelled", abortCommand.signal);
    await expect.poll(() => desktopAccess.mock.calls.length).toBe(3);
    expect(activate).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledOnce();

    abortCommand.abort();
    await expect(cancelled).resolves.toMatchObject({ name: "AbortError" });
    await expect.poll(() => desktopAccess.mock.calls[2][0].aborted).toBe(true);
    finishCommand();
    await expect(first).resolves.toBe(200);
    await activation;
    expect(activate).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledOnce();

    userActions.resolve(scope, action.id, false);
    await expect(authentication).resolves.toMatchObject({ status: "user_resumed" });
    await expect(queued).resolves.toBe(200);

    expect(execute.mock.calls.map(([, args]) => args.at(-1))).toEqual([
      "printf first",
      "printf queued",
    ]);
  } finally {
    finishCommand();
    signIn.abort();
    abortCommand.abort();
    await services.close();
  }
});

it.each([
  ["Ubuntu", "powershell.exe", "Start-Process -FilePath $exe -WorkingDirectory"],
  [undefined, "systemctl", "--no-ask-password --no-block start docker.service"],
])(
  "starts the installed Docker engine when the local socket is offline (%s)",
  async (wsl, program, args) => {
    vi.stubEnv("WSL_DISTRO_NAME", wsl);
    vi.stubEnv("PATH", `${directory}:${process.env.PATH}`);

    await writeFile(join(directory, program), '#!/bin/sh\nprintf "%s" "$*" > docker-started\n', {
      mode: 0o700,
    });

    const probe = vi
      .spyOn(ComputerDocker.prototype, "daemon")
      .mockRejectedValueOnce(new AdeError("docker_offline", "engine is offline"))
      .mockImplementation(async () => {
        const launch = await readFile(join(directory, "docker-started"), "utf8");
        expect(launch).toContain(args);
        expect(launch).not.toMatch(/settings(?:-store)?\.json|openUIOnStartupDisabled/);
        return daemon;
      });

    const starting = vi.fn();

    await expect(
      new ComputerDocker(directory).startDaemon(daemon, new AbortController().signal, starting),
    ).resolves.toEqual(daemon);

    expect(starting.mock.calls).toEqual([
      ["Starting Docker…"],
      [wsl ? "Waiting for Docker in WSL…" : "Waiting for Docker Engine…"],
    ]);

    expect(probe.mock.calls.map(([saved]) => saved)).toEqual([daemon, daemon]);
  },
);

it("checks daemon ownership before any automatic launch", async () => {
  const unavailable = new AdeError(
    "docker_unavailable",
    "Reconnect the Docker engine that owns this computer.",
  );

  vi.spyOn(ComputerDocker.prototype, "daemon").mockRejectedValue(unavailable);

  const starting = vi.fn();

  await expect(
    new ComputerDocker(directory).startDaemon(daemon, new AbortController().signal, starting),
  ).rejects.toBe(unavailable);

  expect(starting).not.toHaveBeenCalled();
});

it("requires an explicit confirmation and rejects caller-supplied profiles, mounts and daemons", () => {
  expect(() => ComputerActionSchema.parse({ action: "reset" })).toThrow();
  expect(() => ComputerActionSchema.parse({ action: "stop" })).toThrow();
  expect(() => ComputerActionSchema.parse({ action: "start", profile_id: "old" })).toThrow();
  expect(() => ComputerActionSchema.parse({ action: "start", socket: "/elsewhere" })).toThrow();

  expect(ComputerActionSchema.parse({ action: "reset", confirmed: true })).toEqual({
    action: "reset",
    confirmed: true,
  });
});

it("adds the shared table when reopening an existing schema-0 data root", async () => {
  engine.db.run("DROP TABLE shared_computer");
  await engine.close();
  engine = await Engine.create(join(directory, "data"));
  expect(engine.db.all("SELECT singleton FROM shared_computer")).toEqual([]);
  expect(engine.db.all("PRAGMA user_version")).toEqual([{ user_version: 0 }]);
});

it("allows automatic startup to replace a running desktop from the previous image", async () => {
  bind();
  vi.spyOn(ComputerDocker.prototype, "daemon").mockResolvedValue(daemon);

  vi.spyOn(ComputerDocker.prototype, "inspect").mockResolvedValue({
    Config: {
      Labels: {
        "dev.vibestar.shared": createHash("sha256").update(engine.root).digest("hex").slice(0, 24),
        "dev.vibestar.desktop": "1",
      },
    },
    State: { Running: true },
  });

  await expect(engine.computers.status()).resolves.toMatchObject({
    status: "stopped",
    has_data: true,
  });
});

it("serializes lifecycle operations per workspace while status stays readable", async () => {
  let proceed!: () => void;

  const wait = new Promise<void>((resolve) => {
    proceed = resolve;
  });

  vi.spyOn(ComputerDocker.prototype, "daemon").mockImplementation(async () => {
    await wait;
    return daemon;
  });

  const other = await Engine.create(join(directory, "other"));
  try {
    const first = engine.computers.control("stop");
    expect(await engine.computers.status()).toMatchObject({ status: "starting" });
    expect(() => engine.computers.control("reset")).toThrow("current Shared Computer operation");
    const second = other.computers.control("stop");
    proceed();
    await expect(first).resolves.toMatchObject({ status: "stopped" });
    await expect(second).resolves.toMatchObject({ status: "stopped" });
  } finally {
    proceed();
    await other.close();
  }
});

it("reports live image build activity without moving backward or marking a failed build ready", async () => {
  vi.spyOn(ComputerDocker.prototype, "daemon").mockResolvedValue(daemon);
  vi.spyOn(ComputerDocker.prototype, "inspect").mockResolvedValue(null);
  const publish = vi.spyOn(engine, "publish");

  vi.spyOn(ComputerDocker.prototype, "command").mockImplementation(
    async (_socket, args, options) => {
      expect(args[0]).toBe("build");

      options?.onLine?.(
        "stderr",
        "#2 [internal] load metadata for docker.io/library/node:22-bookworm",
      );

      options?.onLine?.("stderr", "#5 [2/9] RUN apt-get update && apt-get install -y");
      options?.onLine?.("stderr", "#2 [1/9] FROM docker.io/library/node:22-bookworm");
      options?.onLine?.("stderr", "#5 94.2 Unpacking xfce4 (4.18) ...");
      options?.onLine?.("stderr", "#5 94.9 Unpacking chromium (1.0) ...");

      options?.onLine?.(
        "stderr",
        "#10 [4/9] COPY --chmod=755 <<'EOF_DESKTOP' /usr/local/bin/vibestar-desktop",
      );

      options?.onLine?.("stderr", "#16 exporting to image");

      await expect(engine.computers.status()).resolves.toMatchObject({
        status: "starting",
        setup_step: "image",
        progress: "Saving the desktop image…",
      });

      throw new Error("Image export failed");
    },
  );

  await expect(engine.computers.control("start")).resolves.toMatchObject({
    status: "error",
    error: "Image export failed",
  });

  const changes = publish.mock.calls.flatMap(([event]) =>
    event.event === "computer.changed" ? [event.data] : [],
  );

  expect(changes).toMatchObject([
    { status: "starting", setup_step: "docker" },
    { setup_step: "image", progress: "Checking for a reusable desktop image…" },
    { setup_step: "image", progress: "Building the desktop image for this computer…" },
    { setup_step: "image", progress: "Preparing the base Linux image…" },
    { setup_step: "image", progress: "Downloading XFCE, Chromium, and desktop packages…" },
    { setup_step: "image", progress: "Installing the Linux desktop and its tools…" },
    { setup_step: "image", progress: "Adding desktop startup files…" },
    { setup_step: "image", progress: "Saving the desktop image…" },
    { status: "error", error: "Image export failed" },
  ]);
});

it("keeps incomplete reset retryable and refuses to start with partial cleanup", async () => {
  bind();
  vi.spyOn(ComputerDocker.prototype, "daemon").mockResolvedValue(daemon);

  vi.spyOn(ComputerDocker.prototype, "inspect")
    .mockRejectedValueOnce(new Error("daemon restarting"))
    .mockResolvedValue(null);

  const command = vi.spyOn(ComputerDocker.prototype, "command");

  expect(await engine.computers.control("reset")).toMatchObject({
    status: "error",
    error: "daemon restarting",
  });

  expect(engine.db.all("SELECT reset_pending FROM shared_computer")).toEqual([
    { reset_pending: 1 },
  ]);

  expect(await engine.computers.control("start")).toMatchObject({
    status: "error",
    error: expect.stringContaining("Reset is incomplete"),
  });

  expect(await engine.computers.control("reset")).toMatchObject({
    status: "stopped",
    has_data: false,
  });

  expect(engine.db.all("SELECT reset_pending FROM shared_computer")).toEqual([]);
  expect(command).not.toHaveBeenCalled();
});

it("never resets resources from a copied workspace or unexpectedly changed Docker daemon", async () => {
  bind();

  const lookup = vi
    .spyOn(ComputerDocker.prototype, "daemon")
    .mockRejectedValue(new Error("owning daemon is unavailable"));

  const inspect = vi.spyOn(ComputerDocker.prototype, "inspect");

  expect(await engine.computers.control("reset")).toMatchObject({
    status: "error",
    error: "owning daemon is unavailable",
  });

  expect(lookup).toHaveBeenCalledWith(expect.objectContaining(daemon));
  engine.db.run("UPDATE shared_computer SET workspace_root=?", join(directory, "original"));

  expect(await engine.computers.control("reset")).toMatchObject({
    status: "error",
    error: expect.stringContaining("original Vibestar data root"),
  });

  expect(inspect).not.toHaveBeenCalled();
});

it("retries Reset after container removal and keeps the checkpoint until the volume and network are gone", async () => {
  bind();
  vi.spyOn(ComputerDocker.prototype, "daemon").mockResolvedValue(daemon);

  const labels = {
    "dev.vibestar.shared": createHash("sha256").update(engine.root).digest("hex").slice(0, 24),
  };

  let container = true;
  let volumeFailure = true;

  const inspected = vi
    .spyOn(ComputerDocker.prototype, "inspect")
    .mockImplementation(async (_socket, kind) => {
      if (kind === "container") {
        return container
          ? { Id: "container-id", Config: { Labels: labels }, State: { Running: false } }
          : null;
      }

      return { Labels: labels };
    });

  const command = vi
    .spyOn(ComputerDocker.prototype, "command")
    .mockImplementation(async (_socket, args) => {
      if (args[0] === "container") {
        container = false;
      }

      if (args[0] === "volume" && volumeFailure) {
        throw new Error("volume is busy");
      }

      expect(engine.db.all("SELECT reset_pending FROM shared_computer")).toEqual([
        { reset_pending: 1 },
      ]);

      return "";
    });

  expect(await engine.computers.control("reset")).toMatchObject({
    status: "error",
    error: "volume is busy",
    reset_pending: true,
  });

  expect(await engine.computers.status()).toMatchObject({ status: "error", reset_pending: true });
  expect(container).toBe(false);

  expect(command.mock.calls.map(([, args]) => args.slice(0, 2))).toEqual([
    ["container", "rm"],
    ["volume", "rm"],
  ]);

  volumeFailure = false;
  command.mockClear();

  expect(await engine.computers.control("reset")).toMatchObject({
    status: "stopped",
    has_data: false,
  });

  expect(inspected.mock.calls.filter(([, kind]) => kind === "container")).toHaveLength(2);

  expect(command.mock.calls.map(([, args]) => args.slice(0, 2))).toEqual([
    ["volume", "rm"],
    ["network", "rm"],
  ]);

  expect(engine.db.all("SELECT reset_pending FROM shared_computer")).toEqual([]);
});

it("requires a successful guest write probe for the current boot and shared directory", async () => {
  bind();
  const root = join(engine.root, "shared-computer");
  const source = join(root, "files");
  await mkdir(root, { mode: 0o700 });
  await mkdir(source, { mode: 0o700 });
  const info = await lstat(source, { bigint: true });
  const owner = createHash("sha256").update(engine.root).digest("hex").slice(0, 24);
  const name = `vibestar-shared-${owner}`;

  const container: ContainerInspection = {
    Id: "desktop-id",
    State: { Running: true, StartedAt: "first-boot", Health: { Status: "healthy" } },
    Config: {
      Labels: {
        "dev.vibestar.shared": owner,
        "dev.vibestar.desktop": desktopVersion,
        "dev.vibestar.files": `${info.dev}:${info.ino}`,
        "dev.vibestar.timezone": await systemTimezone(
          Intl.DateTimeFormat().resolvedOptions().timeZone,
        ),
      },
      User: `${process.getuid?.()}:${process.getgid?.()}`,
      Image: desktopImageTag(process.getuid!(), process.getgid!()),
    },
    HostConfig: {
      NetworkMode: `${name}-net`,
      PortBindings: {},
      Privileged: false,
      SecurityOpt: ["no-new-privileges", `seccomp=${desktopSeccomp}`],
      CapDrop: ["ALL"],
      CapAdd: null,
      ReadonlyRootfs: true,
      Mounts: [{ Target: sharedDirectory, BindOptions: { NonRecursive: true } }],
    },
    Mounts: [
      {
        Type: "volume",
        Name: `${name}-home`,
        Source: "/docker/home",
        Destination: "/home/viber",
        RW: true,
      },
      { Type: "bind", Source: source, Destination: sharedDirectory, RW: true },
    ],
  };

  vi.spyOn(ComputerDocker.prototype, "daemon").mockResolvedValue(daemon);

  vi.spyOn(ComputerDocker.prototype, "inspect").mockImplementation(async () =>
    structuredClone(container),
  );

  const probe = vi.spyOn(ComputerDocker.prototype, "command");
  let writable = false;
  let stopDuringCleanup = false;

  const unusedImage = `sha256:${"a".repeat(64)}`;

  probe.mockImplementation(async (_socket, args) => {
    if (args[0] === "image") {
      if (args[1] === "ls") {
        expect(args).toContain("dangling=true");

        expect(args).toContain(
          `label=dev.vibestar.desktop-image=${process.getuid!()}-${process.getgid!()}`,
        );

        return `${unusedImage}\nunrelated:latest`;
      }

      expect(args).toEqual(["image", "rm", unusedImage]);
      if (stopDuringCleanup) {
        container.State.Running = false;
      }

      return "";
    }

    expect(args).toEqual(
      expect.arrayContaining(["exec", "desktop-id", "verify-bind", sharedDirectory]),
    );

    if (!writable) {
      throw new Error("guest cannot write");
    }

    return args.at(-1)!.replace(".vibestar-", "");
  });

  const turn = vi.fn(async () => "response");
  const withTurn = () => engine.computers.withTurn(true, new AbortController().signal, turn);
  expect((await engine.computers.status()).status).not.toBe("ready");
  await expect(withTurn()).rejects.toThrow("unavailable");

  expect(await engine.computers.control("start")).toMatchObject({
    status: "error",
    error: "guest cannot write",
  });

  expect(await engine.computers.status()).toMatchObject({
    status: "error",
    error: "guest cannot write",
  });

  await expect(withTurn()).rejects.toThrow("unavailable");
  expect(turn).not.toHaveBeenCalled();

  writable = true;
  stopDuringCleanup = true;
  expect(await engine.computers.control("start")).toMatchObject({ status: "error" });
  stopDuringCleanup = false;
  container.State.Running = true;
  const availabilityAtWake: boolean[] = [];

  const wake = vi.spyOn(engine, "startWaiting").mockImplementation(() => {
    availabilityAtWake.push(!engine.computers.busy());
  });

  const verifyBind = probe.getMockImplementation()!;

  probe.mockImplementation((socket, args) =>
    args.includes("vibestar-browser") || args.at(-1)?.includes("/usr/local/bin/vibestar-browser")
      ? Promise.resolve("browser opened")
      : verifyBind(socket, args),
  );

  await expect(
    engine.computers.runBrowser(["open", "", "https://example.org/"], new AbortController().signal),
  ).resolves.toBe("browser opened");

  expect(availabilityAtWake).toEqual([false, true]);
  wake.mockRestore();
  expect((await engine.computers.status()).status).toBe("ready");
  await expect(withTurn()).resolves.toBe("response");

  container.State.Health = { Status: "unhealthy" };
  const originalProbe = probe.getMockImplementation()!;

  probe.mockImplementation(async (socket, args) => {
    if (args[0] === "stop") {
      container.State.Running = false;
      return "";
    }

    if (args[0] === "start") {
      container.State = { Running: true, StartedAt: "recovered", Health: { Status: "healthy" } };
      return "";
    }

    return originalProbe(socket, args);
  });

  const previousCalls = probe.mock.calls.length;
  expect((await engine.computers.status()).status).toBe("error");
  expect(await engine.computers.control("start")).toMatchObject({ status: "ready" });

  expect(probe.mock.calls.slice(previousCalls).map(([, [command]]) => command)).toEqual([
    "stop",
    "start",
    "image",
    "image",
    "exec",
  ]);

  await engine.computers.withTurn(false, new AbortController().signal, async ({ socket }) => {
    container.State.StartedAt = "second-boot";

    const status = await new Promise<number | undefined>((resolve, reject) => {
      const client = request(
        { socketPath: socket, method: "POST", path: "/exec", headers: { host: "computer" } },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      );

      client.once("error", reject);
      client.end("printf stale");
    });

    expect(status).toBe(503);
  });

  await expect(withTurn()).rejects.toThrow("unavailable");
  expect((await engine.computers.status()).status).not.toBe("ready");
  expect(await engine.computers.control("start")).toMatchObject({ status: "ready" });

  await rename(source, join(root, "previous-files"));
  await mkdir(source, { mode: 0o700 });
  expect((await engine.computers.status()).status).not.toBe("ready");
  await expect(withTurn()).rejects.toThrow("unavailable");
  expect(turn).toHaveBeenCalledOnce();
});

it("shares one authenticated interactive desktop stream with a running Viber turn", async () => {
  const target = { ...daemon, id: "desktop", startedAt: "boot", bootToken: "verified" };
  const docker = new ComputerDocker(engine.root);

  const command = vi.spyOn(docker, "command").mockImplementation(async (_socket, args) => {
    if (args.includes(vncPasswordFile)) {
      return "A".repeat(20);
    }

    return "";
  });

  const desktop = new ComputerDesktop(docker, async () => target);

  // An admitted Viber turn holds Shared Computer while the person uses the desktop.
  const releaseTurn = engine.computers.reserve();
  const wake = vi.spyOn(engine, "startWaiting");

  try {
    const session = await desktop.connect("first");
    expect(session.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}$/);
    expect(session.password).toBe("A".repeat(20));

    await expect(desktop.connect("first")).resolves.toEqual(session);
    await expect(desktop.connect("second")).rejects.toThrow("Another window");

    await desktop.close("first");

    // Closing the viewer only drops its connection; the turn and the queue are untouched.
    expect(engine.computers.busy()).toBe(true);
    expect(() => engine.computers.reserve()).toThrow("in use by another execution");
    expect(wake).not.toHaveBeenCalled();
    expect(command).toHaveBeenCalledOnce();

    await expect(desktop.connect("second")).resolves.toMatchObject({
      password: "A".repeat(20),
    });
  } finally {
    await desktop.close();
    releaseTurn();
  }

  expect(engine.computers.busy()).toBe(false);
});

it("cancels a desktop connection released before it finishes", async () => {
  const target = { ...daemon, id: "desktop", startedAt: "boot", bootToken: "verified" };
  const docker = new ComputerDocker(engine.root);
  let resolvePassword!: (value: string) => void;
  let markStarted!: () => void;

  const password = new Promise<string>((resolve) => {
    resolvePassword = resolve;
  });

  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });

  vi.spyOn(docker, "command").mockImplementation(async (_socket, args) => {
    if (args.includes(vncPasswordFile)) {
      markStarted();
      return password;
    }

    return "";
  });

  const desktop = new ComputerDesktop(docker, async () => target);

  const connecting = desktop.connect("first");
  const result = expect(connecting).rejects.toThrow("Reconnect");
  try {
    await started;
    await desktop.close("first");
    resolvePassword("A".repeat(20));
    await result;

    await expect(desktop.connect("second")).resolves.toMatchObject({
      password: "A".repeat(20),
    });
  } finally {
    resolvePassword("A".repeat(20));
    await desktop.close();
  }
});

it("leaves the original unclaimed-slot timer active across repeated desktop connect calls", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

  try {
    const target = { ...daemon, id: "desktop", startedAt: "boot", bootToken: "verified" };
    const docker = new ComputerDocker(engine.root);

    const command = vi.spyOn(docker, "command").mockImplementation(async (_socket, args) => {
      if (args.includes(vncPasswordFile)) {
        return "A".repeat(20);
      }

      return "";
    });

    const desktop = new ComputerDesktop(docker, async () => target);

    const first = await desktop.connect("first");
    await vi.advanceTimersByTimeAsync(15_000);

    await expect(desktop.connect("first")).resolves.toEqual(first);
    await expect(desktop.connect("second")).rejects.toThrow("Another window");

    await vi.advanceTimersByTimeAsync(4_999);
    await expect(desktop.connect("second")).rejects.toThrow("Another window");

    await vi.advanceTimersByTimeAsync(1);

    const second = await desktop.connect("second");
    expect(second.url).not.toBe(first.url);
    expect(command).toHaveBeenCalledTimes(2);

    await desktop.close();
  } finally {
    vi.useRealTimers();
  }
});

it("cancels a pending desktop acquisition on global close and controller close during revalidation", async () => {
  const target = { ...daemon, id: "desktop", startedAt: "boot", bootToken: "verified" };
  const docker = new ComputerDocker(engine.root);

  vi.spyOn(docker, "command").mockImplementation(async (_socket, args) => {
    if (args.includes(vncPasswordFile)) {
      return "A".repeat(20);
    }

    return "";
  });

  let resolveRunning!: (value: typeof target) => void;
  let running = () => Promise.resolve(target);
  const desktop = new ComputerDesktop(docker, () => running());

  // Global close cancels a pending initial acquisition.
  running = () =>
    new Promise((resolve) => {
      resolveRunning = resolve;
    });

  const initial = desktop.connect("first");
  await desktop.close();
  resolveRunning(target);
  await expect(initial).rejects.toThrow("Reconnect");

  // Controller close cancels a pending acquisition while revalidating its existing session.
  running = () => Promise.resolve(target);
  await expect(desktop.connect("first")).resolves.toMatchObject({ password: "A".repeat(20) });

  running = () =>
    new Promise((resolve) => {
      resolveRunning = resolve;
    });

  const revalidating = desktop.connect("first");
  await desktop.close("first");
  resolveRunning(target);
  await expect(revalidating).rejects.toThrow("Reconnect");

  // Global close also cancels a pending revalidation and frees the slot.
  running = () => Promise.resolve(target);
  await expect(desktop.connect("first")).resolves.toMatchObject({ password: "A".repeat(20) });

  running = () =>
    new Promise((resolve) => {
      resolveRunning = resolve;
    });

  const globalRevalidating = desktop.connect("first");
  await desktop.close();
  resolveRunning(target);
  await expect(globalRevalidating).rejects.toThrow("Reconnect");

  running = () => Promise.resolve(target);
  await expect(desktop.connect("second")).resolves.toMatchObject({ password: "A".repeat(20) });

  await desktop.close();
});

it("ships an XFCE desktop with authenticated VNC streaming on demand", () => {
  const image = computerImage(1000, 1000);
  expect(image).toContain("xfce4-session");
  expect(image).toContain("xfce4-terminal");
  expect(image).toContain("x11vnc");
  expect(image).toContain("websockify");
  expect(image).toContain("x11vnc -storepasswd");
  expect(image).toContain("-xkb -skip_lockkeys");
  expect(image).toContain("chromium --disable-dev-shm-usage");
  expect(image).toContain("--remote-debugging-address=127.0.0.1");
  expect(image).not.toContain("--no-sandbox");
  expect(image).not.toContain("openbox");
  expect(image).not.toContain("exec xterm");
  expect(image).not.toContain("vibestar-browser --foreground &");
});
