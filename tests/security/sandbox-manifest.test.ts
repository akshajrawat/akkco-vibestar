import { expect, it, vi } from "vitest";

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:net";

import {
  openCodeProbeInvocation,
  openCodeSessionSaved,
  sandboxInvocation,
} from "../../apps/core/execution/runtime/sandbox";
import { execute } from "../../apps/core/execution/runtime/process";
import { openCodeAcpConversation } from "../../apps/core/execution/providers/opencode/opencode-acp";
import { viberSnapshotKeyPath } from "../../apps/core/storage/viber-snapshots";
import { openNativeTools } from "../../apps/core/tools/transport";
import { createLayout } from "../../apps/core/workspace/paths";
import type { WorkspaceAssignment } from "../../apps/core/domain";
import { createFixtureEngine, fixtureRepository, prepareFixtureTask } from "../helpers/fixtures";
import { testProfileIds } from "../helpers/viber-fixtures";

const fixture = vi.hoisted(() => ({ home: "" }));

vi.mock("node:os", async (original) => {
  const module = await original<typeof import("node:os")>();
  return { ...module, homedir: () => fixture.home || module.homedir() };
});

it("mounts only the selected provider state and toolchain from a home outside /home, hiding host files and Unix sockets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vibestar-manifest-"));
  const external = await mkdtemp("/var/tmp/vibestar-manifest-");
  fixture.home = join(external, "home");
  const state = join(fixture.home, ".codex");
  const other = join(fixture.home, ".gemini");
  await mkdir(state, { recursive: true });
  await mkdir(other);
  await writeFile(join(state, "session-fixture"), "provider-owned fixture state");
  await writeFile(join(other, "other-fixture"), "unselected state");
  await writeFile(join(fixture.home, "personal-fixture"), "private fixture");
  const packageRoot = join(fixture.home, ".local", "share", "node_modules", "fixture-cli");
  const localBin = join(fixture.home, ".local", "bin");
  await mkdir(join(packageRoot, "bin"), { recursive: true });
  await mkdir(localBin, { recursive: true });
  await writeFile(join(packageRoot, "helper.cjs"), "module.exports='TOOLCHAIN_OK';");
  const socket = join(external, "host.socket");
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  const engine = await createFixtureEngine(join(dir, "data"));
  try {
    const { repo } = await fixtureRepository(engine, dir);
    const task = await prepareFixtureTask(engine, repo, "sandbox-manifest");

    const databases = engine.db.all<{ name: string; file: string }>("PRAGMA database_list");
    const activeDatabase = databases.find(({ name }) => name === "main")?.file;
    assert.ok(activeDatabase);
    const snapshotKey = viberSnapshotKeyPath(activeDatabase);

    const hidden = [
      join(fixture.home, "personal-fixture"),
      join(other, "other-fixture"),
      "/etc/hostname",
      "/etc/machine-id",
      socket,
      activeDatabase,
      snapshotKey,
    ];

    const code = `#!/usr/bin/env node
const fs=require('node:fs/promises');const net=require('node:net');
(async()=>{
 for(const path of ${JSON.stringify(hidden)}){try{await fs.lstat(path);throw new Error('host path visible: '+path);}catch(error){if(error.code!=='ENOENT')throw error;}}
 await new Promise((resolve,reject)=>{const socket=net.connect(${JSON.stringify(socket)});socket.on('connect',()=>reject(new Error('host socket reachable')));socket.on('error',error=>error.code==='ENOENT'?resolve():reject(error));});
 for(const key of ['SSH_AUTH_SOCK','DBUS_SESSION_BUS_ADDRESS','XDG_RUNTIME_DIR','DISPLAY','WAYLAND_DISPLAY']) if(process.env[key])throw new Error('socket environment visible: '+key);
 if(await fs.readFile(${JSON.stringify(join(state, "session-fixture"))},'utf8')!=='provider-owned fixture state')throw new Error('state absent');
 await fs.writeFile(${JSON.stringify(join(state, "new-session-fixture"))},'provider update');
 await fs.readFile('/etc/resolv.conf');
 try{await fs.writeFile('source.txt','bad');throw new Error('planning write allowed');}catch(error){if(error.code!=='EROFS')throw error;}
 console.log(require('../helper.cjs'));
})().catch(error=>{console.error(error);process.exitCode=1;});
`;

    const entry = join(packageRoot, "bin", "fixture.cjs");
    await writeFile(entry, code, { mode: 0o700 });
    await symlink(entry, join(localBin, "vibestar-fixture-cli"));

    const invocation = await sandboxInvocation(
      engine.root,
      engine.db,
      task,
      { program: "vibestar-fixture-cli", args: [] },
      true,
      undefined,
      "codex",
    );

    expect(invocation.args.join(" ")).not.toContain("--ro-bind / /");
    const result = await execute({ ...invocation, cwd: task.worktree_path });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("TOOLCHAIN_OK");
    expect(await readFile(join(state, "new-session-fixture"), "utf8")).toBe("provider update");
    expect(await readFile(join(task.worktree_path, "source.txt"), "utf8")).toBe("base\n");

    // npm global installs link ~/.local/bin to another bin directory, which links to the package.
    const globalBin = join(fixture.home, ".npm-global", "bin");
    await mkdir(globalBin, { recursive: true });

    await symlink(
      join("..", "..", ".local", "share", "node_modules", "fixture-cli", "bin", "fixture.cjs"),
      join(globalBin, "vibestar-global-cli"),
    );

    await symlink(join(globalBin, "vibestar-global-cli"), join(localBin, "vibestar-global-cli"));

    const linked = await execute({
      ...(await sandboxInvocation(
        engine.root,
        engine.db,
        task,
        { program: "vibestar-global-cli", args: [] },
        true,
        undefined,
        "codex",
      )),
      cwd: task.worktree_path,
    });

    expect(linked.code, linked.stderr).toBe(0);
    expect(linked.stdout).toContain("TOOLCHAIN_OK");

    // A relative link inside a symlinked bin directory resolves from the physical directory.
    const physicalBin = join(fixture.home, ".npm-global", "physical", "bin");
    await mkdir(physicalBin, { recursive: true });

    await symlink(
      join(
        "..",
        "..",
        "..",
        ".local",
        "share",
        "node_modules",
        "fixture-cli",
        "bin",
        "fixture.cjs",
      ),
      join(physicalBin, "vibestar-dir-cli"),
    );

    await symlink(physicalBin, join(fixture.home, ".linked-bin"));

    await symlink(
      join(fixture.home, ".linked-bin", "vibestar-dir-cli"),
      join(localBin, "vibestar-dir-cli"),
    );

    const throughDirectory = await execute({
      ...(await sandboxInvocation(
        engine.root,
        engine.db,
        task,
        { program: "vibestar-dir-cli", args: [] },
        true,
        undefined,
        "codex",
      )),
      cwd: task.worktree_path,
    });

    expect(throughDirectory.code, throughDirectory.stderr).toBe(0);
    expect(throughDirectory.stdout).toContain("TOOLCHAIN_OK");

    for (const program of [activeDatabase, snapshotKey]) {
      await expect(
        sandboxInvocation(engine.root, engine.db, task, { program, args: [] }, true),
      ).rejects.toMatchObject({
        kind: "isolation",
        message: expect.stringContaining("mount overlaps the private Vibestar database"),
      });
    }

    const relative = join(task.worktree_path, "fixture-check.sh");

    await writeFile(relative, "#!/bin/sh\nprintf 'RELATIVE_TOOL_OK\\n'\n", {
      mode: 0o700,
    });

    await mkdir(join(task.worktree_path, "node_modules", ".bin"), {
      recursive: true,
    });

    await symlink(
      "../../fixture-check.sh",
      join(task.worktree_path, "node_modules", ".bin", "fixture-check"),
    );

    for (const program of ["./fixture-check.sh", "./node_modules/.bin/fixture-check"]) {
      const command = await sandboxInvocation(
        engine.root,
        engine.db,
        task,
        { program, args: [] },
        true,
      );

      const output = await execute({ ...command, cwd: task.worktree_path });
      expect(output.code, output.stderr).toBe(0);
      expect(output.stdout).toContain("RELATIVE_TOOL_OK");
    }
  } finally {
    await engine.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fixture.home = "";

    await Promise.all([
      rm(dir, { recursive: true, force: true }),
      rm(external, { recursive: true, force: true }),
    ]);
  }
}, 15000);

it("masks the Codex project configuration when starting in the shared files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vibestar-shared-config-"));
  fixture.home = join(dir, "home");
  await mkdir(fixture.home);
  const engine = await createFixtureEngine(join(dir, "data"));
  try {
    const session = engine.viberSessions.store.create({
      request_id: randomUUID(),
      profile_id: testProfileIds.implementer,
    });

    const workspace = await engine.viberSessions.prepareWorkspace(session.id, session.profile_id);
    const files = join(engine.root, "shared-computer", "files");
    const config = join(files, ".codex", "config.toml");
    await mkdir(join(files, ".codex"), { recursive: true });
    await writeFile(config, "INERT_SHARED_PROJECT_CONFIG");

    const invocation = await sandboxInvocation(
      engine.root,
      engine.db,
      engine.viberSessions.store.workspace(session.id),
      { program: "cat", args: [".codex/config.toml"], isolateProviderConfig: true },
      false,
      undefined,
      "codex",
      workspace,
      [],
      session.id,
      { files, useAsCwd: true },
    );

    const output = await execute({ ...invocation, cwd: workspace });
    expect(output.code, output.stderr).toBe(0);
    expect(output.stdout).toBe("");
    expect(await readFile(config, "utf8")).toBe("INERT_SHARED_PROJECT_CONFIG");
  } finally {
    await engine.close();
    fixture.home = "";
    await rm(dir, { recursive: true, force: true });
  }
});

it("masks Codex app-server configuration inside the sandbox while retaining CLI-owned session storage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vibestar-conversation-sandbox-"));
  fixture.home = join(dir, "home");
  const state = join(fixture.home, ".codex");
  await mkdir(state, { recursive: true });
  const config = join(state, "config.toml");
  await writeFile(config, "INERT_USER_CONFIG_CANARY");
  const engine = await createFixtureEngine(join(dir, "data"));
  try {
    const { repo } = await fixtureRepository(engine, dir);
    const task = await prepareFixtureTask(engine, repo, "conversation-config");
    const projectConfig = join(task.worktree_path, ".codex", "config.toml");
    await mkdir(join(task.worktree_path, ".codex"));
    await writeFile(projectConfig, "INERT_PROJECT_CONFIG_CANARY");

    const invocation = await sandboxInvocation(
      engine.root,
      engine.db,
      task,
      {
        program: process.execPath,
        args: [
          "-e",
          `const fs=require('node:fs');if(fs.readFileSync(${JSON.stringify(config)},'utf8')!=='')throw Error('User config exposed');if(fs.readFileSync(${JSON.stringify(projectConfig)},'utf8')!=='')throw Error('Project config exposed');fs.writeFileSync(${JSON.stringify(join(state, "new-session"))},'INERT_SESSION');try{fs.writeFileSync('source.txt','bad');process.exitCode=1}catch(e){if(e.code!=='EROFS')throw e}`,
        ],
        isolateProviderConfig: true,
      },
      true,
      undefined,
      "codex",
    );

    const output = await execute({ ...invocation, cwd: task.worktree_path });
    expect(output.code, output.stderr).toBe(0);
    expect(await readFile(config, "utf8")).toBe("INERT_USER_CONFIG_CANARY");
    expect(await readFile(projectConfig, "utf8")).toBe("INERT_PROJECT_CONFIG_CANARY");
    expect(await readFile(join(state, "new-session"), "utf8")).toBe("INERT_SESSION");
    await rm(config);
    await symlink(join(state, "new-session"), config);

    await expect(
      sandboxInvocation(
        engine.root,
        engine.db,
        task,
        { program: process.execPath, args: [], isolateProviderConfig: true },
        true,
        undefined,
        "codex",
      ),
    ).rejects.toThrow("must not be an alias");
  } finally {
    await engine.close();
    fixture.home = "";
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);

it("isolates scheduled Antigravity history while retaining authentication", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vibestar-antigravity-sandbox-"));
  fixture.home = join(dir, "home");
  const state = join(fixture.home, ".gemini", "antigravity-cli");
  const scope = join(fixture.home, ".config", "antigravity", "credential-user-scope");
  const token = join(state, "antigravity-oauth-token");
  const foreground = join(state, "conversations", "foreground.db");
  await mkdir(join(state, "conversations"), { recursive: true });
  await mkdir(join(fixture.home, ".config", "antigravity"), { recursive: true });
  await writeFile(scope, "INERT_ACCOUNT_SCOPE");
  await writeFile(token, "INERT_OAUTH_TOKEN");
  await writeFile(foreground, "INERT_CONVERSATION");
  const engine = await createFixtureEngine(join(dir, "data"));
  try {
    const { repo } = await fixtureRepository(engine, dir);
    const task = await prepareFixtureTask(engine, repo, "antigravity-history");
    const signal = new AbortController().signal;
    const tools = await openNativeTools(engine.root, [], signal);
    try {
      const invocation = await sandboxInvocation(
        engine.root,
        engine.db,
        task,
        {
          program: process.execPath,
          args: [
            "-e",
            `const fs = require('node:fs');
             const assert = require('node:assert/strict');
             const [scope, token, foreground] = process.argv.slice(1);
             assert.equal(fs.readFileSync(scope, 'utf8'), 'INERT_ACCOUNT_SCOPE');
             assert.equal(fs.readFileSync(token, 'utf8'), 'INERT_OAUTH_TOKEN');
             assert.equal(fs.existsSync(foreground), false);
             fs.mkdirSync(require('node:path').dirname(foreground));
             fs.writeFileSync(foreground, 'DETACHED_CONVERSATION');
             fs.writeFileSync(token, 'REFRESHED_TOKEN');`,
            scope,
            token,
            foreground,
          ],
        },
        true,
        undefined,
        "antigravity",
        undefined,
        [],
        undefined,
        undefined,
        tools,
        true,
      );

      const output = await execute({ ...invocation, cwd: task.worktree_path });
      expect(output.code, output.stderr).toBe(0);
      expect(await readFile(foreground, "utf8")).toBe("INERT_CONVERSATION");
      expect(await readFile(token, "utf8")).toBe("INERT_OAUTH_TOKEN");
    } finally {
      await tools.close();
    }
  } finally {
    await engine.close();
    fixture.home = "";
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);

// Stands in for the official CLI: ACP turns plus the session list/import/export commands.
const fakeOpenCode = `#!/usr/bin/env node
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const data = path.join(process.env.HOME, ".local", "share", "opencode");
const sessions = path.join(data, "sessions");
const file = (id) => path.join(sessions, id + ".json");
const read = (id) => JSON.parse(fs.readFileSync(file(id), "utf8"));
const write = (session) => {
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(file(session.info.id), JSON.stringify(session));
};
const [command, ...args] = process.argv.slice(2);

if (command === "session") {
  const [action, target] = args;
  if (action === "list") {
    const ids = fs.existsSync(sessions) ? fs.readdirSync(sessions).map((name) => name.slice(0, -5)) : [];
    console.log(JSON.stringify(ids.map((id) => ({ id, directory: process.cwd() })), null, 2));
  } else if (action === "import") {
    if (fs.existsSync(path.join(data, "store-unavailable"))) {
      console.error("Error: Failed to import session: database is locked");
      process.exit(1);
    }
    let session;
    try {
      session = JSON.parse(fs.readFileSync(target, "utf8"));
    } catch {
      console.error("SchemaError: Expected a valid JSON string");
      process.exit(1);
    }
    if (typeof session.info?.id !== "string") {
      console.error("Error: Failed to import session: Bad Request");
      process.exit(1);
    }
    write(session);
    console.log("Imported session: " + session.info.id);
  } else if (action === "export") {
    if (fs.existsSync(path.join(data, "slow-export"))) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000);
    }
    process.stdout.write(JSON.stringify(read(target), null, 2));
  }
} else if (command === "turn") {
  const [id, text, resume] = args;
  if (resume && !fs.existsSync(file(id))) {
    console.error("Session " + id + " not found");
    process.exit(1);
  }
  const session = fs.existsSync(file(id)) ? read(id) : { info: { id }, messages: [] };
  session.messages.push(text);
  if (text !== "no session") {
    write(session);
  }
  if (text === "wait for stop") {
    console.error("fixture ready");
    setInterval(() => {}, 1000);
    return;
  }
  for (const state of [".config/opencode", ".cache/opencode", ".local/state/opencode"]) {
    fs.writeFileSync(path.join(process.env.HOME, state, "probe"), "provider write");
  }
  console.log(JSON.stringify({
    credential: fs.readFileSync(path.join(data, "credential"), "utf8"),
    messages: session.messages,
    released: fs.existsSync("released"),
  }));
} else if (command === "acp") {
  const [sessionId, model] = args;
  const configOptions = [
    { id: "model", currentValue: model },
    { id: "mode", currentValue: "plan", options: [{ value: "plan" }] },
  ];
  let promptId;
  let released = false;
  const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    switch (method) {
      case "initialize":
        reply(id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
        break;
      case "session/new":
        assert.equal(fs.readFileSync(data + "/host-session", "utf8"), "host state");
        assert.equal(fs.existsSync(file(sessionId)), false);
        write({ info: { id: sessionId }, messages: [] });
        fs.writeFileSync(data + "/host-session", sessionId);
        reply(id, { sessionId, configOptions });
        break;
      case "session/resume":
        assert.equal(params.sessionId, sessionId);
        assert.deepEqual(read(sessionId).messages, ["Fixture turn"]);
        assert.equal(fs.readFileSync(data + "/host-session", "utf8"), "host state");
        reply(id, { sessionId, configOptions });
        break;
      case "session/set_config_option":
        reply(id, { configOptions });
        break;
      case "session/prompt": {
        assert.throws(() => fs.writeFileSync("forbidden", "write"), { code: "EROFS" });
        const session = read(sessionId);
        session.messages.push("Fixture turn");
        write(session);
        console.error("fixture ready");
        promptId = id;
        break;
      }
      case "fixture/release":
        released = true;
        break;
    }
    if (released && promptId !== undefined) {
      reply(promptId, { stopReason: "end_turn" });
      promptId = undefined;
    }
  });
}
`;

const installFakeOpenCode = async (home: string) => {
  const binary = join(home, ".local", "bin", "opencode");
  await mkdir(dirname(binary), { recursive: true });
  await writeFile(binary, fakeOpenCode, { mode: 0o700 });
  return binary;
};

const lockIsFree = (path: string) => spawnSync("flock", ["--nonblock", path, "true"]).status === 0;

it("restores only the conversation's OpenCode session over the current host login", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vibestar-opencode-sandbox-"));
  fixture.home = join(dir, "home");
  const data = join(fixture.home, ".local", "share", "opencode");
  const config = join(fixture.home, ".config", "opencode");
  const cache = join(fixture.home, ".cache", "opencode");
  const state = join(fixture.home, ".local", "state", "opencode");
  const codex = join(fixture.home, ".codex");
  for (const path of [join(data, "sessions"), config, cache, state, codex]) {
    await mkdir(path, { recursive: true });
  }

  await writeFile(join(data, "credential"), "first-login");
  const unrelated = JSON.stringify({ info: { id: "ses_host" }, messages: ["HOST_TRANSCRIPT"] });
  await writeFile(join(data, "sessions", "ses_host.json"), unrelated);
  const binary = await installFakeOpenCode(fixture.home);
  const engine = await createFixtureEngine(join(dir, "data"));
  let holder: ReturnType<typeof spawn> | undefined;

  try {
    const { repo } = await fixtureRepository(engine, dir);
    const task = await prepareFixtureTask(engine, repo, "opencode-sandbox");
    const scope = createHash("sha256").update(task.id).digest("hex");
    const storage = join(engine.root, "state", "opencode", "workspaces", scope);

    const start = async (text: string, resume = true) => {
      const invocation = await sandboxInvocation(
        engine.root,
        engine.db,
        task,
        {
          program: binary,
          args: ["turn", "ses_conversation", text],
          nativeSession: resume ? "ses_conversation" : undefined,
        },
        true,
        undefined,
        "opencode",
      );

      const args = invocation.args.join(" ");
      expect(args).toContain(data);
      expect(args).not.toContain(codex);
      expect(args).not.toContain(join(fixture.home, ".gemini"));
      return execute({ ...invocation, cwd: task.worktree_path });
    };

    const turn = async (text: string, resume = true) => {
      const output = await start(text, resume);
      expect(output.code, output.stderr).toBe(0);
      // The sandbox has fully shut down once its launcher reports completion.
      expect(lockIsFree(storage)).toBe(true);
      expect(lockIsFree(join(storage, "session"))).toBe(true);
      return JSON.parse(output.stdout) as {
        credential: string;
        messages: string[];
        released: boolean;
      };
    };

    expect(await turn("first", false)).toEqual({
      credential: "first-login",
      messages: ["first"],
      released: false,
    });

    const resumed = ["first"];
    for (let index = 0; index < 10; index++) {
      resumed.push(`resume ${index}`);
      expect((await turn(`resume ${index}`)).messages).toEqual(resumed);
    }

    await writeFile(join(data, "credential"), "second-login");

    expect(await turn("after login")).toEqual({
      credential: "second-login",
      messages: [...resumed, "after login"],
      released: false,
    });

    expect(await readdir(join(storage, "session"))).toEqual(["ses_conversation.json"]);

    const saved = await readFile(join(storage, "session", "ses_conversation.json"), "utf8");
    expect(saved).toContain("after login");
    expect(saved).not.toContain("HOST_TRANSCRIPT");
    expect(saved).not.toMatch(/first-login|second-login/);
    expect(await readdir(join(data, "sessions"))).toEqual(["ses_host.json"]);
    expect(await readFile(join(data, "credential"), "utf8")).toBe("second-login");
    for (const path of [config, cache, state]) {
      await expect(readFile(join(path, "probe"))).rejects.toMatchObject({ code: "ENOENT" });
    }

    // A previous sandbox still shutting down holds the session lock; the next turn waits for it.
    holder = spawn(
      "flock",
      [
        join(storage, "session"),
        "sh",
        "-c",
        'echo locked; read line; echo done > "$1"',
        "holder",
        join(task.worktree_path, "released"),
      ],
      { stdio: "pipe" },
    );

    await new Promise<void>((resolve, reject) => {
      holder!.once("error", reject);
      holder!.stdout!.once("data", () => resolve());
    });

    const waiting = start("after shutdown");
    holder.stdin!.end();
    const waited = await waiting;
    expect(waited.code, waited.stderr).toBe(0);
    expect(JSON.parse(waited.stdout)).toMatchObject({ released: true });

    await rm(state, { recursive: true });
    await symlink(join(engine.root, "logs"), state);

    const overlap = {
      kind: "isolation",
      message: "OpenCode state overlaps the Vibestar data directory.",
    };

    await expect(createLayout(engine.root)).rejects.toMatchObject(overlap);
    await expect(start("overlap")).rejects.toMatchObject(overlap);

    const freshRoot = join(dir, "fresh-data");
    await rm(state);
    await symlink(join(freshRoot, "logs"), state);
    await expect(createLayout(freshRoot)).rejects.toMatchObject(overlap);
  } finally {
    holder?.kill();
    await engine.close();
    fixture.home = "";
    await rm(dir, { recursive: true, force: true });
  }
}, 60000);

it("sets aside a saved OpenCode session that the CLI rejects instead of blocking the conversation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vibestar-opencode-rejected-"));
  fixture.home = join(dir, "home");
  const data = join(fixture.home, ".local", "share", "opencode");
  for (const path of [
    data,
    join(fixture.home, ".config", "opencode"),
    join(fixture.home, ".cache", "opencode"),
    join(fixture.home, ".local", "state", "opencode"),
  ]) {
    await mkdir(path, { recursive: true });
  }

  await writeFile(join(data, "credential"), "login");
  const binary = await installFakeOpenCode(fixture.home);
  const engine = await createFixtureEngine(join(dir, "data"));

  try {
    const { repo } = await fixtureRepository(engine, dir);
    const task = await prepareFixtureTask(engine, repo, "opencode-rejected");
    const scope = createHash("sha256").update(task.id).digest("hex");
    const saved = join(engine.root, "state", "opencode", "workspaces", scope, "session");

    const turn = async (id: string, text: string, resume = false) => {
      const invocation = await sandboxInvocation(
        engine.root,
        engine.db,
        task,
        {
          program: binary,
          args: ["turn", id, text, ...(resume ? ["resume"] : [])],
          nativeSession: resume ? id : undefined,
        },
        true,
        undefined,
        "opencode",
      );

      return execute({ ...invocation, cwd: task.worktree_path });
    };

    expect((await turn("ses_first", "first")).code).toBe(0);

    for (const [invalid, fresh] of [
      ["{ truncated", "ses_second"],
      ["{}", "ses_third"],
    ]) {
      await writeFile(join(saved, "ses_first.json"), invalid);

      const missing = await turn("ses_first", "resume", true);
      expect(missing.code).not.toBe(0);
      expect(missing.stderr).toContain("OpenCode rejected the saved session");
      expect(missing.stderr).toContain("Session ses_first not found");
      expect(await readFile(join(saved, "ses_first.json.rejected"), "utf8")).toBe(invalid);

      const recovered = await turn(fresh, "fresh");
      expect(recovered.code, recovered.stderr).toBe(0);
      expect(recovered.stderr).not.toContain("rejected");
      expect(JSON.parse(recovered.stdout)).toMatchObject({ messages: ["fresh"] });
      // A fresh thread abandons every earlier export, including the rejected one.
      expect(await readdir(saved)).toEqual([`${fresh}.json`]);

      const next = await turn(fresh, "next", true);
      expect(next.code, next.stderr).toBe(0);
      expect(JSON.parse(next.stdout)).toMatchObject({ messages: ["fresh", "next"] });
    }

    // After a context reset the next fresh thread starts without importing the saved transcript.
    const cleared = await turn("ses_third", "cleared");
    expect(cleared.code, cleared.stderr).toBe(0);
    expect(JSON.parse(cleared.stdout)).toMatchObject({ messages: ["cleared"] });
  } finally {
    await engine.close();
    fixture.home = "";
    await rm(dir, { recursive: true, force: true });
  }
}, 60000);

it("keeps a saved OpenCode session when its import fails for another reason", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vibestar-opencode-import-"));
  fixture.home = join(dir, "home");
  const data = join(fixture.home, ".local", "share", "opencode");
  for (const path of [
    data,
    join(fixture.home, ".config", "opencode"),
    join(fixture.home, ".cache", "opencode"),
    join(fixture.home, ".local", "state", "opencode"),
  ]) {
    await mkdir(path, { recursive: true });
  }

  await writeFile(join(data, "credential"), "login");
  const binary = await installFakeOpenCode(fixture.home);
  const engine = await createFixtureEngine(join(dir, "data"));

  try {
    const { repo } = await fixtureRepository(engine, dir);
    const task = await prepareFixtureTask(engine, repo, "opencode-import");
    const scope = createHash("sha256").update(task.id).digest("hex");
    const saved = join(engine.root, "state", "opencode", "workspaces", scope, "session");

    const turn = async (
      id: string,
      text: string,
      resume = false,
      native = resume ? id : undefined,
    ) => {
      const invocation = await sandboxInvocation(
        engine.root,
        engine.db,
        task,
        {
          program: binary,
          args: ["turn", id, text, ...(resume ? ["resume"] : [])],
          nativeSession: native,
        },
        true,
        undefined,
        "opencode",
      );

      return execute({ ...invocation, cwd: task.worktree_path });
    };

    expect((await turn("ses_first", "first")).code).toBe(0);
    const export_ = await readFile(join(saved, "ses_first.json"), "utf8");
    await writeFile(join(data, "store-unavailable"), "");

    const blocked = await turn("ses_first", "blocked", true);
    expect(blocked.code).not.toBe(0);
    expect(blocked.stderr).toContain("database is locked");
    expect(blocked.stderr).toContain("OpenCode could not import the saved session");
    expect(blocked.stderr).not.toContain("rejected");
    expect(await readdir(saved)).toEqual(["ses_first.json"]);
    expect(await readFile(join(saved, "ses_first.json"), "utf8")).toBe(export_);

    await rm(join(data, "store-unavailable"));
    const resumed = await turn("ses_first", "again", true);
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(JSON.parse(resumed.stdout)).toMatchObject({ messages: ["first", "again"] });
    const kept = await readFile(join(saved, "ses_first.json"), "utf8");

    // The saved export changes only when the turn used the session it was meant to.
    const switched = await turn("ses_other", "switched", false, "ses_first");
    expect(switched.code).not.toBe(0);
    expect(switched.stderr).toContain("OpenCode started a different session");

    const empty = await turn("ses_first", "no session", false, "ses_missing");
    expect(empty.code).not.toBe(0);
    expect(empty.stderr).toContain("OpenCode finished without a session to save");
    expect(await readdir(saved)).toEqual(["ses_first.json"]);
    expect(await readFile(join(saved, "ses_first.json"), "utf8")).toBe(kept);

    // Stop interrupts OpenCode, and a slow export still finishes before the sandbox is killed.
    await writeFile(join(data, "slow-export"), "");
    const controller = new AbortController();

    const stopped = await sandboxInvocation(
      engine.root,
      engine.db,
      task,
      {
        program: binary,
        args: ["turn", "ses_first", "wait for stop", "resume"],
        nativeSession: "ses_first",
      },
      true,
      undefined,
      "opencode",
    );

    await execute({
      ...stopped,
      cwd: task.worktree_path,
      signal: controller.signal,
      onLine: (stream, line) => {
        if (stream === "stderr" && line === "fixture ready") {
          controller.abort();
        }
      },
    }).catch(() => undefined);

    expect(JSON.parse(await readFile(join(saved, "ses_first.json"), "utf8"))).toMatchObject({
      messages: ["first", "again", "wait for stop"],
    });
  } finally {
    await engine.close();
    fixture.home = "";
    await rm(dir, { recursive: true, force: true });
  }
}, 60000);

it("reports an OpenCode turn finished only after its sandbox releases the conversation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vibestar-opencode-shutdown-"));
  fixture.home = join(dir, "home");
  await mkdir(join(fixture.home, ".local", "share", "opencode"), { recursive: true });
  const binary = await installFakeOpenCode(fixture.home);
  const bin = join(dir, "bin");
  await mkdir(bin);

  // Like Bubblewrap with a PID namespace: the monitor exits while the sandbox init is still tearing down.
  await writeFile(
    join(bin, "bwrap"),
    `#!/bin/sh
mkfifo "$0.ready"
setsid sh -c 'echo > "$1"; exec sleep 1' teardown "$0.ready" </dev/null >/dev/null 2>&1 &
read _ < "$0.ready"
exit 0
`,
    {
      mode: 0o700,
    },
  );

  const engine = await createFixtureEngine(join(dir, "data"));

  try {
    const { repo } = await fixtureRepository(engine, dir);
    const task = await prepareFixtureTask(engine, repo, "opencode-shutdown");
    const scope = createHash("sha256").update(task.id).digest("hex");
    const storage = join(engine.root, "state", "opencode", "workspaces", scope);

    const invocation = await sandboxInvocation(
      engine.root,
      engine.db,
      task,
      { program: binary, args: ["turn", "ses_conversation", "turn"] },
      true,
      undefined,
      "opencode",
    );

    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    const output = await execute({ ...invocation, cwd: task.worktree_path });
    expect(output.code, output.stderr).toBe(0);
    expect(lockIsFree(join(storage, "session"))).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    await engine.close();
    fixture.home = "";
    await rm(dir, { recursive: true, force: true });
  }
});

const signal = () => {
  let resolve = () => {};

  const promise = new Promise<void>((done) => {
    resolve = done;
  });

  return { promise, resolve };
};

it("overlaps OpenCode Viber and team sandboxes and resumes each private native session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vibestar-opencode-concurrent-"));
  fixture.home = join(dir, "home");
  const data = join(fixture.home, ".local", "share", "opencode");
  await mkdir(data, { recursive: true });
  await writeFile(join(data, "host-session"), "host state");
  const binary = await installFakeOpenCode(fixture.home);
  const engine = await createFixtureEngine(join(dir, "data"));
  const release = signal();
  const setup: Promise<unknown>[] = [];
  const active: Promise<unknown>[] = [];

  try {
    const model = "opencode-go/fixture";

    const viber = async (profileId: string) => {
      const session = engine.viberSessions.store.create({
        request_id: randomUUID(),
        profile_id: profileId,
        selection: { provider: "opencode", model, effort: "default" },
      });

      const cwd = await engine.viberSessions.prepareWorkspace(session.id, session.profile_id);
      return prepare(engine.viberSessions.store.workspace(session.id), cwd, session.id);
    };

    // Team participants run in their own workspace without a Viber session.
    const { repo } = await fixtureRepository(engine, dir);

    const team = async (id: string) => {
      const workspace = await prepareFixtureTask(engine, repo, id);
      return prepare(workspace, workspace.worktree_path);
    };

    const prepare = (workspace: WorkspaceAssignment, cwd: string, sessionId?: string) => {
      const nativeId = `ses_${randomUUID().replaceAll("-", "")}`;

      const launch = async (threadId?: string) => {
        const acp = openCodeAcpConversation({
          runId: randomUUID(),
          cwd,
          stage: 0,
          access: "read-only",
          config: { model, effort: "default", timeout_secs: 10 },
          prompt: "Fixture turn",
          conversation: { threadId },
          schema: {},
          schemaPath: "",
        });

        const invocation = await sandboxInvocation(
          engine.root,
          engine.db,
          workspace,
          {
            program: binary,
            args: ["acp", nativeId, model],
            nativeSession: threadId,
            inputProtocol: {
              ...acp.inputProtocol,
              start: (send, end) => {
                acp.inputProtocol.start(send, end);
                void release.promise.then(() => send({ method: "fixture/release" }));
              },
            },
          },
          true,
          undefined,
          "opencode",
          cwd,
          [],
          sessionId,
        );

        const ready = signal();
        const confirmed: string[] = [];

        const done = execute({
          ...invocation,
          cwd,
          timeoutMs: 10000,
          onLine: (stream, line) => {
            if (stream === "stderr" && line === "fixture ready") {
              ready.resolve();
            } else if (stream === "stdout") {
              const id = acp.conversationId(JSON.parse(line));
              if (id) {
                confirmed.push(id);
              }
            }
          },
        });

        // Observe rejections at once; assertions below still await the original promise.
        done.catch(() => {});
        active.push(done);
        return {
          ready: ready.promise,
          done,
          confirmed,
          nativeId,
          store: invocation.nativeSessionStore!,
        };
      };

      return (threadId?: string) => {
        const started = launch(threadId);
        setup.push(started);
        return started;
      };
    };

    const starters = await Promise.all([
      viber(testProfileIds.implementer),
      viber(testProfileIds.reviewer),
      team("opencode-team-a"),
      team("opencode-team-b"),
    ]);

    const runs = await Promise.all(starters.map((start) => start()));

    await Promise.all(
      runs.map(({ ready, done }) =>
        Promise.race([
          ready,
          done.then((result) => {
            throw new Error(`Sandbox exited before reaching the prompt: ${result.stderr}`);
          }),
        ]),
      ),
    );

    const duplicate = await starters[0]();
    const busy = await duplicate.done;
    expect(busy.code).not.toBe(0);
    expect(busy.stderr).toContain("OpenCode session storage is already in use");
    expect(duplicate.confirmed).toEqual([]);

    release.resolve();
    for (const run of runs) {
      const result = await run.done;
      expect(result.code, result.stderr).toBe(0);
      expect(run.confirmed).toEqual([run.nativeId]);
    }

    // Each conversation resumes immediately after its previous sandbox exits.
    const resumed = await Promise.all(starters.map((start, index) => start(runs[index].nativeId)));

    for (const run of resumed) {
      const result = await run.done;
      expect(result.code, result.stderr).toBe(0);
      expect(run.confirmed).toEqual([run.nativeId]);
    }

    // The runner accepts a turn only when the session ACP reported is the one that was saved.
    for (const [index, run] of resumed.entries()) {
      expect(await openCodeSessionSaved(run.store, run.nativeId)).toBe(true);
      const other = resumed[(index + 1) % resumed.length].nativeId;
      expect(await openCodeSessionSaved(run.store, other)).toBe(false);
    }

    expect(await openCodeSessionSaved(resumed[0].store, "../ses_escape")).toBe(false);

    expect(await readFile(join(data, "host-session"), "utf8")).toBe("host state");
    await expect(readdir(join(data, "sessions"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    release.resolve();
    await Promise.allSettled(setup);
    await Promise.allSettled(active);
    await engine.close();
    fixture.home = "";
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

it("discards discovery provider writes after process failure and cancellation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vibestar-opencode-probe-"));
  fixture.home = join(dir, "home");
  const binary = join(fixture.home, ".local", "bin", "opencode");
  const data = join(fixture.home, ".local", "share", "opencode");
  const cwd = join(dir, "protected");

  try {
    await mkdir(join(fixture.home, ".local", "bin"), { recursive: true });
    await mkdir(data, { recursive: true });
    await mkdir(cwd);
    await writeFile(join(data, "catalog"), "signed-in-model");

    await writeFile(
      binary,
      `#!/bin/sh
set -eu
[ "$PWD" = /tmp ]
cat "$HOME/.local/share/opencode/catalog"
echo pending > "$HOME/.local/share/opencode/session"
echo started
if [ "$1" = abort ]; then
  sleep 30
fi
exit 7
`,
      { mode: 0o700 },
    );

    const failed = await execute({ ...(await openCodeProbeInvocation(cwd, ["fail"])), cwd });
    expect(failed.code, failed.stderr).toBe(7);
    expect(failed.stdout).toContain("signed-in-model");
    await expect(readFile(join(data, "session"))).rejects.toMatchObject({ code: "ENOENT" });

    const controller = new AbortController();
    const interrupted = await openCodeProbeInvocation(cwd, ["abort"]);

    await expect(
      execute({
        ...interrupted,
        cwd,
        signal: controller.signal,
        timeoutMs: 5000,
        onLine: (stream, line) => {
          if (stream === "stdout" && line.includes("started")) {
            controller.abort();
          }
        },
      }),
    ).rejects.toMatchObject({ kind: "cancelled" });

    await expect(readFile(join(data, "session"))).rejects.toMatchObject({ code: "ENOENT" });

    await rm(binary);
    await symlink("/bin/sh", binary);
    const aliased = await openCodeProbeInvocation(cwd, ["-c", "pwd"]);
    const aliasResult = await execute({ ...aliased, cwd });
    expect(aliasResult.code, aliasResult.stderr).toBe(0);
    expect(aliasResult.stdout.trim()).toBe("/tmp");
  } finally {
    fixture.home = "";
    await rm(dir, { recursive: true, force: true });
  }
});

it("stops OpenCode probe preparation at the detection deadline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vibestar-opencode-stall-"));
  const bin = join(dir, "bin");
  await mkdir(bin);
  // A lookup that never answers, such as one blocked on an unresponsive filesystem.
  await writeFile(join(bin, "which"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o700 });

  try {
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    const started = Date.now();

    await expect(openCodeProbeInvocation(dir, ["--version"], started + 500)).rejects.toMatchObject({
      kind: "timeout",
    });

    // The interrupted lookup is reaped within the runner's kill grace period.
    expect(Date.now() - started).toBeLessThan(5000);
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});
