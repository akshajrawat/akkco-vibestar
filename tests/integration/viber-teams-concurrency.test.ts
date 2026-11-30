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
  waitForResponses,
  waitForTeam,
} from "../helpers/teams";

let dir: string;
let engine: Awaited<ReturnType<typeof createFixtureEngine>>;
let rpc: Rpc;
let provider: TeamTestProvider;

const implementer = testProfileIds.implementer;
const reviewer = testProfileIds.reviewer;
const selection = { provider: "codex" as const, model: "next-model", effort: "high" as const };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibestar-teams-concurrency-"));
  provider = new TeamTestProvider();
  engine = await createFixtureEngine(join(dir, "data"), () => provider);
  rpc = new Rpc(engine);

  for (const id of [implementer, reviewer]) {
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

  await rpc.call("settings.save", { ...engine.db.settings(), concurrency: 1 });
});

afterEach(async () => {
  await rpc.close();
  await engine.close();
  await rm(dir, { recursive: true, force: true });
});

it("queues team replies under the shared concurrency limit and releases the next on cancellation", async () => {
  provider.mode = "wait";
  const team = await saveTeam(rpc, { name: "Queued Team" });
  const content = "CONCURRENCY_SENTINEL @Implementer @Reviewer check this.";

  const sent = await sendTeamMessage(rpc, team.id, {
    content,
    mentions: [
      mention(content, "Implementer", implementer),
      mention(content, "Reviewer", reviewer),
    ],
  });

  expect(responses(sent).map((message) => message.status)).toEqual(["queued", "queued"]);

  const active = await waitForTeam(
    rpc,
    team.id,
    (detail) =>
      responses(detail).filter((message) => message.status === "running").length === 1 &&
      responses(detail).filter((message) => message.status === "queued").length === 1,
  );

  await expect.poll(() => provider.requests.length).toBe(1);

  const running = responses(active).find((message) => message.status === "running")!;
  const queued = responses(active).find((message) => message.status === "queued")!;

  provider.mode = "success";
  await rpc.call("viber.team.cancel", { team_id: team.id, message_id: running.id });
  const settled = await waitForResponses(rpc, team.id, 2);

  expect(settled.messages.find((message) => message.id === running.id)?.status).toBe("cancelled");
  expect(settled.messages.find((message) => message.id === queued.id)?.status).toBe("completed");
  expect(provider.requests).toHaveLength(2);
});

it("shares the global execution slots with private Viber sessions", async () => {
  provider.mode = "wait";
  const team = await saveTeam(rpc, { name: "Busy Team" });
  const content = "GLOBAL_SLOT_SENTINEL @Implementer hold the slot.";

  await sendTeamMessage(rpc, team.id, {
    content,
    mentions: [mention(content, "Implementer", implementer)],
  });

  await waitForTeam(rpc, team.id, (detail) =>
    responses(detail).some((message) => message.status === "running"),
  );

  await expect.poll(() => provider.requests.length).toBe(1);

  const session = (await rpc.call("viber.session.create", {
    request_id: randomUUID(),
    profile_id: implementer,
    selection,
  })) as { id: string };

  const privateRequest = randomUUID();

  await rpc.call("viber.session.send", {
    session_id: session.id,
    profile_id: implementer,
    request_id: privateRequest,
    content: "PRIVATE_TURN_SENTINEL",
    history_ids: [],
  });

  const privateDetail = () =>
    rpc.call("viber.session.detail", {
      session_id: session.id,
      profile_id: implementer,
    }) as Promise<{ queued: boolean; messages: { id: string; status: string }[] }>;

  expect(await privateDetail()).toMatchObject({
    queued: true,
    messages: [{ id: privateRequest, status: "pending" }],
  });

  expect(provider.requests).toHaveLength(1);

  const running = responses(await teamDetail(rpc, team.id)).find(
    (message) => message.status === "running",
  )!;

  provider.mode = "success";
  await rpc.call("viber.team.cancel", { team_id: team.id, message_id: running.id });

  await expect
    .poll(async () => (await privateDetail()).messages[0]?.status, { timeout: 10000 })
    .toBe("completed");

  expect(provider.requests).toHaveLength(2);
});

it("runs each distinct team profile concurrently when slots allow", async () => {
  await rpc.call("settings.save", { ...engine.db.settings(), concurrency: 2 });
  provider.mode = "wait";
  const team = await saveTeam(rpc, { name: "Parallel Team" });
  const content = "PARALLEL_SENTINEL @Implementer @Reviewer together.";

  await sendTeamMessage(rpc, team.id, {
    content,
    mentions: [
      mention(content, "Implementer", implementer),
      mention(content, "Reviewer", reviewer),
    ],
  });

  const running = await waitForTeam(
    rpc,
    team.id,
    (detail) =>
      responses(detail).every((message) => message.status === "running") &&
      detail.runs.length === 2 &&
      detail.runs.every((run) => run.status === "running"),
  );

  await expect.poll(() => provider.requests.length).toBe(2);
  expect(new Set(running.runs.map((run) => run.status))).toEqual(new Set(["running"]));

  for (const message of responses(running)) {
    await rpc.call("viber.team.cancel", { team_id: team.id, message_id: message.id });
  }
});

it("settles persisted replies and releases queue blockers if shutdown starts during dispatch", async () => {
  const team = await saveTeam(rpc);
  const content = "@Implementer @Reviewer check this.";

  engine.once("event", () => engine.beginShutdown());

  await sendTeamMessage(rpc, team.id, {
    content,
    mentions: [
      mention(content, "Implementer", implementer),
      mention(content, "Reviewer", reviewer),
    ],
  });

  const settled = await waitForResponses(rpc, team.id, 2);
  expect(responses(settled).map(({ status }) => status)).toEqual(["interrupted", "interrupted"]);
  expect(engine.cleanupBlockers()).toEqual([]);
  expect(provider.requests).toEqual([]);
});

it("requires a reply to the stopped turn before another potentially mutating turn", async () => {
  const team = await saveTeam(rpc);
  const content = "@Implementer check this.";
  const mentions = [mention(content, "Implementer", implementer)];

  provider.mode = "wait";
  await sendTeamMessage(rpc, team.id, { content, mentions });

  const running = await waitForTeam(rpc, team.id, (detail) =>
    responses(detail).some((message) => message.activity === "typing"),
  );

  const stopped = responses(running)[0];
  await rpc.call("viber.team.cancel", { team_id: team.id, message_id: stopped.id });

  engine.db.run(
    "DELETE FROM viber_team_threads WHERE team_id=? AND profile_id=?",
    team.id,
    implementer,
  );

  engine.db.run(
    "UPDATE utility_runs SET pid=NULL,process_identity=NULL,conversation_id=NULL WHERE id=?",
    stopped.run_id,
  );

  provider.mode = "success";
  await sendTeamMessage(rpc, team.id, { content, mentions });
  const requiresRecovery = await waitForResponses(rpc, team.id, 2);

  expect(responses(requiresRecovery).at(-1)).toMatchObject({
    status: "failed",
    error: expect.stringContaining("reply to that response"),
  });

  expect(provider.requests).toHaveLength(1);

  await sendTeamMessage(rpc, team.id, { content, mentions, reply_to_id: stopped.id });
  const recovered = await waitForResponses(rpc, team.id, 3);
  expect(responses(recovered).at(-1)?.status).toBe("completed");
  expect(provider.requests).toHaveLength(2);
});

it("updates team membership while unrelated Viber work is active", async () => {
  provider.mode = "wait";
  const team = await saveTeam(rpc, { name: "Editing Team" });

  const session = (await rpc.call("viber.session.create", {
    request_id: randomUUID(),
    profile_id: implementer,
    selection,
  })) as { id: string };

  await rpc.call("viber.session.send", {
    session_id: session.id,
    profile_id: implementer,
    request_id: randomUUID(),
    content: "UNRELATED_TURN_SENTINEL",
    history_ids: [],
  });

  await expect.poll(() => provider.requests.length).toBe(1);

  const updated = await saveTeam(rpc, {
    id: team.id,
    name: "Editing Team",
    participant_ids: [implementer, testProfileIds.planner],
  });

  expect(updated.participants.map(({ profile_id }) => profile_id).sort()).toEqual(
    [implementer, testProfileIds.planner].sort(),
  );

  await rpc.call("viber.session.cancel", {
    session_id: session.id,
    profile_id: implementer,
  });
});
