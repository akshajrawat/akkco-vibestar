import { sharedFilesMount, sharedServicesMount } from "../../computers/contracts";
import { gitChecked } from "../../workspace/git/command";
import { homedir } from "node:os";
import { basename, dirname, join, isAbsolute, resolve } from "node:path";
import { mkdir, realpath, lstat, readlink, readFile, writeFile } from "node:fs/promises";
import { AdeError, type WorkspaceAssignment } from "../../domain";
import {
  assertOpenCodeStateOutsideRoot,
  claudeProjectsPath,
  claudeProjectsRoot,
  exists,
  inside,
  managedPath,
  openCodeDataPath,
  openCodeStatePaths,
  taskRoot,
} from "../../workspace/paths";
import type { Database } from "../../storage/database";
import { sqliteFilePaths, VIBESTAR_DB_NAME } from "../../storage/contracts";
import { viberSnapshotKeyPath } from "../../storage/viber-snapshots";
import { checked, cleanEnvironment, execute, type ProcessInputProtocol } from "./process";
import { taskRuntime } from "../../workspace/runtime";
import { assertManagedWorkspace } from "../../workspace/managed";
import { ViberSessionStore } from "../../vibers/store";
import { GitWorkspace } from "../../workspace/git/worktrees";
import {
  claudeAuthPath,
  claudeConfig,
  claudeKeyPath,
  claudeNativeDirectory,
  claudeNativePath,
} from "../providers/claude/claude";
import { nativeToolSocketMount, type NativeToolAttachment } from "../providers/contracts";

const sandboxBase = async (cwd: string, home: string, workspaceMounted = false) => {
  const args = [
    "--die-with-parent",
    "--unsetenv",
    "SSH_AUTH_SOCK",
    "--unsetenv",
    "DBUS_SESSION_BUS_ADDRESS",
    "--unsetenv",
    "XDG_RUNTIME_DIR",
    "--unsetenv",
    "DISPLAY",
    "--unsetenv",
    "WAYLAND_DISPLAY",
    "--unsetenv",
    "WSL_INTEROP",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--dir",
    home,
    "--dir",
    join(home, ".cache"),
    "--setenv",
    "HOME",
    home,
    "--setenv",
    "TMPDIR",
    "/tmp",
    "--setenv",
    "npm_config_offline",
    "true",
    "--setenv",
    "npm_config_yes",
    "false",
    "--setenv",
    "PIP_NO_INDEX",
    "1",
  ];

  for (const path of ["/usr", "/bin", "/sbin", "/lib", "/lib64"]) {
    if (!(await exists(path))) {
      continue;
    }

    const entry = await lstat(path);
    if (entry.isSymbolicLink()) {
      args.push("--symlink", await readlink(path), path);
    } else {
      args.push("--ro-bind", path, path);
    }
  }

  for (const path of [
    "/etc/passwd",
    "/etc/group",
    "/etc/nsswitch.conf",
    "/etc/hosts",
    "/etc/host.conf",
    "/etc/gai.conf",
    "/etc/localtime",
    "/etc/ld.so.cache",
    "/etc/alternatives",
    "/etc/ssl/certs",
    "/etc/pki/tls/certs",
  ]) {
    if (await exists(path)) {
      args.push("--ro-bind", await realpath(path), path);
    }
  }

  // These provider-owned directories are mounted without inspecting any credential contents.
  // CLI authentication and conversation storage remain entirely provider-owned.
  const resolver = await realpath("/etc/resolv.conf");
  args.push("--ro-bind", resolver, "/etc/resolv.conf");

  const mountExecutable = async (program: string) => {
    const resolved = isAbsolute(program)
      ? program
      : resolve(cwd, program.includes("/") ? program : await checked("which", [program], cwd));

    if (workspaceMounted && inside(cwd, resolved)) {
      return resolved;
    }

    const executable = await realpath(resolved);
    if (
      inside("/usr", executable) ||
      ["/bin", "/sbin", "/lib", "/lib64"].some((path) => inside(path, executable))
    ) {
      return executable;
    }

    let installation = executable;
    // Package entrypoints need their own modules/native package siblings. Node
    // version-manager installations include the interpreter and npm toolchain.
    const npm = executable.indexOf("/node_modules/");
    if (npm >= 0) {
      const suffix = executable.slice(npm + "/node_modules/".length).split("/");

      installation = join(
        executable.slice(0, npm),
        "node_modules",
        suffix[0],
        ...(suffix[0].startsWith("@") ? [suffix[1]] : []),
      );

      if (suffix[0] === "@openai") {
        installation = dirname(installation);
      }
    } else if (/\/\.nvm\/versions\/node\/[^/]+\/bin\//.test(executable)) {
      installation = dirname(dirname(executable));
    }

    args.push("--ro-bind", installation, installation);
    if (resolved !== executable) {
      args.push("--ro-bind", executable, resolved);
    }

    // A directory mounted later, such as ~/.local/bin, keeps the host symlink in place of the
    // binding above, so the rest of its link chain is recreated to reach the executable.
    // Targets resolve against the physical parent, which may itself be a symlinked directory.
    let link = resolved;
    while ((await lstat(link)).isSymbolicLink()) {
      const next = resolve(await realpath(dirname(link)), await readlink(link));
      if (link !== resolved && !inside(installation, link)) {
        args.push("--symlink", next, link);
      }

      link = next;
    }

    return resolved;
  };

  return { args, mountExecutable };
};

const openCodeSources = async (root: string, home: string, workspace?: string) =>
  Promise.all(
    openCodeStatePaths(home).map(async (target) => {
      const source = (await exists(target)) ? await realpath(target) : null;
      for (const path of source ? [source, target] : [target]) {
        assertOpenCodeStateOutsideRoot(root, path);
        if (workspace) {
          assertOpenCodeStateOutsideRoot(workspace, path);
        }
      }

      return { source, target };
    }),
  );

const temporaryOpenCodeMount = (source: string | null, target: string) =>
  source ? ["--overlay-src", source, "--tmp-overlay", target] : ["--tmpfs", target];

export const openCodeProbeInvocation = async (
  cwd: string,
  command: string[],
  deadline?: number,
) => {
  const home = await realpath(homedir());
  const { args, mountExecutable } = await sandboxBase(cwd, home);

  const locate = async (program: string) => {
    const lookup = await execute({ program: "which", args: [program], cwd, deadline });
    return lookup.code === 0 ? lookup.stdout.trim() : "";
  };

  const opencode = await locate("opencode");
  if (!opencode) {
    throw new AdeError("provider_unavailable", "OpenCode CLI is not installed.");
  }

  const executable = await mountExecutable(opencode);
  const node = await locate("node");
  if (node) {
    await mountExecutable(node);
  }

  for (const { source, target } of await openCodeSources(await realpath(cwd), home)) {
    args.push(...temporaryOpenCodeMount(source, target));
  }

  // OpenCode loads global MCP configuration even when ACP supplies no servers.
  // Its managed config takes precedence while leaving the account and model catalog intact.
  const policy = JSON.stringify({
    policies: [{ action: "integration.use", resource: "mcp:*", effect: "deny" }],
    warming: { enabled: false },
  });

  args.push(
    "--tmpfs",
    "/etc/opencode",
    "--chdir",
    "/tmp",
    "--",
    "/bin/sh",
    "-ec",
    'printf "%s\n" "$1" > /etc/opencode/opencode.json; shift; exec "$@"',
    "vibestar-opencode-probe",
    policy,
    executable,
    ...command,
  );

  return { program: "bwrap", args };
};

const mountClaudeWorker = async (args: string[], workerArg: string) => {
  const worker = await realpath(__filename);
  if (basename(worker) !== "core.cjs" || workerArg !== worker) {
    throw new AdeError("sandbox", "Claude requires the built Vibestar Core runtime.");
  }

  const runtime = await realpath(join(dirname(worker), "node_modules"));
  args.push("--ro-bind", worker, worker, "--ro-bind", runtime, runtime);
};

export const claudeProbeInvocation = async (
  cwd: string,
  deadline: number,
  signal?: AbortSignal,
  probe: "version" | "auth-status" = "version",
) => {
  const lookup = await execute({ program: "which", args: ["claude"], cwd, deadline, signal });
  const cli = lookup.code === 0 ? lookup.stdout.trim() : "";
  if (!isAbsolute(cli)) {
    throw new AdeError(
      "provider_unavailable",
      "Install Claude Code in the Vibestar Core environment.",
    );
  }

  const { args, mountExecutable } = await sandboxBase(cwd, await realpath(homedir()));
  const executable = await mountExecutable(cli);
  const nodeLookup = await execute({ program: "which", args: ["node"], cwd, deadline, signal });
  const node = nodeLookup.code === 0 ? nodeLookup.stdout.trim() : "";
  if (node) {
    await mountExecutable(node);
  }

  if (probe === "auth-status") {
    args.push(
      "--ro-bind",
      await claudeNativeDirectory(),
      claudeConfig,
      "--setenv",
      "CLAUDE_CONFIG_DIR",
      claudeConfig,
    );
  }

  args.push(
    "--unshare-net",
    "--chdir",
    "/tmp",
    "--",
    executable,
    ...(probe === "auth-status" ? ["auth", "status", "--json"] : ["--version"]),
  );

  return { program: "bwrap", args };
};

export const sandboxInvocation = async (
  root: string,
  db: Database,
  task: WorkspaceAssignment | null,
  invocation: {
    program: string;
    args: string[];
    input?: string;
    inputProtocol?: ProcessInputProtocol;
    isolateProviderConfig?: boolean;
    claudeCli?: true;
    claudeSubscription?: true;
    verificationEnvironment?: string;
  },
  readOnly: boolean,
  schemaPath?: string,
  provider?: string,
  analysisWorkspace?: string,
  contextPaths: string[] = [],
  viberSessionId?: string,
  sharedComputer?: { files: string; socket?: string; useAsCwd?: boolean },
  nativeTools?: NativeToolAttachment,
  background = false,
  /** The workspace whose Claude sessions are mounted, when it differs from the checkout. */
  claudeWorkspaceId = task?.id,
) => {
  if (process.platform !== "linux") {
    throw new AdeError("sandbox", "The execution core must run inside Linux/WSL.");
  }

  readOnly ||= task?.placement === "docker";
  const home = await realpath(homedir());
  if (!task) {
    await managedPath(root, analysisWorkspace || "");
  }

  const cwd = task
    ? task.workspace_kind === "managed"
      ? await assertManagedWorkspace(root, task)
      : await taskRoot(root, task, db.repository(task.repo_id))
    : await realpath(analysisWorkspace || "");

  if (viberSessionId) {
    const saved = new ViberSessionStore(db).workspace(viberSessionId);
    if (
      !task ||
      task.id !== saved.id ||
      task.repo_id !== saved.repo_id ||
      task.worktree_path !== saved.worktree_path ||
      cwd !== (await new GitWorkspace(root, db.repository).assertOwnedTask(saved))
    ) {
      throw new AdeError("isolation", "Viber workspace does not match its saved session.");
    }
  }

  if (!task && !viberSessionId && !inside(join(root, "cache", "utility"), cwd)) {
    throw new AdeError("isolation", "PR analysis workspace is outside the managed root");
  }

  if (background && (!readOnly || sharedComputer || !nativeTools)) {
    throw new AdeError(
      "isolation",
      "Background runs require mediated tools and a read-only workspace.",
    );
  }

  if (sharedComputer) {
    const expected = join(root, "shared-computer", "files");
    // Only Viber chat and team workspaces (the managed ones) may reach Shared Computer.
    if (
      (!viberSessionId && task?.workspace_kind !== "managed") ||
      (sharedComputer.useAsCwd && task?.workspace_kind !== "managed") ||
      sharedComputer.files !== expected ||
      (await realpath(expected)) !== expected
    ) {
      throw new AdeError("isolation", "Shared Computer files are outside their managed directory.");
    }
  }

  const executionCwd = sharedComputer?.useAsCwd ? sharedFilesMount : cwd;
  const repository = task?.repo_id ? db.repository(task.repo_id) : null;
  const repo = repository ? await realpath(repository.path) : null;
  if (repo && repository?.source !== "imported" && !inside(join(root, "repos"), repo)) {
    throw new AdeError("isolation", "Managed clone is outside the repository root");
  }

  const { args, mountExecutable } = await sandboxBase(cwd, home, true);

  if (invocation.verificationEnvironment === "installed_browsers") {
    if (provider) {
      throw new AdeError(
        "sandbox",
        "Installed browser mounts are limited to explicit manual verification.",
      );
    }

    const cacheParent = join(home, ".cache");
    const cache = join(cacheParent, "ms-playwright");
    const parent = await lstat(cacheParent).catch(() => null);
    const entry = await lstat(cache).catch(() => null);
    if (parent?.isSymbolicLink() || entry?.isSymbolicLink()) {
      throw new AdeError(
        "sandbox",
        "The installed browser cache must be a physical directory, not a symlink.",
      );
    }

    if (entry?.isDirectory()) {
      args.push("--ro-bind", cache, cache);
    }

    const chrome = "/opt/google/chrome";
    const installation = await lstat(chrome).catch(() => null);
    if (installation?.isDirectory() && (await realpath(chrome)) === chrome) {
      args.push("--ro-bind", chrome, chrome);
    }
  }

  // Bubblewrap starts with an empty root. Only reviewed system installations
  // and individual runtime configuration files are visible, never the host /.
  await mountExecutable(invocation.program);
  // Node/npm may live in a version-manager prefix outside system directories.
  // These are interpreter installations, not the user's home or runtime state.
  for (const program of ["node", "npm"]) {
    const detected = await checked("which", [program], root).catch(() => "");
    if (detected) {
      await mountExecutable(detected);
    }
  }

  let claudeProjects: string | undefined;
  let claudeNative: string | undefined;
  if (invocation.claudeCli) {
    if (cwd === claudeConfig || inside(cwd, claudeConfig) || inside(claudeConfig, cwd)) {
      throw new AdeError(
        "isolation",
        "The workspace overlaps Claude Code's private sandbox mount.",
      );
    }

    await mountClaudeWorker(args, invocation.args[0]);
    const claudeExecutable = await mountExecutable("claude");

    // Like Codex, subscription turns use the native CLI login so it can refresh its own tokens.
    claudeNative = invocation.claudeSubscription ? await claudeNativeDirectory() : undefined;

    args.push(
      ...(claudeNative ? ["--bind", claudeNative, claudeConfig] : ["--tmpfs", claudeConfig]),
      "--setenv",
      "VIBESTAR_CLAUDE_EXECUTABLE",
      claudeExecutable,
    );

    if (claudeWorkspaceId && !background) {
      const projects = await claudeProjectsPath(root, claudeWorkspaceId);
      await mkdir(projects, { recursive: true, mode: 0o700 });
      if ((await realpath(projects)) !== projects) {
        throw new AdeError("sandbox", "Claude sessions require a private managed directory.");
      }

      claudeProjects = projects;
      args.push("--bind", projects, join(claudeConfig, "projects"));
    } else {
      args.push("--tmpfs", join(claudeConfig, "projects"));
    }
  }

  const configurationMounts: string[] = [];
  if (provider === "opencode") {
    if (background) {
      throw new AdeError(
        "isolation",
        "OpenCode detached runs are blocked until provider credentials can be isolated from session history.",
      );
    }

    // OpenCode keeps credentials and transcripts in the same native database.
    // Bind the directory so SQLite can persist its database and journal together.
    for (const { source, target } of await openCodeSources(root, home, cwd)) {
      if (target === openCodeDataPath(home)) {
        if (!source) {
          throw new AdeError(
            "provider_unavailable",
            "OpenCode data store is missing. Sign in again.",
          );
        }

        args.push("--bind", source, target);
      } else {
        args.push(...temporaryOpenCodeMount(source, target));
      }
    }
  } else if (provider === "codex" || provider === "antigravity") {
    const state = join(home, provider === "antigravity" ? ".gemini" : ".codex");
    const antigravityCredentials = join(home, ".config", "antigravity");
    if (provider === "antigravity" && background) {
      // ACP writes conversation files even for detached turns. Seed only provider
      // credentials into writable sandbox memory so no history survives the run.
      const cli = join(state, "antigravity-cli");
      args.push("--tmpfs", cli, "--tmpfs", antigravityCredentials);
      for (const [source, seed] of [
        [join(cli, "antigravity-oauth-token"), "/tmp/vibestar-antigravity-token"],
        [join(antigravityCredentials, "credential-user-scope"), "/tmp/vibestar-antigravity-scope"],
      ]) {
        if (await exists(source)) {
          args.push("--ro-bind", await realpath(source), seed);
        }
      }
    } else {
      if (await exists(state)) {
        args.push("--bind", await realpath(state), state);
      }

      if (provider === "antigravity" && (await exists(antigravityCredentials))) {
        args.push("--bind", await realpath(antigravityCredentials), antigravityCredentials);
      }
    }

    if (invocation.isolateProviderConfig) {
      if (provider !== "codex") {
        throw new AdeError("sandbox", "Unsupported isolated provider configuration");
      }

      const projectConfigDirectory = join(
        sharedComputer?.useAsCwd ? sharedComputer.files : cwd,
        ".codex",
      );

      const projectConfigParent = await lstat(projectConfigDirectory).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") {
            return null;
          }

          throw error;
        },
      );

      if (projectConfigParent?.isSymbolicLink()) {
        throw new AdeError("sandbox", "Project provider configuration must not be an alias.");
      }

      const configs: string[] = [];
      for (const [config, target] of [
        [join(state, "config.toml"), join(state, "config.toml")],
        [join(projectConfigDirectory, "config.toml"), join(executionCwd, ".codex", "config.toml")],
      ]) {
        const entry = await lstat(config).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") {
            return null;
          }

          throw error;
        });

        if (entry && !entry.isFile()) {
          throw new AdeError(
            "sandbox",
            "Provider configuration must not be an alias or directory.",
          );
        }

        if (entry) {
          configs.push(target);
        }
      }

      // A regular empty file works on nodev mounts; binding /dev/null here can return EACCES.
      // Mask only this namespace. Authentication and session storage stay CLI-owned.
      if (configs.length) {
        const blank = await managedPath(root, join(root, "artifacts", "empty-codex-config.toml"));

        await writeFile(blank, "", { flag: "wx", mode: 0o600 }).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code !== "EEXIST") {
              throw error;
            }
          },
        );

        const blankEntry = await lstat(blank);
        if (
          !blankEntry.isFile() ||
          blankEntry.size !== 0 ||
          blankEntry.uid !== process.getuid?.()
        ) {
          throw new AdeError(
            "sandbox",
            "Isolated provider configuration was replaced or modified.",
          );
        }

        for (const config of configs) {
          configurationMounts.push("--ro-bind", blank, config);
        }
      }
    }
  }

  // Native tools installed in the user's bin directory remain available read-only.
  const localBin = join(home, ".local", "bin");
  if (await exists(localBin)) {
    args.push("--ro-bind", localBin, localBin);
  }

  args.push(readOnly ? "--ro-bind" : "--bind", cwd, cwd);
  if (repo) {
    const common = await realpath(
      await gitChecked(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd),
    );

    const gitdir = await realpath(await gitChecked(["rev-parse", "--absolute-git-dir"], cwd));
    if (
      task?.workspace_mode !== "source" &&
      task?.workspace_mode !== "local" &&
      !inside(join(common, "worktrees"), gitdir)
    ) {
      throw new AdeError("isolation", "Task has invalid Git worktree metadata");
    }

    args.push("--ro-bind", common, common);
    if (await exists(join(common, "worktrees"))) {
      args.push("--tmpfs", join(common, "worktrees"));
    }

    if (gitdir !== common) {
      args.push(
        readOnly || task?.workspace_mode === "source" ? "--ro-bind" : "--bind",
        gitdir,
        gitdir,
      );
    }
  }

  if (repo && task?.placement !== "docker") {
    const runtime = await taskRuntime(repo, cwd, true);
    for (const mount of runtime.mounts) {
      if (
        task?.workspace_mode === "local" &&
        mount.source === mount.target &&
        inside(cwd, mount.source)
      ) {
        continue;
      }

      args.push("--ro-bind", mount.source, mount.target);
    }

    if (runtime.python && runtime.pythonPrefix) {
      args.push(
        "--setenv",
        "PATH",
        `${join(runtime.pythonPrefix, "bin")}:${cleanEnvironment().PATH}`,
        "--setenv",
        "VIRTUAL_ENV",
        runtime.pythonPrefix,
        "--setenv",
        "PYTHONDONTWRITEBYTECODE",
        "1",
      );
    }
  }

  if (schemaPath) {
    await managedPath(root, schemaPath);
    const schema = await realpath(schemaPath);
    if (!inside(join(root, "artifacts"), schema)) {
      throw new AdeError("isolation", "Schema is outside managed artifacts");
    }

    args.push("--ro-bind", schema, schema);
  }

  for (const path of contextPaths) {
    await managedPath(root, path);
    const context = await realpath(path);
    if (!inside(join(root, "artifacts"), context)) {
      throw new AdeError("isolation", "Repair context is outside managed artifacts");
    }

    args.push("--ro-bind", context, context);
  }

  if (sharedComputer) {
    args.push(readOnly ? "--ro-bind" : "--bind", sharedComputer.files, sharedFilesMount);
    if (!readOnly && sharedComputer.socket) {
      args.push("--ro-bind", sharedComputer.socket, sharedServicesMount);
    }
  }

  if (nativeTools) {
    const directory = await managedPath(root, nativeTools.directory);
    if (!inside(join(root, "cache"), directory) || (await realpath(directory)) !== directory) {
      throw new AdeError("isolation", "Native tool attachments must use their managed directory.");
    }

    if (
      !/^\/tmp\/vibestar-tool-[\w]{6}\/tool\.sock$/.test(nativeTools.socket) ||
      (await realpath(nativeTools.socket)) !== nativeTools.socket ||
      !(await lstat(nativeTools.socket)).isSocket()
    ) {
      throw new AdeError("isolation", "Native tools require a private socket.");
    }

    args.push(
      "--ro-bind",
      directory,
      directory,
      "--ro-bind",
      nativeTools.socket,
      nativeToolSocketMount,
    );

    if (provider === "antigravity") {
      const configs = [
        join(home, ".gemini", "config", "mcp_config.json"),
        join(home, ".gemini", "antigravity-cli", "mcp_config.json"),
      ];

      const settings = join(home, ".gemini", "antigravity-cli", "settings.json");
      const empty = join(directory, "no-customizations");

      const loadConfig = async (path: string) => {
        if (background) {
          return {};
        }

        const value = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") {
            throw error;
          }

          return "{}";
        });

        return JSON.parse(value.trim() || "{}");
      };

      if (background) {
        args.push("--tmpfs", join(home, ".gemini", "config"));
        await mkdir(empty, { recursive: true, mode: 0o700 });
      }

      for (const [index, target] of configs.entries()) {
        const existing = await loadConfig(target);
        const config = join(directory, `mcp-${index}.json`);

        await writeFile(
          config,
          JSON.stringify({
            ...existing,
            mcpServers: {
              ...existing.mcpServers,
              vibestar: { ...nativeTools.server, timeoutSeconds: 1800 },
            },
          }),
          { mode: 0o600 },
        );

        args.push("--ro-bind", config, target);
      }

      const existing = await loadConfig(settings);
      const scopedSettings = join(directory, "settings.json");

      await writeFile(
        scopedSettings,
        JSON.stringify({
          ...existing,
          permissions: {
            ...existing.permissions,
            allow: [...(existing.permissions?.allow ?? []), "mcp(vibestar/*)"],
            deny: [
              ...(existing.permissions?.deny ?? []),
              ...(readOnly ? ["write_file(*)"] : []),
              ...(background
                ? ["command(*)", "unsandboxed(*)", "read_url(*)", "execute_url(*)"]
                : []),
            ],
          },
        }),
        { mode: 0o600 },
      );

      args.push("--ro-bind", scopedSettings, settings);

      for (const folder of background ? [".agents", ".agent", ".gemini"] : []) {
        const path = join(cwd, folder);

        const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") {
            return undefined;
          }

          throw error;
        });

        if (entry && !entry.isDirectory()) {
          throw new AdeError("isolation", "Project provider configuration must be a directory.");
        }

        if (entry) {
          args.push("--ro-bind", empty, path);
        }
      }
    }
  }

  // File overlays follow directory mounts so a source mount cannot expose its project configuration again.
  args.push(...configurationMounts);
  const databasePath = join(root, "state", VIBESTAR_DB_NAME);
  const keyPath = claudeKeyPath(home);
  const authPath = claudeAuthPath(home);
  const claudeSessions = claudeProjectsRoot(root);

  const claudeNativePathname = await realpath(claudeNativePath(home)).catch(() =>
    claudeNativePath(home),
  );

  const keyDirectory = await realpath(dirname(keyPath)).catch(() => dirname(keyPath));

  const privatePaths = [
    ...sqliteFilePaths(databasePath),
    viberSnapshotKeyPath(databasePath),
    keyPath,
    join(keyDirectory, basename(keyPath)),
    authPath,
    join(keyDirectory, basename(authPath)),
  ];

  const mounts = args.flatMap((arg, index) =>
    arg === "--bind" || arg === "--ro-bind" || arg === "--overlay-src" || arg === "--overlay"
      ? [args[index + 1]]
      : [],
  );

  const mounted = await Promise.all(mounts.map((source) => realpath(source)));
  if (
    mounted.some(
      (source) =>
        privatePaths.some((path) => source === path || inside(source, path)) ||
        (source !== claudeNative &&
          (source === claudeNativePathname ||
            inside(source, claudeNativePathname) ||
            inside(claudeNativePathname, source))) ||
        (source !== claudeProjects &&
          (source === claudeSessions ||
            inside(source, claudeSessions) ||
            inside(claudeSessions, source))),
    )
  ) {
    throw new AdeError(
      "isolation",
      "A sandbox mount overlaps the private Vibestar database, snapshot key, or provider state.",
    );
  }

  args.push("--chdir", executionCwd, "--");
  if (provider === "antigravity" && background) {
    args.push(
      "/bin/sh",
      "-ec",
      `umask 077
if [ -f /tmp/vibestar-antigravity-token ]; then
  cp /tmp/vibestar-antigravity-token "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"
fi
if [ -f /tmp/vibestar-antigravity-scope ]; then
  cp /tmp/vibestar-antigravity-scope "$HOME/.config/antigravity/credential-user-scope"
fi
exec "$@"`,
      "vibestar-antigravity",
    );
  }

  args.push(invocation.program, ...invocation.args);
  return {
    program: "bwrap",
    args,
    input: invocation.input,
    inputProtocol: invocation.inputProtocol,
  };
};
