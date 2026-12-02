import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import type { ViberSchedule } from "../../apps/core/vibers/schedule-contracts";
import { schedulingTools } from "../../apps/core/tools/scheduling/tools";
import { createFixtureEngine } from "../helpers/fixtures";
import {
  configurationError,
  type ProviderDetection,
} from "../../apps/core/execution/providers/contracts";
import { openCodeRollbackModel } from "../../apps/core/storage/schema";
import { testProfileIds } from "../helpers/viber-fixtures";

let root: string | undefined;

const codexDetection: ProviderDetection = {
  provider: "codex",
  installed: true,
  version: "1",
  connected: true,
  models: [],
  efforts: ["high"],
  capabilities: [],
  error: null,
};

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

it("keeps the legacy session and profile records readable alongside OpenCode state", async () => {
  root = await mkdtemp(join(tmpdir(), "vibestar-opencode-rollback-"));
  const engine = await createFixtureEngine(join(root, "data"));
  try {
    const store = engine.viberSessions.store;
    const previous = store.profiles.profile(testProfileIds.implementer);

    const profile = store.profiles.saveProfile(
      {
        ...previous,
        revision: previous.revision + 1,
        execution: { ...previous.execution, provider: "opencode", model: "opencode-go/test" },
      },
      previous.revision,
    );

    expect(store.profiles.profile(profile.id)).toEqual(profile);

    const session = store.create({ request_id: randomUUID(), profile_id: profile.id });

    const captured = store.capture({
      session_id: session.id,
      profile_id: profile.id,
      request_id: randomUUID(),
      content: "Keep this message readable after rollback.",
      history_ids: [],
    });

    const thread = {
      thread_id: "open-code-native-id",
      provider: "opencode",
      model: profile.execution.model,
      configuration: "fixture",
      status: "ready",
      protocol: "acp",
    };

    const codexThread = { ...thread, thread_id: "codex-native-id", provider: "codex" };

    const antigravityThread = {
      ...thread,
      thread_id: "antigravity-native-id",
      provider: "antigravity",
    };

    engine.db.run(
      "UPDATE viber_sessions SET threads=?,opencode_thread=?,opencode_active_thread=? WHERE id=?",
      JSON.stringify({ codex: codexThread, antigravity: antigravityThread }),
      JSON.stringify(thread),
      JSON.stringify(thread),
      session.id,
    );

    engine.db.run(
      "UPDATE viber_messages SET effects='possible' WHERE id=?",
      captured.request.request_id,
    );

    engine.db.recover();

    expect(store.session(session.id, profile.id)).toMatchObject({
      selection: { provider: "opencode" },
      thread: { ...thread, status: "uncertain" },
      threads: {
        codex: codexThread,
        antigravity: antigravityThread,
        opencode: { ...thread, status: "uncertain" },
      },
    });

    const [legacy] = engine.db.all<{ selection: string; thread: string | null; threads: string }>(
      "SELECT selection,thread,threads FROM viber_sessions WHERE id=?",
      session.id,
    );

    expect(JSON.parse(legacy!.selection)).toEqual({
      provider: "codex",
      model: openCodeRollbackModel,
      effort: "high",
    });

    // An older core validates this model against Codex discovery and refuses the send.
    expect(
      configurationError(
        { ...codexDetection, models: [{ id: "gpt-5.5", supportedEfforts: ["high"] }] },
        JSON.parse(legacy!.selection),
      ),
    ).toMatch(/is not available from the official CLI/);

    expect(legacy!.thread).toBeNull();

    expect(JSON.parse(legacy!.threads)).toEqual({
      codex: codexThread,
      antigravity: antigravityThread,
    });

    expect(engine.db.all("PRAGMA foreign_key_check")).toEqual([]);

    // The prior core writes only the legacy selection on a new turn.
    engine.db.run(
      "UPDATE viber_sessions SET selection=? WHERE id=?",
      legacy!.selection,
      session.id,
    );

    expect(store.session(session.id, profile.id)).toMatchObject({
      selection: { provider: "codex" },
      thread: null,
      threads: { opencode: { ...thread, status: "uncertain" } },
    });

    store.clearContext(session.id, profile.id, randomUUID());
    expect(store.session(session.id, profile.id).threads).toEqual({});
  } finally {
    await engine.close();
  }
});

it("repairs rollback records that an earlier OpenCode build left dispatchable", async () => {
  root = await mkdtemp(join(tmpdir(), "vibestar-opencode-repair-"));
  let engine = await createFixtureEngine(join(root, "data"));
  const selection = { provider: "opencode", model: "opencode-go/test", effort: "high" } as const;

  const session = engine.viberSessions.store.create({
    request_id: randomUUID(),
    profile_id: testProfileIds.implementer,
    selection,
  });

  engine.db.run(
    "UPDATE viber_sessions SET selection=? WHERE id=?",
    JSON.stringify({ provider: "codex", model: "", effort: "high" }),
    session.id,
  );

  engine.db.run(
    "UPDATE viber_sessions SET opencode_selection=? WHERE id=?",
    JSON.stringify(selection),
    session.id,
  );

  await engine.close();
  engine = await createFixtureEngine(join(root, "data"));

  try {
    const [row] = engine.db.all<{ selection: string }>(
      "SELECT selection FROM viber_sessions WHERE id=?",
      session.id,
    );

    expect(JSON.parse(row!.selection)).toMatchObject({ model: openCodeRollbackModel });

    expect(
      engine.viberSessions.store.session(session.id, testProfileIds.implementer).selection,
    ).toEqual(selection);

    expect(
      engine.db.all(
        "SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='viber_legacy_selection'",
      ),
    ).toHaveLength(1);
  } finally {
    await engine.close();
  }
});
