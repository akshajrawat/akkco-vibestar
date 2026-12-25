import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ClaudeProvider } from "../../../apps/core/execution/providers/claude/claude";
import { Rpc } from "../../../apps/core/rpc";
import type { TeamDiagnostics } from "../../../apps/core/teams/contracts";
import { testProfileIds } from "../../helpers/viber-fixtures";
import { createFixtureEngine } from "../../helpers/fixtures";
import { defined } from "../../helpers/defined";
import { nativeToolHeaders } from "../../helpers/native-tools";
import { TeamTestProvider } from "../../helpers/team-provider";
import {
  mention,
  responses,
  saveTeam,
  sendTeamMessage,
  teamDetail,
  userMessages,
  waitForResponses,
  waitForTeam,
} from "../../helpers/teams";

let dir: string;
let engine: Awaited<ReturnType<typeof createFixtureEngine>>;
let rpc: Rpc;
let provider: TeamTestProvider;

const implementer = testProfileIds.implementer;
const reviewer = testProfileIds.reviewer;
const planner = testProfileIds.planner;
const selection = { provider: "codex" as const, model: "next-model", effort: "high" as const };

const seedTeamTranscript = async (teamId: string, profileId: string) => {
  const participant = defined(
    engine.teams.store.participants(teamId, profileId)[0],
    "team participant",
  );

  const directory = join(
    engine.root,
    "state",
    "claude-sessions",
    JSON.parse(participant.workspace).id,
  );

  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "synthetic.jsonl"), "synthetic team transcript");
  return directory;
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibestar-teams-"));
  provider = new TeamTestProvider();
  const claude = new ClaudeProvider();

  engine = await createFixtureEngine(join(dir, "data"), (_stage, name) =>
    name === "claude"
      ? {
          ...claude,
          detect: async () => ({ ...(await provider.detect()), provider: name }),
          invocation: (request) => {
            provider.requests.push(request);
            const session_id = request.conversation?.threadId ?? request.runId;

            const frames = [
              { type: "session", session_id, model: "next-model" },
              { type: "accepted", session_id },
              {
                type: "complete",
                summary: "Acknowledged",
                ...JSON.parse(provider.replies.shift() ?? "{}"),
              },
            ];

            return {
              program: process.execPath,
              args: [
                "-e",
                `for (const frame of ${JSON.stringify(frames)}) console.log(JSON.stringify(frame))`,
              ],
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
            };
          },
        }
      : provider,
  );

  rpc = new Rpc(engine);

  for (const id of [implementer, reviewer, planner]) {
    const row = engine.db.all<{ data: string }>(
      "SELECT r.data FROM agent_profiles p JOIN agent_profile_revisions r ON r.profile_id=p.id AND r.revision=p.current_revision WHERE p.id=?",
      id,
    )[0];

    if (row) {
      const profile = JSON.parse(row.data);
      profile.execution = { ...profile.execution, ...selection };

      engine.db.run(
        "UPDATE agent_profile_revisions SET data=? WHERE profile_id=? AND revision=1",
        JSON.stringify(profile),
        id,
      );
    }
  }
});

afterEach(async () => {
  await rpc.close();
  await engine.close();
  await rm(dir, { recursive: true, force: true });
});

it("creates a team with explicit members without dispatching a provider and keeps save, list, get and delete consistent", async () => {
  const team = await saveTeam(rpc, {
    id: randomUUID(),
    name: "  Engineering Core  ",
    description: "Two engineers",
  });

  expect(team).toMatchObject({
    name: "Engineering Core",
    description: "Two engineers",
    logo: null,
    participants: [
      { profile_id: implementer, name: "Implementer" },
      { profile_id: reviewer, name: "Reviewer" },
    ],
    latest_message: null,
  });

  const detail = await teamDetail(rpc, team.id);
  expect(detail.team).toEqual(team);
  expect(detail.messages).toEqual([]);
  expect(detail.has_more).toBe(false);
  expect(provider.requests).toEqual([]);

  expect(await rpc.call("viber.team.list", {})).toEqual([team]);

  const logo = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";

  const updated = await saveTeam(rpc, {
    id: team.id,
    name: "Engineering Core V2",
    description: "Updated",
    logo,
  });

  expect(updated).toMatchObject({ id: team.id, name: "Engineering Core V2", logo });
  expect(provider.requests).toEqual([]);

  await expect(
    rpc.call("viber.team.save", {
      id: randomUUID(),
      name: "Bad logo",
      description: "",
      participant_ids: [implementer, reviewer],
      logo: "https://example.invalid/logo.png",
    }),
  ).rejects.toThrow(/logo|data:image/i);

  const transcript = await seedTeamTranscript(team.id, implementer);
  expect(await rpc.call("viber.team.delete", { team_id: team.id })).toBeNull();
  await expect(stat(transcript)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await rpc.call("viber.team.list", {})).toEqual([]);
  await expect(teamDetail(rpc, team.id)).rejects.toThrow(/not found/i);
});

it("stores ordinary team messages without dispatching any teammate", async () => {
  const team = await saveTeam(rpc, { name: "Notes" });
  const requestId = randomUUID();
  const content = "ORDINARY_SENTINEL: sync notes only.";

  const detail = await sendTeamMessage(rpc, team.id, { content, request_id: requestId });
  expect(responses(detail)).toEqual([]);
  expect(provider.requests).toEqual([]);

  const user = defined(userMessages(detail)[0], "user message");

  expect(user).toMatchObject({
    id: requestId,
    profile_id: null,
    content,
    mentions: [],
    reply_to_id: null,
    status: "completed",
  });

  expect(detail.team.latest_message).toMatchObject({ content, profile_id: null });

  const repeated = await sendTeamMessage(rpc, team.id, { content, request_id: requestId });
  expect(repeated.messages).toEqual(detail.messages);
  expect(provider.requests).toEqual([]);
});

it("stores whole-message redaction and drops mention offsets when redaction changes the text", async () => {
  const team = await saveTeam(rpc, { name: "Secrets" });
  const content = "@Implementer sk-abcdefghijklmnop";

  const detail = await sendTeamMessage(rpc, team.id, {
    content,
    mentions: [mention(content, "Implementer", implementer)],
  });

  const user = defined(userMessages(detail)[0], "user message");

  expect(user.content).toBe("@Implementer [REDACTED]");
  expect(user.mentions).toEqual([]);

  await waitForResponses(rpc, team.id, 1);
});

it("dispatches one run per distinct structured mention, replies per agent and dedupes duplicate mentions", async () => {
  const team = await saveTeam(rpc, { name: "Review Loop" });

  const content =
    "SPRINT_SENTINEL @Implementer build it, @Reviewer check it, then @Implementer confirm.";

  const mentions = [
    mention(content, "Implementer", implementer, 0),
    mention(content, "Reviewer", reviewer, 0),
    mention(content, "Implementer", implementer, 1),
  ];

  const pending = await sendTeamMessage(rpc, team.id, { content, mentions });
  const user = defined(userMessages(pending)[0], "user message");
  expect(user.mentions).toEqual(mentions);

  const settled = await waitForResponses(rpc, team.id, 2);
  expect(responses(settled)).toHaveLength(2);

  expect(new Set(responses(settled).map((message) => message.profile_id))).toEqual(
    new Set([implementer, reviewer]),
  );

  expect(provider.requests).toHaveLength(2);

  for (const reply of responses(settled)) {
    expect(reply).toMatchObject({
      status: "completed",
      reply_to_id: user.id,
      error: null,
      activity: null,
    });

    expect(reply.run_id).not.toBeNull();
    expect(reply.content).toMatch(/^Team reply \d+\.$/);
  }

  const summary = settled.team;

  expect(new Set(summary.participants.map((participant) => participant.profile_id))).toEqual(
    new Set([implementer, reviewer]),
  );

  expect(summary.participants.map((participant) => participant.name).sort()).toEqual([
    "Implementer",
    "Reviewer",
  ]);

  expect(summary.latest_message?.profile_id).not.toBeNull();

  const secondPending = await sendTeamMessage(rpc, team.id, {
    content: "REPLY_SENTINEL @Implementer confirm the findings.",
    mentions: [
      mention("REPLY_SENTINEL @Implementer confirm the findings.", "Implementer", implementer),
    ],
    reply_to_id: settled.messages.find((message) => message.profile_id === reviewer)!.id,
  });

  const secondUser = userMessages(secondPending).at(-1)!;
  expect(secondUser.reply_to_id).not.toBeNull();

  const secondSettled = await waitForResponses(rpc, team.id, 3);
  const reply = responses(secondSettled).at(-1)!;
  expect(reply.profile_id).toBe(implementer);
  expect(reply.reply_to_id).toBe(secondUser.id);

  const replyRequest = provider.requests.at(-1)!;
  expect(replyRequest.prompt).toContain("REPLY_SENTINEL");
  expect(replyRequest.prompt).toContain("Team reply");
});

it("keeps durable provider threads per team profile, sends incremental context and separates teams", async () => {
  const first = await saveTeam(rpc, { name: "Thread A" });
  const firstContent = "THREAD_ONE_SENTINEL @Implementer start here.";

  await sendTeamMessage(rpc, first.id, {
    content: firstContent,
    mentions: [mention(firstContent, "Implementer", implementer)],
  });

  await waitForResponses(rpc, first.id, 1);

  const firstRequest = provider.requests.at(-1)!;
  expect(firstRequest.conversation?.threadId).toBeUndefined();

  const secondContent = "THREAD_TWO_SENTINEL @Implementer continue.";

  await sendTeamMessage(rpc, first.id, {
    content: secondContent,
    mentions: [mention(secondContent, "Implementer", implementer)],
  });

  await waitForResponses(rpc, first.id, 2);

  const secondRequest = provider.requests.at(-1)!;
  expect(secondRequest.conversation?.threadId).toBe(firstRequest.runId);
  expect(secondRequest.prompt).toContain("THREAD_TWO_SENTINEL");
  expect(secondRequest.prompt).not.toContain("THREAD_ONE_SENTINEL");

  const other = await saveTeam(rpc, { name: "Thread B" });
  const otherContent = "THREAD_B_SENTINEL @Implementer start elsewhere.";

  await sendTeamMessage(rpc, other.id, {
    content: otherContent,
    mentions: [mention(otherContent, "Implementer", implementer)],
  });

  await waitForResponses(rpc, other.id, 1);

  const otherRequest = provider.requests.at(-1)!;
  expect(otherRequest.conversation?.threadId).toBeUndefined();
  expect(otherRequest.prompt).toContain("THREAD_B_SENTINEL");
  expect(otherRequest.prompt).not.toContain("THREAD_TWO_SENTINEL");
});

it("keeps a completed Claude team answer when its transcript is lost and uses fresh context next", async () => {
  const profile = engine.vibers.profile(implementer);

  engine.vibers.saveProfile(
    {
      ...profile,
      revision: profile.revision + 1,
      execution: { ...profile.execution, provider: "claude" },
    },
    profile.revision,
  );

  const team = await saveTeam(rpc, { name: "Transcript recovery" });
  provider.replies.push(JSON.stringify({ summary: "The completed answer.", transcriptLost: true }));
  const first = "@Implementer complete the first turn.";

  await sendTeamMessage(rpc, team.id, {
    content: first,
    mentions: [mention(first, "Implementer", implementer)],
  });

  expect(responses(await waitForResponses(rpc, team.id, 1))[0]).toMatchObject({
    status: "completed",
    content: "The completed answer.",
    error: expect.stringContaining("could not save"),
  });

  const next = "@Implementer use the saved answer.";

  await sendTeamMessage(rpc, team.id, {
    content: next,
    mentions: [mention(next, "Implementer", implementer)],
  });

  await waitForResponses(rpc, team.id, 2);
  expect(provider.requests.at(-1)?.conversation?.threadId).toBeUndefined();
  expect(provider.requests.at(-1)?.prompt).toContain("The completed answer.");
});

it("returns running message activity and streamed events before completion", async () => {
  provider.mode = "wait";
  const team = await saveTeam(rpc, { name: "Live Team" });
  const content = "LIVE_SENTINEL @Implementer keep working.";

  await sendTeamMessage(rpc, team.id, {
    content,
    mentions: [mention(content, "Implementer", implementer)],
  });

  const running = await waitForTeam(rpc, team.id, (detail) =>
    responses(detail).some((message) => message.status === "running" && message.activity !== null),
  );

  const assistant = defined(responses(running)[0], "running assistant message");
  expect(assistant.activity).toMatch(/typing|working/);

  const diagnostics = (await rpc.call("viber.team.diagnostics", {
    team_id: team.id,
    message_id: assistant.id,
  })) as TeamDiagnostics;

  expect(diagnostics.run?.status).toBe("running");
  expect(diagnostics.events.length).toBeGreaterThan(0);

  await rpc.call("viber.team.cancel", { team_id: team.id, message_id: assistant.id });

  const cancelled = await waitForTeam(
    rpc,
    team.id,
    (detail) =>
      detail.messages.find((message) => message.id === assistant.id)?.status === "cancelled",
  );

  expect(cancelled.messages.find((message) => message.id === assistant.id)?.status).toBe(
    "cancelled",
  );

  await expect.poll(() => provider.aborted).toBe(true);
});

it("accepts a new Team prompt after Stop without undoing partial workspace changes", async () => {
  provider.mode = "wait";
  const team = await saveTeam(rpc);
  const first = "@Implementer start editing.";

  await sendTeamMessage(rpc, team.id, {
    content: first,
    mentions: [mention(first, "Implementer", implementer)],
  });

  const running = await waitForTeam(rpc, team.id, (detail) =>
    responses(detail).some((message) => message.activity !== null),
  );

  const interrupted = defined(responses(running)[0], "interrupted response");
  const partial = join(defined(provider.requests[0], "first provider request").cwd, "partial.txt");
  await writeFile(partial, "Unfinished change");
  await rpc.call("viber.team.cancel", { team_id: team.id, message_id: interrupted.id });

  provider.mode = "success";
  const second = "@Implementer switch to a different task.";

  await sendTeamMessage(rpc, team.id, {
    content: second,
    mentions: [mention(second, "Implementer", implementer)],
  });

  const done = await waitForResponses(rpc, team.id, 2);
  expect(responses(done).at(-1)?.status).toBe("completed");
  expect(provider.requests.at(-1)?.prompt).toContain(second);
  expect(await readFile(partial, "utf8")).toBe("Unfinished change");
});

it("keeps team messages and the durable provider thread across an engine restart", async () => {
  const team = await saveTeam(rpc, { name: "Restart Team" });
  const content = "RESTART_ONE_SENTINEL @Implementer remember this.";

  await sendTeamMessage(rpc, team.id, {
    content,
    mentions: [mention(content, "Implementer", implementer)],
  });

  const first = await waitForResponses(rpc, team.id, 1);
  const firstRequest = provider.requests.at(-1)!;

  await rpc.close();
  await engine.close();

  provider = new TeamTestProvider();
  engine = await createFixtureEngine(join(dir, "data"), () => provider);
  rpc = new Rpc(engine);

  const restored = await teamDetail(rpc, team.id);
  expect(restored.team).toEqual(first.team);
  expect(restored.messages).toEqual(first.messages);

  const secondContent = "RESTART_TWO_SENTINEL @Implementer continue after restart.";

  await sendTeamMessage(rpc, team.id, {
    content: secondContent,
    mentions: [mention(secondContent, "Implementer", implementer)],
  });

  await waitForResponses(rpc, team.id, 2);

  const secondRequest = provider.requests.at(-1)!;
  expect(secondRequest.conversation?.threadId).toBe(firstRequest.runId);
  expect(secondRequest.prompt).toContain("RESTART_TWO_SENTINEL");
});

it("retries with full team context after a provider rejects a team turn", async () => {
  const team = await saveTeam(rpc, { name: "Recovery Team" });
  provider.mode = "fail";
  const rejectedContent = "REJECTED_SENTINEL @Implementer inspect the failure.";

  await sendTeamMessage(rpc, team.id, {
    content: rejectedContent,
    mentions: [mention(rejectedContent, "Implementer", implementer)],
  });

  const failed = await waitForTeam(
    rpc,
    team.id,
    (detail) => responses(detail).length === 1 && responses(detail)[0]?.status === "failed",
  );

  const failedReply = defined(responses(failed)[0], "failed reply");
  expect(failedReply.error).toMatch(/rejected/i);
  expect(provider.requests.at(-1)?.conversation?.threadId).toBeUndefined();

  provider.mode = "success";
  const recoveryContent = "RECOVERY_SENTINEL @Implementer continue.";

  await sendTeamMessage(rpc, team.id, {
    content: recoveryContent,
    mentions: [mention(recoveryContent, "Implementer", implementer)],
    reply_to_id: failedReply.id,
  });

  await waitForResponses(rpc, team.id, 2);

  const recoveryRequest = provider.requests.at(-1)!;
  expect(recoveryRequest.conversation?.threadId).toBeUndefined();
  expect(recoveryRequest.prompt).toContain("REJECTED_SENTINEL");
  expect(recoveryRequest.prompt).toContain("RECOVERY_SENTINEL");

  const settled = await teamDetail(rpc, team.id);
  expect(responses(settled).at(-1)).toMatchObject({ status: "completed", error: null });
});

it("names the provider and model that hit a usage limit and lets the next turn start", async () => {
  const team = await saveTeam(rpc, { name: "Limit Team" });
  provider.mode = "limit";
  const limited = "LIMIT_SENTINEL @Implementer start.";

  await sendTeamMessage(rpc, team.id, {
    content: limited,
    mentions: [mention(limited, "Implementer", implementer)],
  });

  const failed = await waitForTeam(
    rpc,
    team.id,
    (detail) => responses(detail).length === 1 && responses(detail)[0]?.status === "failed",
  );

  const error = defined(responses(failed)[0], "failed reply").error ?? "";

  expect(error.split("\n")[0]).toBe(
    "AdeError: " +
      "Codex usage limit reached for next-model. Choose another provider or model, or wait until Codex usage resets.",
  );

  expect(error).toContain("You've hit your usage limit. Try again at 4:09 PM.");
  expect(error).not.toContain("codexErrorInfo");

  provider.mode = "success";
  const next = "NEXT_SENTINEL @Implementer try again.";

  await sendTeamMessage(rpc, team.id, {
    content: next,
    mentions: [mention(next, "Implementer", implementer)],
  });

  await waitForResponses(rpc, team.id, 2);

  expect(responses(await teamDetail(rpc, team.id)).at(-1)).toMatchObject({
    status: "completed",
    error: null,
  });
});

it("answers with the model of each member's own chat until the team picks one", async () => {
  const team = await saveTeam(rpc, { name: "Model Team" });

  const model = async () =>
    (await teamDetail(rpc, team.id)).team.participants.find(
      ({ profile_id }) => profile_id === implementer,
    )?.model;

  expect(await model()).toEqual({ selection, follows_chat: true });

  const chat = (await rpc.call("viber.session.create", {
    request_id: randomUUID(),
    profile_id: implementer,
    selection: { provider: "codex", model: "gpt-6.1-sol", effort: "low" },
  })) as { id: string };

  expect(await model()).toEqual({
    selection: { provider: "codex", model: "gpt-6.1-sol", effort: "low" },
    follows_chat: true,
  });

  await rpc.call("viber.session.select", {
    session_id: chat.id,
    profile_id: implementer,
    selection: { provider: "codex", model: "next-model", effort: "low" },
  });

  const first = "FOLLOW_SENTINEL @Implementer go.";

  await sendTeamMessage(rpc, team.id, {
    content: first,
    mentions: [mention(first, "Implementer", implementer)],
  });

  await waitForResponses(rpc, team.id, 1);
  expect(provider.requests.at(-1)?.config).toMatchObject({ model: "next-model", effort: "low" });

  await rpc.call("viber.team.model", {
    team_id: team.id,
    profile_id: implementer,
    selection: { provider: "codex", model: "gpt-6.1-sol", effort: "xhigh" },
  });

  // Once the team picks a model, changes in the Viber's own chat no longer apply here.
  await rpc.call("viber.session.select", {
    session_id: chat.id,
    profile_id: implementer,
    selection: { provider: "codex", model: "next-model", effort: "high" },
  });

  expect(await model()).toEqual({
    selection: { provider: "codex", model: "gpt-6.1-sol", effort: "xhigh" },
    follows_chat: false,
  });

  const second = "PINNED_SENTINEL @Implementer again.";

  await sendTeamMessage(rpc, team.id, {
    content: second,
    mentions: [mention(second, "Implementer", implementer)],
  });

  await waitForResponses(rpc, team.id, 2);
  expect(provider.requests.at(-1)?.config).toMatchObject({ model: "gpt-6.1-sol", effort: "xhigh" });

  const profile = engine.vibers.profile(implementer);
  expect(profile.execution).toMatchObject(selection);
});

it("lets team members resume a repository lookup after sign-in", async () => {
  const team = await saveTeam(rpc, { name: "Computer Team" });
  const files = join(engine.root, "shared-computer", "files");
  await mkdir(files, { recursive: true });

  const ask = async (content: string, count: number) => {
    await sendTeamMessage(rpc, team.id, {
      content,
      mentions: [mention(content, "Implementer", implementer)],
    });

    await waitForResponses(rpc, team.id, count);
    return provider.requests.at(-1)!;
  };

  engine.db.saveSettings({ ...engine.db.settings(), allow_viber_communication: false });
  const isolated = await ask("@Implementer look it up.", 1);
  expect(isolated.sharedComputer).toBe(false);
  expect(isolated.nativeToolNames).toContain("read_skill");
  expect(isolated.nativeToolNames).not.toContain("computer_browser");

  engine.db.saveSettings({ ...engine.db.settings(), allow_viber_communication: true });
  const available = vi.spyOn(engine.computers, "available").mockReturnValue(false);

  const turn = vi
    .spyOn(engine.computers, "withTurn")
    .mockImplementation(async (_readOnly, _signal, run) => run({ files }));

  const url = "https://github.com/example/akkco-vibestar/issues";
  const reviewerUrl = "https://docs.example.org/guide";

  const browser = vi
    .spyOn(engine.computers, "runBrowser")
    .mockImplementation(async ([action, _tab, targetUrl], _signal, insideTurn) => {
      if (action === "activate" || action === "close") {
        return "";
      }

      if (targetUrl === reviewerUrl) {
        return JSON.stringify({
          id: "ef01",
          url: reviewerUrl,
          title: "Docs · example/akkco-vibestar",
          text: "Separate tab research",
          authentication_required: false,
          verified: true,
          links: [],
        });
      }

      const login = insideTurn && action === "open";
      return JSON.stringify({
        id: "abcd",
        url: login ? "https://github.com/login" : url,
        title: login ? "" : "Issues · example/akkco-vibestar",
        text: login ? "" : "Fix desktop reconnect",
        authentication_required: login,
        verified: !login,
        links: [],
      });
    });

  const invocation = provider.invocation;

  vi.spyOn(provider, "invocation").mockImplementation((request) => {
    const original = invocation(request);
    if (!request.nativeToolNames?.includes("computer_browser")) {
      return original;
    }

    const targetUrl = request.prompt.includes(reviewerUrl) ? reviewerUrl : url;

    return {
      ...original,
      args: [
        "-e",
        `
        const http = require("node:http");
        const call = (name, args) => new Promise((resolve, reject) => {
          const request = http.request({
            socketPath: ${JSON.stringify(request.nativeTools?.args[1])}, method: "POST",
            headers: ${nativeToolHeaders(request.nativeTools)},
          }, (response) => {
            let body = "";
            response.on("data", (chunk) => { body += chunk; });
            response.on("end", () => resolve(JSON.parse(body)));
          });
          request.on("error", reject);
          request.end(JSON.stringify({ name, arguments: args }));
        });
        (async () => {
          let page = await call("computer_browser", { action: "open", url: ${JSON.stringify(targetUrl)} });
          if (!page.ok) { throw new Error(JSON.stringify(page)); }
          const log = (frame) => console.log(JSON.stringify(frame));
          log({ type: "thread.started", thread_id: ${JSON.stringify(request.conversation?.threadId ?? request.runId)} });
          if (page.result.authentication_required) {
            const action = await call("request_user_action", { action: "authenticate" });
            if (action.result?.status !== "user_resumed") { throw new Error(JSON.stringify(action)); }
            page = await call("computer_browser", { action: "inspect" });
          }
          log({ type: "item.completed", item: {
            type: "agent_message", text: page.result.text,
          } });
          log({ type: "turn.completed" });
        })().catch((error) => { console.error(error); process.exitCode = 1; });
        `,
      ],
    };
  });

  const lookup = "@Implementer check the GitHub issues for vibestar.";

  const stopped = await ask(lookup, 2);
  expect(stopped.sharedComputer).toBe(false);
  expect(stopped.nativeToolNames).not.toContain("computer_browser");
  expect(stopped.systemInstructions).toContain("Shared Computer browser access is unavailable");
  expect(turn).not.toHaveBeenCalled();
  expect(browser).not.toHaveBeenCalled();
  expect((await teamDetail(rpc, team.id)).user_actions).toBeUndefined();

  available.mockReturnValue(true);

  await sendTeamMessage(rpc, team.id, {
    content: lookup,
    mentions: [mention(lookup, "Implementer", implementer)],
  });

  const waiting = await waitForTeam(rpc, team.id, (detail) => Boolean(detail.user_actions?.length));
  const signIn = defined(waiting.user_actions?.[0], "sign-in user action");
  const signInReply = responses(waiting).at(-1)!;
  expect(signIn.hostname).toBe("github.com");
  expect(signInReply.status).toBe("running");

  const otherTeam = await saveTeam(rpc, { name: "Other Team" });
  expect((await teamDetail(rpc, otherTeam.id)).user_actions).toBeUndefined();

  await expect(
    rpc.call("viber.team.userAction.takeControl", { team_id: otherTeam.id, action_id: signIn.id }),
  ).rejects.toThrow("no longer pending");

  const scope = { team_id: team.id, action_id: signIn.id };
  await rpc.call("viber.team.userAction.takeControl", scope);

  expect(browser).toHaveBeenCalledWith(
    ["activate", "abcd", url, "https://github.com"],
    expect.any(AbortSignal),
    true,
    expect.any(Function),
  );

  // Keep the provider's tool call pending while the user opens and checks the sign-in card.
  expect((await teamDetail(rpc, team.id)).user_actions?.map(({ id }) => id)).toEqual([signIn.id]);
  expect(provider.requests).toHaveLength(3);
  expect(browser.mock.calls.some(([args]) => args[0] === "inspect")).toBe(false);

  const running = provider.requests.at(-1)!;

  // Another Team member can start concurrently and finish research in a separate tab during sign-in.
  const reviewerLookup = `@Reviewer check ${reviewerUrl} while sign-in waits.`;

  await sendTeamMessage(rpc, team.id, {
    content: reviewerLookup,
    mentions: [mention(reviewerLookup, "Reviewer", reviewer)],
  });

  const reviewed = await waitForTeam(rpc, team.id, (detail) =>
    responses(detail).some(
      (message) => message.profile_id === reviewer && message.status === "completed",
    ),
  );

  expect(responses(reviewed).find((message) => message.profile_id === reviewer)).toMatchObject({
    status: "completed",
    error: null,
    content: "Separate tab research",
  });

  expect(responses(reviewed).find((message) => message.id === signInReply.id)?.status).toBe(
    "running",
  );

  expect(reviewed.user_actions?.map(({ id }) => id)).toEqual([signIn.id]);
  expect(turn).toHaveBeenCalledTimes(2);
  expect(provider.requests).toHaveLength(4);

  expect(browser).toHaveBeenCalledWith(
    ["open", "", reviewerUrl],
    expect.any(AbortSignal),
    true,
    expect.any(Function),
  );

  expect(browser).toHaveBeenCalledWith(
    ["close", "ef01", ""],
    expect.any(AbortSignal),
    true,
    expect.any(Function),
  );

  expect(browser.mock.calls.some(([args]) => args[0] === "close" && args[1] === "abcd")).toBe(
    false,
  );

  expect(browser.mock.calls.some(([args]) => args[0] === "inspect")).toBe(false);

  await rpc.call("viber.team.userAction.resolve", { ...scope, dismiss: false });
  const completed = await waitForResponses(rpc, team.id, 4);
  expect(completed.user_actions).toBeUndefined();
  expect(provider.requests).toHaveLength(4);

  expect(turn).toHaveBeenCalledTimes(2);
  expect(running.sharedComputer).toBe(true);
  expect(running.prompt).toContain("Shared Computer is enabled for this turn");
  expect(running.systemInstructions).toContain("call request_user_action");

  expect(browser).toHaveBeenCalledWith(
    ["open", "", url],
    expect.any(AbortSignal),
    true,
    expect.any(Function),
  );

  expect(browser).toHaveBeenCalledWith(
    ["close", "abcd", ""],
    expect.any(AbortSignal),
    true,
    expect.any(Function),
  );

  expect(responses(completed).find((message) => message.id === signInReply.id)).toMatchObject({
    status: "completed",
    error: null,
    content: "Fix desktop reconnect",
  });
});

it("starts both mentioned Team Vibers concurrently when Shared Computer is ready and queues only conflicting sign-in", async () => {
  const team = await saveTeam(rpc, { name: "Concurrent Sign-In Team" });
  const computerRoot = join(engine.root, "shared-computer");
  const files = join(computerRoot, "files");
  await mkdir(computerRoot, { mode: 0o700 });
  await mkdir(files, { mode: 0o700 });
  await chmod(computerRoot, 0o700);
  await chmod(files, 0o700);
  const info = await lstat(files, { bigint: true });

  engine.db.saveSettings({ ...engine.db.settings(), allow_viber_communication: true });
  vi.spyOn(engine.computers, "available").mockReturnValue(true);

  vi.spyOn(
    engine.computers as unknown as { running: () => Promise<unknown> },
    "running",
  ).mockResolvedValue({
    socket: "/test.sock",
    id: "desktop",
    startedAt: "boot",
    filesIdentity: `${info.dev}:${info.ino}`,
    bootToken: "verified",
  });

  const implUrl = "https://github.com/example/login-required";
  const revUrl = "https://gitlab.example.org/login-required";

  const browser = vi
    .spyOn(engine.computers, "runBrowser")
    .mockImplementation(async ([action, tab, targetUrl]) => {
      if (action === "activate" || action === "close") {
        return "";
      }

      if (action === "open") {
        const isImpl = targetUrl === implUrl;
        return JSON.stringify({
          id: isImpl ? "1111" : "2222",
          url: isImpl ? "https://github.com/login" : "https://gitlab.example.org/login",
          title: "",
          text: "",
          authentication_required: true,
          verified: false,
          links: [],
        });
      }

      const isImpl = tab === "1111";
      return JSON.stringify({
        id: tab,
        url: isImpl ? implUrl : revUrl,
        title: isImpl ? "GitHub" : "GitLab",
        text: isImpl ? "Implementer verified" : "Reviewer verified",
        authentication_required: false,
        verified: true,
        links: [],
      });
    });

  const invocation = provider.invocation;

  vi.spyOn(provider, "invocation").mockImplementation((request) => {
    const original = invocation(request);
    if (!request.nativeToolNames?.includes("computer_browser")) {
      return original;
    }

    const targetUrl = request.prompt.includes("You are Reviewer in a shared team conversation.")
      ? revUrl
      : implUrl;

    return {
      ...original,
      args: [
        "-e",
        `
        const http = require("node:http");
        const call = (name, args) => new Promise((resolve, reject) => {
          const request = http.request({
            socketPath: ${JSON.stringify(request.nativeTools?.args[1])}, method: "POST",
            headers: ${nativeToolHeaders(request.nativeTools)},
          }, (response) => {
            let body = "";
            response.on("data", (chunk) => { body += chunk; });
            response.on("end", () => resolve(JSON.parse(body)));
          });
          request.on("error", reject);
          request.end(JSON.stringify({ name, arguments: args }));
        });
        (async () => {
          let page = await call("computer_browser", { action: "open", url: ${JSON.stringify(targetUrl)} });
          if (!page.ok) { throw new Error(JSON.stringify(page)); }
          const log = (frame) => console.log(JSON.stringify(frame));
          log({ type: "thread.started", thread_id: ${JSON.stringify(request.conversation?.threadId ?? request.runId)} });
          if (page.result.authentication_required) {
            const action = await call("request_user_action", { action: "authenticate" });
            if (action.result?.status !== "user_resumed") { throw new Error(JSON.stringify(action)); }
            page = await call("computer_browser", { action: "inspect" });
          }
          log({ type: "item.completed", item: {
            type: "agent_message", text: page.result.text,
          } });
          log({ type: "turn.completed" });
        })().catch((error) => { console.error(error); process.exitCode = 1; });
        `,
      ],
    };
  });

  const content = `@Implementer check ${implUrl} and @Reviewer check ${revUrl}.`;

  await sendTeamMessage(rpc, team.id, {
    content,
    mentions: [
      mention(content, "Implementer", implementer),
      mention(content, "Reviewer", reviewer),
    ],
  });

  // Both Team Vibers start concurrently and open separate tabs before either sign-in resolves.
  await expect.poll(() => provider.requests.length).toBe(2);
  await expect.poll(() => browser.mock.calls.filter(([args]) => args[0] === "open").length).toBe(2);

  const firstWait = await waitForTeam(rpc, team.id, (detail) =>
    Boolean(detail.user_actions?.length),
  );

  expect(responses(firstWait).map((message) => message.status)).toEqual(["running", "running"]);
  expect(firstWait.user_actions).toHaveLength(1);

  const firstAction = defined(firstWait.user_actions?.[0], "first user action");

  await rpc.call("viber.team.userAction.takeControl", {
    team_id: team.id,
    action_id: firstAction.id,
  });

  await rpc.call("viber.team.userAction.resolve", {
    team_id: team.id,
    action_id: firstAction.id,
    dismiss: false,
  });

  const secondWait = await waitForTeam(rpc, team.id, (detail) =>
    Boolean(detail.user_actions?.length && detail.user_actions[0]?.id !== firstAction.id),
  );

  const secondAction = defined(secondWait.user_actions?.[0], "second user action");

  expect([firstAction.hostname, secondAction.hostname].sort()).toEqual([
    "github.com",
    "gitlab.example.org",
  ]);

  await rpc.call("viber.team.userAction.takeControl", {
    team_id: team.id,
    action_id: secondAction.id,
  });

  await rpc.call("viber.team.userAction.resolve", {
    team_id: team.id,
    action_id: secondAction.id,
    dismiss: false,
  });

  const settled = await waitForResponses(rpc, team.id, 2);
  expect(settled.user_actions).toBeUndefined();

  expect(responses(settled).find((message) => message.profile_id === implementer)).toMatchObject({
    status: "completed",
    error: null,
    content: "Implementer verified",
  });

  expect(responses(settled).find((message) => message.profile_id === reviewer)).toMatchObject({
    status: "completed",
    error: null,
    content: "Reviewer verified",
  });

  expect(browser).toHaveBeenCalledWith(
    ["close", "1111", ""],
    expect.any(AbortSignal),
    true,
    expect.any(Function),
  );

  expect(browser).toHaveBeenCalledWith(
    ["close", "2222", ""],
    expect.any(AbortSignal),
    true,
    expect.any(Function),
  );
});

it.each(["permission revoked", "computer stopped", "computer still ready"] as const)(
  "selects Shared Computer at Team reply admission when %s",
  async (condition) => {
    engine.db.saveSettings({
      ...engine.db.settings(),
      concurrency: 1,
      allow_viber_communication: true,
    });

    const available = vi.spyOn(engine.computers, "available").mockReturnValue(false);
    const files = join(engine.root, "shared-computer", "files");
    await mkdir(files, { recursive: true });

    const turn = vi
      .spyOn(engine.computers, "withTurn")
      .mockImplementation(async (_readOnly, _signal, run) => run({ files }));

    const browser = vi.spyOn(engine.computers, "runBrowser");
    const team = await saveTeam(rpc);
    const first = "@Implementer hold the execution slot.";
    provider.mode = "wait";

    await sendTeamMessage(rpc, team.id, {
      content: first,
      mentions: [mention(first, "Implementer", implementer)],
    });

    const running = await waitForTeam(rpc, team.id, (detail) =>
      responses(detail).some((message) => message.activity !== null),
    );

    available.mockReturnValue(true);

    const second = "@Reviewer explain this.";

    const queued = await sendTeamMessage(rpc, team.id, {
      content: second,
      mentions: [mention(second, "Reviewer", reviewer)],
    });

    expect(responses(queued).at(-1)?.status).toBe("queued");

    if (condition === "permission revoked") {
      await rpc.call("settings.save", {
        ...engine.db.displaySettings(),
        allow_viber_communication: false,
      });
    } else if (condition === "computer stopped") {
      available.mockReturnValue(false);
    }

    provider.mode = "success";

    await rpc.call("viber.team.cancel", {
      team_id: team.id,
      message_id: defined(responses(running)[0], "running response").id,
    });

    const done = await waitForResponses(rpc, team.id, 2);
    expect(responses(done).at(-1)?.status).toBe("completed");
    const connected = condition === "computer still ready";
    expect(provider.requests.at(-1)?.sharedComputer).toBe(connected);
    expect(turn).toHaveBeenCalledTimes(connected ? 1 : 0);
    expect(browser).not.toHaveBeenCalled();
  },
);

it("rejects malformed, overlapping and out-of-range structured mentions", async () => {
  const team = await saveTeam(rpc, { name: "Validation Team" });
  const content = "@Implementer and @Reviewer";
  const implementerMention = mention(content, "Implementer", implementer);

  for (const mentions of [
    [{ ...implementerMention, start: -1 }],
    [{ ...implementerMention, end: content.length + 1 }],
    [{ ...implementerMention, end: implementerMention.start }],
    [
      implementerMention,
      { profile_id: reviewer, start: implementerMention.start, end: content.length },
    ],
    [{ profile_id: implementer, start: 1, end: 12 }],
  ]) {
    await expect(sendTeamMessage(rpc, team.id, { content, mentions })).rejects.toThrow();
  }

  expect((await teamDetail(rpc, team.id)).messages).toEqual([]);
  expect(provider.requests).toEqual([]);
});

it("requires an explicit 2-8 member roster and rejects non-member mentions before writing", async () => {
  const team = await saveTeam(rpc, { name: "Roster" });
  const before = await teamDetail(rpc, team.id);

  for (const participant_ids of [
    [implementer],
    Array.from({ length: 9 }, () => randomUUID()),
    [implementer, implementer],
  ]) {
    await expect(
      rpc.call("viber.team.save", {
        id: team.id,
        name: "Bad roster",
        description: "",
        participant_ids,
        logo: null,
      }),
    ).rejects.toThrow();
  }

  await expect(
    rpc.call("viber.team.save", {
      id: team.id,
      name: "Unknown member",
      description: "",
      participant_ids: [implementer, randomUUID()],
      logo: null,
    }),
  ).rejects.toThrow(/active Vibers/i);

  expect(await teamDetail(rpc, team.id)).toEqual(before);

  const content = "@Planner inspect this.";

  await expect(
    sendTeamMessage(rpc, team.id, {
      content,
      mentions: [mention(content, "Planner", planner)],
    }),
  ).rejects.toThrow(/active members/i);

  const after = await teamDetail(rpc, team.id);
  expect(after.messages).toEqual([]);
  expect(after.team.participants).toEqual(before.team.participants);
  expect(provider.requests).toEqual([]);
});

it("changes membership only through save and preserves historical messages", async () => {
  const team = await saveTeam(rpc, { name: "Roster edit" });
  const content = "@Reviewer keep the history.";

  await sendTeamMessage(rpc, team.id, {
    content,
    mentions: [mention(content, "Reviewer", reviewer)],
  });

  const settled = await waitForResponses(rpc, team.id, 1);
  const reply = defined(responses(settled)[0], "team reply");

  const updated = await saveTeam(rpc, {
    id: team.id,
    name: "Roster edit",
    participant_ids: [implementer, planner],
  });

  expect(new Set(updated.participants.map(({ profile_id }) => profile_id))).toEqual(
    new Set([implementer, planner]),
  );

  const detail = await teamDetail(rpc, team.id);

  expect(detail.messages.find(({ id }) => id === reply.id)).toMatchObject({
    status: "completed",
    content: reply.content,
  });

  expect(
    engine.db.all(
      "SELECT 1 FROM viber_team_threads WHERE team_id=? AND profile_id=?",
      team.id,
      reviewer,
    ),
  ).toEqual([]);
});

it("refuses membership removal, deletion and duplicate sends while a reply is active", async () => {
  provider.mode = "wait";
  const team = await saveTeam(rpc, { name: "Busy roster" });
  const content = "@Reviewer hold this.";
  const requestId = randomUUID();
  const mentions = [mention(content, "Reviewer", reviewer)];

  await sendTeamMessage(rpc, team.id, { content, mentions, request_id: requestId });

  const running = await waitForTeam(rpc, team.id, (detail) =>
    responses(detail).some((message) => message.status === "running"),
  );

  await expect(
    rpc.call("viber.team.save", {
      id: team.id,
      name: "Busy roster",
      description: "",
      participant_ids: [implementer, planner],
      logo: null,
    }),
  ).rejects.toThrow(/queued or running/i);

  await sendTeamMessage(rpc, team.id, { content, mentions, request_id: requestId });
  await expect.poll(() => provider.requests.length).toBe(1);

  await expect(rpc.call("viber.team.delete", { team_id: team.id })).rejects.toThrow(
    /queued or running|busy/i,
  );

  provider.mode = "success";

  await rpc.call("viber.team.cancel", {
    team_id: team.id,
    message_id: defined(responses(running)[0], "running response").id,
  });

  const saved = await saveTeam(rpc, {
    id: team.id,
    name: "Busy roster",
    participant_ids: [implementer, planner],
  });

  expect(saved.participants.map(({ profile_id }) => profile_id).sort()).toEqual(
    [implementer, planner].sort(),
  );

  expect(await rpc.call("viber.team.delete", { team_id: team.id })).toBeNull();
});

it("publishes a completed provider reply during recovery exactly once", async () => {
  const team = await saveTeam(rpc, { name: "Recovery" });
  const content = "@Implementer recover this.";

  await sendTeamMessage(rpc, team.id, {
    content,
    mentions: [mention(content, "Implementer", implementer)],
  });

  const first = await waitForResponses(rpc, team.id, 1);
  const reply = defined(responses(first)[0], "team reply");
  const user = defined(userMessages(first)[0], "team user message");

  const userOrder = defined(
    engine.db.all<{ published_order: number }>(
      "SELECT published_order FROM viber_team_messages WHERE id=?",
      user.id,
    )[0],
    "published order",
  ).published_order;

  engine.db.run(
    `UPDATE viber_team_messages SET status='running',content='',published_order=NULL
     WHERE id=?`,
    reply.id,
  );

  engine.db.run(
    `UPDATE utility_runs SET status='completed',output=? WHERE id=?`,
    JSON.stringify({ summary: "Recovered provider reply." }),
    reply.run_id,
  );

  engine.db.run(
    "UPDATE viber_team_threads SET status='uncertain',received_through=0 WHERE team_id=? AND profile_id=?",
    team.id,
    implementer,
  );

  await rpc.close();
  await engine.close();

  provider = new TeamTestProvider();
  engine = await createFixtureEngine(join(dir, "data"), () => provider);
  rpc = new Rpc(engine);

  const recovered = await teamDetail(rpc, team.id);
  const recoveredReply = recovered.messages.find(({ id }) => id === reply.id)!;

  expect(recoveredReply).toMatchObject({
    status: "completed",
    content: "Recovered provider reply.",
    error: null,
  });

  expect(Date.parse(recoveredReply.created_at)).toBeGreaterThanOrEqual(
    Date.parse(reply.created_at),
  );

  expect(
    engine.db.all<{ status: string; received_through: number }>(
      "SELECT status,received_through FROM viber_team_threads WHERE team_id=? AND profile_id=?",
      team.id,
      implementer,
    )[0],
  ).toEqual({ status: "ready", received_through: userOrder });

  const snapshot = await teamDetail(rpc, team.id);
  await rpc.close();
  await engine.close();
  provider = new TeamTestProvider();
  engine = await createFixtureEngine(join(dir, "data"), () => provider);
  rpc = new Rpc(engine);

  expect(await teamDetail(rpc, team.id)).toEqual(snapshot);
});

it("records the assignments of a recovered Chief of Staff reply without starting them", async () => {
  const team = await saveTeam(rpc, {
    participant_ids: [implementer, reviewer, planner],
    chief_id: planner,
  });

  provider.replies.push("Nothing to assign.");
  await sendTeamMessage(rpc, team.id, { content: "Ship the release" });
  const reply = defined(responses(await waitForResponses(rpc, team.id, 1))[0], "chief reply");

  engine.db.run(
    "UPDATE viber_team_messages SET status='running',content='',published_order=NULL WHERE id=?",
    reply.id,
  );

  engine.db.run(
    "UPDATE utility_runs SET output=? WHERE id=?",
    JSON.stringify({
      summary: "On it.\n@Reviewer check the release.\n@Implementer fix it.\n@Reviewer recheck.",
    }),
    reply.run_id,
  );

  // Former members are not assigned, even when the prompt listed them.
  engine.db.run(
    "DELETE FROM viber_team_participants WHERE team_id=? AND profile_id=?",
    team.id,
    implementer,
  );

  const restart = async () => {
    await rpc.close();
    await engine.close();
    provider = new TeamTestProvider();
    engine = await createFixtureEngine(join(dir, "data"), () => provider);
    rpc = new Rpc(engine);
    return teamDetail(rpc, team.id);
  };

  const recovered = await restart();
  const [chiefSlice, ...assigned] = responses(recovered);
  const chief = defined(chiefSlice, "recovered chief reply");

  expect(chief).toMatchObject({ id: reply.id, status: "completed" });
  expect(chief.mentions.map(({ profile_id }) => profile_id)).toEqual([reviewer, reviewer]);
  expect(chief.mentions[0]).toEqual({ profile_id: reviewer, start: 7, end: 16 });

  expect(assigned).toEqual([
    expect.objectContaining({
      profile_id: reviewer,
      sender_name: "Reviewer",
      reply_to_id: chief.id,
      status: "interrupted",
      error: "Execution core stopped. Send a new message to continue.",
    }),
  ]);

  expect(provider.requests).toHaveLength(0);
  expect(await restart()).toEqual(recovered);
});

const mentionReviewer = (content: string) => ({
  content,
  mentions: [mention(content, "Reviewer", reviewer)],
});

const restart = async () => {
  await rpc.close();
  await engine.close();
  provider = new TeamTestProvider();
  engine = await createFixtureEngine(join(dir, "data"), () => provider);
  rpc = new Rpc(engine);
};

it("commits membership before cleanup and finishes a failed removal after restart", async () => {
  const team = await saveTeam(rpc);
  await sendTeamMessage(rpc, team.id, mentionReviewer("@Reviewer create a workspace."));
  await waitForResponses(rpc, team.id, 1);

  const owner = dirname(engine.teams.store.workspace(team.id, reviewer).worktree_path);
  await rename(owner, `${owner}-hidden`);
  const roster = { id: team.id, participant_ids: [implementer, planner] };

  await expect(saveTeam(rpc, roster)).rejects.toThrow(/team was saved/i);

  expect(
    (await teamDetail(rpc, team.id)).team.participants.map(({ profile_id }) => profile_id),
  ).toEqual([implementer, planner]);

  expect(engine.teams.store.removals(team.id)).toHaveLength(1);

  await rename(`${owner}-hidden`, owner);
  await restart();

  expect(engine.teams.store.removals()).toEqual([]);
  await expect(stat(owner)).rejects.toThrow("ENOENT");
});

it("rejects Viber deletion while its former team workspace is being removed", async () => {
  const team = await saveTeam(rpc);
  await sendTeamMessage(rpc, team.id, mentionReviewer("@Reviewer create a workspace."));
  await waitForResponses(rpc, team.id, 1);

  const saving = saveTeam(rpc, { id: team.id, participant_ids: [implementer, planner] });
  const deleting = rpc.call("profile.delete", { profile_id: reviewer, confirmed: true });

  await expect(deleting).rejects.toThrow(/active operations/i);
  await saving;
  expect(engine.teams.store.removals()).toEqual([]);

  await rpc.call("profile.delete", { profile_id: reviewer, confirmed: true });
});

it("delivers history that did not fit the prompt on a later turn, including after recovery", async () => {
  const team = await saveTeam(rpc);
  await sendTeamMessage(rpc, team.id, mentionReviewer("@Reviewer start."));
  await waitForResponses(rpc, team.id, 1);

  for (let index = 0; index < 6; index++) {
    await sendTeamMessage(rpc, team.id, { content: `BACKLOG_${index} ${"x".repeat(7900)}` });
  }

  await sendTeamMessage(rpc, team.id, mentionReviewer("@Reviewer continue."));
  await waitForResponses(rpc, team.id, 2);

  expect(provider.requests.at(-1)!.prompt).toContain("BACKLOG_5");
  expect(provider.requests.at(-1)!.prompt).not.toContain("BACKLOG_0");

  await restart();
  await sendTeamMessage(rpc, team.id, mentionReviewer("@Reviewer catch up."));
  await waitForResponses(rpc, team.id, 3);

  const { prompt } = provider.requests.at(-1)!;
  expect(prompt).toContain("BACKLOG_0");
  expect(prompt).not.toContain("BACKLOG_5");

  await sendTeamMessage(rpc, team.id, mentionReviewer("@Reviewer finish."));
  await waitForResponses(rpc, team.id, 4);
  expect(provider.requests.at(-1)!.prompt).not.toContain("BACKLOG_");
});

it("starts a member's next turn after a failed write turn without asking for confirmation", async () => {
  const team = await saveTeam(rpc);
  provider.mode = "fail";
  const failing = "FAIL_SENTINEL @Implementer change files.";

  await sendTeamMessage(rpc, team.id, {
    content: failing,
    mentions: [mention(failing, "Implementer", implementer)],
  });

  await waitForTeam(
    rpc,
    team.id,
    (detail) => responses(detail).length === 1 && responses(detail)[0]?.status === "failed",
  );

  provider.mode = "success";
  const next = "NEXT_SENTINEL @Implementer keep going.";

  await sendTeamMessage(rpc, team.id, {
    content: next,
    mentions: [mention(next, "Implementer", implementer)],
  });

  await waitForResponses(rpc, team.id, 2);

  expect(responses(await teamDetail(rpc, team.id)).at(-1)).toMatchObject({
    status: "completed",
    error: null,
  });
});

it("bounds the routine message feed and loads earlier messages on request", async () => {
  const team = await saveTeam(rpc);
  for (let index = 0; index < 4; index++) {
    await sendTeamMessage(rpc, team.id, { content: `Message ${index}` });
  }

  const load = (limit: number) => rpc.call("viber.team.get", { team_id: team.id, limit });

  expect(await load(2)).toMatchObject({
    has_more: true,
    messages: [{ content: "Message 2" }, { content: "Message 3" }],
  });

  expect(await load(4)).toMatchObject({ has_more: false, messages: { length: 4 } });
});

it("wakes the Chief of Staff for an unaddressed message and dispatches its assignments once", async () => {
  const team = await saveTeam(rpc, {
    participant_ids: [implementer, reviewer, planner],
    chief_id: planner,
  });

  expect(team.chief_id).toBe(planner);
  const row = engine.vibers.listProfiles().find(({ id }) => id === reviewer)!;

  await rpc.call("profile.save", {
    profile: { ...row, description: "ROSTER_SENTINEL reviews", revision: row.revision + 1 },
    expected_revision: row.revision,
  });

  // The assignee's own handle line must not cascade.
  provider.replies.push("On it.\n@Reviewer check the release.", "@Implementer do something else.");
  const sent = await sendTeamMessage(rpc, team.id, { content: "Ship the release" });
  expect(responses(sent).map(({ profile_id }) => profile_id)).toEqual([planner]);

  const settled = await waitForResponses(rpc, team.id, 2);
  const [chiefSlice, assigned] = responses(settled);
  const chief = defined(chiefSlice, "chief reply");
  expect(chief.mentions).toEqual([{ profile_id: reviewer, start: 7, end: 16 }]);

  expect(assigned).toMatchObject({
    profile_id: reviewer,
    reply_to_id: chief.id,
    status: "completed",
    mentions: [],
  });

  expect(provider.requests).toHaveLength(2);
  const firstRequest = defined(provider.requests[0], "first provider request");
  const secondRequest = defined(provider.requests[1], "second provider request");
  expect(firstRequest.prompt).toContain("ROSTER_SENTINEL reviews");
  expect(firstRequest.prompt).not.toContain("Do not dispatch other Vibers");
  expect(secondRequest.prompt).toContain("Chief of Staff:\nOn it.\n@Reviewer check");
  expect(secondRequest.prompt).toContain("Ship the release");
  expect(secondRequest.prompt).toContain("Do not dispatch other Vibers");
});

it("leaves the Chief of Staff asleep when another member is mentioned and drops a retired chief", async () => {
  const team = await saveTeam(rpc, {
    participant_ids: [implementer, reviewer, planner],
    chief_id: planner,
  });

  const content = "@Reviewer check this";

  await sendTeamMessage(rpc, team.id, {
    content,
    mentions: [mention(content, "Reviewer", reviewer)],
  });

  const settled = await waitForResponses(rpc, team.id, 1);
  expect(responses(settled).map(({ profile_id }) => profile_id)).toEqual([reviewer]);

  const transcript = await seedTeamTranscript(team.id, planner);
  const siblingTranscript = await seedTeamTranscript(team.id, reviewer);
  await rpc.call("profile.delete", { profile_id: planner, confirmed: true });
  await expect(stat(transcript)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(siblingTranscript)).resolves.toBeDefined();
  expect((await teamDetail(rpc, team.id)).team.chief_id).toBeNull();

  const detail = await sendTeamMessage(rpc, team.id, { content: "Anyone there?" });
  expect(responses(detail)).toHaveLength(1);
});

it("rejects permission_mode changes in viber.team.model while that member is replying", async () => {
  const team = await saveTeam(rpc, { participant_ids: [implementer, reviewer] });

  await rpc.call("viber.team.model", {
    team_id: team.id,
    profile_id: implementer,
    selection: { ...selection, permission_mode: "edits" },
  });

  provider.mode = "wait";
  const content = "@Implementer hold on";

  await sendTeamMessage(rpc, team.id, {
    content,
    mentions: [mention(content, "Implementer", implementer)],
  });

  await expect
    .poll(async () => {
      const detail = await teamDetail(rpc, team.id);
      return responses(detail).find((message) => message.profile_id === implementer)?.status;
    })
    .toBe("running");

  await expect(
    rpc.call("viber.team.model", {
      team_id: team.id,
      profile_id: implementer,
      selection: { ...selection, permission_mode: "full" },
    }),
  ).rejects.toMatchObject({ kind: "busy" });

  // Changing another idle member's mode, or keeping the running member's mode unchanged, is allowed.
  await expect(
    rpc.call("viber.team.model", {
      team_id: team.id,
      profile_id: reviewer,
      selection: { ...selection, permission_mode: "full" },
    }),
  ).resolves.toBeDefined();

  await expect(
    rpc.call("viber.team.model", {
      team_id: team.id,
      profile_id: implementer,
      selection: { ...selection, effort: "low", permission_mode: "edits" },
    }),
  ).resolves.toBeDefined();

  const detail = await teamDetail(rpc, team.id);

  const running = defined(
    responses(detail).find((message) => message.profile_id === implementer),
    "running message",
  );

  await rpc.call("viber.team.cancel", { team_id: team.id, message_id: running.id });
  await waitForResponses(rpc, team.id, 1);

  await expect(
    rpc.call("viber.team.model", {
      team_id: team.id,
      profile_id: implementer,
      selection: { ...selection, permission_mode: "full" },
    }),
  ).resolves.toBeDefined();
});
