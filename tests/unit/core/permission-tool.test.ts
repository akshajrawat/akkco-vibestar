import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PermissionBroker } from "../../../apps/core/execution/permissions/broker";
import {
  classifyToolCall,
  claudePermissionTool,
  commandAuthorizer,
  extractToolPaths,
  PermissionRunContext,
} from "../../../apps/core/execution/permissions/tool";
import { Database } from "../../../apps/core/storage/database";
import { defined } from "../../helpers/defined";

const dirs: string[] = [];
const dbs: Database[] = [];

const createBroker = async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "vibestar-perm-tool-")));
  dirs.push(dir);
  const workspace = join(dir, "workspace");
  await mkdir(workspace);
  const db = await Database.open(":memory:");
  dbs.push(db);

  const broker = new PermissionBroker(
    db,
    dir,
    () => {},
    () => {},
  );

  return { dir, workspace, broker };
};

afterEach(async () => {
  for (const db of dbs.splice(0)) {
    db.close();
  }

  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("extractToolPaths and classifyToolCall", () => {
  it("extracts and deduplicates paths across supported keys, files, and ACP locations", () => {
    const paths = extractToolPaths(
      {
        file_path: "src/a.ts",
        filePath: "src/a.ts",
        AbsolutePath: "/repo/src/b.ts",
        grantRoot: "/repo",
        files: ["src/c.ts", { path: "src/b.ts" }, { path: "   " }],
      },
      [{ path: "/repo/src/b.ts" }, { path: "/repo/src/d.ts" }],
    );

    expect(paths).toEqual([
      "src/a.ts",
      "/repo/src/b.ts",
      "/repo",
      "src/c.ts",
      "src/b.ts",
      "/repo/src/d.ts",
    ]);
  });

  it("classifies read, edit, command, and external tools and extracts commands", () => {
    expect(classifyToolCall("Read", { file_path: "README.md" })).toEqual({
      kind: "read",
      paths: ["README.md"],
    });

    expect(classifyToolCall("replace_file_content", { TargetFile: "app.ts" })).toEqual({
      kind: "edit",
      paths: ["app.ts"],
    });

    expect(
      classifyToolCall(
        "run_command",
        { CommandLine: "npm test", Cwd: "packages/app" },
        undefined,
        "Run tests",
      ),
    ).toEqual({
      kind: "command",
      command: "npm test",
      cwd: "packages/app",
      paths: [],
      summary: "Run tests",
    });

    // A title is display text, so an execute call without a structured command has none.
    expect(classifyToolCall("custom_cmd", {}, "execute", "git status")).toEqual({
      kind: "command",
      paths: [],
      summary: "git status",
    });

    for (const kind of ["delete", "move"]) {
      expect(classifyToolCall("fs", { path: "a.ts" }, kind).kind).toBe("edit");
    }

    expect(classifyToolCall("WebFetch", { url: "https://example.com" })).toEqual({
      kind: "external",
      paths: [],
    });
  });
});

describe("claudePermissionTool and commandAuthorizer", () => {
  it("denies when no active PermissionRunContext binding exists", async () => {
    const { broker } = await createBroker();
    const context = new PermissionRunContext();
    const tool = claudePermissionTool(broker, context);
    const signal = new AbortController().signal;

    await expect(
      tool.run({ tool_name: "Bash", input: { command: "npm test" } }, signal),
    ).resolves.toEqual({
      behavior: "deny",
      message: "No active permission context for this turn.",
    });

    const authorize = commandAuthorizer(broker, context);

    await expect(authorize("npm test", process.cwd(), signal)).rejects.toMatchObject({
      kind: "permission",
      message: "No active permission context for this turn.",
    });
  });

  it("never passes allow-always rules back to Claude and respects denials and turn-captured modes", async () => {
    const { workspace, broker } = await createBroker();
    const context = new PermissionRunContext();
    const sessionId = randomUUID();
    const turnController = new AbortController();

    const bindTurn = (mode: "supervised" | "full") =>
      context.bind({
        sessionId,
        runId: "run-1",
        cwd: workspace,
        workspaceRoots: [workspace],
        mode,
        signal: turnController.signal,
      });

    bindTurn("supervised");

    const tool = claudePermissionTool(broker, context);
    const toolSignal = new AbortController().signal;

    // Even when user responds allow_always, claudePermissionTool returns only { behavior: "allow", updatedInput }
    const input = { command: "npm test" };
    const allowPromise = tool.run({ tool_name: "Bash", input }, toolSignal);
    await vi.waitFor(() => expect(broker.list(sessionId)).toHaveLength(1));
    broker.respond({ sessionId }, defined(broker.list(sessionId)[0], "req").id, "allow_always");

    const response = await allowPromise;
    expect(response).toEqual({ behavior: "allow", updatedInput: input });
    expect(response).not.toHaveProperty("updatedPermissions");

    // Denied commandAuthorizer call throws AdeError("permission")
    const authorize = commandAuthorizer(broker, context);
    const authPromise = authorize("npm run build", workspace, toolSignal);
    await vi.waitFor(() => expect(broker.list(sessionId)).toHaveLength(1));
    broker.respond({ sessionId }, defined(broker.list(sessionId)[0], "auth req").id, "deny");

    await expect(authPromise).rejects.toMatchObject({ kind: "permission" });

    // A turn bound in full mode allows commandAuthorizer without prompting
    bindTurn("full");
    await expect(authorize("npm run build", workspace, toolSignal)).resolves.toBeUndefined();
    expect(broker.list(sessionId)).toEqual([]);

    // Aborting turn signal fails closed on pending request
    bindTurn("supervised");

    const abortedCall = tool.run(
      { tool_name: "Bash", input: { command: "npm run lint" } },
      toolSignal,
    );

    await vi.waitFor(() => expect(broker.list(sessionId)).toHaveLength(1));
    turnController.abort();
    await expect(abortedCall).resolves.toMatchObject({ behavior: "deny" });
  });

  it("auto-approves workspace edits in edits mode, prompts for Bash, and settles on tool signal abort", async () => {
    const { workspace, broker } = await createBroker();
    const context = new PermissionRunContext();
    const sessionId = randomUUID();
    const turnController = new AbortController();

    context.bind({
      sessionId,
      runId: "run-edits",
      cwd: workspace,
      workspaceRoots: [workspace],
      mode: "edits",
      signal: turnController.signal,
    });

    const tool = claudePermissionTool(broker, context);
    const activeSignal = new AbortController().signal;

    // In edits mode, workspace Edit is approved without prompting, while Bash prompts
    await expect(
      tool.run({ tool_name: "Edit", input: { file_path: "src/app.ts" } }, activeSignal),
    ).resolves.toEqual({
      behavior: "allow",
      updatedInput: { file_path: "src/app.ts" },
    });

    expect(broker.list(sessionId)).toEqual([]);

    const callController = new AbortController();

    const bashPrompt = tool.run(
      { tool_name: "Bash", input: { command: "npm test" } },
      callController.signal,
    );

    await vi.waitFor(() => expect(broker.list(sessionId)).toHaveLength(1));
    callController.abort();
    await expect(bashPrompt).resolves.toMatchObject({ behavior: "deny" });
    expect(broker.list(sessionId)).toEqual([]);
  });
});
