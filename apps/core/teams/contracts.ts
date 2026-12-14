import { z } from "zod";

import { PermissionModeSchema } from "../execution/permissions/contracts";
import { ConversationSelectionSchema } from "../vibers/contracts";
import type { UserAction } from "../computers/contracts";
import type { SecretRequest } from "../tools/secrets/contracts";

const identity = z.string().uuid();

export const teamLogoMimeTypes = ["image/png", "image/jpeg", "image/webp", "image/gif"];

export const teamLogoMaxLength = 1_400_000;

const participantIds = z
  .array(identity)
  .min(2)
  .max(8)
  .refine((ids) => new Set(ids).size === ids.length, "Choose distinct Vibers for this team.");

export const TeamScopeSchema = z.object({ team_id: identity }).strict();

export const teamMessagePageSize = 100;

export const teamMessageLimit = 10_000;

export const TeamDetailSchema = TeamScopeSchema.extend({
  limit: z.number().int().min(1).max(teamMessageLimit).default(teamMessagePageSize),
});

export const TeamSaveSchema = z
  .object({
    id: identity,
    name: z.string().trim().min(1).max(100),
    description: z.string().trim().max(2000).default(""),
    participant_ids: participantIds,
    logo: z
      .string()
      .max(teamLogoMaxLength)
      .regex(new RegExp(`^data:(?:${teamLogoMimeTypes.join("|")});base64,[A-Za-z0-9+/]+={0,2}$`))
      .nullable()
      .default(null),
    chief_id: identity.nullable().default(null),
  })
  .strict()
  .refine(({ chief_id, participant_ids }) => !chief_id || participant_ids.includes(chief_id), {
    path: ["chief_id"],
    message: "The Chief of Staff must be a member of this team.",
  });

const TeamMentionSchema = z
  .object({
    profile_id: identity,
    start: z.number().int().min(0),
    end: z.number().int().min(2),
  })
  .strict();

export const TeamSendSchema = TeamScopeSchema.extend({
  request_id: identity,
  content: z
    .string()
    .max(32000)
    .refine((value) => Boolean(value.trim()), "Enter a message."),
  reply_to_id: identity.nullable().default(null),
  mentions: z.array(TeamMentionSchema).max(16000).default([]),
  permission_mode: PermissionModeSchema.optional(),
}).superRefine(({ content, mentions }, context) => {
  let previousEnd = 0;
  for (const [index, { start, end }] of mentions.entries()) {
    if (
      start < previousEnd ||
      end > content.length ||
      end <= start + 1 ||
      !/^@\S[^\r\n]*$/u.test(content.slice(start, end))
    ) {
      context.addIssue({
        code: "custom",
        path: ["mentions", index],
        message: "Mention positions must identify non-overlapping @mentions in the message.",
      });
    }

    previousEnd = end;
  }
});

export const TeamMessageScopeSchema = TeamScopeSchema.extend({ message_id: identity });

export const TeamUserActionSchema = TeamScopeSchema.extend({ action_id: identity });

export const TeamMemberModelSchema = TeamScopeSchema.extend({
  profile_id: identity,
  selection: ConversationSelectionSchema,
}).strict();

export type TeamMemberSelection = z.output<typeof ConversationSelectionSchema>;

export type TeamMention = z.output<typeof TeamMentionSchema>;
export type TeamInput = z.output<typeof TeamSendSchema>;
export type TeamSaveInput = z.output<typeof TeamSaveSchema>;
export type TeamActivity = "typing" | "working" | null;

export interface TeamSummary {
  id: string;
  name: string;
  description: string;
  logo: string | null;
  /** Answers messages that mention nobody and assigns work to the other members. */
  chief_id: string | null;
  created_at: string;
  updated_at: string;
  participants: {
    profile_id: string;
    name: string;
    /** The model the member answers with: its own latest chat's, until the team picks one. */
    model?: { selection: TeamMemberSelection; follows_chat: boolean };
  }[];
  latest_message: { content: string; created_at: string; profile_id: string | null } | null;
}

export interface TeamMessage {
  id: string;
  profile_id: string | null;
  sender_name: string;
  content: string;
  created_at: string;
  reply_to_id: string | null;
  mentions: TeamMention[];
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
  run_id: string | null;
  error: string | null;
  activity: TeamActivity;
}

interface TeamRun {
  id: string;
  purpose: string;
  stage: number;
  provider: string;
  model: string;
  effort: string;
  prompt: string;
  status: string;
  started_at: string;
  ended_at: string | null;
  exit_code: number | null;
  pid: number | null;
  conversation_id: string | null;
  output: string | null;
  error: string | null;
}

interface TeamEvent {
  id: number;
  run_id: string;
  timestamp: string;
  kind: string;
  data: string;
  raw: string;
  stream: string;
}

export interface TeamDetail {
  team: TeamSummary;
  messages: TeamMessage[];
  has_more: boolean;
  user_actions?: UserAction[];
  secret_requests?: SecretRequest[];
}

export interface TeamDiagnostics {
  run: TeamRun | null;
  events: TeamEvent[];
}
