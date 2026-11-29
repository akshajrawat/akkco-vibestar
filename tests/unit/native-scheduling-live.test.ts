import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Engine } from "../../apps/core/execution/engine";
import { CodexProvider } from "../../apps/core/execution/providers/codex";
import { AntigravityProvider } from "../../apps/core/execution/providers/antigravity";
import { viberProfile } from "../helpers/viber-fixtures";

for (const name of ["codex", "antigravity"] as const) {
  it.runIf(process.env.VIBESTAR_REAL_SCHEDULING === "1")(
    "real provider native scheduling and resume: " + name,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "vibestar-real-scheduling-"));
      let engine: Engine | undefined;
      try {
        const provider = name === "codex" ? new CodexProvider() : new AntigravityProvider();
        const detected = await provider.detect(root);
        expect(detected.connected, detected.error ?? "Provider is disconnected").toBe(true);

        const chosen =
          detected.models.find(
            ({ id }) => id === (name === "codex" ? "gpt-6.2-sol" : "gemini-4-hydrogen-medium"),
          ) ??
          detected.models.find(({ isDefault }) => isDefault) ??
          detected.models[0];

        expect(chosen).toBeDefined();

        const effort = chosen.supportedEfforts.includes("medium")
          ? "medium"
          : chosen.supportedEfforts[0];

        engine = await Engine.create(root);

        engine.vibers.saveProfile(
          {
            ...viberProfile,
            execution: {
              provider: name,
              model: chosen.id,
              effort,
              timeout_secs: 180,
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
                timeout: 150_000,
                interval: 1000,
              },
            )
            .not.toBe("pending");

          const detail = engine!.viberSessions.detail(session.id, profile_id);

          expect(
            detail.messages.find(({ id }) => id === request_id)?.status,
            JSON.stringify(detail.runs.map((r) => ({ error: r.error, output: r.output }))),
          ).toBe("completed");
        };

        await send(
          "Use the Vibestar scheduling skill and native tools to create a one-time reminder tomorrow at 09:00 UTC named Native Smoke Test, with the text 'Run scheduler smoke test'.",
        );

        expect(
          engine.schedules.list(profile_id).map(({ name: title }) => title),
          JSON.stringify(
            engine.viberSessions
              .detail(session.id, profile_id)
              .runs.map((r) => ({ error: r.error, output: r.output })),
          ),
        ).toEqual(["Native Smoke Test"]);

        await send("Delete it using the native scheduling tools.");
        expect(engine.schedules.list(profile_id)).toEqual([]);

        const scheduled = engine.schedules.trigger(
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
        ).schedules[0];

        engine.schedules.trigger(
          { profileId: profile_id, sessionId: session.id },
          {
            action: "run_now",
            targets: [scheduled.id],
          },
        );

        await expect
          .poll(() => engine!.schedules.list(profile_id)[0]?.status, {
            timeout: 180_000,
            interval: 1000,
          })
          .toMatch(/^(completed|retrying|paused|blocked_sign_in)$/);

        const [result] = engine.schedules.list(profile_id);
        expect(result.status, result.error ?? undefined).toBe("completed");
        expect(result.last_result).toContain("background smoke result");
      } finally {
        await engine?.close();
        await rm(root, { recursive: true, force: true });
      }
    },
    540_000,
  );
}
