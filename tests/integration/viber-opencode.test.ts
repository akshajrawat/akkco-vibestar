import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import type { ViberSchedule } from "../../apps/core/vibers/schedule-contracts";
import { schedulingTools } from "../../apps/core/tools/scheduling/tools";
import { createFixtureEngine } from "../helpers/fixtures";
import { testProfileIds } from "../helpers/viber-fixtures";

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
