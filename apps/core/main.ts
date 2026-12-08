import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";

import { z } from "zod";

import { Engine } from "./execution/engine";
import { runClaudeToolPolicy, runClaudeWorker } from "./execution/providers/claude/claude-worker";
import { Rpc } from "./rpc";
import { AdeError } from "./domain";
import { redact } from "./execution/runtime/process";
import { rpcLineMaxBytes } from "./rpc/validation";
import { systemTimezone } from "./runtime/timezone";

const main = async () => {
  // A Windows desktop passes its zone because WSL distributions often keep UTC.
  if (process.env.VIBESTAR_TIMEZONE) {
    process.env.TZ = await systemTimezone(process.env.VIBESTAR_TIMEZONE);
  }

  const build = createHash("sha256")
    .update(await readFile(__filename))
    .digest("hex");

  const engine = await Engine.create(
    process.env.VIBESTAR_HOME || join(homedir(), ".akkco-vibestar"),
  );

  const rpc = new Rpc(engine);
  engine.on("event", (event) => process.stdout.write(`${JSON.stringify(event)}\n`));

  let stopping = false;

  const stop = async () => {
    if (stopping) {
      return;
    }

    stopping = true;
    engine.beginShutdown();
    await rpc.close();
    await engine.close();
    process.exit(0);
  };

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => void stop());
  }

  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

  const requestSchema = z.object({
    id: z.string().uuid(),
    method: z.string().max(100),
    params: z.unknown(),
  });

  lines.on("line", (line) => {
    if (Buffer.byteLength(line, "utf8") > rpcLineMaxBytes) {
      return;
    }

    void (async () => {
      let request: z.infer<typeof requestSchema> | undefined;
      try {
        request = requestSchema.parse(JSON.parse(line));
        let result: unknown;
        if (request.method === "core.info") {
          result = {
            build,
            protocol: 3,
            viber_conversations: 1,
            viber_sessions: 3,
            viber_teams: 2,
            shared_computer: 1,
            runtime_restart: 1,
            notification_preferences: 1,
          };
        } else if (request.method === "core.prepareRestart") {
          engine.prepareRuntimeRestart();
          result = { ready: true };
        } else {
          result = await rpc.call(request.method, request.params);
        }

        process.stdout.write(`${JSON.stringify({ id: request.id, result })}\n`);
      } catch (e) {
        process.stdout.write(
          `${JSON.stringify({ id: request?.id, error: { kind: e instanceof AdeError ? e.kind : "operation_failed", context: e instanceof AdeError ? e.context : undefined, message: redact(e instanceof Error ? e.message : String(e)), technical: redact(e instanceof Error ? e.stack || e.message : String(e)) } })}\n`,
        );
      }
    })();
  });

  lines.on("close", () => void stop());
};

const claudeWorker = process.argv[2] === "--claude-agent";
const claudeToolPolicy = process.argv[2] === "--claude-tool-policy";
const start = claudeToolPolicy ? runClaudeToolPolicy : claudeWorker ? runClaudeWorker : main;

void start().catch((e) => {
  const claudeDiagnostic =
    e instanceof AdeError &&
    (e.kind === "provider_unavailable" || e.kind === "authentication" || e.kind === "output_limit")
      ? e.message
      : "Claude Code could not complete the request.";

  process.stderr.write(
    claudeToolPolicy
      ? "Claude Code tool policy could not validate the request.\n"
      : claudeWorker
        ? `${claudeDiagnostic}\n`
        : `${redact(String(e))}\n`,
  );

  process.exit(claudeToolPolicy ? 2 : 1);
});
