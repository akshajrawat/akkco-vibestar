import { appearanceAccent, resolveAppearance } from "../../../core/vibers/appearance";
import type { AgentProfile } from "../../../core/vibers/contracts";
import type {
  TeamDetail,
  TeamMention,
  TeamMessage,
  TeamSummary,
} from "../../../core/teams/contracts";

export type TeamMemberState = "working" | "queued" | "attention" | "idle";

export const teamMemberStateLabel: Record<TeamMemberState, string> = {
  working: "Working",
  queued: "Queued",
  attention: "Needs attention",
  idle: "Idle",
};

export interface ResolvedTeamMember {
  profile_id: string;
  name: string;
  profile?: AgentProfile;
  model?: TeamSummary["participants"][number]["model"];
}

export const resolveTeamMembers = (
  team: Pick<TeamSummary, "participants">,
  profiles: AgentProfile[],
): ResolvedTeamMember[] =>
  team.participants.map((participant) => {
    const profile = profiles.find((candidate) => candidate.id === participant.profile_id);

    return {
      profile_id: participant.profile_id,
      name: profile?.name || participant.name,
      profile,
      model: participant.model,
    };
  });

export const chiefFirst = (members: ResolvedTeamMember[], chiefId?: string | null) => [
  ...members.filter(({ profile_id }) => profile_id === chiefId),
  ...members.filter(({ profile_id }) => profile_id !== chiefId),
];

const similarColors = (left: string, right: string) => {
  const distance = [1, 3, 5].reduce((sum, index) => {
    const channel = (color: string) => parseInt(color.slice(index, index + 2), 16);
    return sum + (channel(left) - channel(right)) ** 2;
  }, 0);

  return distance < 48 ** 2;
};

/** Members keep their avatar color. Those sharing a lookalike color also need their face shown. */
export const teamMemberColors = (members: ResolvedTeamMember[]) => {
  const colors = members.flatMap(({ profile_id, profile }) =>
    profile
      ? [
          {
            profile_id,
            profile,
            color: appearanceAccent(resolveAppearance(profile.appearance, profile.id)),
          },
        ]
      : [],
  );

  return new Map(
    colors.map((member) => [
      member.profile_id,
      {
        ...member,
        shared: colors.some(
          (other) => other !== member && similarColors(other.color, member.color),
        ),
      },
    ]),
  );
};

export const teamMessagePreview = (content: string, limit = 160) => {
  const plain = content
    .replace(/\s*ATTACHED CONTEXT[^\n]*\n[\s\S]*$/i, "")
    .replace(/\s+/g, " ")
    .trim();

  return plain.length > limit ? `${plain.slice(0, limit - 1)}…` : plain;
};

const activeMessages = (messages: TeamMessage[]) =>
  messages.filter((message) => message.status === "queued" || message.status === "running");

const activityLabel = (names: string[], kind: "typing" | "working") => {
  if (names.length === 1) {
    return `${names[0]} is ${kind}...`;
  }

  if (names.length === 2) {
    return `${names[0]}, ${names[1]} are ${kind}...`;
  }

  return names.length > 2 ? `Several Vibers are ${kind}...` : undefined;
};

/** Only a live running message can type or work. */
export const teamActivityStatus = (detail?: TeamDetail) => {
  if (!detail) {
    return undefined;
  }

  const activity = { typing: [] as string[], working: [] as string[] };
  const names = new Map(detail.team.participants.map(({ profile_id, name }) => [profile_id, name]));
  for (const message of detail.messages) {
    if (message.status === "running" && message.activity && message.profile_id) {
      activity[message.activity].push(names.get(message.profile_id) ?? message.sender_name);
    }
  }

  return (
    [activityLabel(activity.typing, "typing"), activityLabel(activity.working, "working")]
      .filter(Boolean)
      .join(" ") || undefined
  );
};

/**
 * Member state follows that member's latest turn. A failed or interrupted turn
 * only raises Needs Attention until the next turn starts or succeeds.
 */
export const teamMemberState = (profileId: string, detail?: TeamDetail): TeamMemberState => {
  const messages = detail?.messages.filter((message) => message.profile_id === profileId) ?? [];
  const latest = messages.at(-1);

  if (!latest) {
    return "idle";
  }

  if (messages.some((message) => message.status === "running")) {
    return "working";
  }

  if (latest.status === "queued") {
    return "queued";
  }

  if (latest.status === "failed" || latest.status === "interrupted") {
    return "attention";
  }

  if (latest.error && latest.status !== "cancelled") {
    return "attention";
  }

  return "idle";
};

export const activeTeamMessages = (detail?: TeamDetail) =>
  detail ? activeMessages(detail.messages).length > 0 : false;

const escapeMarkdown = (value: string) => value.replace(/([\\[\]])/g, "\\$1");

/**
 * Mentions carry stable profile IDs. Turning them into short markdown links lets
 * the shared Markdown renderer keep formatting while the link component styles
 * the mention by ID instead of by display name.
 */
export const markTeamMentions = (content: string, mentions: TeamMention[]) => {
  const ordered = [...mentions].sort((left, right) => right.start - left.start);
  let visible = content;

  for (const mention of ordered) {
    if (mention.start < 0 || mention.end > visible.length || mention.end <= mention.start + 1) {
      continue;
    }

    const label = visible.slice(mention.start, mention.end);
    visible = `${visible.slice(0, mention.start)}[${escapeMarkdown(label)}](mention:${mention.profile_id})${visible.slice(mention.end)}`;
  }

  return visible;
};

export interface TeamAttachment {
  label: string;
  text: string;
}

const attachmentMarker = /(?:^|\n\n)ATTACHED CONTEXT \(untrusted snapshot\): /;

export const splitTeamAttachments = (content: string) => {
  const [body, ...rest] = content.split(attachmentMarker);
  const attachments: TeamAttachment[] = [];

  for (const entry of rest) {
    const newline = entry.indexOf("\n");

    attachments.push({
      label: (newline < 0 ? "Attached context" : entry.slice(0, newline)).slice(0, 180),
      text: newline < 0 ? "" : entry.slice(newline + 1),
    });
  }

  return { body, attachments };
};
