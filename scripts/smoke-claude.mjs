import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const core = fileURLToPath(new URL("../out/core/core.cjs", import.meta.url));

await access(core).catch(() => {
  throw new Error("Build Vibestar Core before running the live Claude smoke.");
});

const root = await mkdtemp(join(tmpdir(), "vibestar-claude-smoke-"));

const child = spawn(process.execPath, [core], {
  stdio: ["pipe", "pipe", "inherit"],
  env: { ...process.env, VIBESTAR_HOME: root },
});

const closed = once(child, "close");
const lines = createInterface({ input: child.stdout });
const pending = new Map();
const events = [];

lines.on("line", (line) => {
  const frame = JSON.parse(line);
  const request = pending.get(frame.id);
  if (request) {
    if (frame.error) {
      request.reject(new Error(frame.error.message));
    } else {
      request.resolve(frame.result);
    }
  } else if (frame.event === "utility.event") {
    events.push(frame);
  }
});

const call = async (method, params = {}) => {
  const id = randomUUID();
  let timer;
  try {
    return await Promise.race([
      new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
      }),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${method}.`)), 45000);
      }),
      closed.then(() => {
        throw new Error("Vibestar Core exited before responding.");
      }),
    ]);
  } finally {
    clearTimeout(timer);
    pending.delete(id);
  }
};

try {
  const providers = await call("providers.detect");
  const claude = providers.find((provider) => provider.provider === "claude");
  assert.equal(claude?.claudeAuth?.mode, "api_key", "Select Claude API key to run the live smoke.");
  assert.ok(claude.connected, claude.error ?? "Claude Code provider unavailable.");
  const model = claude.models.find((entry) => entry.id === "claude-haiku-5-5");
  assert.ok(model, "The Claude picker did not offer the pinned Haiku 5.5 model.");
  const selection = { provider: "claude", model: model.id, effort: "low" };
  const profile_id = randomUUID();

  await call("profile.save", {
    profile: {
      id: profile_id,
      revision: 1,
      name: "Claude smoke",
      execution: {
        ...selection,
        timeout_secs: 90,
        access: "workspace-write",
        output: "conversation",
      },
    },
    expected_revision: null,
  });

  const session = await call("viber.session.create", {
    profile_id,
    request_id: randomUUID(),
    selection,
  });

  const scope = { profile_id, session_id: session.id };

  const send = async (content, expected) => {
    const request_id = randomUUID();
    await call("viber.session.send", { ...scope, request_id, content, history_ids: [] });
    const deadline = Date.now() + 95000;
    while (Date.now() < deadline) {
      const detail = await call("viber.session.detail", scope);
      const turn = detail.messages.find((message) => message.id === request_id);
      if (turn?.status === "completed") {
        const answer = detail.messages.at(-1);
        assert.equal(answer.role, "assistant");

        assert.ok(
          answer.content.includes(expected),
          "Claude response did not contain the expected marker.",
        );

        return detail.session.threads.claude.thread_id;
      }

      if (turn && turn.status !== "pending") {
        throw new Error(turn.error ?? `Claude turn ended with status ${turn.status}.`);
      }

      await delay(250);
    }

    throw new Error("Claude did not finish the smoke turn before its deadline.");
  };

  const marker = `vibestar-${randomUUID()}`;

  const initial = await send(
    `Use the Write tool to save the exact text ${marker} to smoke.txt in the current workspace. Then reply with that text.`,
    marker,
  );

  assert.ok(initial, "Claude did not report a native session ID.");

  assert.ok(
    events.some((event) => event.kind === "run.started" && event.data?.model === model.id),
    "Claude Code did not start with the pinned model.",
  );

  assert.ok(events.some((event) => event.kind === "message" && event.data?.text_delta));

  assert.ok(
    events.some(
      (event, index) =>
        event.kind === "command.started" &&
        event.data?.tool === "Write" &&
        typeof event.data.call_id === "string" &&
        events
          .slice(index + 1)
          .some(
            (finished) =>
              finished.run_id === event.run_id &&
              finished.kind === "command.finished" &&
              finished.data?.call_id === event.data.call_id &&
              finished.data.status === "completed",
          ),
    ),
    "Claude did not complete a Write tool call.",
  );

  const file = await call("viber.session.inspect", { ...scope, path: "smoke.txt" });
  assert.equal(file.text, marker, "Claude did not write the exact marker to smoke.txt.");

  const resumed = await send(
    "Repeat the exact text I asked you to save in the previous turn. Do not read the file. " +
      "First call the Vibestar run_shell tool with the exact script: " +
      "test ! -e /tmp/vibestar-claude && printf mediated-shell-ok",
    marker,
  );

  assert.equal(resumed, initial);

  const shell = events.find(
    (event) => event.kind === "command.started" && event.data?.tool === "mcp__vibestar__run_shell",
  );

  assert.ok(shell, "Claude did not call the mediated workspace shell.");

  assert.ok(
    events.some(
      (event) =>
        event.kind === "command.finished" &&
        event.run_id === shell.run_id &&
        event.data?.call_id === shell.data.call_id &&
        event.data.status === "completed",
    ),
    "Claude did not complete the mediated workspace shell call.",
  );

  console.log(
    "Claude Code sign-in, streaming, workspace write, mediated shell, and native session resume passed.",
  );
} finally {
  child.stdin.end();
  const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
  try {
    await closed;
  } finally {
    clearTimeout(timeout);
    lines.close();
    await rm(root, { recursive: true, force: true });
  }
}
