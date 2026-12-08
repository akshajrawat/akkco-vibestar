import { z } from "zod";

export interface GitHubRepository {
  id: number;
  full_name: string;
  owner: { login: string; type: string };
  name: string;
  description: string | null;
  default_branch: string;
  private: boolean;
  fork: boolean;
  permissions?: { push: boolean };
  clone_url: string;
  parent?: { id?: number; full_name: string; clone_url: string; default_branch: string };
  updated_at: string;
}

export interface CloneActivity {
  id: string;
  repository: string;
  repository_id?: string;
  destination?: string;
  upstream?: string;
  origin?: string | null;
  status: "resolving" | "cloning" | "completed" | "cancelled" | "failed";
  phase: string;
  percent?: number;
  error?: string;
  started_at: string;
}

export interface GitHubStatus {
  installed: boolean;
  connected: boolean;
  username: string | null;
  version: string;
  error: string | null;
}

export const GitHubCatalogRepositorySchema = z.object({
  id: z.number().int().positive(),
  full_name: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  description: z.string().nullable(),
  default_branch: z.string().min(1),
  private: z.boolean(),
});

export type GitHubCatalogRepository = z.infer<typeof GitHubCatalogRepositorySchema>;

export interface GitHubOverview {
  clones: CloneActivity[];
  status: GitHubStatus | null;
  last_sync: string | null;
  error: string | null;
  phase: string | null;
}

export interface GitHubSyncResult extends GitHubOverview {
  repositories: GitHubCatalogRepository[];
}

export interface GitHubBranchLinks {
  pull_request?: {
    number: number;
    title: string;
    url: string;
    state: string;
    checks: string | null;
    review: string;
    reviewedAt: string | null;
    merge: string;
    sha: string;
  };
  issues: { number: number; title: string; url: string; state?: string; updatedAt?: string }[];
}

export interface ConversationWorkspaceStatus {
  sessionId: string;
  repository: string;
  branch: string | null;
  issue: number | null;
  path: string | null;
  kind: "Local" | "Docker" | "Git worktree" | null;
  changes: string | null;
  remote: string | null;
  base: string;
  hasUpstream: boolean;
  released: boolean;
}
