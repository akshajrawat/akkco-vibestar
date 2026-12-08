import type { ViberSchedule } from "../../../apps/core/scheduling/contracts";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { Rpc } from "../../../apps/core/rpc";
import { CodexProvider } from "../../../apps/core/execution/providers/codex/codex";
import type { AgentRunRequest } from "../../../apps/core/execution/providers/contracts";
import type { ViberSession } from "../../../apps/core/vibers/contracts";
import { createFixtureEngine, detectFixtureProvider } from "../../helpers/fixtures";
import { testProfileIds } from "../../helpers/viber-fixtures";

const profileId = testProfileIds.implementer;
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibestar-memory-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Answers chat turns and, for memory turns, returns a document listing what the user said. */
class MemoryProvider extends CodexProvider {
  detect = detectFixtureProvider;

  readonly requests: AgentRunRequest[] = [];

  invocation = (request: AgentRunRequest) => {
    this.requests.push(request);
    const memoryTurn = Boolean(request.systemInstructions?.includes("long-term memory document"));

    const text = memoryTurn
      ? JSON.stringify({
          document: (
            JSON.parse(request.prompt) as { conversations: { role: string; text: string }[] }
          ).conversations
            .filter(({ role }) => role === "user")
            .map(({ text }) => `- ${text}`)
            .join("\n"),
        })
      : "Done.";

    return {
      program: process.execPath,
      input: "",
      args: [
        "-e",
        `console.log(JSON.stringify({type:'thread.started',thread_id:${JSON.stringify(request.conversation?.threadId || request.runId)}}));
         console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(text)}}}));
         console.log(JSON.stringify({type:'turn.completed'}));`,
      ],
    };
  };
}

it("edits, syncs and injects a Viber's memory document through the RPC surface", async () => {
  const provider = new MemoryProvider();
  const engine = await createFixtureEngine(join(dir, "data"), () => provider);
  const rpc = new Rpc(engine);
  try {
    await expect(rpc.call("viber.memory.get", { profile_id: profileId })).resolves.toEqual({
      content: "",
      revision: 0,
      updated_at: null,
      updated_by: null,
    });

    // The startup run had no conversations to fold in, so it used no model.
    await expect
      .poll(() =>
        (rpc.call("viber.memory.status", {}) as Promise<{ last_run_at: string | null }>).then(
          ({ last_run_at }) => last_run_at,
        ),
      )
      .not.toBeNull();

    expect(provider.requests).toEqual([]);

    const session = (await rpc.call("viber.session.create", {
      request_id: randomUUID(),
      profile_id: profileId,
      selection: { provider: "codex", model: "next-model", effort: "high" },
    })) as ViberSession;

    const send = async (content: string) => {
      const request_id = randomUUID();

      await rpc.call("viber.session.send", {
        session_id: session.id,
        profile_id: profileId,
        request_id,
        content,
        history_ids: [],
      });

      await expect
        .poll(
          () =>
            engine.viberSessions.store
              .detail(session.id, profileId)
              .messages.find(({ id }) => id === request_id)?.status,
        )
        .toBe("completed");
    };

    await send("Remember that releases ship on Fridays.");
    expect(provider.requests.at(-1)?.systemInstructions).not.toContain("<viber_memory>");

    await expect(rpc.call("viber.memory.sync", {})).resolves.toMatchObject({ running: true });

    await expect
      .poll(() => engine.memory.documents.get(profileId).content)
      .toBe("- Remember that releases ship on Fridays.");

    const memoryTurn = provider.requests.at(-1)!;
    expect(memoryTurn).toMatchObject({ access: "read-only", background: true });
    expect(JSON.parse(memoryTurn.prompt)).toMatchObject({ current_document: "" });
    await expect.poll(() => engine.memory.status().running).toBe(false);

    const document = (await rpc.call("viber.memory.get", { profile_id: profileId })) as {
      revision: number;
    };

    expect(document).toMatchObject({ revision: 1, updated_by: "cycle" });

    await expect(
      rpc.call("viber.memory.update", {
        profile_id: profileId,
        content: "- Releases ship on Fridays.\n- Prefers short replies.",
        revision: document.revision,
      }),
    ).resolves.toMatchObject({ revision: 2, updated_by: "user" });

    await expect(
      rpc.call("viber.memory.update", { profile_id: profileId, content: "- Stale", revision: 1 }),
    ).rejects.toMatchObject({ kind: "conflict" });

    await send("What day do releases ship?");

    expect(provider.requests.at(-1)?.systemInstructions).toContain(
      "<viber_memory>\n- Releases ship on Fridays.\n- Prefers short replies.\n</viber_memory>",
    );

    const settings = engine.db.settings();

    await rpc.call("settings.save", {
      ...settings,
      viber_memory: { ...settings.viber_memory, enabled: false },
    });

    await expect(rpc.call("viber.memory.sync", {})).rejects.toMatchObject({
      kind: "memory_disabled",
    });

    await send("And deployments?");
    expect(provider.requests.at(-1)?.systemInstructions).not.toContain("<viber_memory>");

    await rpc.call("profile.delete", { profile_id: profileId, confirmed: true });

    expect(
      engine.db.all("SELECT 1 FROM viber_memory_documents WHERE profile_id=?", profileId),
    ).toEqual([]);

    await expect(
      rpc.call("viber.memory.update", { profile_id: profileId, content: "- Late", revision: 0 }),
    ).rejects.toMatchObject({ kind: "not_found" });
  } finally {
    await rpc.close();
    await engine.close();
  }
});

it("injects memory only into direct turns and fails when the configured memory model is disabled", async () => {
  const provider = new MemoryProvider();
  const engine = await createFixtureEngine(join(dir, "direct-only"), () => provider);
  const rpc = new Rpc(engine);
  try {
    await expect
      .poll(() =>
        (rpc.call("viber.memory.status", {}) as Promise<{ last_run_at: string | null }>).then(
          ({ last_run_at }) => last_run_at,
        ),
      )
      .not.toBeNull();

    await rpc.call("viber.memory.update", {
      profile_id: profileId,
      content: "- Always run vitest",
      revision: 0,
    });

    const session = (await rpc.call("viber.session.create", {
      request_id: randomUUID(),
      profile_id: profileId,
      selection: { provider: "codex", model: "next-model", effort: "high" },
    })) as ViberSession;

    // Scheduled instruction run must not inject <viber_memory>.
    const schedule: ViberSchedule = {
      id: randomUUID(),
      name: "Nightly",
      instructions: "Check status",
      task: { kind: "instruction" },
      cadence: { kind: "interval", minutes: 5 },
      timezone: "UTC",
      error: null,
      last_run_at: null,
      next_run_at: null,
      status: "active",
    };

    const scheduledRequests = provider.requests.length;

    // The fixture provider returns no schedule verification, so the run fails after dispatch.
    await expect(
      engine.viberSessions.runScheduledInstruction(
        profileId,
        session.id,
        schedule,
        null,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ kind: "unverified" });

    expect(provider.requests.length).toBe(scheduledRequests + 1);
    expect(provider.requests.at(-1)?.systemInstructions ?? "").not.toContain("<viber_memory>");

    // Delegated turn (delivered via delegation) must not inject <viber_memory>.
    const delegatedMessageId = randomUUID();

    engine.viberSessions.deliver(
      {
        session_id: session.id,
        profile_id: profileId,
        request_id: delegatedMessageId,
        content: "Delegated task",
        history_ids: [],
      },
      { framing: "Delegated from Reviewer." },
    );

    await expect
      .poll(
        () =>
          engine.viberSessions.store
            .detail(session.id, profileId)
            .messages.find(({ id }) => id === delegatedMessageId)?.status,
      )
      .toBe("completed");

    expect(provider.requests.at(-1)?.systemInstructions).not.toContain("<viber_memory>");

    // Explicitly configured memory model on a disabled provider fails rather than switching.
    const settings = engine.db.settings();

    await rpc.call("settings.save", {
      ...settings,
      disabled_providers: ["codex"],
      viber_memory: {
        ...settings.viber_memory,
        model: { provider: "codex", model: "next-model", effort: "high" },
      },
    });

    const beforeRequests = provider.requests.length;
    await rpc.call("viber.memory.sync", {});
    await expect.poll(() => engine.memory.status().running).toBe(false);

    expect(engine.memory.status().last_error).toBe(
      "Codex is disabled. Enable it in Settings → AI Providers, or choose another provider.",
    );

    expect(provider.requests.length).toBe(beforeRequests);
  } finally {
    await rpc.close();
    await engine.close();
  }
});
