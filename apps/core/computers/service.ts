import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { AdeError, type WorkspaceAssignment } from "../domain";
import type { Engine } from "../execution/engine";
import { redact } from "../execution/runtime/process";
import { ComputerDocker, type ContainerInspection, type Daemon } from "./docker";
import {
  computerImage,
  desktopBootGraceSeconds,
  desktopImageLabel,
  desktopImageTag,
  desktopVersion,
  sharedDirectory,
  vncPort,
  websockifyPort,
} from "./image";
import { ComputerDesktop } from "./desktop";
import { desktopSeccomp } from "./seccomp";
import { guestExec, openComputerServices, verifiedBootFile, type DesktopAccess } from "./services";
import type { ComputerSetupStep, ComputerStatus } from "./contracts";
import { browserScript } from "../tools/computer/browser";
import { inside } from "../workspace/paths";
import { systemTimezone } from "../runtime/timezone";

type Binding = Daemon & { reset_pending: number; workspace_root: string };

type Action = "start" | "stop" | "restart" | "reset";

const imageBuildUpdates = [
  {
    line: /^(?:#\d+ \[.*\] (?:load metadata for |FROM )|Step \d+\/\d+ : FROM )/,
    message: "Preparing the base Linux image…",
  },
  {
    line: /^(?:#\d+ \[.*\]|Step \d+\/\d+ :) RUN apt-get update/,
    message: "Downloading XFCE, Chromium, and desktop packages…",
  },
  {
    line: /^(?:#\d+ \d+(?:\.\d+)? )?(?:Unpacking |Setting up )/,
    message: "Installing the Linux desktop and its tools…",
  },
  {
    line: /^(?:#\d+ \[.*\]|Step \d+\/\d+ :) COPY /,
    message: "Adding desktop startup files…",
  },
  {
    line: /^#\d+ exporting (?:to image|layers)/,
    message: "Saving the desktop image…",
  },
];

const browserIsAbsent =
  "if pgrep -x chromium >/dev/null; then printf running; else case $? in 1) printf absent ;; *) exit 1 ;; esac; fi";

const startBrowser =
  "flock --close /tmp/vibestar-browser-launch.lock sh -c 'curl -fsS --max-time 1 http://127.0.0.1:9222/json/version >/dev/null 2>&1 || exec /usr/local/bin/vibestar-browser'";

type Running = {
  socket: string;
  id: string;
  startedAt: string;
  filesIdentity: string;
  bootToken: string;
};

export class Computers {
  private readonly docker: ComputerDocker;

  private readonly owner: string;

  private readonly name: string;

  private readonly home: string;

  private readonly network: string;

  private readonly filesRoot: string;

  private readonly image = desktopImageTag(process.getuid!(), process.getgid!());

  readonly desktop: ComputerDesktop;

  private readonly shutdown = new AbortController();

  private operation?: Promise<ComputerStatus>;

  private clients = 0;

  private teamClients = 0;

  private reservations = 0;

  private readonly turns = new Set<Promise<unknown>>();

  private revision = 0;

  private startError?: string;

  private verified?: { id: string; startedAt: string; identity: string; bootToken: string };

  private starting: ComputerStatus = {
    status: "starting",
    error: null,
    docker: null,
    has_data: false,
  };

  constructor(
    private readonly engine: Pick<
      Engine,
      "root" | "db" | "git" | "publish" | "assertAvailable" | "trackActivity" | "startWaiting"
    >,
  ) {
    this.docker = new ComputerDocker(engine.root);
    this.owner = createHash("sha256").update(engine.root).digest("hex").slice(0, 24);
    this.name = `vibestar-shared-${this.owner}`;
    this.home = `${this.name}-home`;
    this.network = `${this.name}-net`;
    this.filesRoot = join(engine.root, "shared-computer", "files");

    this.desktop = new ComputerDesktop(this.docker, this.running);
  }

  private binding = () =>
    this.engine.db.all<Binding>(
      "SELECT socket,daemon_id,workspace_root,reset_pending FROM shared_computer WHERE singleton=1",
    )[0];

  private daemon = (saved?: Binding, start = false) => {
    if (saved && saved.workspace_root !== this.engine.root) {
      throw new AdeError(
        "ownership",
        "Open the original Vibestar data root to manage this Shared Computer.",
      );
    }

    return start
      ? this.docker.startDaemon(saved, this.shutdown.signal, this.reportStartup)
      : this.docker.daemon(saved);
  };

  private owned = (labels?: Record<string, string>) =>
    labels?.["dev.vibestar.shared"] === this.owner;

  private label = () => `dev.vibestar.shared=${this.owner}`;

  private inspect = async (socket: string) => {
    const container = await this.docker.inspect<ContainerInspection>(
      socket,
      "container",
      this.name,
    );

    if (container && !this.owned(container.Config.Labels)) {
      throw new AdeError("ownership", "The Docker container name is already in use.");
    }

    return container;
  };

  private resource = async (socket: string, kind: "volume" | "network", name: string) => {
    const result = await this.docker.inspect<{ Labels: Record<string, string> }>(
      socket,
      kind,
      name,
    );

    if (result && !this.owned(result.Labels)) {
      throw new AdeError("ownership", `The Docker ${kind} name is already in use.`);
    }

    return result;
  };

  private checkedFiles = async (create = false) => {
    for (const path of [join(this.engine.root, "shared-computer"), this.filesRoot]) {
      if (create) {
        await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") {
            throw error;
          }
        });
      }

      const entry = await lstat(path);
      if (
        !entry.isDirectory() ||
        entry.uid !== process.getuid?.() ||
        entry.mode & 0o077 ||
        (await realpath(path)) !== path ||
        path.includes(",")
      ) {
        throw new AdeError(
          "isolation",
          "Shared Computer files need a private physical directory in the Vibestar data root.",
        );
      }
    }

    return this.filesRoot;
  };

  private filesIdentity = async () => {
    const entry = await lstat(await this.checkedFiles(), { bigint: true });
    return `${entry.dev}:${entry.ino}`;
  };

  private matches = (container: ContainerInspection, identity: string) => {
    const mounts = container.Mounts;

    const guestPath = (source: string) =>
      source === this.filesRoot ||
      (Boolean(process.env.WSL_DISTRO_NAME) &&
        container.Config.Labels["desktop.docker.io/wsl-distro"] === process.env.WSL_DISTRO_NAME &&
        source.startsWith(
          `/run/desktop/mnt/host/wsl/docker-desktop-bind-mounts/${process.env.WSL_DISTRO_NAME}/`,
        ) &&
        /^[a-f0-9]{64}$/.test(source.split("/").at(-1) || ""));

    return (
      container.Config.Labels["dev.vibestar.desktop"] === desktopVersion &&
      container.Config.Image === this.image &&
      container.Config.User === `${process.getuid?.()}:${process.getgid?.()}` &&
      container.Config.Labels["dev.vibestar.files"] === identity &&
      container.HostConfig.NetworkMode === this.network &&
      !container.HostConfig.Privileged &&
      container.HostConfig.CapDrop?.includes("ALL") &&
      !container.HostConfig.CapAdd?.length &&
      container.HostConfig.SecurityOpt?.length === 2 &&
      container.HostConfig.SecurityOpt.includes("no-new-privileges") &&
      container.HostConfig.SecurityOpt.includes(`seccomp=${desktopSeccomp}`) &&
      container.HostConfig.ReadonlyRootfs &&
      !Object.keys(container.HostConfig.PortBindings ?? {}).length &&
      container.HostConfig.Mounts?.some(
        (mount) => mount.Target === sharedDirectory && mount.BindOptions?.NonRecursive,
      ) &&
      mounts.length === 2 &&
      mounts.some(
        (m) =>
          m.Type === "volume" && m.Name === this.home && m.Destination === "/home/viber" && m.RW,
      ) &&
      mounts.some(
        (m) =>
          m.Type === "bind" && guestPath(m.Source) && m.Destination === sharedDirectory && m.RW,
      )
    );
  };

  private isReady = async (container: ContainerInspection | null, revision: number) => {
    const verified = this.verified;

    const identity = container?.State.Running
      ? await this.filesIdentity().catch(() => undefined)
      : undefined;

    const valid =
      identity !== undefined &&
      container?.State.Health?.Status === "healthy" &&
      this.matches(container, identity) &&
      verified?.id === container.Id &&
      verified.startedAt === container.State.StartedAt &&
      verified.identity === identity;

    if (!valid && revision === this.revision && this.verified === verified) {
      this.verified = undefined;
    }

    return valid ? identity : undefined;
  };

  private publish = (status: ComputerStatus) => {
    this.engine.publish({ event: "computer.changed", data: status });
    return status;
  };

  private reportStartup = (
    progress: string,
    step: ComputerSetupStep | undefined = this.starting.setup_step,
  ) => {
    this.starting = this.publish({ ...this.starting, progress, setup_step: step });
  };

  status = async (): Promise<ComputerStatus> => {
    if (this.operation) {
      return this.starting;
    }

    const revision = this.revision;
    const saved = this.binding();

    const result: ComputerStatus = {
      status: "stopped",
      error: null,
      docker: null,
      has_data: Boolean(saved),
    };

    if (saved?.reset_pending) {
      result.reset_pending = true;
    }

    try {
      if (saved?.reset_pending) {
        throw new AdeError(
          "reset_pending",
          "Reset is incomplete. Confirm Reset again to finish cleanup.",
        );
      }

      const { socket } = await this.daemon(saved);
      result.docker = { ready: true, detail: "Linux Docker engine connected" };
      if (this.startError) {
        throw new AdeError("desktop_unavailable", this.startError);
      }

      if (saved) {
        const current = await this.inspect(socket);
        // Startup upgrades older images and revalidates a desktop after the helper restarts.
        if (
          current?.State.Running &&
          current.Config.Labels["dev.vibestar.desktop"] === desktopVersion
        ) {
          const wasVerified = Boolean(this.verified);
          if (await this.isReady(current, revision)) {
            result.status = "ready";
          } else if (wasVerified || current.State.Health?.Status !== "healthy") {
            throw new AdeError(
              "desktop_unavailable",
              "The desktop is unavailable. Restart Shared Computer.",
            );
          }
        } else {
          await this.isReady(null, revision);
        }
      }
    } catch (error) {
      const detail = redact(error instanceof Error ? error.message : String(error));
      if (revision === this.revision) {
        this.verified = undefined;
      }

      result.status = "error";
      result.error = detail;
      result.docker ??= { ready: false, detail };
    }

    return revision === this.revision ? result : this.status();
  };

  exclusiveBusy = () => Boolean(this.operation) || this.clients > 0 || this.reservations > 0;

  busy = () => this.exclusiveBusy() || this.teamClients > 0;

  /** Whether a verified desktop is running for turns to share. */
  available = () => Boolean(this.verified) && !this.operation;

  reserve = () => {
    this.engine.assertAvailable();
    if (this.exclusiveBusy()) {
      throw new AdeError("busy", "Shared Computer is in use by another execution.");
    }

    this.reservations++;
    let released = false;
    return () => {
      if (released) {
        return;
      }

      released = true;
      this.reservations--;
      this.engine.startWaiting();
    };
  };

  private imageBuild?: Promise<void>;

  private ensureImage = (socket: string, progress?: (message: string) => void) => {
    this.imageBuild ??= this.prepareImage(socket, progress).finally(() => {
      this.imageBuild = undefined;
    });

    return this.imageBuild;
  };

  private prepareImage = async (socket: string, progress?: (message: string) => void) => {
    const image = await this.docker.inspect<{
      Config: { Labels: Record<string, string> | null };
    }>(socket, "image", this.image);

    if (image?.Config.Labels?.["dev.vibestar.desktop"] !== desktopVersion) {
      progress?.("Building the desktop image for this computer…");
      let lastUpdate = -1;

      await this.docker.command(socket, ["build", "--tag", this.image, "-"], {
        input: computerImage(process.getuid!(), process.getgid!()),
        signal: this.shutdown.signal,
        timeoutMs: 900000,
        onLine: (_stream, line) => {
          // BuildKit can report steps out of order. Only publish forward changes.
          const update = imageBuildUpdates.findIndex((entry) => entry.line.test(line));
          if (update > lastUpdate) {
            lastUpdate = update;
            progress?.(imageBuildUpdates[update].message);
          }
        },
      });
    }
  };

  runWorkspace = async (task: WorkspaceAssignment, script: string, signal: AbortSignal) => {
    const cwd = await this.engine.git.assertOwnedTask(task);
    if (
      task.placement !== "docker" ||
      /[,\n\r]/.test(cwd) ||
      !["worktrees", "workspaces"].some((directory) =>
        inside(join(this.engine.root, directory), cwd),
      )
    ) {
      throw new AdeError("isolation", "The Docker command requires a managed task workspace.");
    }

    await this.engine.git.assertWritableWorkspaceEntries(task);
    const { socket } = await this.daemon(this.binding());
    await this.ensureImage(socket);
    signal.throwIfAborted();

    const name = `vibestar-task-${randomUUID()}`;
    const label = "dev.vibestar.workspace-run";
    const profile = await mkdtemp(join(tmpdir(), "vibestar-dev-seccomp-"));
    try {
      const seccomp = join(profile, "profile.json");
      await writeFile(seccomp, desktopSeccomp, { mode: 0o600 });
      const image = await this.docker.inspect<{ Id: string }>(socket, "image", this.image);
      if (!image?.Id || !/^sha256:[a-f0-9]{64}$/.test(image.Id)) {
        throw new AdeError("docker", "Docker could not resolve the development image.");
      }

      return await this.docker.run(
        socket,
        [
          "run",
          "--rm",
          "--interactive",
          "--pull=never",
          "--name",
          name,
          "--label",
          `${label}=${name}`,
          "--user",
          `${process.getuid!()}:${process.getgid!()}`,
          "--cap-drop",
          "ALL",
          "--security-opt",
          "no-new-privileges",
          "--security-opt",
          `seccomp=${seccomp}`,
          "--read-only",
          "--pids-limit",
          "256",
          "--init",
          "--tmpfs",
          "/tmp:rw,nosuid,nodev,size=512m",
          "--env",
          "HOME=/tmp",
          "--env",
          "GIT_TERMINAL_PROMPT=0",
          "--mount",
          `type=bind,source=${cwd},target=/workspace,bind-recursive=disabled`,
          "--workdir",
          "/workspace",
          "--entrypoint",
          "/bin/bash",
          image.Id,
          "--noprofile",
          "--norc",
          "-s",
        ],
        { signal, input: script, timeoutMs: 125_000 },
      );
    } finally {
      try {
        const remaining = await this.docker.inspect<ContainerInspection>(socket, "container", name);
        if (remaining?.Config.Labels[label] === name) {
          await this.docker.command(socket, ["container", "rm", "--force", remaining.Id]);
        }
      } finally {
        await rm(profile, { recursive: true, force: true });
      }
    }
  };

  private ensure = async (socket: string) => {
    this.reportStartup("Checking for a reusable desktop image…", "image");
    const source = await this.checkedFiles(true);
    const identity = await this.filesIdentity();
    const timezone = await systemTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone);
    const signal = this.shutdown.signal;
    const options = { signal };
    let container = await this.inspect(socket);

    const needsReplacement =
      !container ||
      !this.matches(container, identity) ||
      container.Config.Labels["dev.vibestar.timezone"] !== timezone;

    const legacy = Boolean(container && container.Config.Image !== this.image);

    if (needsReplacement) {
      await this.ensureImage(socket, this.reportStartup);
    }

    this.reportStartup("Starting the Shared Computer desktop…", "desktop");
    if (needsReplacement) {
      if (container) {
        await this.stop(socket, container);
        await this.docker.command(socket, ["container", "rm", container.Id], options);
      }

      if (!(await this.resource(socket, "volume", this.home))) {
        await this.docker.command(
          socket,
          ["volume", "create", "--label", this.label(), this.home],
          options,
        );
      }

      if (!(await this.resource(socket, "network", this.network))) {
        await this.docker.command(
          socket,
          [
            "network",
            "create",
            "--label",
            this.label(),
            "--driver",
            "bridge",
            "--opt",
            "com.docker.network.bridge.enable_icc=false",
            this.network,
          ],
          options,
        );
      }

      const profileDir = await mkdtemp(join(tmpdir(), "vibestar-seccomp-"));
      const profilePath = join(profileDir, "profile.json");
      try {
        await writeFile(profilePath, desktopSeccomp, { mode: 0o600 });

        await this.docker.command(
          socket,
          [
            "create",
            "--name",
            this.name,
            "--label",
            this.label(),
            "--label",
            `dev.vibestar.desktop=${desktopVersion}`,
            "--label",
            `dev.vibestar.files=${identity}`,
            "--label",
            `dev.vibestar.timezone=${timezone}`,
            "--env",
            `TZ=${timezone}`,
            "--network",
            this.network,
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            "--security-opt",
            `seccomp=${profilePath}`,
            "--read-only",
            "--tmpfs",
            "/tmp:rw,nosuid,nodev,size=512m",
            "--shm-size",
            "256m",
            "--mount",
            `type=volume,source=${this.home},target=/home/viber`,
            "--mount",
            `type=bind,source=${source},target=${sharedDirectory},bind-recursive=disabled`,
            "--health-cmd",
            `test -f /tmp/vibestar-desktop-ready && test -s /home/viber/.vnc/password && xdpyinfo >/dev/null && pgrep -x xfwm4 >/dev/null && pgrep -x xfdesktop >/dev/null && pgrep -x x11vnc >/dev/null && pgrep -f '[w]ebsockify' >/dev/null && bash -c 'exec 3<>/dev/tcp/127.0.0.1/${vncPort} && exec 4<>/dev/tcp/127.0.0.1/${websockifyPort}'`,
            "--health-start-period",
            `${desktopBootGraceSeconds}s`,
            "--health-interval",
            "1s",
            "--health-timeout",
            "2s",
            "--health-retries",
            "10",
            this.image,
          ],
          options,
        );
      } finally {
        await rm(profileDir, { recursive: true, force: true });
      }

      container = await this.inspect(socket);
    }

    if (!container || !this.matches(container, identity)) {
      throw new AdeError(
        "isolation",
        "Docker did not attach the expected Shared Computer storage.",
      );
    }

    const unhealthy = container.State.Running && container.State.Health?.Status === "unhealthy";
    if (unhealthy) {
      await this.stop(socket, container);
    }

    if (!container.State.Running || unhealthy) {
      await this.docker
        .command(socket, ["start", container.Id], options)
        .catch((error: unknown) => {
          throw new AdeError(
            "desktop_unavailable",
            `Docker could not start Shared Computer. Check that this Linux or WSL engine permits unprivileged user namespaces. ${error instanceof Error ? error.message : String(error)}`,
          );
        });
    }

    await this.removeUnusedImages(socket, legacy);
    signal.throwIfAborted();

    this.reportStartup("Checking the desktop connection and shared files…", "verify");
    const desktopDeadline = performance.now() + (desktopBootGraceSeconds + 10) * 1000;
    while (performance.now() < desktopDeadline) {
      const current = await this.inspect(socket);
      const state = current?.State;
      if (current?.Id !== container.Id || !state?.Running || state.Health?.Status === "unhealthy") {
        break;
      }

      if (state.Health?.Status === "healthy") {
        // Docker Desktop rewrites Linux bind sources. Confirm the guest sees this particular directory.
        const nonce = randomUUID();
        const probe = `.vibestar-${nonce}`;
        await writeFile(join(source, probe), nonce, { flag: "wx", mode: 0o600 });
        let observed: string;
        try {
          observed = await this.docker.command(
            socket,
            [
              "exec",
              container.Id,
              "sh",
              "-c",
              'set -eC; cat "$1/$3"; : > "$1/$3.write"; rm "$1/$3.write"; printf "%s\\n" "${3#.vibestar-}" > "$2.$3"; mv -fT -- "$2.$3" "$2"',
              "verify-bind",
              sharedDirectory,
              verifiedBootFile,
              probe,
            ],
            options,
          );
        } finally {
          await rm(join(source, probe), { force: true });
        }

        const currentIdentity = await this.filesIdentity();
        const after = await this.inspect(socket);
        if (
          observed !== nonce ||
          currentIdentity !== identity ||
          after?.Id !== container.Id ||
          !after.State.Running ||
          after.State.StartedAt !== state.StartedAt ||
          after.State.Health?.Status !== "healthy" ||
          !this.matches(after, identity)
        ) {
          throw new AdeError("isolation", "Docker could not access the managed workspace files.");
        }

        signal.throwIfAborted();

        this.verified = {
          id: container.Id,
          startedAt: state.StartedAt,
          identity,
          bootToken: nonce,
        };

        return;
      }

      await delay(500, undefined, { signal });
    }

    throw new AdeError(
      "desktop_unavailable",
      "The Linux desktop could not start. Retry Shared Computer from the sidebar.",
    );
  };

  private removeUnusedImages = async (socket: string, migrateLegacy: boolean) => {
    const ids = `${process.getuid!()}-${process.getgid!()}`;
    const legacy = new RegExp(`^desktop-[0-9]+-${ids}$`);
    const options = { signal: this.shutdown.signal };

    const results = await Promise.allSettled([
      migrateLegacy
        ? this.docker.command(
            socket,
            ["image", "ls", "--format", "{{.Tag}}", "vibestar-shared"],
            options,
          )
        : "",
      this.docker.command(
        socket,
        [
          "image",
          "ls",
          "--no-trunc",
          "--quiet",
          "--filter",
          "dangling=true",
          "--filter",
          `label=${desktopImageLabel}=${ids}`,
        ],
        options,
      ),
    ]);

    const [tags, dangling] = results.map((result) =>
      result.status === "fulfilled" ? result.value.split("\n") : [],
    );

    const unused = [
      ...tags.filter((tag) => legacy.test(tag)).map((tag) => `vibestar-shared:${tag}`),
      ...dangling.filter((id) => /^sha256:[0-9a-f]{64}$/.test(id)),
    ];

    // Non-forced removal lets Docker preserve images referenced by other containers.
    for (const image of unused) {
      await this.docker.command(socket, ["image", "rm", image], options).catch(() => undefined);
    }
  };

  private stop = async (socket: string, container: ContainerInspection | null) => {
    if (container?.State.Running) {
      await this.docker.command(socket, ["stop", "--time", "10", container.Id], {
        timeoutMs: 16000,
      });
    }
  };

  private reset = async (socket: string) => {
    const container = await this.inspect(socket);
    await this.stop(socket, container);
    if (container) {
      await this.docker.command(socket, ["container", "rm", container.Id]);
    }

    for (const [kind, name] of [
      ["volume", this.home],
      ["network", this.network],
    ] as const) {
      if (await this.resource(socket, kind, name)) {
        await this.docker.command(socket, [kind, "rm", name]);
      }
    }

    const files = await this.checkedFiles().catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        return null;
      }

      throw error;
    });

    if (files) {
      await rm(files, { recursive: true });
    }

    this.engine.db.run("DELETE FROM shared_computer WHERE singleton=1");
  };

  control = (action: Action) => {
    if (this.busy()) {
      throw new AdeError(
        "busy",
        "Wait for the current Shared Computer operation or opted-in Viber turn.",
      );
    }

    return this.changeState(action);
  };

  private changeState = (action: Action) => {
    this.engine.assertAvailable();
    const saved = this.binding();

    const release = this.engine.trackActivity(
      {
        id: "shared-computer",
        kind: "terminal",
        label: "Shared Computer is changing state",
        stoppable: false,
      },
      () => Promise.resolve(),
    );

    this.revision++;
    this.verified = undefined;
    this.startError = undefined;

    this.starting = {
      status: "starting",
      error: null,
      docker: null,
      has_data: Boolean(saved),
      ...(action === "start" || action === "restart"
        ? { setup_step: "docker", progress: "Connecting to Docker…" }
        : {}),
    };

    this.operation = this.change(action, saved).finally(() => {
      this.operation = undefined;
      this.revision++;
      release();
      this.engine.startWaiting();
    });

    this.publish(this.starting);
    return this.operation;
  };

  private change = async (action: Action, saved?: Binding) => {
    const next: ComputerStatus = {
      status: "stopped",
      error: null,
      docker: null,
      has_data: Boolean(saved),
    };

    try {
      await this.desktop.close().catch(() => undefined);

      if (saved?.reset_pending && action !== "reset") {
        throw new AdeError(
          "reset_pending",
          "Reset is incomplete. Confirm Reset again to finish cleanup.",
        );
      }

      const daemon = await this.daemon(saved, action === "start" || action === "restart");
      next.docker = { ready: true, detail: "Linux Docker engine connected" };

      if (action === "reset") {
        if (saved) {
          this.engine.db.run("UPDATE shared_computer SET reset_pending=1 WHERE singleton=1");
          await this.reset(daemon.socket);
        }

        next.has_data = false;
      } else if (action === "stop") {
        if (saved) {
          await this.stop(daemon.socket, await this.inspect(daemon.socket));
        }
      } else {
        if (action === "restart" && saved) {
          await this.stop(daemon.socket, await this.inspect(daemon.socket));
        }

        this.engine.db.run(
          "INSERT OR IGNORE INTO shared_computer(singleton,socket,daemon_id,workspace_root) VALUES(1,?,?,?)",
          daemon.socket,
          daemon.daemon_id,
          this.engine.root,
        );

        next.has_data = true;
        await this.ensure(daemon.socket);
        next.status = "ready";
      }
    } catch (error) {
      if (this.binding()?.reset_pending) {
        next.reset_pending = true;
      }

      next.status = "error";
      next.error = redact(error instanceof Error ? error.message : String(error));
      if (
        (action === "start" || action === "restart") &&
        next.docker?.ready &&
        !next.reset_pending
      ) {
        this.startError = next.error;
      }

      next.docker ??= { ready: false, detail: next.error };
    }

    return this.publish(next);
  };

  private running = async (): Promise<Running> => {
    this.shutdown.signal.throwIfAborted();
    const revision = this.revision;
    const saved = this.binding();
    if (this.operation || !saved || saved.reset_pending) {
      throw new AdeError("computer_stopped", "Start Shared Computer first.");
    }

    const { socket } = await this.daemon(saved);
    const target = await this.inspect(socket);

    const identity = await this.isReady(target, revision);
    if (
      !target ||
      !identity ||
      !this.verified ||
      revision !== this.revision ||
      this.shutdown.signal.aborted
    ) {
      throw new AdeError("computer_stopped", "Shared Computer is unavailable. Check its status.");
    }

    return {
      socket,
      id: target.Id,
      startedAt: target.State.StartedAt,
      filesIdentity: identity,
      bootToken: this.verified.bootToken,
    };
  };

  runBrowser = async (
    args: string[],
    signal: AbortSignal,
    insideTurn = false,
    available = () => true,
  ) => {
    const assertAvailable = () => {
      signal.throwIfAborted();
      if (!available()) {
        throw new AdeError("busy", "Shared Computer permission or availability changed.");
      }
    };

    const closing = args[0] === "close";
    const claim = !insideTurn && !closing;
    assertAvailable();
    if (!insideTurn) {
      if (this.reservations) {
        throw new AdeError("busy", "Shared Computer is reserved by another Viber turn.");
      }

      if (closing && !this.verified) {
        throw new AdeError("computer_stopped", "Shared Computer is unavailable. Check its status.");
      }

      if (claim) {
        if (this.clients) {
          throw new AdeError("busy", "Shared Computer is in use by another execution.");
        }

        this.clients++;
      }
    }

    const operation = (async () => {
      if (claim) {
        await this.operation;
        assertAvailable();
        const current = await this.running().catch(() => undefined);
        assertAvailable();
        if (!current) {
          if (this.teamClients) {
            throw new AdeError(
              "computer_stopped",
              "Shared Computer is unavailable. Check its status.",
            );
          }

          const state = await this.changeState("start");
          assertAvailable();
          if (state.status !== "ready") {
            throw new AdeError(
              "computer_stopped",
              state.error ?? "Shared Computer is unavailable.",
            );
          }
        }
      }

      const target = await this.running();
      assertAvailable();
      if (args[0] === "open") {
        // Chromium is not running after a cold boot. The launcher opens only a blank
        // page, so the requested URL still goes through the browser script's checks.
        await this.docker.command(target.socket, guestExec(target, ["sh", "-c", startBrowser]), {
          signal,
          timeoutMs: 15000,
          beforeSpawn: assertAvailable,
        });

        assertAvailable();
      } else if (closing) {
        const browser = await this.docker.command(
          target.socket,
          guestExec(target, ["sh", "-c", browserIsAbsent]),
          { signal, timeoutMs: 5000, beforeSpawn: assertAvailable },
        );

        assertAvailable();
        if (browser === "absent") {
          return "";
        }
      }

      return this.docker.command(
        target.socket,
        guestExec(target, [
          "/usr/local/bin/node",
          "-e",
          browserScript,
          "--",
          "vibestar-browser",
          ...args,
        ]),
        {
          signal,
          timeoutMs: 12000,
          rawStdoutForIntegrity: true,
          beforeSpawn: assertAvailable,
        },
      );
    })();

    this.turns.add(operation);

    try {
      return await operation;
    } finally {
      this.turns.delete(operation);
      if (claim) {
        this.clients--;
        this.engine.startWaiting();
      }
    }
  };

  withTurn = async <T>(
    readOnly: boolean,
    signal: AbortSignal,
    run: (mount: { files: string; socket?: string }) => Promise<T>,
    options: {
      available?: () => boolean;
      concurrent?: boolean;
      desktopAccess?: DesktopAccess;
    } = {},
  ) => {
    const assertAvailable = () => {
      signal.throwIfAborted();
      if (options.available && !options.available()) {
        throw new AdeError("busy", "Shared Computer permission or availability changed.");
      }
    };

    assertAvailable();
    if (this.operation || (!options.concurrent && this.clients)) {
      throw new AdeError("busy", "Wait for the Shared Computer operation to finish.");
    }

    if (options.concurrent) {
      this.teamClients++;
    } else {
      this.clients++;
    }

    const operation = (async () => {
      const running = await this.running();
      assertAvailable();

      const services = readOnly
        ? undefined
        : await openComputerServices(
            this.engine.root,
            this.docker,
            running,
            signal,
            async () => {
              const current = await this.running().catch(() => undefined);
              return current?.bootToken === running.bootToken;
            },
            options.available,
            options.desktopAccess,
          );

      try {
        if ((await this.filesIdentity()) !== running.filesIdentity) {
          this.verified = undefined;
          throw new AdeError(
            "computer_stopped",
            "Shared Computer files changed. Restart Shared Computer.",
          );
        }

        assertAvailable();
        return await run({ files: this.filesRoot, socket: services?.socket });
      } finally {
        await services?.close();
      }
    })();

    this.turns.add(operation);
    try {
      return await operation;
    } finally {
      this.turns.delete(operation);
      if (options.concurrent) {
        this.teamClients--;
      } else {
        this.clients--;
      }

      this.engine.startWaiting();
    }
  };

  close = async () => {
    this.shutdown.abort();

    const closed = await Promise.allSettled([
      this.operation,
      ...this.turns,
      this.desktop.close().catch(() => undefined),
    ]);

    const failure = closed.find((result) => result.status === "rejected");
    if (failure) {
      throw failure.reason;
    }
  };
}
