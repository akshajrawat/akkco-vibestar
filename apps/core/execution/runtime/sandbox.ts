import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import { AdeError, type WorkspaceAssignment } from "../../domain";
import { ViberSessionStore } from "../../vibers/store";
import { gitChecked } from "../../workspace/git/command";
import { GitWorkspace } from "../../workspace/git/worktrees";
import { assertManagedWorkspace } from "../../workspace/managed";
import { inside, managedPath, taskRoot } from "../../workspace/paths";
import { taskRuntime } from "../../workspace/runtime";
import type { Database } from "../../storage/database";
import type { NativeToolAttachment } from "../providers/contracts";
import { claudeNativeDirectory, claudeNativePath } from "../providers/claude/claude";
import { checked, cleanEnvironment, execute, type ProcessInputProtocol } from "./process";

export const openCodeProbeInvocation = async (
  cwd: string,
  command: string[],
  deadline?: number,
) => {
  const lookup = await execute({ program: "which", args: ["opencode"], cwd, deadline });
  const opencode = lookup.code === 0 ? lookup.stdout.trim() : "";
  if (!opencode) {
    throw new AdeError("provider_unavailable", "OpenCode CLI is not installed.");
  }

  const tempDir = await mkdtemp(join(tmpdir(), "vibestar-opencode-probe-"));
  try {
    const configDir = join(tempDir, "config", "opencode");
    const cacheDir = join(tempDir, "cache");
    const stateDir = join(tempDir, "state");

    await Promise.all([
      mkdir(configDir, { recursive: true, mode: 0o700 }),
      mkdir(cacheDir, { recursive: true, mode: 0o700 }),
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
    ]);

    const configFile = join(configDir, "opencode.json");

    // OpenCode loads global MCP configuration even when ACP supplies no servers.
    // An isolated config denies MCP tools while leaving the user's account and model catalog intact.
    await writeFile(
      configFile,
      JSON.stringify({
        policies: [{ action: "integration.use", resource: "mcp:*", effect: "deny" }],
        warming: { enabled: false },
      }),
      { mode: 0o600 },
    );

    return {
      program: opencode,
      args: command,
      env: {
        XDG_CONFIG_HOME: join(tempDir, "config"),
        XDG_CACHE_HOME: cacheDir,
        XDG_STATE_HOME: stateDir,
        OPENCODE_CONFIG: configFile,
      },
      cleanup: () => rm(tempDir, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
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

  const env: NodeJS.ProcessEnv = {};
  if (probe === "auth-status") {
    env.CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || (await claudeNativeDirectory());
  }

  return {
    program: cli,
    args: probe === "auth-status" ? ["auth", "status", "--json"] : ["--version"],
    env,
  };
};

export const hostInvocation = async (
  root: string,
  db: Database,
  task: WorkspaceAssignment | null,
  invocation: {
    program: string;
    args: string[];
    input?: string;
    inputProtocol?: ProcessInputProtocol;
    env?: Record<string, string>;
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
) => {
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

  // Background writes stay inside an owned workspace; utility turns never write.
  if (background && (sharedComputer || !nativeTools || (!readOnly && !task))) {
    throw new AdeError(
      "isolation",
      "Background runs require mediated tools, and writes require an owned workspace.",
    );
  }

  if (background && provider === "opencode") {
    throw new AdeError(
      "isolation",
      "OpenCode detached runs are blocked until provider credentials can be isolated from session history.",
    );
  }

  if (sharedComputer) {
    const expected = join(root, "shared-computer", "files");
    if (
      (!viberSessionId && task?.workspace_kind !== "managed") ||
      (sharedComputer.useAsCwd && task?.workspace_kind !== "managed") ||
      sharedComputer.files !== expected ||
      (await realpath(expected)) !== expected
    ) {
      throw new AdeError("isolation", "Shared Computer files are outside their managed directory.");
    }
  }

  const executionCwd = sharedComputer?.useAsCwd ? sharedComputer.files : cwd;
  const repository = task?.repo_id ? db.repository(task.repo_id) : null;
  const repo = repository ? await realpath(repository.path) : null;
  if (repo && repository?.source !== "imported" && !inside(join(root, "repos"), repo)) {
    throw new AdeError("isolation", "Managed clone is outside the repository root");
  }

  const env: NodeJS.ProcessEnv = { ...invocation.env };

  if (invocation.claudeCli) {
    const claudeExecutable = await checked("which", ["claude"], cwd).catch(() => "");
    if (!claudeExecutable) {
      throw new AdeError(
        "provider_unavailable",
        "Install Claude Code in the Vibestar Core environment.",
      );
    }

    if (invocation.claudeSubscription && !process.env.CLAUDE_CONFIG_DIR) {
      await claudeNativeDirectory();
    }

    env.VIBESTAR_CLAUDE_EXECUTABLE = claudeExecutable;
    env.CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || claudeNativePath(home);
  }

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

    const runtime = await taskRuntime(repo, cwd, false);
    if (runtime.python && runtime.pythonPrefix) {
      env.PATH = `${join(runtime.pythonPrefix, "bin")}:${cleanEnvironment().PATH}`;
      env.VIRTUAL_ENV = runtime.pythonPrefix;
      env.PYTHONDONTWRITEBYTECODE = "1";
    }
  }

  if (schemaPath) {
    await managedPath(root, schemaPath);
    const schema = await realpath(schemaPath);
    if (!inside(join(root, "artifacts"), schema)) {
      throw new AdeError("isolation", "Schema is outside managed artifacts");
    }
  }

  for (const path of contextPaths) {
    await managedPath(root, path);
    const context = await realpath(path);
    if (!inside(join(root, "artifacts"), context)) {
      throw new AdeError("isolation", "Repair context is outside managed artifacts");
    }
  }

  if (sharedComputer) {
    env.VIBESTAR_SHARED_FILES = sharedComputer.files;
    if (!readOnly && sharedComputer.socket) {
      env.VIBESTAR_COMPUTER_SOCKET = sharedComputer.socket;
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
  }

  return {
    program: invocation.program,
    args: invocation.args,
    cwd: executionCwd,
    env,
    input: invocation.input,
    inputProtocol: invocation.inputProtocol,
  };
};
