import { useEffect, useState } from "react";
import { CircleDot, FolderGit2, GitBranch, GitPullRequest, Laptop, RefreshCw } from "lucide-react";

import type {
  ConversationWorkspaceStatus,
  GitHubBranchLinks,
} from "../../../core/github/contracts";
import { Button } from "../../components/ui/button";
import { errorMessage, rpc } from "../../lib/api";
import { WorkspaceActions } from "./WorkspaceActions";

export const WorkspaceSummary = ({
  profileId,
  revision,
}: {
  profileId: string;
  revision: number;
}) => {
  const [workspace, setWorkspace] = useState<ConversationWorkspaceStatus | null>(null);
  const [links, setLinks] = useState<GitHubBranchLinks | null>(null);
  const [statusError, setStatusError] = useState("");
  const [linkError, setLinkError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const sessionId = workspace?.sessionId;
  const branch = workspace?.branch;
  const issueNumber = workspace?.issue;

  useEffect(() => {
    let active = true;

    void rpc<ConversationWorkspaceStatus | null>("viber.workspace.status", {
      profile_id: profileId,
    }).then(
      (value) => {
        if (active) {
          setWorkspace(value);
          setStatusError("");
        }
      },
      (error) => {
        if (active) {
          setWorkspace(null);
          setStatusError(errorMessage(error));
        }
      },
    );

    return () => {
      active = false;
    };
  }, [profileId, revision, attempt]);

  useEffect(() => {
    let active = true;
    setLinks(null);
    setLinkError("");
    if (sessionId && branch) {
      void rpc<GitHubBranchLinks | null>("viber.workspace.links", {
        profile_id: profileId,
        session_id: sessionId,
      }).then(
        (value) => {
          if (active) {
            setLinks(value);
          }
        },
        (error) => {
          if (active) {
            setLinkError(errorMessage(error));
          }
        },
      );
    }

    return () => {
      active = false;
    };
  }, [profileId, sessionId, branch, issueNumber, attempt]);

  if (!workspace) {
    return statusError ? (
      <p role="alert" className="my-2 text-xs text-accent-red">
        {statusError}
      </p>
    ) : null;
  }

  const { pull_request: pull, issues = [] } = links ?? {};
  const changed = workspace.changes?.split("\n").filter(Boolean) ?? [];

  return (
    <section
      aria-label="Development workspace"
      className="mt-3 border-t border-border-default pt-2"
    >
      <div className="flex items-center gap-2 text-xs">
        {workspace.kind === "Git worktree" ? <FolderGit2 size={15} /> : <Laptop size={15} />}
        <strong className="min-w-0 flex-1 truncate" title={workspace.repository}>
          {workspace.repository}
        </strong>
        <span className="text-ink-secondary">
          {workspace.kind || "Preparing"}
          {workspace.released ? " · Released" : ""}
        </span>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Refresh workspace"
          title="Refresh workspace"
          onClick={() => setAttempt((value) => value + 1)}
        >
          <RefreshCw size={13} />
        </Button>
      </div>
      {branch && (
        <div className="grid gap-1 px-1 pb-1 text-xs text-ink-secondary">
          <span className="flex min-w-0 items-center gap-2" title={branch}>
            <GitBranch size={14} className="shrink-0" />
            <span className="truncate font-mono">{branch}</span>
          </span>
          {pull && (
            <div className="flex min-w-0 items-center gap-2">
              <GitPullRequest size={14} className="shrink-0" />
              <a
                href={pull.url}
                target="_blank"
                rel="noreferrer"
                className="min-w-0 flex-1 truncate"
                title={pull.title}
              >
                #{pull.number} {pull.title}
              </a>
              <span>
                {pull.state}
                {pull.checks ? ` · CI ${pull.checks.toLowerCase()}` : ""}
              </span>
            </div>
          )}
          {issues.map((issue) => (
            <div key={issue.url} className="flex min-w-0 items-center gap-2">
              <CircleDot size={14} className="shrink-0" />
              <a
                href={issue.url}
                target="_blank"
                rel="noreferrer"
                className="truncate"
                title={issue.title}
              >
                #{issue.number} {issue.title}
              </a>
            </div>
          ))}
          {linkError && (
            <p role="status" title={linkError}>
              GitHub links unavailable
            </p>
          )}
        </div>
      )}
      {workspace.path && (
        <details className="text-xs">
          <summary className="cursor-pointer py-1 text-ink-secondary">
            {changed.length} changed {changed.length === 1 ? "file" : "files"}
          </summary>
          {changed.length > 0 && (
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap">{workspace.changes}</pre>
          )}
          <WorkspaceActions
            key={`${workspace.sessionId}:${branch}`}
            workspace={workspace}
            profileId={profileId}
            pull={pull}
            refresh={() => setAttempt((value) => value + 1)}
          />
        </details>
      )}
    </section>
  );
};
