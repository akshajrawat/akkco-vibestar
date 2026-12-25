import { once } from "node:events";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { AdeError, type CoreEvent } from "../../../apps/core/domain";
import { sharedCommandUrl } from "../../../apps/core/computers/contracts";
import { ClaudeProvider } from "../../../apps/core/execution/providers/claude/claude";
import { claudeEvents } from "../../../apps/core/execution/providers/claude/claude-worker";
import type { AgentRunRequest } from "../../../apps/core/execution/providers/contracts";
import { Rpc } from "../../../apps/core/rpc";
import {
  continueLabel,
  type ViberSession,
  type ViberSessionDetail,
} from "../../../apps/core/vibers/contracts";
import type { Engine } from "../../../apps/core/execution/engine";
import { createFixtureEngine, detectFixtureProvider } from "../../helpers/fixtures";
import { defined } from "../../helpers/defined";
import { nativeToolHeaders } from "../../helpers/native-tools";
import { testProfileIds } from "../../helpers/viber-fixtures";

it("uses Vibestar handoff and resumes the same Claude session after switching and stopping", async () => {
  const root = await mkdtemp(join(tmpdir(), "vibestar-claude-handoff-"));
  const requests: AgentRunRequest[] = [];
  const adapter = new ClaudeProvider();
  let rejectClaudeResume = false;

  const openEngine = () =>
    createFixtureEngine(root, (_stage, provider = "codex") => ({
      ...adapter,
      name: provider,
      detect: async () => {
        const detection = await detectFixtureProvider();
        return {
          ...detection,
          provider,
          models: [...detection.models, { id: "claude-fable-5-2", supportedEfforts: ["high"] }],
        };
      },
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

        const recovery = /"content": "(?:Use the recovered context|Read the existing edit)"/.test(
          request.prompt,
        );

        const edit = !recovery && request.prompt.includes("apply edit and stop");
        const lateAck = request.prompt.endsWith("acknowledge after stop");
        const hold = edit || lateAck || request.prompt.endsWith("hold this turn");
        const creditsError = request.prompt.endsWith("Fable credit rejection");
        const fail = creditsError || (!recovery && request.prompt.includes("fail this turn"));
        const transcriptLost = request.prompt.endsWith("Simulate a lost Claude transcript");
        const failAfterLoss = request.prompt.endsWith("Fail after a lost Claude transcript");
        if (failAfterLoss) {
          frames.push(
            { type: "accepted", session_id } as (typeof frames)[number],
            { type: "transcript_lost", session_id } as (typeof frames)[number],
          );
        }

        if (fail || failAfterLoss) {
          const observe = claudeEvents(
            (frame) => frames.push(frame as (typeof frames)[number]),
            request.runId,
            request.config.model,
          );

          if (creditsError) {
            observe({
              type: "user",
              session_id,
              uuid: request.runId,
              message: { content: request.prompt },
            });
          }

          observe({
            type: "result",
            subtype: "error_max_structured_output_retries",
            is_error: true,
            ...(creditsError ? { errors: ["Fable requires usage credits"] } : {}),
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
          (request.sharedComputer
            ? `curl -fsS --noproxy '*' --unix-socket ${request.sharedComputerPaths?.socket} --data-binary 'scrot desktop.png' ${sharedCommandUrl} && `
            : "") + "cat || exit\nprintf 'edited once\\n' >> claude-stop.txt\nexit 7";

        const rejectResume =
          provider === "claude" && rejectClaudeResume && !!request.conversation?.threadId;

        const code = `
        if (${rejectResume}) {
          console.log(JSON.stringify({ type: "resume_missing" }));
          process.exit(0);
        }
        if (${JSON.stringify(provider)} === "claude") console.log(JSON.stringify({ type: "prompt_dispatched" }));
        for (const frame of ${JSON.stringify(frames)}) console.log(JSON.stringify(frame));
        if (${hold}) {
          if (${edit} || ${JSON.stringify(provider)} !== "claude") {
            console.log(JSON.stringify({ type: "accepted", session_id: ${JSON.stringify(session_id)} }));
          }
          if (${JSON.stringify(provider)} === "claude") {
            process.stdin.once("data", () => {
              if (${lateAck}) {
                console.log(JSON.stringify({ type: "accepted", session_id: ${JSON.stringify(session_id)} }));
              }
              if (${edit || lateAck}) {
                console.log(JSON.stringify({ type: "stopped_session", usable: true, session_id: ${JSON.stringify(session_id)} }));
              }
              process.exit(0);
            });
          }
          if (${edit}) {
            const request = require("node:http").request(
              { socketPath: ${JSON.stringify(request.nativeToolSocket)}, method: "POST", path: "/", headers: ${nativeToolHeaders(request.nativeTools)} },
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
        } else if (!${fail || failAfterLoss}) {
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
          ...(provider === "claude" && (request.preload?.onInjected || failAfterLoss)
            ? {
                inputProtocol: {
                  stdoutFormat: "jsonl" as const,
                  start: () => {},
                  cancel: (send: (value: unknown) => void) => send({ kind: "cancel" }),
                  receiveCancellation: (line: string) => {
                    const frame = JSON.parse(line);
                    if (frame.type === "stopped_session") {
                      request.onStoppedSession?.(frame.session_id, frame.usable);
                    }
                  },
                  validate: (line: string) => {
                    if (JSON.parse(line).type === "resume_missing") {
                      throw new AdeError(
                        "thread_resume_rejected",
                        "Claude could not find the saved session.",
                      );
                    }
                  },
                  receive: (line: string) => {
                    const frame = JSON.parse(line);
                    if (frame.type === "prompt_dispatched") {
                      request.onPromptDispatch?.(true);
                    } else if (frame.type === "accepted") {
                      request.preload?.onInjected?.(frame.session_id);
                    }

                    if (frame.type === "transcript_lost") {
                      request.onTranscriptLost?.(frame.session_id);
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
  // The scripted turns run shell edits; approval prompts are covered by the permission tests.
  engine.db.saveSettings({ ...engine.db.settings(), default_permission_mode: "full" });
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
    const native = defined((await detail()).session.threads.claude, "claude thread").thread_id;

    await completed(await send("Codex work before the unsuccessful switch", codex));
    const cursor = defined((await detail()).session.threads.claude, "claude thread").history_rowid;
    await status(await send("fail this turn", claude)).toBe("failed");
    await expect.poll(() => engine.isActive(`viber:${session.id}`)).toBe(false);

    expect(defined((await detail()).session.threads.claude, "claude thread").history_rowid).toBe(
      cursor,
    );

    await completed(await send("Retry the Claude handoff", claude));
    expect(requests.at(-1)?.prompt).toContain("Codex work before the unsuccessful switch");
    expect(requests.at(-1)?.conversation?.threadId).toBe(native);

    const creditFailure = await send("Fable credit rejection", {
      ...claude,
      model: "claude-fable-5-2",
    });

    await status(creditFailure).toBe("failed");
    const afterCreditFailure = await detail();

    expect(afterCreditFailure.messages.at(-1)).toMatchObject({
      error: expect.stringContaining("requires usage credits"),
    });

    await completed(await send("Switch models after credit rejection", claude));

    await completed(await send("New Codex context", codex));
    const stopped = await send("hold this turn");
    await expect.poll(async () => (await detail()).session.thread?.status).toBe("uncertain");
    await rpc.call("viber.session.cancel", scope);
    await status(stopped).toBe("cancelled");

    await expect(send(continueLabel, claude, stopped)).rejects.toMatchObject({
      kind: "recovery",
    });

    await completed(await send("Check the previous Codex work", claude));
    expect(requests.at(-1)?.conversation?.threadId).toBe(native);
    expect(requests.at(-1)?.prompt).toContain("New Codex context");
    expect(requests.at(-1)?.prompt).not.toContain("Claude takes over");

    expect(defined((await detail()).session.threads.claude, "claude thread").thread_id).toBe(
      native,
    );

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

    const stoppedEarly = await send("hold this turn");

    await expect
      .poll(
        () =>
          engine.db.all<{ dispatched: number }>(
            "SELECT json_extract(execution,'$.promptDispatched') AS dispatched FROM utility_runs WHERE viber_message_id=?",
            stoppedEarly,
          )[0]?.dispatched,
      )
      .toBe(1);

    await rpc.call("viber.session.cancel", scope);
    await status(stoppedEarly).toBe("cancelled");
    expect((await detail()).claude_can_continue).toBe(false);

    await expect(send(continueLabel, undefined, stoppedEarly)).rejects.toMatchObject({
      kind: "recovery",
    });

    const stoppedClaude = await send("apply edit and stop", undefined, undefined, true);
    await expect.poll(() => inspect().catch(() => null)).toMatchObject({ text: "edited once\n" });
    expect(desktopCommands).toEqual(["POST /exec scrot desktop.png"]);
    await expect.poll(async () => (await detail()).session.thread?.status).toBe("uncertain");
    await rpc.call("viber.session.cancel", scope);
    await status(stoppedClaude).toBe("cancelled");
    expect((await detail()).claude_can_continue).toBe(true);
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

    expect(defined((await detail()).session.threads.claude, "claude thread").thread_id).toBe(
      native,
    );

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
    const replacement = defined((await detail()).session.threads.claude, "claude thread").thread_id;
    expect(replacement).not.toBe(native);

    const failedSave = await send("Fail after a lost Claude transcript");
    await status(failedSave).toBe("failed");
    await expect.poll(() => engine.isActive(`viber:${session.id}`)).toBe(false);
    const afterFailedSave = await detail();
    expect(afterFailedSave.claude_session_lost).toBe(true);
    expect(afterFailedSave.claude_can_continue).toBeUndefined();
    expect(afterFailedSave.session.threads.claude).toBeUndefined();
    const attemptsBeforeFresh = requests.length;

    await completed(await send("Use the recovered context"));
    expect(requests).toHaveLength(attemptsBeforeFresh + 1);
    expect(requests.at(-1)?.conversation?.threadId).toBeUndefined();
    expect(requests.at(-1)?.prompt).toContain("Simulate a lost Claude transcript");
    expect(afterFailedSave.messages.some(({ id }) => id === failedSave)).toBe(true);
    const afterFresh = await detail();
    expect(afterFresh.claude_session_lost).toBeUndefined();

    expect(defined(afterFresh.session.threads.claude, "fresh claude thread").thread_id).not.toBe(
      replacement,
    );

    const held = await send("acknowledge after stop");

    await expect
      .poll(
        () =>
          engine.db.all(
            "SELECT 1 FROM utility_events WHERE run_id=? AND kind='run.started'",
            requests.at(-1)?.runId,
          ).length && requests.at(-1)?.prompt.endsWith("acknowledge after stop"),
      )
      .toBe(true);

    await rpc.call("viber.session.cancel", scope);
    await status(held).toBe("cancelled");
    expect((await detail()).claude_can_continue).toBe(true);

    rejectClaudeResume = true;
    const attempts = requests.length;
    const rejected = await send(continueLabel, undefined, held);
    await status(rejected).toBe("failed");
    const afterRejection = await detail();
    expect(afterRejection.session.threads.claude).toBeUndefined();
    expect(afterRejection.session.threads.codex).toBeDefined();
    expect(afterRejection.native_session_lost).toBe(true);
    expect(afterRejection.continuable_message_id).toBeNull();
    expect(requests).toHaveLength(attempts + 1);

    await completed(await send("Read the existing edit"));
    expect(requests.at(-1)?.conversation?.threadId).toBeUndefined();
    expect((await detail()).native_session_lost).toBeUndefined();
    expect(await inspect()).toMatchObject({ text: "edited once\n" });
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
