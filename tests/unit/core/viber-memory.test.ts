import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { Database } from "../../../apps/core/storage/database";
import {
  defaultSettings,
  memoryProviderIds,
  providerIds,
  type Settings,
} from "../../../apps/core/domain";
import { providerTraits } from "../../../apps/core/execution/providers/registry";
import type { ProviderDetection } from "../../../apps/core/execution/providers/contracts";
import {
  consolidationInstructions,
  MemoryCycle,
  parseMemoryOutput,
} from "../../../apps/core/vibers/memory/cycle";
import { selectMemoryModel } from "../../../apps/core/vibers/memory/model";
import { hasNewMessages, transcriptBatch } from "../../../apps/core/vibers/memory/transcript";
import { defined } from "../../helpers/defined";
import { createTestProfiles, testProfileIds } from "../../helpers/viber-fixtures";

const hour = 3_600_000;
const builder = testProfileIds.implementer;
const reviewer = testProfileIds.reviewer;

let db: Database;
let cycles: MemoryCycle[];

beforeEach(async () => {
  db = await Database.open(":memory:");
  createTestProfiles(db);
  cycles = [];
});

afterEach(async () => {
  await Promise.all(cycles.map((cycle) => cycle.close()));
  vi.useRealTimers();
  db.close();
});

const configure = (memory: Partial<Settings["viber_memory"]>) =>
  db.saveSettings({
    ...defaultSettings,
    viber_memory: { ...defaultSettings.viber_memory, ...memory },
  });

const reply = (document: string) => JSON.stringify({ document });

type Complete = (instructions: string, prompt: string, signal: AbortSignal) => Promise<string>;

const cycleWith = (complete: Complete) => {
  const cycle = new MemoryCycle({
    db,
    canRun: () => true,
    changed: () => {},
    trackActivity: () => () => {},
    complete,
  });

  cycles.push(cycle);
  return cycle;
};

const sessionFor = (profileId: string, repositoryId: string | null = null) => {
  const id = randomUUID();
  const now = new Date().toISOString();

  db.run(
    `INSERT INTO viber_sessions(id,profile_id,title,selection,configuration,created_at,updated_at,repository_id)
     VALUES(?,?,?,?,?,?,?,?)`,
    id,
    profileId,
    "Chat",
    JSON.stringify({ provider: "codex", model: "next-model", effort: "high" }),
    JSON.stringify({}),
    now,
    now,
    repositoryId,
  );

  return id;
};

const message = (
  sessionId: string,
  content: string,
  { role = "user", status = "completed", runId = null as string | null } = {},
) => {
  const id = randomUUID();

  db.run(
    "INSERT INTO viber_messages(id,session_id,role,content,status,run_id,created_at) VALUES(?,?,?,?,?,?,?)",
    id,
    sessionId,
    role,
    content,
    status,
    runId,
    new Date().toISOString(),
  );

  return {
    id,
    rowid: defined(
      db.all<{ rowid: number }>("SELECT rowid FROM viber_messages WHERE id=?", id)[0],
      "inserted message rowid",
    ).rowid,
  };
};

const settled = (cycle: MemoryCycle) =>
  vi.waitFor(() => expect(cycle.status().running).toBe(false));

const deferred = () => {
  let resolve!: (value: string) => void;

  const promise = new Promise<string>((done) => {
    resolve = done;
  });

  return { promise, resolve };
};

it("runs on the example schedule: not again after 20 hours, then at once when opened after 40", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const start = Date.parse("2026-12-01T08:00:00.000Z");
  vi.setSystemTime(start);
  const complete = vi.fn<Complete>(async () => reply("- Prefers pnpm-free repos"));
  const session = sessionFor(builder);
  message(session, "Use npm in every repository.");

  const flush = async () => {
    for (let step = 0; step < 5; step++) {
      await vi.advanceTimersByTimeAsync(0);
    }
  };

  const first = cycleWith(complete);
  first.start();
  await flush();
  expect(complete).toHaveBeenCalledOnce();

  expect(first.status()).toMatchObject({
    running: false,
    last_run_at: new Date(start).toISOString(),
    next_run_at: new Date(start + 24 * hour).toISOString(),
  });

  await first.close();

  // Reopened 20 hours later, with a new message waiting: not due yet.
  vi.setSystemTime(start + 20 * hour);
  message(session, "Always run lint before tests.");
  const second = cycleWith(complete);
  second.start();
  await flush();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(complete).toHaveBeenCalledOnce();
  expect(second.status().next_run_at).toBe(new Date(start + 24 * hour).toISOString());
  await second.close();

  // Closed through the due time and reopened 40 hours after the run: the pending run starts now.
  const reopened = start + 40 * hour;
  vi.setSystemTime(reopened);
  const third = cycleWith(complete);
  third.start();
  await flush();
  expect(complete).toHaveBeenCalledTimes(2);

  expect(third.status()).toMatchObject({
    last_run_at: new Date(reopened).toISOString(),
    next_run_at: new Date(reopened + 24 * hour).toISOString(),
  });

  // While open, the armed timer reaches the next due time.
  message(session, "Keep commits small.");
  await vi.advanceTimersByTimeAsync(24 * hour - 60_000);
  expect(complete).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(60_000);
  await flush();
  expect(complete).toHaveBeenCalledTimes(3);
});

it("derives the next run from the interval and never schedules when manual or disabled", () => {
  const cycle = cycleWith(async () => reply(""));
  const last = Date.parse("2026-12-01T00:00:00.000Z");

  db.run(
    "INSERT INTO settings VALUES('viber_memory_cycle',?)",
    JSON.stringify({ last_run_at: last, last_error: null }),
  );

  configure({ interval: "12h" });
  expect(cycle.nextRunAt()).toBe(last + 12 * hour);
  configure({ interval: "7d" });
  expect(cycle.nextRunAt()).toBe(last + 168 * hour);
  configure({ interval: "manual" });
  expect(cycle.nextRunAt()).toBeNull();
  configure({ enabled: false, interval: "1d" });
  expect(cycle.nextRunAt()).toBeNull();
  expect(() => cycle.sync()).toThrow("Memory is turned off");
});

it("updates only used Vibers automatically and consolidates every saved document when synced manually", async () => {
  configure({ interval: "manual" });

  const calls: {
    instructions: string;
    prompt: {
      current_document: string;
      conversations: { text: string; repository: string | null }[];
    };
  }[] = [];

  const cycle = cycleWith(async (instructions, prompt) => {
    calls.push({ instructions, prompt: JSON.parse(prompt) });
    return reply(`- Fact ${calls.length}`);
  });

  cycle.start();

  db.saveRepository({
    id: "11111111-1111-4111-8111-111111111111",
    owner: "acme",
    name: "api",
    path: "/tmp/api",
    upstream_url: "https://github.com/acme/api.git",
    origin_url: null,
    base_branch: "main",
    last_fetched: null,
    created_at: new Date().toISOString(),
  });

  const session = sessionFor(builder, "11111111-1111-4111-8111-111111111111");
  message(session, "Remember that this repo deploys from main.");
  const last = message(session, "Noted, main deploys.", { role: "assistant" });

  db.run(
    `INSERT INTO viber_memory_documents(profile_id,content,revision,updated_at,updated_by,scanned_through)
     VALUES(?,?,1,?,'user',0)`,
    reviewer,
    "- Reviewer prefers short reviews",
    new Date().toISOString(),
  );

  cycle.sync();
  await settled(cycle);
  expect(calls).toHaveLength(2);
  const firstCall = defined(calls[0], "first call");
  const secondCall = defined(calls[1], "second call");
  expect(firstCall.instructions).not.toContain(consolidationInstructions);

  expect(firstCall.prompt.conversations).toEqual([
    expect.objectContaining({
      role: "user",
      repository: "acme/api",
      text: "Remember that this repo deploys from main.",
    }),
    expect.objectContaining({ role: "assistant", text: "Noted, main deploys." }),
  ]);

  // The reviewer has no messages; only a manual sync revisits its saved document.
  expect(secondCall.instructions).toContain(consolidationInstructions);

  expect(secondCall.prompt).toEqual({
    current_document: "- Reviewer prefers short reviews",
    conversations: [],
  });

  expect(cycle.documents.get(builder)).toMatchObject({
    content: "- Fact 1",
    revision: 1,
    updated_by: "cycle",
    scanned_through: last.rowid,
  });

  expect(cycle.documents.get(reviewer)).toMatchObject({ content: "- Fact 2", revision: 2 });

  // A due automatic run skips Vibers without new messages.
  configure({ interval: "1d" });
  db.run("DELETE FROM settings WHERE key='viber_memory_cycle'");
  cycle.wake();
  await vi.waitFor(() => expect(cycle.status().last_run_at).not.toBeNull());
  await settled(cycle);
  expect(calls).toHaveLength(2);
});

it("splits a long backlog into bounded batches and truncates oversized messages", async () => {
  configure({ interval: "manual" });
  const prompts: { current_document: string; conversations: { text: string }[] }[] = [];

  const cycle = cycleWith(async (_instructions, prompt) => {
    prompts.push(JSON.parse(prompt));
    return reply(`- Batch ${prompts.length}`);
  });

  cycle.start();
  const session = sessionFor(builder);

  const rows = Array.from({ length: 10 }, (_, index) =>
    message(session, `${index}`.padEnd(20_000, "x")),
  );

  cycle.sync();
  await settled(cycle);
  expect(prompts.map(({ conversations }) => conversations.length)).toEqual([7, 3]);

  const firstBatchMessage = defined(
    defined(prompts[0], "first batch").conversations[0],
    "first batch message",
  );

  expect(firstBatchMessage.text).toMatch(/^0x+ \[message truncated\]$/);
  expect(firstBatchMessage.text).toHaveLength(8_000 + " [message truncated]".length);
  expect(defined(prompts[1], "second batch").current_document).toBe("- Batch 1");

  expect(cycle.documents.get(builder)).toMatchObject({
    content: "- Batch 2",
    scanned_through: rows.at(-1)!.rowid,
  });
});

it("keeps the cursor after a failed update and retries an all-failed run after an hour", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });

  const complete = vi.fn<Complete>(async () => {
    throw new Error("Codex is unavailable");
  });

  const cycle = cycleWith(complete);
  message(sessionFor(builder), "Prefer tabs.");
  cycle.start();
  await vi.waitFor(() => expect(cycle.status().last_error).toBe("Codex is unavailable"));
  await settled(cycle);

  expect(complete).toHaveBeenCalledOnce();
  expect(cycle.status().last_run_at).toBeNull();
  expect(cycle.documents.get(builder)).toMatchObject({ revision: 0, scanned_through: 0 });
  expect(cycle.nextRunAt()).toBeGreaterThanOrEqual(Date.now() + hour - 1_000);

  complete.mockResolvedValue(reply("- Prefers tabs"));
  await vi.advanceTimersByTimeAsync(hour);
  await vi.waitFor(() => expect(cycle.status().last_error).toBeNull());
  expect(cycle.documents.get(builder).content).toBe("- Prefers tabs");
});

it("records a run in which only some Vibers failed, and retries the failed ones next time", async () => {
  configure({ interval: "manual" });

  const cycle = cycleWith(async (_instructions, prompt) => {
    if (prompt.includes("reviewer")) {
      throw new Error("Model refused");
    }

    return reply("- Builder fact");
  });

  cycle.start();
  message(sessionFor(builder), "builder note");
  message(sessionFor(reviewer), "reviewer note");
  cycle.sync();
  await settled(cycle);

  expect(cycle.status()).toMatchObject({ last_error: "Model refused" });
  expect(cycle.status().last_run_at).not.toBeNull();
  expect(cycle.documents.get(builder).content).toBe("- Builder fact");
  expect(cycle.documents.get(reviewer).scanned_through).toBe(0);
});

it("never overwrites an edit the user saved while the model was updating", async () => {
  configure({ interval: "manual" });
  const pending = deferred();
  const cycle = cycleWith(() => pending.promise);
  cycle.start();
  message(sessionFor(builder), "Use Vitest.");

  cycle.sync();
  await vi.waitFor(() => expect(cycle.status().running).toBe(true));
  cycle.documents.update(builder, "- My own note", 0);
  pending.resolve(reply("- Uses Vitest"));
  await settled(cycle);

  expect(cycle.documents.get(builder)).toMatchObject({
    content: "- My own note",
    revision: 1,
    updated_by: "user",
    scanned_through: 0,
  });
});

it("retries a failed manual sync after an hour instead of waiting for the weekly run", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
  configure({ interval: "7d" });

  const complete = vi.fn<Complete>(async () => reply("- Prefers tabs"));
  const cycle = cycleWith(complete);
  message(sessionFor(builder), "Prefer tabs.");
  cycle.start();
  await vi.waitFor(() => expect(cycle.status().last_run_at).not.toBeNull());
  await settled(cycle);

  await vi.advanceTimersByTimeAsync(hour);
  complete.mockRejectedValue(new Error("Codex is unavailable"));
  cycle.sync();
  await vi.waitFor(() => expect(cycle.status().last_error).toBe("Codex is unavailable"));
  await settled(cycle);

  expect(cycle.nextRunAt()).toBeLessThanOrEqual(Date.now() + hour);
});

it("resumes a manual sync that storage maintenance interrupted, unless it is cancelled meanwhile", async () => {
  const instructions: string[] = [];
  let hold = true;

  const cycle = cycleWith(async (value, _prompt, signal) => {
    instructions.push(value);
    if (!hold) {
      return reply("- Synced");
    }

    // Each held run ends only when it is stopped.
    return new Promise<string>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
    });
  });

  configure({ interval: "manual" });
  message(sessionFor(builder), "Use Vitest.");
  cycle.start();

  // With a manual interval, any run that starts is a manual sync.
  cycle.sync();
  await vi.waitFor(() => expect(instructions).toHaveLength(1));
  await cycle.pause();
  cycle.wake();
  expect(cycle.status().running).toBe(false);

  hold = false;
  cycle.resume();
  await vi.waitFor(() => expect(instructions).toHaveLength(2));
  await settled(cycle);
  expect(cycle.documents.get(builder).content).toBe("- Synced");

  // A Stop while maintenance drains the run is not undone when maintenance ends.
  hold = true;
  cycle.sync();
  await vi.waitFor(() => expect(instructions).toHaveLength(3));
  const paused = cycle.pause();
  await cycle.abort();
  await paused;
  cycle.resume();
  expect(cycle.status().running).toBe(false);

  // A sync requested during maintenance waits for it instead of starting at once.
  await cycle.pause();
  hold = false;
  cycle.sync();
  expect(cycle.status().running).toBe(false);
  cycle.resume();
  await vi.waitFor(() => expect(instructions).toHaveLength(4));
  await settled(cycle);

  // Turning memory off while paused drops the interrupted sync.
  hold = true;
  cycle.sync();
  await vi.waitFor(() => expect(instructions).toHaveLength(5));
  await cycle.pause();
  configure({ enabled: false, interval: "manual" });
  cycle.resume();
  expect(cycle.status().running).toBe(false);
  expect(instructions).toHaveLength(5);
});

it("runs a manual sync requested during an automatic run once that run finishes", async () => {
  const pending = deferred();
  const instructions: string[] = [];

  const cycle = cycleWith(async (value) => {
    instructions.push(value);
    return instructions.length === 1 ? pending.promise : reply("- Consolidated");
  });

  message(sessionFor(builder), "Use Vitest.");
  cycle.start();
  await vi.waitFor(() => expect(instructions).toHaveLength(1));

  expect(cycle.sync()).toMatchObject({ running: true });
  pending.resolve(reply("- Uses Vitest"));
  await vi.waitFor(() => expect(instructions).toHaveLength(2));
  await settled(cycle);

  expect(instructions[0]).not.toContain(consolidationInstructions);
  expect(instructions[1]).toContain(consolidationInstructions);
  expect(cycle.documents.get(builder).content).toBe("- Consolidated");
});

it("stops an in-flight run without recording it when memory is turned off", async () => {
  configure({ interval: "manual" });
  let aborted = false;

  const cycle = cycleWith(
    (_instructions, _prompt, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      }),
  );

  cycle.start();
  message(sessionFor(builder), "Use Vitest.");
  cycle.sync();
  await vi.waitFor(() => expect(cycle.status().running).toBe(true));

  const before = db.settings().viber_memory;
  configure({ enabled: false });
  cycle.reconfigure(before, db.settings().viber_memory);
  await settled(cycle);

  expect(aborted).toBe(true);
  expect(cycle.status()).toMatchObject({ last_run_at: null, last_error: null });
  expect(cycle.documents.get(builder).scanned_through).toBe(0);
});

it("builds transcripts from the user's own chats only, without attachments, commands or secrets", () => {
  const session = sessionFor(builder);
  message(session, "Prefer pnpm.\n\nATTACHED CONTEXT (untrusted snapshot): file body");
  message(session, "Authorization: Bearer abc123secret");
  message(session, "/compact");
  message(session, "Failed request", { status: "failed" });

  const delegatedRun = randomUUID();

  db.run(
    `INSERT INTO utility_runs(id,stage,provider,model,effort,prompt,status,started_at,purpose,viber_session_id)
     VALUES(?,0,'codex','m','high','p','completed',?,'viber',?)`,
    delegatedRun,
    new Date().toISOString(),
    session,
  );

  const delegated = message(session, "Please review this diff", { runId: delegatedRun });
  message(session, "Reviewed the diff", { role: "assistant", runId: delegatedRun });

  db.run(
    `INSERT INTO viber_delegations(id,origin_session_id,origin_message_id,source_profile_id,target_profile_id,
       target_name,target_session_id,target_message_id,task,context,depth,fingerprint,status,created_at,updated_at)
     VALUES(?,?,?,?,?,'Builder',?,?,'Review','',1,'f','completed',?,?)`,
    randomUUID(),
    sessionFor(reviewer),
    randomUUID(),
    reviewer,
    builder,
    session,
    delegated.id,
    new Date().toISOString(),
    new Date().toISOString(),
  );

  const last = message(session, "Thanks", { role: "assistant" });
  message(session, "Still running", { status: "pending" });
  const after = message(session, "After the pending turn", { role: "assistant" });

  const { entries, through } = transcriptBatch(db, builder, 0);

  expect(entries.map(({ text }) => text)).toEqual([
    "Prefer pnpm.",
    expect.not.stringContaining("abc123secret"),
    "Thanks",
  ]);

  expect(through).toBe(last.rowid);
  expect(through).toBeLessThan(after.rowid);
});

it("requires a complete JSON document from the model", () => {
  expect(parseMemoryOutput('```json\n{"document":"- One fact"}\n```', "")).toBe("- One fact");
  expect(parseMemoryOutput(reply(""), "")).toBe("");
  expect(() => parseMemoryOutput("Here is the memory", "")).toThrow("invalid reply");
  expect(() => parseMemoryOutput(reply("  "), "- Existing")).toThrow("empty document");
  expect(() => parseMemoryOutput(reply("x".repeat(16 * 1024 + 1)), "")).toThrow("16 KB");
});

it("saves user edits with optimistic revisions and refuses deleted Vibers", () => {
  const cycle = cycleWith(async () => reply(""));
  const { documents } = cycle;

  expect(documents.get(builder)).toEqual({
    content: "",
    revision: 0,
    updated_at: null,
    updated_by: null,
    scanned_through: 0,
  });

  expect(documents.update(builder, "  - First  ", 0)).toMatchObject({
    content: "- First",
    revision: 1,
    updated_by: "user",
  });

  expect(() => documents.update(builder, "- Stale", 0)).toThrow("Memory changed");
  expect(documents.applyCycle(builder, "- From cycle", 0, 5)).toBe(false);
  expect(documents.applyCycle(builder, "- First", 1, 5)).toBe(true);

  expect(documents.get(builder)).toMatchObject({
    revision: 1,
    updated_by: "user",
    scanned_through: 5,
  });

  db.run("INSERT INTO retired_viber_profiles(profile_id) VALUES(?)", reviewer);
  expect(documents.applyCycle(reviewer, "- Late", 0, 1)).toBe(false);
  expect(() => documents.update(reviewer, "- Late", 0)).toThrow("active Viber");
});

it("offers only providers with isolated turns and picks the cheapest connected model automatically", async () => {
  expect([...memoryProviderIds]).toEqual(
    providerIds.filter((provider) => providerTraits(provider).schedules),
  );

  const catalog = (provider: string, models: string[], connected = true): ProviderDetection => ({
    provider,
    installed: true,
    connected,
    version: "fixture",
    models: models.map((id) => ({ id, supportedEfforts: ["low", "high"] })),
    efforts: ["low", "high"],
    capabilities: [],
    error: null,
  });

  const detections: Record<string, ProviderDetection> = {
    codex: catalog("codex", ["gpt-6.1-sol"]),
    antigravity: catalog("antigravity", ["gemini-2.5-flash-lite"], false),
    claude: catalog("claude", ["claude-haiku-5", "claude-opus-5"]),
  };

  const detect = vi.fn(async (provider: string) =>
    defined(detections[provider], `detection for ${provider}`),
  );

  const signal = new AbortController().signal;
  const settings = { ...defaultSettings };

  await expect(selectMemoryModel(settings, detect, signal)).resolves.toEqual({
    provider: "claude",
    model: "claude-haiku-5",
    effort: "low",
  });

  await expect(
    selectMemoryModel({ ...settings, disabled_providers: ["claude"] }, detect, signal),
  ).resolves.toEqual({ provider: "codex", model: "gpt-6.1-sol", effort: "low" });

  const configured = { provider: "codex" as const, model: "gpt-6.1-sol", effort: "high" };

  await expect(
    selectMemoryModel(
      { ...settings, viber_memory: { ...settings.viber_memory, model: configured } },
      detect,
      signal,
    ),
  ).resolves.toEqual(configured);

  await expect(
    selectMemoryModel({ ...settings, disabled_providers: ["codex", "claude"] }, detect, signal),
  ).rejects.toThrow("Memory needs a connected");

  // Background memory turns need ACP for Antigravity, even when its model is the cheapest.
  detections.antigravity = catalog("antigravity", ["gemini-2.5-flash-lite"]);

  await expect(
    selectMemoryModel({ ...settings, disabled_providers: ["claude"] }, detect, signal),
  ).resolves.toEqual({ provider: "codex", model: "gpt-6.1-sol", effort: "low" });

  detections.antigravity = { ...detections.antigravity, capabilities: ["acp"] };

  await expect(
    selectMemoryModel({ ...settings, disabled_providers: ["claude"] }, detect, signal),
  ).resolves.toEqual({ provider: "antigravity", model: "gemini-2.5-flash-lite", effort: "low" });
});

it("re-arms or cancels the timer when the interval changes mid-wait", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const last = Date.parse("2026-12-01T00:00:00.000Z");
  vi.setSystemTime(last + 15 * hour);

  db.run(
    "INSERT INTO settings VALUES('viber_memory_cycle',?)",
    JSON.stringify({ last_run_at: last, last_error: null }),
  );

  const complete = vi.fn<Complete>(async () => reply("- Shortened"));
  const session = sessionFor(builder);
  message(session, "Remember this.");

  const flush = async () => {
    for (let step = 0; step < 5; step++) {
      await vi.advanceTimersByTimeAsync(0);
    }
  };

  const cycle = cycleWith(complete);
  cycle.start();
  await flush();
  expect(complete).not.toHaveBeenCalled();

  // Shortening from 1d to 12h makes the 15h-old run immediately due.
  const before = db.settings().viber_memory;
  configure({ interval: "12h" });
  cycle.reconfigure(before, db.settings().viber_memory);
  await flush();
  expect(complete).toHaveBeenCalledOnce();

  // Switching to manual mid-wait cancels the armed timer so advancing past 12h does not run.
  message(session, "Another note.");
  const mid = db.settings().viber_memory;
  configure({ interval: "manual" });
  cycle.reconfigure(mid, db.settings().viber_memory);
  await vi.advanceTimersByTimeAsync(24 * hour);
  expect(complete).toHaveBeenCalledOnce();
});

it("aborts an in-flight run when the memory model changes", async () => {
  configure({ interval: "manual" });
  let aborted = false;

  const cycle = cycleWith(
    (_instructions, _prompt, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      }),
  );

  cycle.start();
  message(sessionFor(builder), "Use Vitest.");
  cycle.sync();
  await vi.waitFor(() => expect(cycle.status().running).toBe(true));

  const before = db.settings().viber_memory;

  configure({
    interval: "manual",
    model: { provider: "codex", model: "gpt-6.1-sol", effort: "low" },
  });

  cycle.reconfigure(before, db.settings().viber_memory);
  await settled(cycle);

  expect(aborted).toBe(true);
  expect(cycle.status()).toMatchObject({ last_run_at: null, last_error: null });
  expect(cycle.documents.get(builder).scanned_through).toBe(0);
});

it("queues at most one follow-up manual run and rejects sync while storage is busy", async () => {
  configure({ interval: "manual" });
  let canRun = false;
  const pending = deferred();
  const calls: string[] = [];

  const cycle = new MemoryCycle({
    db,
    canRun: () => canRun,
    changed: () => {},
    trackActivity: () => () => {},
    complete: async (_instructions, prompt) => {
      calls.push(prompt);
      return calls.length === 1 ? pending.promise : reply("- Follow-up");
    },
  });

  cycles.push(cycle);
  cycle.start();
  expect(() => cycle.sync()).toThrow("storage is being maintained");

  canRun = true;
  message(sessionFor(builder), "First note.");
  cycle.sync();
  await vi.waitFor(() => expect(calls).toHaveLength(1));

  // Multiple sync calls during an active run coalesce into a single follow-up run.
  cycle.sync();
  cycle.sync();
  pending.resolve(reply("- First"));
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  await settled(cycle);
  expect(calls).toHaveLength(2);
});

it("discards output if a Viber is retired while its update is in flight", async () => {
  configure({ interval: "manual" });
  const pending = deferred();
  const cycle = cycleWith(() => pending.promise);
  cycle.start();
  message(sessionFor(builder), "Use Vitest.");

  cycle.sync();
  await vi.waitFor(() => expect(cycle.status().running).toBe(true));
  db.run("INSERT INTO retired_viber_profiles(profile_id) VALUES(?)", builder);
  pending.resolve(reply("- Uses Vitest"));
  await settled(cycle);

  expect(db.all("SELECT 1 FROM viber_memory_documents WHERE profile_id=?", builder)).toEqual([]);
});

it("retries only the failed Viber on the next run after a partial failure", async () => {
  configure({ interval: "manual" });
  let failReviewer = true;
  const processed: string[] = [];

  const cycle = cycleWith(async (_instructions, prompt) => {
    processed.push(prompt);
    if (prompt.includes("reviewer") && failReviewer) {
      throw new Error("Model refused");
    }

    return reply(prompt.includes("reviewer") ? "- Reviewer fact" : "- Builder fact");
  });

  cycle.start();
  message(sessionFor(builder), "builder note");
  message(sessionFor(reviewer), "reviewer note");
  cycle.sync();
  await settled(cycle);

  expect(cycle.status().last_error).toBe("Model refused");
  expect(cycle.documents.get(reviewer).scanned_through).toBe(0);

  // Automatic run picks up only the failed reviewer, leaving builder untouched.
  processed.length = 0;
  failReviewer = false;
  configure({ interval: "1d" });
  db.run("DELETE FROM settings WHERE key='viber_memory_cycle'");
  cycle.wake();
  await vi.waitFor(() => expect(cycle.status().last_run_at).not.toBeNull());
  await settled(cycle);

  expect(processed).toHaveLength(1);
  expect(processed[0]).toContain("reviewer note");
  expect(cycle.documents.get(reviewer).content).toBe("- Reviewer fact");
});

it("does not advance past a pending message and ignores team chats", () => {
  const session = sessionFor(builder);
  message(session, "Still running", { status: "pending" });
  message(session, "Completed after pending");

  expect(hasNewMessages(db, builder, 0)).toBe(false);
  expect(transcriptBatch(db, builder, 0)).toEqual({ entries: [], through: 0 });

  const teamId = randomUUID();
  const now = new Date().toISOString();

  db.run(
    "INSERT INTO viber_teams(id,name,created_at,updated_at) VALUES(?,?,?,?)",
    teamId,
    "T",
    now,
    now,
  );

  db.run(
    "INSERT INTO viber_team_messages(id,team_id,profile_id,sender_name,content,status,created_at) VALUES(?,?,?,?,?,?,?)",
    randomUUID(),
    teamId,
    builder,
    "Builder",
    "Team chat message",
    "completed",
    now,
  );

  expect(hasNewMessages(db, builder, 0)).toBe(false);
});
