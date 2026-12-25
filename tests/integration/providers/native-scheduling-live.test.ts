import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { Engine } from "../../../apps/core/execution/engine";
import { CodexProvider } from "../../../apps/core/execution/providers/codex/codex";
import { AntigravityProvider } from "../../../apps/core/execution/providers/antigravity/antigravity";
import { viberProfile } from "../../helpers/viber-fixtures";
import { defined } from "../../helpers/defined";

const execute = promisify(execFile);
const turnTimeoutSeconds = 180;
const settleTimeoutMs = turnTimeoutSeconds * 1000 + 30_000;
const caseTimeoutMs = settleTimeoutMs * 3 + 30_000;
const providerHome = process.env.VIBESTAR_SCHEDULING_LIVE_HOME ?? homedir();

const seedCodexToolchain = async (home: string) => {
  const { stdout } = await execute("which", ["codex"], { timeout: 5000 });
  const codex = await realpath(stdout.trim());

  const helpers = await Promise.all(
    ["codex-code-mode-host", "codex-exec-server"].map(async (name) => {
      const path = join(dirname(codex), name);
      return (await stat(path).catch(() => null))?.isFile() ? { name, path } : undefined;
    }),
  );

  if (!helpers.some(Boolean)) {
    return;
  }

  // The standalone CLI resolves sibling helper binaries from its invocation path.
  const bin = join(home, ".local", "bin");
  await mkdir(bin, { recursive: true });

  await Promise.all(
    [{ name: "codex", path: codex }, ...helpers].map(async (entry) => {
      if (entry) {
        await copyFile(entry.path, join(bin, entry.name), constants.COPYFILE_FICLONE);
      }
    }),
  );
};

for (const name of ["codex", "antigravity"] as const) {
  it.runIf(process.env.VIBESTAR_REAL_SCHEDULING === "1")(
    "real provider native scheduling and resume: " + name,
    async () => {
      const fixture = await mkdtemp(join(tmpdir(), "vibestar-real-scheduling-"));
      const root = join(fixture, "data");
      const home = join(fixture, "home");
      const previousHome = process.env.HOME;
      let engine: Engine | undefined;
      try {
        const credentials =
          name === "codex"
            ? [".codex/auth.json"]
            : [
                ".gemini/antigravity-cli/antigravity-oauth-token",
                ".config/antigravity/credential-user-scope",
              ];

        if (name === "antigravity") {
          // Let the CLI refresh an expired access token before copying its credentials.
          await execute("agy", ["models"], {
            env: { ...process.env, HOME: providerHome, USERPROFILE: providerHome },
            timeout: 25_000,
          });
        }

        for (const path of credentials) {
          const local = join(home, path);
          await mkdir(dirname(local), { recursive: true, mode: 0o700 });

          await copyFile(join(providerHome, path), local).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") {
              throw error;
            }
          });
        }

        if (name === "codex") {
          await seedCodexToolchain(home);
        }

        await mkdir(root);
        process.env.HOME = home;
        const provider = name === "codex" ? new CodexProvider() : new AntigravityProvider();
        const detected = await provider.detect(root, AbortSignal.timeout(25_000));
        expect(detected.connected, detected.error ?? "Provider is disconnected").toBe(true);

        const supported = detected.models.filter(({ supportedEfforts }) => supportedEfforts.length);

        const chosen = defined(
          supported.find(
            ({ id }) => id === (name === "codex" ? "gpt-6.2-sol" : "gemini-4-hydrogen-medium"),
          ) ??
            supported.find(({ isDefault }) => isDefault) ??
            supported[0],
          `${name} reported no model with a supported effort`,
        );

        const effort = chosen.supportedEfforts.includes("medium")
          ? "medium"
          : defined(chosen.supportedEfforts[0], `${name} supported effort`);

        engine = await Engine.create(root);

        engine.vibers.saveProfile(
          {
            ...viberProfile,
            execution: {
              provider: name,
              model: chosen.id,
              effort,
              timeout_secs: turnTimeoutSeconds,
              output: "conversation",
              access: "read-only",
            },
          },
          null,
        );

        const profile_id = viberProfile.id;

        const session = engine.viberSessions.store.create({
          profile_id,
          request_id: randomUUID(),
          selection: { provider: name, model: chosen.id, effort },
        });

        const send = async (content: string) => {
          const request_id = randomUUID();

          await engine!.viberSessions.send({
            profile_id,
            session_id: session.id,
            request_id,
            content,
            history_ids: [],
          });

          await expect
            .poll(
              () =>
                engine!.viberSessions.store
                  .detail(session.id, profile_id)
                  .messages.find(({ id }) => id === request_id)?.status,
              {
                timeout: settleTimeoutMs,
                interval: 1000,
              },
            )
            .not.toBe("pending");

          const detail = engine!.viberSessions.detail(session.id, profile_id);
          const message = detail.messages.find(({ id }) => id === request_id);

          expect(
            message?.status,
            JSON.stringify(detail.runs.map((r) => ({ error: r.error, output: r.output }))),
          ).toBe("completed");

          const run = detail.runs.find(({ id }) => id === message?.run_id);
          expect(run).toBeDefined();
          return run!;
        };

        const first = await send(
          "Use the Vibestar scheduling skill and native tools to create a one-time reminder tomorrow at 09:00 UTC named Native Smoke Test, with the text 'Run scheduler smoke test'.",
        );

        const schedules = engine.schedules.list(profile_id).map(({ name: title }) => title);

        const errors = schedules.length
          ? []
          : engine.db.all<{ data: string }>(
              `SELECT substr(data, 1, 1000) AS data FROM utility_events WHERE run_id=?
               AND (stream='stderr' OR raw LIKE '%mcpServerStatus%' OR raw LIKE '%mcpServer/startup%')
               ORDER BY id DESC LIMIT 8`,
              first.id,
            );

        expect(schedules, JSON.stringify({ output: first.output, errors })).toEqual([
          "Native Smoke Test",
        ]);

        expect(first.conversation_id).toEqual(expect.any(String));
        expect(first.conversation_id).toBeTruthy();
        const second = await send("Delete it using the native scheduling tools.");

        expect(JSON.parse(String(second.execution))).toMatchObject({
          resumeThreadId: first.conversation_id,
        });

        expect(second.conversation_id).toBe(first.conversation_id);
        expect(engine.schedules.list(profile_id)).toEqual([]);

        const scheduled = defined(
          engine.schedules.trigger(
            { profileId: profile_id, sessionId: session.id },
            {
              action: "create",
              name: "Background smoke test",
              instructions:
                'Read the built-in scheduling skill with read_skill and verify that its instructions describe reminders. Report the verified result with save_scheduled_result, using outcome "observed", summary "background smoke result", and an empty observations list.',
              task: "instruction",
              cadence: "once",
              at: new Date(Date.now() + 3600_000).toISOString(),
            },
          ).schedules[0],
          "scheduled job",
        );

        engine.schedules.trigger(
          { profileId: profile_id, sessionId: session.id },
          {
            action: "run_now",
            targets: [scheduled.id],
          },
        );

        await expect
          .poll(() => engine!.schedules.list(profile_id)[0]?.status, {
            timeout: settleTimeoutMs,
            interval: 1000,
          })
          .toMatch(/^(completed|retrying|paused|blocked_sign_in)$/);

        const result = defined(engine.schedules.list(profile_id)[0], "schedule result");
        expect(result.status, result.error ?? undefined).toBe("completed");
        expect(result.last_result).toContain("background smoke result");

        if (name === "antigravity") {
          const detached = defined(
            engine.db.all<{ conversation_id: string }>(
              "SELECT conversation_id FROM utility_runs WHERE purpose=? AND status='completed'",
              "Scheduled Viber instruction",
            )[0],
            "detached run",
          );

          expect(detached.conversation_id).toMatch(/^[a-f\d-]{36}$/i);
          expect(detached.conversation_id).not.toBe(first.conversation_id);

          const { stdout } = await execute("agy", ["conversations", "list", "--limit", "0"], {
            timeout: 10_000,
          });

          const history = stdout.split("\n").map((line) => line.split(/\s+/)[0]);
          expect(history).toContain(first.conversation_id);
          expect(history).not.toContain(detached.conversation_id);
        }
      } finally {
        try {
          await engine?.close();
        } finally {
          if (previousHome === undefined) {
            delete process.env.HOME;
          } else {
            process.env.HOME = previousHome;
          }

          await rm(fixture, { recursive: true, force: true });
        }
      }
    },
    caseTimeoutMs,
  );
}
