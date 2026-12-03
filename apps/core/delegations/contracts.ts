import { z } from "zod";

/** Delegated tasks may not delegate again, so every delegation is one level deep. */
export const delegationDepth = 1;

/** Fan-out cap for a single parent turn, counting every distinct delegation it requested. */
export const delegationsPerTurn = 3;

export const delegationArtifactLimit = 5;

export const delegationArtifactBytes = 1_000_000;

/** Bounded so a parent's tool call finishes before provider MCP clients give up on it. */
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
  artifacts: z
    .array(
      z
        .string()
        .min(1)
        .max(1000)
        .transform((path) => path.replace(/^(?:\.\/)+/, "")),
    )
    .max(delegationArtifactLimit)
    .refine(
      (paths) =>
        paths.every(
          (path, index) =>
            paths.indexOf(path) === index && !paths.some((other) => other.startsWith(`${path}/`)),
        ),
      "List each file once, and never a file together with a path inside it.",
    )
    .default([])
    .describe(
      "Workspace-relative files the user approved sharing. They are copied into the other Viber's inputs folder.",
    ),
});

export type DelegateRequest = z.output<typeof DelegateInput>;

export type DelegationStatus =
  "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";

export interface ViberDelegation {
  id: string;
  origin_session_id: string;
  origin_message_id: string;
  source_profile_id: string;
  target_profile_id: string;
  target_name: string;
  task: string;
  inputs: string[];
  depth: number;
  status: DelegationStatus;
  run_id: string | null;
  result: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface DelegationOrigin {
  sessionId: string;
  profileId: string;
  messageId: string;
}
