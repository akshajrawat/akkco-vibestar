import { useState } from "react";

import type {
  ConversationWorkspaceStatus,
  GitHubBranchLinks,
} from "../../../core/github/contracts";
import { Button } from "../../components/ui/button";
import { errorMessage, rpc } from "../../lib/api";
import { OpenInEditor } from "../repositories/OpenInEditor";

const namedActions = {
  commit: "Commit staged changes",
  branch: "Switch branch",
  createBranch: "Create branch",
  pullRequest: "Create pull request",
  comment: "Comment on pull request",
  requestChanges: "Request changes",
} as const;

type FormAction = keyof typeof namedActions;

export const WorkspaceActions = ({
  workspace,
  profileId,
  pull,
  refresh,
}: {
  workspace: ConversationWorkspaceStatus;
  profileId: string;
  pull?: GitHubBranchLinks["pull_request"];
  refresh: () => void;
}) => {
  const [form, setForm] = useState<FormAction>();
  const [value, setValue] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [output, setOutput] = useState<string>();

  const scope = { session_id: workspace.sessionId, profile_id: profileId };

  const github = /^https:\/\/github\.com\/|^git@github\.com:|^ssh:\/\/git@github\.com\//.test(
    workspace.remote ?? "",
  );

  const featureBranch = workspace.branch !== workspace.base;

  const open = (action: FormAction) => {
    setForm(action);
    setValue("");
    setBody("");
    setMessage("");
  };

  const run = async (action: string, args: Record<string, unknown> = {}) => {
    setBusy(true);
    setMessage("");
    setOutput(undefined);
    try {
      if (action === "watch") {
        await rpc("viber.workspace.watch", { ...scope, ...args });
      } else {
        const result = await rpc<unknown>("viber.workspace.action", {
          ...scope,
          action,
          ...(pull ? { pull: pull.number, head: pull.sha } : {}),
          ...args,
        });

        if (typeof result === "string" && (action === "diff" || action === "worktrees")) {
          setOutput(result || "No changes");
        } else if (result && typeof result === "object" && "transferred" in result) {
          setMessage(result.transferred ? "Changes copied" : "No changes to copy");
        } else if (
          result &&
          typeof result === "object" &&
          "released" in result &&
          !result.released
        ) {
          setMessage("Worktree retained because it contains files or commits to preserve.");
        }
      }

      setForm(undefined);
      refresh();
    } catch (error) {
      setMessage(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  if (!workspace.path) {
    return null;
  }

  return (
    <>
      <div className="flex flex-wrap gap-1 py-1">
        <Button size="sm" disabled={busy} onClick={() => void run("diff")}>
          Diff
        </Button>
        <Button size="sm" disabled={busy} onClick={() => void run("stage")}>
          Stage all
        </Button>
        <Button size="sm" disabled={busy} onClick={() => open("commit")}>
          Commit
        </Button>
        <Button size="sm" disabled={busy} onClick={() => void run("worktrees")}>
          Worktrees
        </Button>
        {workspace.kind === "Local" && (
          <>
            <Button size="sm" disabled={busy} onClick={() => open("branch")}>
              Switch branch
            </Button>
            <Button size="sm" disabled={busy} onClick={() => open("createBranch")}>
              New branch
            </Button>
            <Button size="sm" disabled={busy} onClick={() => void run("release")}>
              Release checkout
            </Button>
          </>
        )}
        {workspace.kind === "Docker" && (
          <>
            <Button size="sm" disabled={busy} onClick={() => void run("toLocal")}>
              Copy to local
            </Button>
            <Button size="sm" disabled={busy} onClick={() => void run("fromLocal")}>
              Copy from local
            </Button>
            <Button size="sm" disabled={busy} onClick={() => void run("cleanup")}>
              Release worktree
            </Button>
          </>
        )}
        {github && (
          <>
            {(featureBranch || !workspace.hasUpstream) && (
              <Button size="sm" disabled={busy} onClick={() => void run("push")}>
                Push branch
              </Button>
            )}
            {featureBranch && workspace.hasUpstream && !pull && (
              <Button size="sm" disabled={busy} onClick={() => open("pullRequest")}>
                Create PR
              </Button>
            )}
            <Button size="sm" disabled={busy} onClick={() => void run("watch")}>
              Watch GitHub
            </Button>
            <Button
              size="sm"
              disabled={busy}
              onClick={() => void run("watch", { investigate: true })}
            >
              Watch and investigate
            </Button>
          </>
        )}
        {pull && (
          <>
            <Button size="sm" disabled={busy} onClick={() => open("comment")}>
              Comment
            </Button>
            {pull.state.toLowerCase() === "open" && (
              <>
                <Button size="sm" disabled={busy} onClick={() => void run("approve")}>
                  Approve
                </Button>
                <Button size="sm" disabled={busy} onClick={() => open("requestChanges")}>
                  Request changes
                </Button>
                <Button
                  size="sm"
                  disabled={busy || !["CLEAN", "HAS_HOOKS", "UNSTABLE"].includes(pull.merge)}
                  onClick={() => {
                    if (window.confirm(`Merge pull request #${pull.number}?`)) {
                      void run("merge");
                    }
                  }}
                >
                  Merge
                </Button>
              </>
            )}
          </>
        )}
      </div>
      {form && (
        <form
          className="my-2 grid gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void run(form, { value, body });
          }}
        >
          {form !== "comment" && form !== "requestChanges" && (
            <input
              autoFocus
              aria-label={namedActions[form]}
              placeholder={
                form === "pullRequest"
                  ? "Pull request title"
                  : form === "commit"
                    ? "Commit message"
                    : "Branch name"
              }
              required
              value={value}
              onChange={(event) => setValue(event.target.value)}
            />
          )}
          {(form === "pullRequest" || form === "comment" || form === "requestChanges") && (
            <textarea
              aria-label="GitHub message"
              placeholder="Message"
              rows={3}
              required={form !== "pullRequest"}
              value={body}
              onChange={(event) => setBody(event.target.value)}
            />
          )}
          <div className="flex gap-1">
            <Button size="sm" type="submit" variant="default" busy={busy}>
              {namedActions[form]}
            </Button>
            <Button size="sm" disabled={busy} onClick={() => setForm(undefined)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
      {message && (
        <p role="status" className="my-2 whitespace-pre-wrap">
          {message}
        </p>
      )}
      {output && <pre className="my-2 max-h-64 overflow-auto whitespace-pre-wrap">{output}</pre>}
      <OpenInEditor kind="session" id={workspace.sessionId} path={workspace.path} />
    </>
  );
};
