import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { Engine } from "../../../apps/core/execution/engine";
import { CodexProvider } from "../../../apps/core/execution/providers/codex/codex";
import type { AgentRunRequest } from "../../../apps/core/execution/providers/contracts";
import { Rpc } from "../../../apps/core/rpc";
import { redact } from "../../../apps/core/execution/runtime/process";
import type { ViberMessage, ViberSession } from "../../../apps/core/vibers/contracts";
import { createTestProfiles, testProfileIds } from "../../helpers/viber-fixtures";
import { detectFixtureProvider } from "../../helpers/fixtures";
import { defined } from "../../helpers/defined";
import { nativeToolHeaders } from "../../helpers/native-tools";

const profileId = testProfileIds.implementer;
// No credential prefix, so only Secret Card masking can hide it.
const secret = "sv-Unique-Value-93715";

const selection = {
  provider: "codex",
  model: "next-model",
  effort: "high",
  permission_mode: "full",
} as const;

type Call = { name: string; arguments: unknown };

const call = (name: string, args: unknown = {}): Call => ({ name, arguments: args });

const requestSecret = call("request_secret", {
  reason: "The deploy CLI needs the demo API key.",
  env_var: "DEMO_API_KEY",
});

const printSecret = call("run_workspace_command", {
  script: 'printf "%s" "$DEMO_API_KEY" | wc -c; echo "value=$DEMO_API_KEY"',
});

/** Calls native tools in order and replies with their JSON results. */
class ToolScriptProvider extends CodexProvider {
  detect = detectFixtureProvider;

  script: Call[] = [];

  invocation = (request: AgentRunRequest) => ({
    program: process.execPath,
    input: "",
    args: [
      "-e",
      `
      const { request } = require("node:http");
      const read = (payload) => new Promise((resolve, reject) => {
        const operation = request({socketPath: ${JSON.stringify(request.nativeTools?.args[1])}, method: "POST", path: "/", headers: ${nativeToolHeaders(request.nativeTools)}}, response => {
          let text = "";
          response.on("data", chunk => { text += chunk; });
          response.on("end", () => resolve(JSON.parse(text)));
        });
        operation.on("error", reject);
        operation.end(JSON.stringify(payload));
      });
      const run = async () => {
        const log = (data) => console.log(JSON.stringify(data));
        log({ type: "thread.started", thread_id: ${JSON.stringify(request.conversation?.threadId ?? request.runId)} });
        const results = [];
        for (const entry of ${JSON.stringify(this.script)}) {
          results.push(await read(entry));
        }
        log({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(results) } });
        log({ type: "turn.completed" });
      };
      run().catch(() => { process.exitCode = 1; });
      `,
    ],
  });
}

let directory: string;
let engine: Engine;
let rpc: Rpc;
let provider: ToolScriptProvider;
let session: ViberSession;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "vibestar-secrets-"));
  provider = new ToolScriptProvider();
  engine = await Engine.create(directory, () => provider);
  rpc = new Rpc(engine);
  createTestProfiles(engine.db);

  session = engine.viberSessions.store.create({
    profile_id: profileId,
    request_id: randomUUID(),
    selection,
  });
});

afterEach(async () => {
  await rpc.close();
  await engine.close();
  await rm(directory, { recursive: true, force: true });
});

const send = (script: Call[]) => {
  provider.script = script;
  return engine.viberSessions.send({
    session_id: session.id,
    profile_id: profileId,
    request_id: randomUUID(),
    content: "Deploy the demo.",
    history_ids: [],
  });
};

const detail = () => engine.viberSessions.detail(session.id, profileId);

const finished = async (message: ViberMessage) => {
  await expect
    .poll(() => detail().messages.find(({ id }) => id === message.id)?.status)
    .toBe("completed");

  const reply = defined(detail().messages.at(-1), "assistant reply");
  return JSON.parse(reply.content) as { ok: boolean; result: Record<string, unknown> }[];
};

const pendingSecret = async () => {
  await expect.poll(() => detail().secret_requests.length).toBe(1);
  return defined(detail().secret_requests[0], "secret request");
};

const respond = (requestId: string, value?: string) =>
  rpc.call("viber.secret.respond", {
    session_id: session.id,
    request_id: requestId,
    ...(value === undefined ? {} : { secret: value }),
  });

const filesContaining = async (root: string, needle: string): Promise<string[]> => {
  const matches: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) {
      const path = join(entry.parentPath, entry.name);
      if ((await readFile(path)).includes(needle)) {
        matches.push(path);
      }
    }
  }

  return matches;
};

it("pauses for the Secret Card, injects the value into commands, and never exposes or stores it", async () => {
  const message = send([
    requestSecret,
    call("prepare_workspace", { new_project: "secret-demo" }),
    printSecret,
  ]);

  const request = await pendingSecret();
  expect(request).toMatchObject({ env_var: "DEMO_API_KEY", reason: expect.any(String) });
  expect(await respond(request.id, secret)).toBeNull();

  const results = await finished(message);
  expect(results[0]).toEqual({ ok: true, result: { provided: true, env_var: "DEMO_API_KEY" } });
  const output = String(results[2]?.result.stdout);
  expect(output).toContain(String(secret.length));
  expect(output).toContain("value=[REDACTED]");
  expect(detail().secret_requests).toEqual([]);

  // The value belongs to the turn that requested it and is released when that turn ends.
  expect(redact(secret)).toBe(secret);
  const next = await finished(send([printSecret]));
  expect(String(next[0]?.result.stdout)).toMatch(/^\s*0\s*\nvalue=\n$/);

  const rows = engine.db
    .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'")
    .flatMap(({ name }) => engine.db.all(`SELECT * FROM "${name}"`));

  expect(JSON.stringify(rows)).not.toContain(secret);
  expect(JSON.stringify(detail())).not.toContain(secret);
  await rpc.close();
  await engine.close();
  expect(await filesContaining(directory, secret)).toEqual([]);
  engine = await Engine.create(directory, () => provider);
  rpc = new Rpc(engine);
});

it("tells the Viber the request was denied without setting the variable", async () => {
  const message = send([requestSecret, call("prepare_workspace", { new_project: "deny-demo" })]);
  const request = await pendingSecret();

  await respond(request.id);

  expect((await finished(message))[0]).toEqual({ ok: true, result: { denied: true } });
  expect(detail().secret_requests).toEqual([]);
  await expect(respond(request.id, secret)).rejects.toThrow("no longer pending");
});

it("denies and removes the card when the turn is stopped", async () => {
  send([requestSecret]);
  const request = await pendingSecret();

  await rpc.call("viber.session.cancel", { session_id: session.id, profile_id: profileId });

  expect(detail().secret_requests).toEqual([]);
  await expect(respond(request.id, secret)).rejects.toThrow("no longer pending");
});

it("rejects reserved environment variable names before showing a card", async () => {
  const results = await finished(
    send([
      call("request_secret", { reason: "Needs a loader.", env_var: "LD_PRELOAD" }),
      call("request_secret", { reason: "Needs a path.", env_var: "PATH" }),
      call("request_secret", { reason: "Needs a key.", env_var: "api_key" }),
    ]),
  );

  expect(results.map(({ ok }) => ok)).toEqual([false, false, false]);
  expect(detail().secret_requests).toEqual([]);
});
