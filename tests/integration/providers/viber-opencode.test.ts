import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import type { ViberSchedule } from "../../../apps/core/scheduling/contracts";
import { schedulingTools } from "../../../apps/core/tools/scheduling/tools";
import { createFixtureEngine } from "../../helpers/fixtures";
import { threadConfiguration } from "../../../apps/core/vibers/store";
import { testProfileIds } from "../../helpers/viber-fixtures";

let root: string | undefined;

afterEach(async () => {
  if (root) {
    await rm(root, { recursive: true, force: true });
    root = undefined;
  }
});

it("persists an OpenCode selection and gates detached instruction schedules", async () => {
  root = await mkdtemp(join(tmpdir(), "vibestar-opencode-"));
  const engine = await createFixtureEngine(join(root, "data"));
  try {
    const session = engine.viberSessions.store.create({
      request_id: randomUUID(),
      profile_id: testProfileIds.implementer,
      selection: {
        provider: "opencode",
        model: "opencode-go/deepseek-v4.1-flash",
        effort: "high",
      },
    });

    expect(session.selection).toMatchObject({
      provider: "opencode",
      model: "opencode-go/deepseek-v4.1-flash",
      effort: "high",
    });

    const schedule: ViberSchedule = {
      id: randomUUID(),
      name: "OpenCode detached instruction",
      instructions: "Report the current status.",
      task: { kind: "instruction" },
      cadence: { kind: "interval", minutes: 5 },
      timezone: "UTC",
      error: null,
      last_run_at: null,
      next_run_at: null,
      status: "active",
    };

    expect(() =>
      engine.viberSessions.runScheduledInstruction(
        testProfileIds.implementer,
        session.id,
        schedule,
        null,
        new AbortController().signal,
      ),
    ).toThrowError(
      expect.objectContaining({
        kind: "provider_unavailable",
        message: expect.stringContaining("credentials and chat history"),
      }),
    );

    expect(engine.db.all("SELECT 1 FROM utility_runs")).toEqual([]);

    const trigger = schedulingTools(
      engine.schedules,
      { sessionId: session.id, profileId: testProfileIds.implementer },
      () => undefined,
      undefined,
      false,
    ).find((tool) => tool.name === "trigger");

    expect(() =>
      trigger!.run(
        {
          action: "create",
          name: "Blocked instruction",
          instructions: "Report status.",
          task: "instruction",
          cadence: "interval",
          minutes: 5,
        },
        new AbortController().signal,
      ),
    ).toThrowError(/OpenCode cannot create or update instruction schedules/);

    const signal = new AbortController().signal;

    const { schedules } = (await trigger!.run(
      {
        action: "create",
        name: "Allowed reminder",
        instructions: "Check status.",
        task: "reminder",
        cadence: "interval",
        minutes: 5,
      },
      signal,
    )) as { schedules: ViberSchedule[] };

    expect(() =>
      trigger!.run({ action: "update", targets: [schedules[0]!.id], task: "instruction" }, signal),
    ).toThrowError(/OpenCode cannot create or update instruction schedules/);

    const updated = await trigger!.run(
      { action: "update", targets: [schedules[0]!.id], name: "Renamed reminder" },
      signal,
    );

    expect(updated).toMatchObject({
      schedules: [{ name: "Renamed reminder", task: { kind: "reminder" } }],
    });
  } finally {
    await engine.close();
  }
});

it("stores OpenCode selections and threads like any other provider across restarts", async () => {
  root = await mkdtemp(join(tmpdir(), "vibestar-opencode-store-"));
  let engine = await createFixtureEngine(join(root, "data"));
  const opencode = { provider: "opencode", model: "opencode-go/test", effort: "high" } as const;

  const session = engine.viberSessions.store.create({
    request_id: randomUUID(),
    profile_id: testProfileIds.implementer,
    selection: opencode,
  });

  const id = session.id;
  const profile = engine.viberSessions.store.profiles.profile(session.profile_id);

  const thread = {
    thread_id: "ses_opencode",
    provider: "opencode",
    protocol: "acp",
    model: opencode.model,
    configuration: threadConfiguration(
      { ...profile.execution, ...opencode, output: "conversation" },
      profile.instructions,
    ),
    status: "ready",
  };

  engine.db.run(
    "UPDATE viber_sessions SET thread=?,threads=? WHERE id=?",
    JSON.stringify(thread),
    JSON.stringify({ opencode: thread }),
    id,
  );

  expect(
    JSON.parse(
      engine.db.all<{ selection: string }>(
        "SELECT selection FROM viber_sessions WHERE id=?",
        id,
      )[0]!.selection,
    ),
  ).toEqual(opencode);

  await engine.close();
  engine = await createFixtureEngine(join(root, "data"));

  try {
    const reopened = engine.viberSessions.store.session(id, session.profile_id);
    expect(reopened.selection).toEqual(opencode);
    expect(reopened.thread).toMatchObject({ thread_id: thread.thread_id, provider: "opencode" });
    expect(reopened.threads.opencode).toMatchObject({ thread_id: thread.thread_id });

    const codex = { provider: "codex", model: "next-model", effort: "high" } as const;
    engine.viberSessions.store.select(id, session.profile_id, codex);
    expect(engine.viberSessions.store.session(id, session.profile_id).selection).toEqual(codex);
  } finally {
    await engine.close();
  }
});
