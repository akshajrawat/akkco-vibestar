import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";

import { Rpc } from "../../apps/core/rpc";
import { testProfileIds } from "../helpers/viber-fixtures";
import type { ViberSession } from "../../apps/core/vibers/contracts";
import { defined } from "../helpers/defined";
import { createFixtureEngine } from "../helpers/fixtures";
import { TeamTestProvider } from "../helpers/team-provider";
import { mention, saveTeam, sendTeamMessage, waitForResponses } from "../helpers/teams";

let dir: string;
let engine: Awaited<ReturnType<typeof createFixtureEngine>>;
let rpc: Rpc;
let provider: TeamTestProvider;

const profileId = testProfileIds.implementer;
const selection = { provider: "codex" as const, model: "next-model", effort: "high" as const };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibestar-teams-isolation-"));
  provider = new TeamTestProvider();
  engine = await createFixtureEngine(join(dir, "data"), () => provider);
  rpc = new Rpc(engine);

  for (const id of [testProfileIds.implementer, testProfileIds.reviewer]) {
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

it("excludes private Viber conversations, memory and other teams from team context", async () => {
  const privateSentinel = "PRIVATE_VIBER_SENTINEL do not share.";
  const memorySentinel = "PRIVATE_MEMORY_SENTINEL do not recall.";
  const teamOneSentinel = "TEAM_ONE_SENTINEL private to team one.";
  const teamTwoSentinel = "TEAM_TWO_SENTINEL private to team two.";

  const session = (await rpc.call("viber.session.create", {
    request_id: randomUUID(),
    profile_id: profileId,
    selection,
  })) as ViberSession;

  await rpc.call("viber.session.send", {
    session_id: session.id,
    profile_id: profileId,
    request_id: randomUUID(),
    content: privateSentinel,
    history_ids: [],
  });

  await expect
    .poll(
      () =>
        engine.db.all<{ status: string }>(
          "SELECT status FROM viber_messages WHERE session_id=? AND role='user' ORDER BY rowid DESC LIMIT 1",
          session.id,
        )[0]?.status,
      { timeout: 10000 },
    )
    .toBe("completed");

  engine.memory.documents.update(profileId, memorySentinel, 0);

  provider.requests.length = 0;

  const first = await saveTeam(rpc, { name: "Team One" });
  const firstContent = `${teamOneSentinel} @Implementer inspect this.`;

  await sendTeamMessage(rpc, first.id, {
    content: firstContent,
    mentions: [mention(firstContent, "Implementer", profileId)],
  });

  await waitForResponses(rpc, first.id, 1);

  const firstPrompt = provider.requests.at(-1)!.prompt;
  expect(firstPrompt).toContain(teamOneSentinel);
  expect(firstPrompt).toContain("Viber collaboration guidance is advisory");
  expect(firstPrompt).toContain("effective provider permissions");
  expect(firstPrompt).not.toContain("Leave Git pushes");
  expect(firstPrompt).not.toContain(privateSentinel);
  expect(firstPrompt).not.toContain(memorySentinel);
  expect(provider.requests.at(-1)!.systemInstructions ?? "").not.toContain(memorySentinel);
  expect(firstPrompt).not.toContain(teamTwoSentinel);

  const second = await saveTeam(rpc, { name: "Team Two" });
  const secondContent = `${teamTwoSentinel} @Implementer inspect this separately.`;

  await sendTeamMessage(rpc, second.id, {
    content: secondContent,
    mentions: [mention(secondContent, "Implementer", profileId)],
  });

  await waitForResponses(rpc, second.id, 1);

  const secondPrompt = provider.requests.at(-1)!.prompt;
  expect(secondPrompt).toContain(teamTwoSentinel);
  expect(secondPrompt).not.toContain(teamOneSentinel);
  expect(secondPrompt).not.toContain(privateSentinel);
  expect(secondPrompt).not.toContain(memorySentinel);
  expect(provider.requests.at(-1)!.conversation?.threadId).toBeUndefined();

  const firstDetail = await rpc.call("viber.team.get", { team_id: first.id });

  const firstMessageId = defined(
    (firstDetail as { messages: { id: string }[] }).messages[0],
    "first team message",
  ).id;

  await expect(
    sendTeamMessage(rpc, second.id, {
      content: "CROSS_TEAM_REPLY_SENTINEL",
      reply_to_id: firstMessageId,
    }),
  ).rejects.toThrow();
});
