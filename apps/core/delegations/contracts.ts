import { z } from "zod";

/** Delegated messages may not be passed on, so every delegation is one level deep. */
export const delegationDepth = 1;

/** Fan-out cap for a single sending turn, counting every distinct delegation it requested. */
export const delegationsPerTurn = 3;

/** Bounded so the sender's tool call finishes before provider MCP clients give up on it. */
export const delegationTimeoutSecs = 1500;

export const delegationResultLength = 16_000;

export const DelegateInput = z.strictObject({
  viber_id: z.string().uuid().describe("Stable Viber ID from list_vibers."),
  task: z
    .string()
    .trim()
    .min(1)
    .max(8000)
    .describe("Complete, self-contained objective for the other Viber."),
  context: z
    .string()
    .max(16_000)
    .default("")
    .describe("Only the minimum context the other Viber needs. Never include secrets."),
});

export type DelegateRequest = z.output<typeof DelegateInput>;

export type DelegationStatus =
  "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";

export interface ViberDelegation {
  id: string;
  origin_session_id: string;
  origin_message_id: string;
  source_profile_id: string;
  source_name: string;
  target_profile_id: string;
  target_name: string;
  target_session_id: string | null;
  target_message_id: string | null;
  task: string;
  context: string;
  depth: number;
  status: DelegationStatus;
  result: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface DelegationOrigin {
  sessionId: string;
  profileId: string;
  messageId: string;
  /** A read-only turn fails if its checkout changes, so it never lends it while running. */
  readOnly?: boolean;
}
