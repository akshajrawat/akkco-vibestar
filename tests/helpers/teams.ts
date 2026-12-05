import { randomUUID } from "node:crypto";
import { expect } from "vitest";

import type { Rpc } from "../../apps/core/rpc";
import type {
  TeamDetail,
  TeamMention,
  TeamMessage,
  TeamSummary,
} from "../../apps/core/teams/contracts";
import { testProfileIds } from "./viber-fixtures";

export type { TeamDetail, TeamMention, TeamMessage, TeamSummary };

export const defaultTeamParticipantIds = [
  testProfileIds.implementer,
  testProfileIds.reviewer,
] as const;

export const saveTeam = async (
  rpc: Rpc,
  input: Partial<Pick<TeamSummary, "name" | "description" | "logo" | "chief_id">> & {
    id?: string;
    participant_ids?: string[];
  } = {},
) =>
  (await rpc.call("viber.team.save", {
    id: input.id ?? randomUUID(),
    name: input.name ?? "Team",
    description: input.description ?? "",
    participant_ids: input.participant_ids ?? [...defaultTeamParticipantIds],
    logo: input.logo ?? null,
    chief_id: input.chief_id ?? null,
  })) as TeamSummary;

export const teamDetail = async (rpc: Rpc, teamId: string) =>
  (await rpc.call("viber.team.get", { team_id: teamId })) as TeamDetail;

export const sendTeamMessage = async (
  rpc: Rpc,
  teamId: string,
  input: {
    content: string;
    mentions?: TeamMention[];
    reply_to_id?: string | null;
    request_id?: string;
  },
) =>
  (await rpc.call("viber.team.send", {
    team_id: teamId,
    request_id: input.request_id ?? randomUUID(),
    content: input.content,
    reply_to_id: input.reply_to_id ?? null,
    mentions: input.mentions ?? [],
  })) as TeamDetail;

export const mention = (
  content: string,
  name: string,
  profileId: string,
  occurrence = 0,
): TeamMention => {
  const needle = `@${name}`;
  let index = -1;
  for (let current = 0; current <= occurrence; current += 1) {
    index = content.indexOf(needle, index + 1);
  }

  if (index < 0) {
    throw new Error(`Mention ${needle} was not found in the team message.`);
  }

  return { profile_id: profileId, start: index, end: index + needle.length };
};

export const responses = (detail: TeamDetail) =>
  detail.messages.filter((message) => message.profile_id !== null);

export const userMessages = (detail: TeamDetail) =>
  detail.messages.filter((message) => message.profile_id === null);

export const waitForTeam = async (
  rpc: Rpc,
  teamId: string,
  predicate: (detail: TeamDetail) => boolean,
  timeout = 15000,
) => {
  let latest: TeamDetail | undefined;

  await expect
    .poll(
      async () => {
        latest = await teamDetail(rpc, teamId);
        return predicate(latest);
      },
      { timeout },
    )
    .toBe(true);

  return latest!;
};

export const waitForResponses = async (rpc: Rpc, teamId: string, count: number) =>
  waitForTeam(
    rpc,
    teamId,
    (detail) =>
      responses(detail).length >= count &&
      responses(detail).every((message) => !["queued", "running"].includes(message.status)),
  );
