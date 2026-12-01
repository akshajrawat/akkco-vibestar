import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";

import { Rpc } from "../../apps/core/rpc";
import { testProfileIds } from "../helpers/viber-fixtures";
import { createFixtureEngine } from "../helpers/fixtures";
import { TeamTestProvider } from "../helpers/team-provider";
import {
  mention,
  responses,
  saveTeam,
  sendTeamMessage,
  teamDetail,
  userMessages,
  waitForResponses,
  waitForTeam,
} from "../helpers/teams";

let dir: string;
let engine: Awaited<ReturnType<typeof createFixtureEngine>>;
let rpc: Rpc;
let provider: TeamTestProvider;

const implementer = testProfileIds.implementer;
const reviewer = testProfileIds.reviewer;
const planner = testProfileIds.planner;
const selection = { provider: "codex" as const, model: "next-model", effort: "high" as const };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibestar-teams-"));
  provider = new TeamTestProvider();
  engine = await createFixtureEngine(join(dir, "data"), () => provider);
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
  expect(detail.runs).toEqual([]);
  expect(detail.events).toEqual([]);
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

  expect(await rpc.call("viber.team.delete", { team_id: team.id })).toBeNull();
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

  const user = userMessages(detail)[0];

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

  const user = userMessages(detail)[0];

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
  const user = userMessages(pending)[0];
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

it("returns running message activity and streamed events before completion", async () => {
  provider.mode = "wait";
  const team = await saveTeam(rpc, { name: "Live Team" });
  const content = "LIVE_SENTINEL @Implementer keep working.";

  await sendTeamMessage(rpc, team.id, {
    content,
    mentions: [mention(content, "Implementer", implementer)],
  });

  const running = await waitForTeam(
    rpc,
    team.id,
    (detail) =>
      responses(detail).some(
        (message) => message.status === "running" && message.activity !== null,
      ) && detail.events.length > 0,
  );

  expect(responses(running)[0].activity).toMatch(/typing|working/);
  expect(running.runs.at(-1)?.status).toBe("running");

  const assistant = responses(running)[0];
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
    (detail) => responses(detail).length === 1 && responses(detail)[0].status === "failed",
  );

  expect(responses(failed)[0].error).toMatch(/rejected/i);
  expect(provider.requests.at(-1)?.conversation?.threadId).toBeUndefined();

  provider.mode = "success";
  const recoveryContent = "RECOVERY_SENTINEL @Implementer continue.";

  await sendTeamMessage(rpc, team.id, {
    content: recoveryContent,
    mentions: [mention(recoveryContent, "Implementer", implementer)],
    reply_to_id: responses(failed)[0].id,
  });

  await waitForResponses(rpc, team.id, 2);

  const recoveryRequest = provider.requests.at(-1)!;
  expect(recoveryRequest.conversation?.threadId).toBeUndefined();
  expect(recoveryRequest.prompt).toContain("REJECTED_SENTINEL");
  expect(recoveryRequest.prompt).toContain("RECOVERY_SENTINEL");

  const settled = await teamDetail(rpc, team.id);
  expect(responses(settled).at(-1)).toMatchObject({ status: "completed", error: null });
});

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
  const reply = responses(settled)[0];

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
    message_id: responses(running)[0].id,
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
  const reply = responses(first)[0];
  const user = userMessages(first)[0];

  const userOrder = engine.db.all<{ published_order: number }>(
    "SELECT published_order FROM viber_team_messages WHERE id=?",
    user.id,
  )[0].published_order;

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
