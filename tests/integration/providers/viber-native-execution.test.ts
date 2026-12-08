import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import type { CoreEvent, ProviderId } from "../../../apps/core/domain";
import { Rpc } from "../../../apps/core/rpc";
import { testProfileIds as builtInProfiles } from "../../helpers/viber-fixtures";
import { CodexProvider } from "../../../apps/core/execution/providers/codex/codex";
import { AntigravityProvider } from "../../../apps/core/execution/providers/antigravity/antigravity";
import type { AgentRunRequest } from "../../../apps/core/execution/providers/contracts";
import type { ViberSession } from "../../../apps/core/vibers/contracts";
import { VIBESTAR_DB_NAME } from "../../../apps/core/storage/contracts";
import { migrateDataRoot } from "../../../apps/core/storage/migrate-root";
import { viberSnapshotKeyPath } from "../../../apps/core/storage/viber-snapshots";
import { exists } from "../../../apps/core/workspace/paths";
import {
  createFixtureEngine,
  fixtureRepository,
  detectFixtureProvider,
} from "../../helpers/fixtures";

it.each(["codex", "antigravity"] as const)(
  "%s runs its native tool loop, recovers explicitly, and hands off across a restart",
  async (providerName) => {
    const directory = await mkdtemp(join(tmpdir(), "vibestar-native-session-"));
    const snapshotKey = viberSnapshotKeyPath(join(directory, "data", "state", VIBESTAR_DB_NAME));
    const codexState = join(homedir(), ".codex");
    const geminiState = join(homedir(), ".gemini");
    const antigravityState = join(homedir(), ".config", "antigravity");
    const requests: AgentRunRequest[] = [];
    const adapters = { codex: new CodexProvider(), antigravity: new AntigravityProvider() };
    let mode:
      | "success"
      | "invalid"
      | "partial"
      | "truncated"
      | "wait"
      | "wait-before-init"
      | "resume-rejected"
      | "resume-missing"
      | "resume-corrupt"
      | "startup-error" = "success";
    let advanceForFallback: (() => void) | undefined;
    let supportsAcp = false;
    let sourcePath = "";
    let otherWorkspace = "";
    let handoffThreadId: string | undefined;
    let foreignCodexThreadId: string | undefined;
    const foreignThreadWrites: unknown[] = [];
    const answerText = "Native agent verified the edit.";
    const events: string[] = [];

    const providers = (_stage: number, name: ProviderId = providerName as ProviderId) => {
      const adapter = adapters[name as "codex" | "antigravity"];
      return {
        ...adapter,
        detect: async () => {
          const detection = { ...(await detectFixtureProvider()), provider: name };
          detection.models.push({ id: "other-model", supportedEfforts: ["low", "high"] });
          if (name === "antigravity" && supportsAcp) {
            detection.capabilities.push("acp");
          }

          return detection;
        },
        invocation: (request: AgentRunRequest) => {
          requests.push(request);
          if (!request.conversation?.threadId) {
            advanceForFallback?.();
          }

          const invocation = adapter.invocation(request);

          const nativeId =
            request.conversation?.threadId ||
            (name === "antigravity" ? handoffThreadId : foreignCodexThreadId) ||
            request.runId;

          const script = `
            const fs = require('node:fs');
            const cp = require('node:child_process');
            const emit = value => console.log(JSON.stringify(value));
            const nativeId = ${JSON.stringify(nativeId)};
            const resumeId = ${JSON.stringify(request.conversation?.threadId)};
            const model = ${JSON.stringify(request.config.model)};
            const mode = ${JSON.stringify(mode)};
            const answer = ${JSON.stringify(answerText)};
            const toolLoop = prompt => {
              if (prompt !== ${JSON.stringify(
                name === "antigravity" && request.systemInstructions
                  ? `${request.systemInstructions}\n\n${request.prompt}`
                  : request.prompt,
              )}) throw Error('Wrong native prompt');
              if (mode === 'wait') {
                if (${JSON.stringify(name)} === 'codex') {
                  emit({method:'item/reasoning/summaryTextDelta',params:{itemId:'thought',delta:'REASONING_SENTINEL'}});
                  emit({method:'item/agentMessage/delta',params:{itemId:'partial',delta:'Partial reply before stop'}});
                } else {
                  emit({event:'step_update',step_update:{step_type:'agent_response',step_index:4,text:'Partial reply before stop'}});
                  emit({event:'step_update',step_update:{step_type:'thinking',step_index:5,thinking:'REASONING_SENTINEL'}});
                }
                setInterval(() => {}, 1000);
                return;
              }
              for (const path of ${JSON.stringify(
                [join(directory, "private.txt"), snapshotKey, sourcePath, otherWorkspace].filter(
                  Boolean,
                ),
              )}) {
                try { fs.readFileSync(path); throw Error('Host or sibling files were exposed: ' + path); }
                catch (error) { if (!['ENOENT', 'EACCES'].includes(error.code)) throw error; }
              }
              const visible = ${JSON.stringify(name === "codex" ? [codexState] : [geminiState, antigravityState])};
              const hidden = ${JSON.stringify(name === "codex" ? [geminiState, antigravityState] : [codexState])};
              for (const path of visible) {
                if (fs.readFileSync(path + '/fixture', 'utf8') !== 'synthetic state') throw Error('Selected provider state was not mounted');
              }
              for (const path of hidden) {
                if (fs.existsSync(path + '/fixture')) throw Error('Unselected provider state was mounted');
              }
              if (${JSON.stringify(name)} === 'codex' && fs.readFileSync(${JSON.stringify(join(codexState, "config.toml"))}, 'utf8') !== '') {
                throw Error('Codex config was not masked');
              }
              const before = fs.readFileSync('source.txt', 'utf8');
              fs.writeFileSync('source.txt', before + 'changed\\n');
              const verification = "if(!require('node:fs').readFileSync('source.txt','utf8').includes('changed'))process.exit(1)";
              const command = JSON.stringify([process.execPath, '-e', verification]);
              cp.execFileSync(process.execPath, ['-e', verification]);
              if (${JSON.stringify(name)} === 'codex') {
                emit({ method:'item/completed', params:{item:{id:'edit',type:'fileChange',status:'completed',changes:[{path:'source.txt',kind:'update'}]}} });
                emit({ method:'item/started', params:{item:{id:'check',type:'commandExecution',status:'inProgress',command}} });
                emit({ method:'item/completed', params:{item:{id:'check',type:'commandExecution',status:'completed',command,exitCode:0,aggregatedOutput:'verified'}} });
                emit({ method:'thread/tokenUsage/updated',params:{tokenUsage:{total:{inputTokens:1000},last:{inputTokens:12}}} });
                emit({ method:'item/completed',params:{item:{id:'answer',type:'agentMessage',text:answer}} });
                if(mode === 'partial') process.exit(2);
                if(mode !== 'truncated') emit({method:'turn/completed',params:{turn:{status:'completed'}}});
                else process.exit(0);
              } else {
                emit({event:'step_update',step_update:{step_index:1,step_type:'tool',tool_name:'replace_file_content',state:'DONE',tool_info:{parameters:{TargetFile:'source.txt'},output:'RAW_TOOL_OUTPUT'}}});
                emit({event:'step_update',step_update:{step_index:2,step_type:'tool',tool_name:'run_command',state:'DONE',tool_info:{parameters:{CommandLine:command},exit_code:0,stdout:'verified'},usage:{input_tokens:12}}});
                emit({event:'step_update',step_update:{step_index:3,step_type:'agent_response',state:'DONE',text:answer}});
                if(mode === 'partial') process.exit(2);
                if(mode !== 'truncated') emit({event:'result',result:{status:'SUCCESS',response:answer,conversation_id:nativeId,usage:{input_tokens:12}}});
              }
            };
            if (mode === 'wait-before-init') {
              setInterval(() => {}, 1000);
            } else if (${JSON.stringify(name)} === 'codex') {
              let confirmed = false;
              require('node:readline').createInterface({input:process.stdin}).on('line', line => {
                const r=JSON.parse(line);
                if(r.method==='initialize') emit({id:r.id,result:{}});
                if(r.method==='thread/start' || r.method==='thread/resume') {
                  if (r.method !== (resumeId ? 'thread/resume' : 'thread/start') || r.params.threadId !== resumeId) throw Error('Wrong native thread request');
                  if (r.params.developerInstructions !== ${JSON.stringify(request.systemInstructions)}) throw Error('Wrong native developer instructions');
                  if(mode === 'invalid' || (mode === 'resume-rejected' && resumeId)) {
                    emit({id:r.id,error:{message:mode === 'invalid' ? 'Invalid model request' : 'no rollout found for thread id ' + resumeId}});
                    return;
                  }
                  if(mode === 'resume-corrupt' && resumeId) {
                    emit({id:r.id,error:{message:'Failed to parse rollout: invalid JSON'}});
                    return;
                  }
                  if(mode === 'startup-error') {
                    emit({id:r.id,error:{message:'Backend unavailable'}});
                    return;
                  }
                  confirmed = true;
                  emit({id:r.id,result:{thread:{id:nativeId}}});
                }
                if(r.method==='turn/interrupt') {
                  if (r.params.threadId !== nativeId || r.params.turnId !== 'turn') throw Error('Wrong interrupted turn');
                  emit({method:'turn/completed',params:{threadId:nativeId,turn:{id:'turn',status:'interrupted'}}});
                  process.exit(0);
                }
                if(r.method==='turn/start') {
                  if (!confirmed) throw Error('Prompt sent before the thread was confirmed');
                  if (r.params.model !== model || r.params.threadId !== nativeId) throw Error('Wrong turn model or thread');
                  emit({id:r.id,result:{turn:{id:'turn'}}});
                  toolLoop(r.params.input[0].text);
                }
              });
            } else {
              const args = process.argv.slice(1);
              if(args.includes('--json-schema')) throw Error('Unexpected output schema');
              const resume = args.indexOf('--conversation');
              if ((resume === -1 ? undefined : args[resume + 1]) !== resumeId) throw Error('Wrong resume identity');
              if (args[args.indexOf('--model') + 1] !== model) throw Error('Wrong turn model');
              if(mode === 'invalid') { console.error('Native thread not found'); process.exit(1); }
              if(mode === 'startup-error') { console.error('Backend unavailable'); process.exit(1); }
              if(mode === 'resume-corrupt' && resumeId) {
                console.error('error: Failed to read saved conversation: corrupted data');
                process.exit(1);
              }
              if(mode === 'resume-missing' && resumeId) {
                console.error('error: conversation ' + JSON.stringify(resumeId) + ' not found');
                process.exit(1);
              }
              const rejected = mode === 'resume-rejected' && resumeId;
              if (resumeId) console.log('');
              emit({event:'init',conversation_id:rejected ? 'unexpected-thread' : nativeId,init:{model}});
              let input='';
              process.stdin.on('data', chunk => input += chunk);
              process.stdin.on('end', () => {
                if (rejected) throw Error('Prompt sent before the thread was confirmed');
                toolLoop(JSON.parse(input).message.content);
              });
            }
          `;

          const inputProtocol =
            "inputProtocol" in invocation ? invocation.inputProtocol : undefined;

          if (foreignCodexThreadId && name === "codex" && inputProtocol) {
            const start = inputProtocol.start;

            inputProtocol.start = (write, end) =>
              start((message) => {
                if (
                  typeof message === "object" &&
                  message !== null &&
                  "method" in message &&
                  message.method === "turn/start"
                ) {
                  foreignThreadWrites.push(message);
                }

                write(message);
              }, end);
          }

          return {
            ...invocation,
            args: ["-e", script, "--", ...invocation.args],
          };
        },
      };
    };

    let engine = await createFixtureEngine(join(directory, "data"), providers);
    let rpc = new Rpc(engine);

    expect(await exists(snapshotKey)).toBe(true);

    try {
      const bin = join(homedir(), ".local", "bin");
      await mkdir(bin, { recursive: true });
      for (const executable of ["codex", "agy"]) {
        await writeFile(join(bin, executable), '#!/bin/sh\nexec node "$@"\n', { mode: 0o700 });
      }

      for (const state of [codexState, geminiState, antigravityState]) {
        await mkdir(state, { recursive: true });
        await writeFile(join(state, "fixture"), "synthetic state");
      }

      await writeFile(join(codexState, "config.toml"), "SYNTHETIC_CONFIG");
      await writeFile(join(directory, "private.txt"), "host-only");
      const { repo } = await fixtureRepository(engine, directory);
      sourcePath = join(repo.path, "source.txt");
      const profileId = builtInProfiles.implementer;
      const profile = engine.vibers.profile(profileId);
      const selection = { provider: providerName, model: "next-model", effort: "high" };

      const create = async (pId: string = profileId) => {
        const result = (await rpc.call("viber.session.create", {
          request_id: randomUUID(),
          profile_id: pId,
          repository_id: repo.id,
          selection,
        })) as ViberSession;

        const workspace = engine.viberSessions.store.workspace(result.id);

        await engine.git.prepare(repo, workspace, undefined, (value) =>
          engine.viberSessions.store.saveWorkspace(result.id, value),
        );

        return result;
      };

      const session = await create();

      const send = (extra: Record<string, unknown> = {}) =>
        rpc.call("viber.session.send", {
          session_id: session.id,
          profile_id: profileId,
          request_id: randomUUID(),
          content: "Edit source and verify it",
          history_ids: [],
          ...extra,
        });

      const settled = async (status = "completed", target = session) => {
        await expect
          .poll(
            () =>
              engine.viberSessions.store
                .detail(target.id, target.profile_id)
                .messages.filter((message) => message.role === "user")
                .at(-1),
            { timeout: 10000 },
          )
          .toMatchObject({ status });

        await expect.poll(() => engine.isActive(`viber:${target.id}`)).toBe(false);
        return engine.viberSessions.store.session(target.id, target.profile_id);
      };

      const onEvent = (event: CoreEvent) => {
        if (event.event === "utility.event") {
          events.push(String(event.kind));
        }
      };

      engine.on("event", onEvent);
      expect(requests).toEqual([]);
      await send();
      const first = await settled();
      const workspace = engine.viberSessions.store.workspace(session.id);
      expect(workspace.repo_id).toBe(repo.id);
      expect(workspace.worktree_path).not.toBe(repo.path);
      expect(await engine.git.assertOwnedTask(workspace)).toBe(workspace.worktree_path);
      expect(await readFile(sourcePath, "utf8")).toBe("base\n");

      expect(await readFile(join(workspace.worktree_path, "source.txt"), "utf8")).toBe(
        "base\nchanged\n",
      );

      expect(
        await rpc.call("viber.session.inspect", {
          session_id: session.id,
          profile_id: profileId,
          path: "source.txt",
        }),
      ).toMatchObject({ files: ["source.txt"], text: "base\nchanged\n" });

      expect(events).toEqual(
        expect.arrayContaining(["file.changed", "command.finished", "message", "run.completed"]),
      );

      expect(engine.db.all("SELECT input_tokens,provider_session_id FROM ai_usage")).toEqual([
        { input_tokens: 12, provider_session_id: first.thread?.thread_id },
      ]);

      expect(first.thread).toMatchObject({
        provider: providerName,
        model: "next-model",
        status: "ready",
      });

      expect(engine.vibers.profile(profileId)).toEqual(profile);

      engine.off("event", onEvent);
      await rpc.close();
      await engine.close();
      engine = await createFixtureEngine(join(directory, "data"), providers);
      rpc = new Rpc(engine);
      expect(requests).toHaveLength(1);
      await send({ content: "Continue with one new instruction" });
      await settled();

      expect(requests[1].conversation).toEqual({
        threadId: first.thread?.thread_id,
        confirmResume: true,
      });

      expect(requests[1].prompt).toBe("Continue with one new instruction");
      expect(requests[1].cwd).toBe(workspace.worktree_path);

      const siblingProfileId = randomUUID();

      engine.vibers.saveProfile(
        {
          ...profile,
          id: siblingProfileId,
          name: "Sibling Implementer",
        },
        null,
      );

      const sibling = await create(siblingProfileId);

      engine.viberSessions.send({
        session_id: sibling.id,
        profile_id: siblingProfileId,
        request_id: randomUUID(),
        content: "Sibling edit",
        history_ids: [],
      });

      await settled("completed", sibling);

      otherWorkspace = join(
        engine.viberSessions.store.workspace(sibling.id).worktree_path,
        "source.txt",
      );

      expect(requests[2].conversation).toEqual({});
      expect(requests[2].cwd).not.toBe(workspace.worktree_path);

      const legacyThread = {
        ...first.thread!,
        configuration: createHash("sha256")
          .update(
            JSON.stringify({
              provider: providerName,
              model: providerName === "codex" ? selection.model : "",
              access: profile.execution.access,
              instructions: profile.instructions,
            }),
          )
          .digest("hex"),
      };

      engine.db.run(
        "UPDATE viber_sessions SET thread=?,threads=? WHERE id=?",
        JSON.stringify(legacyThread),
        JSON.stringify({ [providerName]: legacyThread }),
        session.id,
      );

      const modelSwitch = "Continue on the newly selected model";

      await send({
        selection: { ...selection, model: "other-model", effort: "low" },
        content: modelSwitch,
      });

      const changed = await settled();

      expect(requests[3]).toMatchObject({
        conversation: { threadId: first.thread?.thread_id, confirmResume: true },
        config: { model: "other-model", effort: "low" },
        prompt: modelSwitch,
      });

      expect(changed.thread).toMatchObject({
        thread_id: first.thread?.thread_id,
        model: "other-model",
      });

      expect(changed.thread?.configuration).not.toBe(legacyThread.configuration);
      expect(changed.selection).toMatchObject({ model: "other-model", effort: "low" });

      await send({
        selection: { ...changed.selection, effort: "high" },
        content: "Continue after the model change",
      });

      await settled();

      expect(requests[4].conversation).toEqual({
        threadId: changed.thread?.thread_id,
        confirmResume: true,
      });

      expect(requests[4].config.effort).toBe("high");
      expect(requests[4].prompt).toBe("Continue after the model change");

      mode = "invalid";
      const before = await readFile(join(workspace.worktree_path, "source.txt"), "utf8");
      const failedRequest = { request_id: randomUUID(), content: "Do not replay this request" };
      await send(failedRequest);
      await settled("failed");
      expect(await readFile(join(workspace.worktree_path, "source.txt"), "utf8")).toBe(before);
      expect(requests).toHaveLength(6);
      await send(failedRequest);
      expect(requests).toHaveLength(6);
      await expect(send()).rejects.toThrow("acknowledge");
      mode = "success";

      await send({
        selection,
        new_thread: true,
        acknowledge_uncertain: true,
        content: "Inspect current files before the next edit",
      });

      await settled();
      expect(requests[6].conversation).toEqual({});
      expect(requests[6].prompt).not.toContain("Do not replay");

      mode = "partial";
      await send({ content: "A turn that changes files before failing" });
      await settled("failed");
      expect(await readFile(join(workspace.worktree_path, "source.txt"), "utf8")).not.toBe(before);
      await expect(send()).rejects.toThrow("acknowledge");
      mode = "success";

      const partialThread = engine.viberSessions.store.session(session.id, profileId).thread
        ?.thread_id;

      await send({
        acknowledge_uncertain: true,
        content: "Inspect partial changes; continue only this instruction",
      });

      await settled();

      expect(requests.at(-1)?.conversation).toEqual({
        threadId: partialThread,
        confirmResume: true,
      });

      expect(requests.at(-1)?.prompt).toBe(
        "Inspect partial changes; continue only this instruction",
      );

      mode = "truncated";
      await send();
      await settled("failed");

      expect(
        engine.viberSessions.store.detail(session.id, profileId).messages.at(-1)?.error,
      ).toContain("completed native turn");

      mode = "wait";

      const interrupted = {
        request_id: randomUUID(),
        content: "Finish the original edit",
        acknowledge_uncertain: true,
      };

      await send(interrupted);

      await expect
        .poll(
          () =>
            engine.db.all<{ pid: number }>(
              "SELECT pid FROM utility_runs WHERE viber_session_id=? ORDER BY rowid DESC LIMIT 1",
              session.id,
            )[0]?.pid,
        )
        .toBeGreaterThan(1);

      const nativeIdFor = (messageId: string) =>
        engine.db.all<{ conversation_id: string | null }>(
          "SELECT conversation_id FROM utility_runs WHERE viber_message_id=?",
          messageId,
        )[0]?.conversation_id;

      await expect
        .poll(
          () =>
            engine.db.all<{ dispatched: number }>(
              "SELECT json_extract(execution,'$.promptDispatched') AS dispatched FROM utility_runs WHERE viber_message_id=?",
              interrupted.request_id,
            )[0]?.dispatched,
        )
        .toBe(1);

      await expect.poll(() => nativeIdFor(interrupted.request_id)).toBeTruthy();
      const interruptedThread = nativeIdFor(interrupted.request_id);
      const count = requests.length;
      supportsAcp = providerName === "antigravity";
      await rpc.close();
      await engine.close();
      engine = await createFixtureEngine(join(directory, "data"), providers);
      rpc = new Rpc(engine);
      expect(requests).toHaveLength(count);

      expect(engine.viberSessions.store.detail(session.id, profileId).messages.at(-1)?.status).toBe(
        "interrupted",
      );

      await expect(send()).rejects.toThrow("acknowledge");
      mode = "success";

      const continueRequest = (messageId: string) => ({
        acknowledge_uncertain: true,
        content: "Continue where you left off.",
        continue_message_id: messageId,
      });

      const resumePrompt = "Continue where you left off.";

      const savedRun = (runId: string) =>
        engine.db.all<{ conversation_id: string | null; resume_thread_id: string | null }>(
          "SELECT conversation_id,json_extract(execution,'$.resumeThreadId') AS resume_thread_id FROM utility_runs WHERE id=?",
          runId,
        )[0];

      await send(continueRequest(interrupted.request_id));
      const continuedSession = await settled();
      expect(requests).toHaveLength(count + 1);

      const stopTurn = async (content: string) => {
        mode = "wait";

        const request = {
          request_id: randomUUID(),
          content,
          selection,
          acknowledge_uncertain: true,
        };

        await send(request);
        await expect.poll(() => nativeIdFor(request.request_id)).toBeTruthy();

        await expect
          .poll(
            () =>
              engine.db.all(
                "SELECT e.id FROM utility_events e JOIN utility_runs r ON r.id=e.run_id WHERE r.viber_message_id=? AND e.kind='message'",
                request.request_id,
              ).length,
          )
          .toBeGreaterThan(0);

        await rpc.call("viber.session.cancel", { session_id: session.id, profile_id: profileId });
        await settled("cancelled");
        return request;
      };

      expect(requests[count]).toMatchObject({
        conversation: { threadId: interruptedThread, confirmResume: true },
        prompt: resumePrompt,
      });

      expect(continuedSession.thread?.thread_id).toBe(interruptedThread);
      if (supportsAcp) {
        expect(continuedSession.thread?.protocol).toBe("print");
        expect(requests[count].conversation?.protocol).toBeUndefined();
      }

      expect(savedRun(requests[count].runId)).toEqual({
        conversation_id: interruptedThread,
        resume_thread_id: interruptedThread,
      });

      const file = join(workspace.worktree_path, "source.txt");

      supportsAcp = false;
      const rejectionModes = ["resume-rejected", "resume-corrupt"] as const;
      for (const rejectionMode of rejectionModes) {
        const stopped = await stopTurn("Continue this edit if the native thread is gone");
        const stoppedThread = nativeIdFor(stopped.request_id);
        const beforeFallback = requests.length;
        const beforeEdit = await readFile(file, "utf8");

        mode = rejectionMode;
        await send(continueRequest(stopped.request_id));
        const failed = await settled("failed");

        expect(requests.slice(beforeFallback)).toMatchObject([
          { conversation: { threadId: stoppedThread, confirmResume: true }, prompt: resumePrompt },
        ]);

        expect(failed.thread).toBeNull();
        expect(await readFile(file, "utf8")).toBe(beforeEdit);

        mode = "success";
        const newInstruction = "Check the files after the native session was lost";
        await send({ content: newInstruction, acknowledge_uncertain: true });
        await settled();

        expect(requests.at(-1)).toMatchObject({
          conversation: {},
          prompt: expect.stringContaining(newInstruction),
        });
      }

      if (providerName === "antigravity") {
        const savedThread = engine.viberSessions.store.session(session.id, profileId).thread!;

        engine.db.run(
          "UPDATE viber_sessions SET thread=json_remove(thread,'$.protocol'),threads=json_remove(threads,'$.antigravity.protocol') WHERE id=?",
          session.id,
        );

        mode = "resume-missing";
        const beforeFallback = requests.length;

        await send({
          content: "Recover a missing legacy print conversation",
          acknowledge_uncertain: true,
        });

        const recovered = await settled();

        expect(requests.slice(beforeFallback)).toMatchObject([
          { conversation: { threadId: savedThread.thread_id } },
          {
            conversation: {},
            prompt: expect.stringContaining("Recover a missing legacy print conversation"),
          },
        ]);

        expect(recovered.thread?.thread_id).toBe(requests.at(-1)?.runId);
      }

      if (providerName === "codex") {
        const beforeFallback = requests.length;
        mode = "resume-rejected";
        await send({ content: "Recover on an ordinary send" });
        await settled();
        const [attempted, replacement] = requests.slice(beforeFallback);
        expect(requests).toHaveLength(beforeFallback + 2);
        expect(attempted.prompt).toBe("Recover on an ordinary send");
        expect(replacement.conversation).toEqual({});
        expect(replacement.prompt).toContain("Recover on an ordinary send");
        expect(replacement.prompt).toContain("Inspect current files before the next edit");
        expect(replacement.prompt).not.toContain("RAW_TOOL_OUTPUT");
      }

      if (providerName === "codex") {
        for (const expires of [false, true]) {
          await stopTurn("Preserve the stopped edit within the shared deadline");
          const beforeFallback = requests.length;
          const before = await readFile(file, "utf8");
          mode = "resume-rejected";
          const realNow = Date.now;
          let clockAdvance = 0;
          const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + clockAdvance);

          advanceForFallback = () => {
            clockAdvance = expires ? profile.execution.timeout_secs * 1000 : 1;
          };

          try {
            await send({
              content: "Check the file within the shared deadline",
              acknowledge_uncertain: true,
            });

            await settled(expires ? "failed" : "completed");
          } finally {
            advanceForFallback = undefined;
            clock.mockRestore();
          }

          expect(requests).toHaveLength(beforeFallback + 2);
          if (expires) {
            expect(savedRun(requests[beforeFallback].runId).conversation_id).toBeNull();

            expect(
              engine.viberSessions.store.detail(session.id, profileId).messages.at(-1)?.error,
            ).toContain("deadline expired before provider dispatch");
          }

          expect(await readFile(file, "utf8")).toBe(expires ? before : before + "changed\n");
        }

        mode = "success";
        await send({ acknowledge_uncertain: true, content: "Inspect after the expired attempt" });
        await settled();
      }

      mode = "success";
      const otherProvider = providerName === "codex" ? "antigravity" : "codex";

      const previousSession = engine.viberSessions.store.session(session.id, profileId);
      const previousThread = previousSession.thread?.thread_id;
      const previousSelection = previousSession.selection;
      expect(previousThread).toBeTruthy();
      if (providerName === "codex") {
        // Each provider owns its namespace and can issue the same opaque ID.
        handoffThreadId = previousThread;
      }

      const detail = () => engine.viberSessions.store.detail(session.id, profileId);
      const priorMessages = detail().messages;

      const workspaceFile = join(workspace.worktree_path, "source.txt");
      const beforeHandoff = await readFile(workspaceFile, "utf8");
      const beforeHandoffCount = requests.length;

      const handoff = {
        request_id: randomUUID(),
        selection: { ...selection, provider: otherProvider },
        content: "Apply the first checkpoint with the other provider",
      };

      await send(handoff);
      const switched = await settled();
      const bootstrap = requests[beforeHandoffCount];
      expect(bootstrap.conversation).toEqual({});
      expect(bootstrap.cwd).toBe(workspace.worktree_path);

      const transferred = JSON.parse(bootstrap.prompt.slice(bootstrap.prompt.indexOf("\n\n") + 2));

      expect(transferred).toMatchObject({
        instructions: profile.instructions,
        inputs: [
          {
            role: "context",
            content: expect.stringContaining("Continue with one new instruction"),
          },
          { role: "user", content: handoff.content },
        ],
      });

      expect(transferred.inputs[0].content).toContain("Exit code: 0\nverified");
      expect(bootstrap.prompt).not.toContain("RAW_TOOL_OUTPUT");
      expect(bootstrap.prompt).not.toContain("Sibling edit");

      expect(switched.thread).toMatchObject({
        provider: otherProvider,
        thread_id: handoffThreadId || bootstrap.runId,
        status: "ready",
      });

      const followUp = "Apply the second checkpoint with the other provider";
      await send({ content: followUp });
      await settled();

      expect(requests[beforeHandoffCount + 1]).toMatchObject({
        conversation: { threadId: switched.thread?.thread_id, confirmResume: true },
        prompt: followUp,
      });

      const afterSwitch = detail();
      await rpc.close();
      await engine.close();
      engine = await createFixtureEngine(join(directory, "data"), providers);
      rpc = new Rpc(engine);

      await send(handoff);
      expect(detail()).toEqual(afterSwitch);
      expect(requests).toHaveLength(beforeHandoffCount + 2);
      expect(await readFile(workspaceFile, "utf8")).toBe(`${beforeHandoff}changed\nchanged\n`);

      const returnTurn = {
        request_id: randomUUID(),
        selection: previousSelection,
        content: "Apply the final checkpoint with the original provider",
      };

      await send(returnTurn);
      const returned = await settled();

      expect(returned.thread).toMatchObject({
        thread_id: previousThread,
        provider: providerName,
        status: "ready",
      });

      const resumed = requests[beforeHandoffCount + 2];
      expect(resumed.conversation).toEqual({ threadId: previousThread, confirmResume: true });
      expect(resumed.cwd).toBe(workspace.worktree_path);

      expect(resumed.prompt).toContain(handoff.content);
      expect(resumed.prompt).toContain(followUp);

      expect(resumed.prompt.indexOf(handoff.content)).toBeLessThan(
        resumed.prompt.indexOf(followUp),
      );

      expect(resumed.prompt.endsWith("[Current user instruction]\n" + returnTurn.content)).toBe(
        true,
      );

      expect(resumed.prompt).not.toContain("Inspect current files before the next edit");

      await send(returnTurn);
      expect(requests).toHaveLength(beforeHandoffCount + 3);
      const messages = detail().messages;
      expect(messages.slice(0, priorMessages.length)).toEqual(priorMessages);

      expect(
        messages
          .slice(priorMessages.length)
          .map(({ role, content, status }) => ({ role, content, status })),
      ).toEqual(
        [handoff.content, followUp, returnTurn.content].flatMap((content) => [
          { role: "user", content, status: "completed" },
          { role: "assistant", content: "Native agent verified the edit.", status: "completed" },
        ]),
      );

      const continued = "Continue after the round trip";
      await send({ content: continued });
      await settled();

      expect(requests.at(-1)).toMatchObject({
        conversation: { threadId: previousThread, confirmResume: true },
        prompt: continued,
      });

      await send({ selection: handoff.selection, content: "Switch again" });
      await settled();
      const nextSwitch = requests.at(-1)!;

      expect(nextSwitch.conversation).toEqual({
        threadId: switched.thread?.thread_id,
        confirmResume: true,
      });

      expect(nextSwitch.prompt).toContain(returnTurn.content);
      expect(nextSwitch.prompt).toContain(continued);
      expect(nextSwitch.prompt).not.toContain(handoff.content);
      expect(nextSwitch.prompt).not.toContain(followUp);

      expect(await readFile(workspaceFile, "utf8")).toBe(
        `${beforeHandoff}${"changed\n".repeat(5)}`,
      );

      const stoppedAgain = await stopTurn("Do not repeat an edit after an ambiguous result");
      const beforeTruncated = requests.length;
      const beforeTruncatedEdit = await readFile(workspaceFile, "utf8");
      mode = "truncated";
      await send(continueRequest(stoppedAgain.request_id));
      await settled("failed");
      expect(requests).toHaveLength(beforeTruncated + 1);
      expect(await readFile(workspaceFile, "utf8")).toBe(beforeTruncatedEdit + "changed\n");

      const stoppedOnStartup = await stopTurn("Continue only if the provider confirms the thread");
      const beforeError = requests.length;
      const beforeErrorEdit = await readFile(file, "utf8");
      mode = "startup-error";
      await send(continueRequest(stoppedOnStartup.request_id));
      await settled("failed");
      expect(requests).toHaveLength(beforeError + 1);
      expect(await readFile(file, "utf8")).toBe(beforeErrorEdit);

      mode = "success";
      await send({ content: "/clear" });
      await send({ content: `Old context after clear: ${"a".repeat(31000)}` });
      await settled();
      await send({ content: `Recent context after clear: ${"b".repeat(31000)}` });
      await settled();

      const previousNative = engine.viberSessions.store.session(session.id, profileId).thread!;
      mode = "wait-before-init";

      const withoutThread = {
        request_id: randomUUID(),
        content: "Rename cookie=legacyFlag in the interrupted test fixture",
      };

      await send(withoutThread);

      await expect
        .poll(
          () =>
            engine.db.all<{ pid: number }>(
              "SELECT pid FROM utility_runs WHERE viber_message_id=?",
              withoutThread.request_id,
            )[0]?.pid,
        )
        .toBeGreaterThan(1);

      expect(nativeIdFor(withoutThread.request_id)).toBeNull();
      await rpc.call("viber.session.cancel", { session_id: session.id, profile_id: profileId });
      await settled("cancelled");
      expect(nativeIdFor(withoutThread.request_id)).toBeNull();

      mode = "success";
      const beforeFresh = requests.length;
      handoffThreadId = undefined;
      await send(continueRequest(withoutThread.request_id));
      const fresh = await settled();
      expect(requests).toHaveLength(beforeFresh + 1);
      const freshRequest = requests[beforeFresh];

      expect(freshRequest.conversation).toEqual({
        threadId: previousNative.thread_id,
        confirmResume: true,
      });

      expect(freshRequest.prompt).toBe(withoutThread.content);

      expect(engine.viberSessions.store.detail(session.id, profileId).messages).toContainEqual(
        expect.objectContaining({
          id: withoutThread.request_id,
          content: "Rename cookie=[REDACTED] in the interrupted test fixture",
        }),
      );

      expect(
        engine.db.all<{ prompt: string }>(
          "SELECT prompt FROM utility_runs WHERE id=?",
          freshRequest.runId,
        )[0].prompt,
      ).not.toContain("legacyFlag");

      expect(freshRequest.prompt).not.toContain(handoff.content);
      expect(fresh.thread?.thread_id).toBe(previousNative.thread_id);

      expect(savedRun(freshRequest.runId)).toEqual({
        conversation_id: previousNative.thread_id,
        resume_thread_id: previousNative.thread_id,
      });

      const stoppedForSwitch = await stopTurn(
        "Continue the interrupted edit with another provider",
      );

      const countBeforeContinue = requests.length;

      await expect(
        send({
          ...continueRequest(stoppedForSwitch.request_id),
          selection: handoff.selection,
        }),
      ).rejects.toThrow("native provider");

      expect(requests).toHaveLength(countBeforeContinue);

      mode = "success";

      await send({
        content: "Check the earlier work",
        acknowledge_uncertain: true,
        selection: handoff.selection,
      });

      await settled();
      expect(requests.at(-1)?.prompt).toContain(stoppedForSwitch.content);
      expect(requests.at(-1)?.prompt).not.toContain("REASONING_SENTINEL");

      await send({
        selection,
        new_thread: true,
        acknowledge_uncertain: true,
        content: "Start clean on the original provider",
      });

      await settled();

      expect(requests.at(-1)).toMatchObject({
        conversation: {},
        config: { provider: providerName },
      });

      expect(requests.at(-1)?.prompt).not.toContain("Check the earlier work");
      expect(requests.at(-1)?.prompt).not.toContain("Historical messages");

      if (providerName === "codex") {
        const outsiderId = randomUUID();
        engine.vibers.saveProfile({ ...profile, id: outsiderId, name: "Outsider" }, null);
        const outsider = await create(outsiderId);
        foreignCodexThreadId = first.thread!.thread_id;

        await send({
          session_id: outsider.id,
          profile_id: outsiderId,
          content: "Never dispatch this to another Viber's thread",
        });

        await settled("failed", outsider);
        expect(foreignThreadWrites).toEqual([]);

        const runError = engine.db.all<{ error: string }>(
          "SELECT error FROM utility_runs WHERE viber_session_id=?",
          outsider.id,
        )[0].error;

        expect(runError).toContain("The native thread already belongs to another Viber.");
      }

      expect(engine.vibers.profile(profileId)).toEqual(profile);
      expect(engine.db.all("PRAGMA foreign_key_check")).toEqual([]);

      await expect(rpc.call("repository.remove", { id: repo.id, confirmed: true })).rejects.toThrow(
        "Viber sessions",
      );

      await rpc.close();
      await engine.close();

      await expect(migrateDataRoot(engine.root, join(directory, "moved"))).rejects.toThrow(
        "Viber workspaces",
      );
    } finally {
      await rpc.close();
      await engine.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  60000,
);
