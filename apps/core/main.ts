import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";

import { z } from "zod";

import { Engine } from "./execution/engine";
import { runClaudeToolPolicy, runClaudeWorker } from "./execution/providers/claude/claude-worker";
import { Rpc } from "./rpc";
import { AdeError, defaultSettings } from "./domain";
import { dataRootChoice, chooseDataRoot } from "./storage/bootstrap";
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

  const bootstrap = await dataRootChoice();
  let engine: Engine | undefined;
  let rpc: Rpc | undefined;
  let initializing: Promise<void> | undefined;
  let choosing = false;

  const start = (root: string) => {
    if (initializing) {
      return initializing;
    }

    initializing = (async () => {
      engine = await Engine.create(root);
      rpc = new Rpc(engine);
      engine.on("event", (event) => process.stdout.write(`${JSON.stringify(event)}\n`));
    })().finally(() => {
      initializing = undefined;
    });

    return initializing;
  };

  if (!bootstrap.migration) {
    await start(bootstrap.root);
  }

  let stopping = false;

  const stop = async () => {
    if (stopping) {
      return;
    }

    stopping = true;
    engine?.beginShutdown();
    await rpc?.close();
    await engine?.close();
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
          if (initializing || choosing) {
            throw new AdeError("busy", "Runtime initialization is in progress.");
          }

          engine?.prepareRuntimeRestart();
          result = { ready: true };
        } else if (!rpc && request.method === "snapshot") {
          result = {
            repositories: [],
            vibers: [],
            settings: defaultSettings,
            root: bootstrap.root,
            migration: bootstrap.migration,
          };
        } else if (!rpc && request.method === "storage.chooseRoot" && bootstrap.migration) {
          if (initializing || choosing) {
            throw new AdeError("busy", "Data initialization is already in progress");
          }

          const choice = z
            .object({ choice: z.enum(["migrate", "old", "fresh"]) })
            .parse(request.params).choice;

          choosing = true;
          try {
            const root = (await chooseDataRoot(bootstrap.migration, choice)) || bootstrap.root;
            await start(root);
            result = { root };
          } finally {
            choosing = false;
          }
        } else {
          if (!rpc) {
            throw new AdeError("migration", "Choose how to use the existing Vibestar data first");
          }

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
