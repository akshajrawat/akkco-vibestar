import { once } from "node:events";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import type { CoreEvent } from "../../apps/core/domain";
import { sharedCommandUrl, sharedServicesMount } from "../../apps/core/computers/contracts";
import { ClaudeProvider } from "../../apps/core/execution/providers/claude";
import { claudeEvents } from "../../apps/core/execution/providers/claude-worker";
import type { AgentRunRequest } from "../../apps/core/execution/providers/contracts";
import { Rpc } from "../../apps/core/rpc";
import {
  continueLabel,
  type ViberSession,
  type ViberSessionDetail,
} from "../../apps/core/vibers/contracts";
import type { Engine } from "../../apps/core/execution/engine";
import { createFixtureEngine, detectFixtureProvider } from "../helpers/fixtures";
import { testProfileIds } from "../helpers/viber-fixtures";

it("uses Vibestar handoff and resumes the same Claude session after switching and stopping", async () => {
  const root = await mkdtemp(join(tmpdir(), "vibestar-claude-handoff-"));
  const requests: AgentRunRequest[] = [];
  const adapter = new ClaudeProvider();

  const openEngine = () =>
    createFixtureEngine(root, (_stage, provider = "codex") => ({
      ...adapter,
      name: provider,
      detect: async () => ({ ...(await detectFixtureProvider()), provider }),
      invocation: (request) => {
        requests.push(request);
        const session_id = request.conversation?.threadId ?? request.runId;
        const frames = [{ type: "session", session_id, model: "next-model" }];
        if (!request.conversation?.threadId && request.prompt.includes("Claude takes over")) {
          const observe = claudeEvents(
            (frame) => frames.push(frame as (typeof frames)[number]),
            request.runId,
          );

          const stream = (event: Record<string, unknown>) =>
            observe({
              type: "stream_event",
              session_id,
              parent_tool_use_id: null,
              uuid: randomUUID(),
              event: event as unknown as Extract<
                Parameters<typeof observe>[0],
                { type: "stream_event" }
              >["event"],
            });

          stream({ type: "message_start", message: { id: "answer" } });
          for (const text of [
            "The authorization check passed. s",
            "k-synthetic",
            "credential123 after",
          ]) {
            stream({ type: "content_block_delta", delta: { type: "text_delta", text } });
          }

          stream({ type: "message_stop" });
        }

        const recovery = request.prompt.includes('"content": "Use the recovered context"');
        const edit = !recovery && request.prompt.includes("apply edit and stop");
        const hold = edit || request.prompt.endsWith("hold this turn");
        const fail = !recovery && request.prompt.includes("fail this turn");
        const transcriptLost = request.prompt.endsWith("Simulate a lost Claude transcript");
        if (fail) {
          const observe = claudeEvents(
            (frame) => frames.push(frame as (typeof frames)[number]),
            request.runId,
          );

          observe({
            type: "result",
            subtype: "error_max_structured_output_retries",
            is_error: true,
            session_id,
            usage: {
              input_tokens: 2,
              cache_creation_input_tokens: 5,
              cache_read_input_tokens: 3,
              output_tokens: 7,
            },
          } as Parameters<typeof observe>[0]);
        }

        const writeScript =
          "test ! -e /tmp/vibestar-claude && test ! -S /mnt/vibestar-tool/tool.sock" +
          (request.sharedComputer
            ? ` && curl -fsS --noproxy '*' --unix-socket ${sharedServicesMount} --data-binary 'scrot desktop.png' ${sharedCommandUrl}`
            : "") +
          " && cat || exit\nprintf 'edited once\\n' >> claude-stop.txt\nexit 7";

        const code = `
        for (const frame of ${JSON.stringify(frames)}) console.log(JSON.stringify(frame));
        if (${hold}) {
          if (${edit} || ${JSON.stringify(provider)} !== "claude") {
            console.log(JSON.stringify({ type: "accepted", session_id: ${JSON.stringify(session_id)} }));
          }
          if (${edit}) {
            const request = require("node:http").request(
              { socketPath: "/mnt/vibestar-tool/tool.sock", method: "POST", path: "/" },
              response => {
                let text = "";
                response.on("data", chunk => text += chunk);
                response.on("end", () => {
                  const reply = JSON.parse(text);
                  if (!reply.ok || reply.result.code !== 7) {
                    console.error(text);
                    process.exit(1);
                  }
                  setInterval(() => {}, 1000);
                });
              },
            );
            request.end(JSON.stringify({ name: "run_shell", arguments: { script: ${JSON.stringify(writeScript)} } }));
          } else {
            setInterval(() => {}, 1000);
          }
        } else if (!${fail}) {
          console.log(JSON.stringify({ type: "accepted", session_id: ${JSON.stringify(session_id)} }));
          console.log(JSON.stringify({
            type: "complete",
            summary: "Acknowledged",
            transcriptLost: ${transcriptLost},
          }));
        }
      `;

        return {
          program: process.execPath,
          args: ["-e", code],
          ...(provider === "claude" && request.preload?.onInjected
            ? {
                inputProtocol: {
                  stdoutFormat: "jsonl" as const,
                  start: (_send: (value: unknown) => void, end: () => void) => end(),
                  receive: (line: string) => {
                    const frame = JSON.parse(line);
                    if (frame.type === "accepted") {
                      request.preload?.onInjected?.(frame.session_id);
                    }
                  },
                },
              }
            : {}),
        };
      },
      normalize: adapter.normalize,
      result: adapter.result,
      conversationId: adapter.conversationId,
    }));

  let engine: Engine = await openEngine();
  let rpc = new Rpc(engine);
  const desktopCommands: string[] = [];

  const desktop = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(chunk);
    }

    desktopCommands.push(`${request.method} ${request.url} ${Buffer.concat(chunks).toString()}`);
    response.end("Desktop command accepted");
  });

  try {
    const codex = { provider: "codex", model: "next-model", effort: "high" };
    const claude = { ...codex, provider: "claude" };
    const profile_id = testProfileIds.implementer;

    const session = (await rpc.call("viber.session.create", {
      profile_id,
      request_id: randomUUID(),
      selection: codex,
    })) as ViberSession;

    const scope = { profile_id, session_id: session.id };
    const detail = () => rpc.call("viber.session.detail", scope) as Promise<ViberSessionDetail>;

    const send = async (
      content: string,
      selection?: typeof claude,
      previous?: string,
      shared = false,
    ) => {
      const request_id = randomUUID();

      await rpc.call("viber.session.send", {
        ...scope,
        request_id,
        content,
        history_ids: [],
        selection,
        acknowledge_uncertain: true,
        ...(shared ? { shared_computer: true } : {}),
        ...(previous ? { continue_message_id: previous } : {}),
      });

      return request_id;
    };

    const status = (id: string) =>
      expect.poll(
        async () => (await detail()).messages.find(({ id: messageId }) => messageId === id)?.status,
        { timeout: 5000 },
      );

    const completed = async (id: string) => {
      await status(id).toBe("completed");
      await expect.poll(() => engine.isActive(`viber:${session.id}`)).toBe(false);
    };

    await completed(await send("Initial Codex handoff"));
    await status(await send("fail this turn", claude)).toBe("failed");
    await expect.poll(() => engine.isActive(`viber:${session.id}`)).toBe(false);
    expect((await detail()).session.threads.claude).toBeUndefined();
    const liveDeltas: string[] = [];

    engine.on("event", (event: CoreEvent) => {
      if (event.event === "utility.event" && event.kind === "message") {
        liveDeltas.push((event.data as { text_delta: string }).text_delta);
      }
    });

    await completed(await send("Claude takes over", claude));

    const storedDeltas = engine.db.all<{ data: string; raw: string }>(
      "SELECT data,raw FROM utility_events WHERE run_id=? AND kind='message' ORDER BY rowid",
      requests.at(-1)?.runId,
    );

    expect(liveDeltas.join("")).toBe("The authorization check passed. [REDACTED] after");
    expect(storedDeltas.map(({ data }) => JSON.parse(data).text_delta)).toEqual(liveDeltas);
    expect(JSON.stringify(storedDeltas)).not.toMatch(/k-synthetic|credential123/);
    expect(requests.at(-1)?.prompt).toContain("Initial Codex handoff");
    const native = (await detail()).session.threads.claude.thread_id;

    await completed(await send("Codex work before the unsuccessful switch", codex));
    const cursor = (await detail()).session.threads.claude.history_rowid;
    await status(await send("fail this turn", claude)).toBe("failed");
    await expect.poll(() => engine.isActive(`viber:${session.id}`)).toBe(false);
    expect((await detail()).session.threads.claude.history_rowid).toBe(cursor);
    await completed(await send("Retry the Claude handoff", claude));
    expect(requests.at(-1)?.prompt).toContain("Codex work before the unsuccessful switch");
    expect(requests.at(-1)?.conversation?.threadId).toBe(native);

    await completed(await send("New Codex context", codex));
    const stopped = await send("hold this turn");
    await expect.poll(async () => (await detail()).session.thread?.status).toBe("uncertain");
    await rpc.call("viber.session.cancel", scope);
    await status(stopped).toBe("cancelled");

    await rpc.call("viber.session.prepareContinuation", {
      ...scope,
      continue_message_id: stopped,
      selection: claude,
    });

    await completed(await send(continueLabel, undefined, stopped));
    expect(requests.at(-1)?.conversation?.threadId).toBe(native);
    expect(requests.at(-1)?.preload?.context).toContain("New Codex context");
    expect(requests.at(-1)?.preload?.context).not.toContain("Claude takes over");
    expect((await detail()).session.threads.claude.thread_id).toBe(native);

    const inspect = () => rpc.call("viber.session.inspect", { ...scope, path: "claude-stop.txt" });
    const files = join(root, "shared-computer", "files");
    const socket = join(root, "desktop.sock");
    await mkdir(files, { recursive: true });
    desktop.listen(socket);
    await once(desktop, "listening");
    engine.db.saveSettings({ ...engine.db.settings(), allow_viber_communication: true });

    vi.spyOn(engine.computers, "withTurn").mockImplementation((_readOnly, _signal, run) =>
      run({ files, socket }),
    );

    const stoppedClaude = await send("apply edit and stop", undefined, undefined, true);
    await expect.poll(() => inspect().catch(() => null)).toMatchObject({ text: "edited once\n" });
    expect(desktopCommands).toEqual(["POST /exec scrot desktop.png"]);
    await expect.poll(async () => (await detail()).session.thread?.status).toBe("uncertain");
    await rpc.call("viber.session.cancel", scope);
    await status(stoppedClaude).toBe("cancelled");
    await expect.poll(() => engine.isActive(`viber:${session.id}`)).toBe(false);
    const profile = engine.vibers.profile(profile_id);

    await rpc.call("profile.save", {
      expected_revision: profile.revision,
      profile: {
        ...profile,
        revision: profile.revision + 1,
        instructions: "Use the updated instructions.",
        execution: { ...profile.execution, access: "read-only" },
      },
    });

    await rpc.close();
    await engine.close();
    engine = await openEngine();
    rpc = new Rpc(engine);
    await completed(await send(continueLabel, undefined, stoppedClaude));
    expect(requests.at(-1)).toMatchObject({ access: "read-only" });
    expect(requests.at(-1)?.systemInstructions).toContain("Use the updated instructions.");
    expect(requests.at(-1)?.prompt).toContain("preserve changes already made");
    expect(requests.at(-1)?.prompt).not.toContain("apply edit and stop");
    expect(await inspect()).toMatchObject({ text: "edited once\n" });
    expect(requests.at(-1)?.conversation?.threadId).toBe(native);
    expect((await detail()).session.threads.claude.thread_id).toBe(native);

    await status(await send("fail this turn")).toBe("failed");

    expect(
      engine.db.all(
        "SELECT status,input_tokens,cached_input_tokens,output_tokens,total_tokens FROM ai_usage WHERE id=?",
        requests.at(-1)?.runId,
      ),
    ).toEqual([
      {
        status: "failed",
        input_tokens: 10,
        cached_input_tokens: 3,
        output_tokens: 7,
        total_tokens: 17,
      },
    ]);

    const lost = await send("Simulate a lost Claude transcript");
    await completed(lost);
    const afterLoss = await detail();
    expect(afterLoss.messages.find(({ id }) => id === lost)?.error).toContain("could not save");
    expect(afterLoss.messages.at(-1)).toMatchObject({ role: "assistant", content: "Acknowledged" });
    expect(afterLoss.session.threads.claude).toBeUndefined();
    expect(afterLoss.session.threads.codex).toBeDefined();

    await completed(await send("Use the recovered context"));
    expect(requests.at(-1)?.conversation?.threadId).toBeUndefined();
    expect(requests.at(-1)?.prompt).toContain("Simulate a lost Claude transcript");
    expect((await detail()).session.threads.claude.thread_id).not.toBe(native);
  } finally {
    if (desktop.listening) {
      const closed = once(desktop, "close");
      desktop.close();
      await closed;
    }

    await rpc.close();
    await engine.close();
    await rm(root, { recursive: true, force: true });
  }
}, 15000);
