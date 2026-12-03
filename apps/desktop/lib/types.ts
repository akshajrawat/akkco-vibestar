import type { Repository, Settings } from "../../core/domain";

export type { Repository, Settings };
export type Detection = import("../../core/execution/providers/contracts").ProviderDetection;

export interface AgentEvent {
  id: number;
  run_id: string;
  task_id?: string | null;
  session_id?: string | null;
  timestamp: string;
  kind: string;
  data: string;
  raw: string;
  stream: string;
}

export interface Snapshot {
  warning?: string;
  capabilities?: {
    viber_conversations?: number;
    viber_sessions?: number;
    shared_computer?: number;
  };
  persistence?: import("../../core/storage/records").PersistenceDiagnostic[];
  repositories: Repository[];
  settings: Settings;
  root: string;
  execution_environment?: { distro: string };
  migration?: { old_root: string; new_root: string } | null;
  repository_index?: import("../../core/workspace/discovery").RepositoryIndexSnapshot;
  github?: {
    clones?: import("../../core/github/service").CloneActivity[];
    status: import("../../core/github/contracts").GitHubStatus | null;
    last_sync: string | null;
    error: string | null;
    phase?: string | null;
    settings: import("../../core/github/contracts").WatchSettings;
    repositories: import("../../core/github/contracts").GitHubRepository[];
    pull_requests: import("../../core/github/contracts").GitHubPullRequest[];
  };
}

export interface Run {
  id: string;
  purpose?: string;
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

export interface Message {
  id: string;
  role: string;
  content: string;
  created_at: string;
  status?: string;
  run_id?: string | null;
  error?: string | null;
  /** Name of the Viber that sent this message on the user's behalf. */
  sent_by?: string;
  sent_by_ids?: string[];
}

export type { CoreEvent } from "../../core/domain";
export type WorkspaceTool = "Repositories" | "Providers" | "Usage" | "Settings" | "Avatar System";
