import { AddRepositoryPicker } from "./AddRepositoryPicker";
import { CloneActivity } from "./CloneActivity";
import { OpenInEditor } from "./OpenInEditor";
import { useEffect, useState } from "react";
import { Search, RefreshCw, Plus, MoreHorizontal, X, Container, Laptop } from "lucide-react";
import type { Repository, Snapshot } from "../../lib/types";
import { ProviderIcon } from "../../components/ui/ProviderIcon";
import type { GitHubCatalogRepository, GitHubSyncResult } from "../../../core/github/contracts";
import { Button } from "../../components/ui/button";
import { rpc, errorMessage } from "../../lib/api";
import { notifications } from "../../lib/notifications";
import { ConnectLocalRepository } from "./ConnectLocalRepository";
import { remoteIdentity } from "../../../core/domain";

export const RepositoryPage = ({
  snapshot,
  refresh,
}: {
  snapshot: Snapshot;
  refresh: () => Promise<void>;
}) => {
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [verified, setVerified] = useState<Record<string, string>>({});
  const [adding, setAdding] = useState(false);
  const [connection, setConnection] = useState<{ path: string }>();
  const [catalog, setCatalog] = useState<{ account: string; rows: GitHubCatalogRepository[] }>();

  const account = snapshot.github?.status?.username;

  useEffect(() => {
    if (!account) {
      return;
    }

    let active = true;

    void rpc<GitHubCatalogRepository[]>("github.catalog").then(
      (rows) => {
        if (active) {
          setCatalog((current) => (current?.account === account ? current : { account, rows }));
        }
      },
      (error) => {
        if (active) {
          setError(errorMessage(error));
        }
      },
    );

    return () => {
      active = false;
    };
  }, [account]);

  const active = snapshot.repositories.filter((r) => r.connected !== false);
  const visible = (text: string) => text.toLowerCase().includes(query.trim().toLowerCase());

  const formatCheckedAge = (timestamp?: string | null) => {
    if (!timestamp) {
      return null;
    }

    const seconds = Math.floor((Date.now() - Date.parse(timestamp)) / 1000);
    if (!Number.isFinite(seconds) || seconds < 0) {
      return null;
    }

    if (seconds < 60) {
      return "just now";
    }

    if (seconds < 3600) {
      return `${Math.floor(seconds / 60)}m ago`;
    }

    if (seconds < 86400) {
      return `${Math.floor(seconds / 3600)}h ago`;
    }

    return `${Math.floor(seconds / 86400)}d ago`;
  };

  const syncAge = formatCheckedAge(snapshot.github?.last_sync);

  const matchesCheckout = (repo: Repository) => visible(`${repo.owner}/${repo.name} ${repo.path}`);

  const local = active.filter(
    (repo) => (repo.source === "imported" || repo.local_project) && matchesCheckout(repo),
  );

  const managed = active.filter(
    (repo) =>
      repo.source !== "imported" &&
      !repo.local_project &&
      repo.clone_status !== "cloning" &&
      matchesCheckout(repo),
  );

  const workspaces = (snapshot.docker_workspaces ?? []).flatMap((workspace) => {
    const repo = snapshot.repositories.find(({ id }) => id === workspace.repository_id);
    const label = repo ? [repo.owner, repo.name].filter(Boolean).join("/") : "Workspace";
    return visible(`${label} ${workspace.branch} ${workspace.viber}`)
      ? [{ ...workspace, label }]
      : [];
  });

  const clones = (snapshot.github?.clones ?? []).filter(
    ({ status, repository }) => status !== "completed" && visible(repository),
  );

  const rows = (catalog && catalog.account === account ? catalog.rows : []).filter((r) =>
    visible(r.full_name + " " + (r.description || "")),
  );

  const dockerCount = managed.length + workspaces.length;
  const showDocker = dockerCount > 0 || clones.length > 0;
  const noMatches = Boolean(query.trim()) && !local.length && !showDocker && !rows.length;

  const action = async (method: string, params: unknown, key: string) => {
    setBusy(key);
    setError("");
    try {
      if (method === "github.sync") {
        const result = await rpc<GitHubSyncResult>(method, params);
        const username = result.status?.username;
        setCatalog(username ? { account: username, rows: result.repositories } : undefined);
        await refresh();
        if (result.error) {
          throw new Error(result.error);
        }
      } else {
        await rpc(method, params);
        await refresh();
      }

      notifications.success("Repository updated", { id: "repositories" });
    } catch (e) {
      setError(errorMessage(e));
      notifications.error(errorMessage(e), { id: "repositories" });
    } finally {
      setBusy("");
    }
  };

  const verify = async (id: string) => {
    setBusy(id);
    setError("");
    try {
      const result = await rpc<{ branch: string; dirty: boolean }>("repository.verify", { id });

      setVerified((previous) => ({
        ...previous,
        [id]: `Verified · current branch ${result.branch}${result.dirty ? " · local changes preserved" : " · clean checkout"}`,
      }));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy("");
    }
  };

  const originLabel = (url: string | null) => {
    if (!url) {
      return "None";
    }

    try {
      const identity = remoteIdentity(url);
      return `${identity.owner}/${identity.name}`;
    } catch {
      return url;
    }
  };

  const renderCheckouts = (repositories: Repository[]) =>
    repositories.map((r) => (
      <div
        className="active-repository-row p-4 mb-2 border border-border-default grid grid-cols-[minmax(0,_1fr)_auto] [@media(max-width:900px)]:grid-cols-[minmax(0,_1fr)] gap-[6px_24px] [@media(max-width:900px)]:gap-2.5"
        key={r.id}
      >
        <div className="active-repository-heading flex items-center gap-3 flex-wrap">
          <strong>{[r.owner, r.name].filter(Boolean).join("/")}</strong>
          <span className="status-chip success">Active</span>
        </div>
        <div className="flex flex-wrap gap-[6px_16px] col-[1] text-[11px]">
          <span className="subtle">
            {r.source === "imported"
              ? "Connected checkout"
              : r.local_project
                ? "Local project"
                : "Managed clone"}
          </span>
          <span className="subtle">Base {r.base_branch}</span>
        </div>
        <div className="flex items-center gap-2 col-[2] [@media(max-width:900px)]:col-[1] row-[1_/_3] [@media(max-width:900px)]:row-auto">
          <OpenInEditor id={r.id} kind="repository" path={r.path} />
          <Button
            variant="ghost"
            size="icon"
            popoverTarget={`repository-details-${r.id}`}
            aria-label={`Details and actions for ${r.owner ? `${r.owner}/` : ""}${r.name}`}
          >
            <MoreHorizontal size={16} />
          </Button>
        </div>

        <div
          id={`repository-details-${r.id}`}
          popover="auto"
          role="dialog"
          aria-label={`Repository details for ${r.owner ? `${r.owner}/` : ""}${r.name}`}
          className="repository-details-popover"
        >
          <div className="section-heading">
            <h2>{[r.owner, r.name].filter(Boolean).join("/")}</h2>

            <Button
              variant="ghost"
              size="icon"
              popoverTarget={`repository-details-${r.id}`}
              popoverTargetAction="hide"
              aria-label="Close repository details"
            >
              <X size={16} />
            </Button>
          </div>

          <p className="subtle">
            {r.environment === "windows" || r.path?.startsWith("/mnt/") ? "Windows" : "WSL"} ·{" "}
            {r.distro || snapshot.execution_environment?.distro || "Configured environment"}
          </p>
          <code className="block mb-3 wrap-anywhere">{r.path}</code>
          {r.windows_path && <p className="subtle">Windows: {r.windows_path}</p>}
          <dl className="repository-facts grid grid-cols-[120px_minmax(0,_1fr)] gap-[6px_12px] mx-0 my-3 text-[12px]">
            <dt>Upstream</dt>
            <dd>
              {[r.owner, r.name].filter(Boolean).join("/")}{" "}
              <small>{r.upstream_remote || "upstream"}</small>
            </dd>
            <dt>Origin / fork</dt>
            <dd>{originLabel(r.origin_url)}</dd>
            <dt>Base</dt>
            <dd>{r.base_branch}</dd>
          </dl>

          <div className="actions flex gap-1.5">
            <Button
              size="sm"
              onClick={() => void action("open.directory", { id: r.id, kind: "repository" }, r.id)}
            >
              Open
            </Button>

            <Button
              size="sm"
              disabled={!!busy || !r.upstream_url}
              onClick={() => void action("repository.fetch", { id: r.id }, r.id)}
            >
              Fetch
            </Button>

            <Button size="sm" disabled={!!busy} onClick={() => void verify(r.id)}>
              Verify
            </Button>

            <Button
              size="sm"
              variant="ghost"
              disabled={!!busy}
              onClick={() => {
                if (
                  window.confirm(
                    "Disconnect " +
                      r.owner +
                      "/" +
                      r.name +
                      "? It will leave the active list. Source files, branches, conversation history and existing worktrees will be kept. Reconnect this checkout to use with Vibers.",
                  )
                ) {
                  void action("repository.disconnect", { id: r.id, confirmed: true }, r.id);
                }
              }}
            >
              Disconnect
            </Button>
          </div>

          {verified[r.id] && (
            <p className="success" role="status">
              {verified[r.id]}
            </p>
          )}
        </div>
      </div>
    ));

  return (
    <div className="page px-[clamp(20px,_3vw,_48px)] py-7.5 flex-1 min-h-0 repository-library">
      <div className="repository-toolbar flex items-center gap-3">
        <div className="library-search">
          <Search size={17} aria-hidden="true" />
          <input
            aria-label="Search repositories"
            placeholder="Search repositories…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <Button variant="default" onClick={() => setAdding(true)}>
          <Plus size={14} /> Add repository
        </Button>
      </div>

      {snapshot.github?.phase && (
        <p className="m-0 mb-4 text-accent-blue text-[12px]" role="status">
          {snapshot.github.phase}
        </p>
      )}

      {error && (
        <p
          className="error-box px-3 py-2 mx-0 my-2 text-[12px] whitespace-pre-wrap wrap-anywhere"
          role="alert"
        >
          {error}
        </p>
      )}

      {noMatches && (
        <p className="mt-4 text-sm text-ink-secondary" role="status">
          No repositories or workspaces match your search.
        </p>
      )}

      {local.length > 0 && (
        <section aria-labelledby="active-repositories-title">
          <h2 id="active-repositories-title" className="repository-section-title">
            <Laptop size={17} /> Local repositories <small>{local.length}</small>
          </h2>
          <div className="repository-list-card">{renderCheckouts(local)}</div>
        </section>
      )}

      {showDocker && (
        <section
          className={local.length ? "repository-section" : undefined}
          aria-labelledby="docker-workspaces-title"
        >
          <h2 id="docker-workspaces-title" className="repository-section-title">
            <Container size={17} /> Docker workspaces{" "}
            {dockerCount > 0 && <small>{dockerCount}</small>}
          </h2>
          <div className="repository-list-card">
            {clones.map((activity) => (
              <CloneActivity key={activity.id} activity={activity} />
            ))}
            {renderCheckouts(managed)}
            {workspaces.length > 0 && (
              <ul className="m-0 list-none px-4 py-0">
                {workspaces.map(({ id, label, viber, branch }) => (
                  <li key={id} className="flex flex-wrap gap-x-3 py-2 text-sm">
                    <strong>{label}</strong>
                    <span className="text-ink-secondary">{viber}</span>
                    {branch && <code className="wrap-anywhere">{branch}</code>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      )}

      <section
        className={local.length || showDocker ? "repository-section" : undefined}
        aria-labelledby="github-repositories-title"
      >
        <div className="repository-section-header flex items-center justify-between gap-2">
          <h2 id="github-repositories-title" className="repository-section-title">
            <ProviderIcon provider="github" size={17} /> GitHub repositories{" "}
            <small>{rows.length}</small>
          </h2>

          <button
            type="button"
            className="ghost-action-button inline-flex items-center gap-1.5 [border:0] px-2.5 py-1.5 text-[12px] font-medium [transition:background_var(--motion-fast),_color_var(--motion-fast)] disabled:opacity-50 focus-visible:[outline:1px_solid_var(--focus-ring)] focus-visible:outline-offset-[2px]"
            disabled={!!busy}
            onClick={() => void action("github.sync", {}, "sync")}
            aria-label={
              busy === "sync" || !!snapshot.github?.phase
                ? "Syncing GitHub repositories"
                : "Sync GitHub repositories"
            }
          >
            <RefreshCw
              size={13}
              className={busy === "sync" || !!snapshot.github?.phase ? "spinning" : ""}
              aria-hidden="true"
            />
            <span>
              {busy === "sync" || !!snapshot.github?.phase
                ? "Syncing…"
                : syncAge
                  ? `Checked ${syncAge}`
                  : "Sync GitHub"}
            </span>
          </button>
        </div>

        <div className="repository-list-card px-4 py-0 border border-border-subtle">
          {rows.map((r) => {
            const connected = active.find(
              (local) => `${local.owner}/${local.name}`.toLowerCase() === r.full_name.toLowerCase(),
            );

            const managed = snapshot.repositories.find(
              (local) =>
                local.source !== "imported" &&
                `${local.owner}/${local.name}`.toLowerCase() === r.full_name.toLowerCase(),
            );

            const cloning = snapshot.github?.clones?.some(
              (c) =>
                c.repository.toLowerCase() === r.full_name.toLowerCase() &&
                ["resolving", "cloning"].includes(c.status),
            );

            return (
              <div
                className="repo-catalog-row flex items-center gap-3 px-[5px] py-[11px] border-b border-b-surface-hover"
                key={r.id}
              >
                <div>
                  <strong>{r.full_name}</strong>
                  <small>
                    {r.default_branch} · {r.private ? "private" : "public"}
                  </small>
                </div>
                <div className="flex-1 min-w-0" />
                <Button
                  size="sm"
                  disabled={!!busy || cloning || !!connected}
                  onClick={() =>
                    connected
                      ? undefined
                      : managed?.connected === false
                        ? void action("repository.reconnectManaged", { id: managed.id }, managed.id)
                        : void action("github.clone", { repository: r.full_name }, r.full_name)
                  }
                >
                  {cloning
                    ? "Cloning…"
                    : busy === r.full_name
                      ? "Cloning…"
                      : connected
                        ? "Connected"
                        : managed?.connected === false
                          ? "Reconnect managed clone"
                          : "Clone"}
                </Button>
              </div>
            );
          })}

          {!rows.length && (!noMatches || !snapshot.github?.status?.connected) && (
            <p className="px-1.5 py-3 text-[12px] text-ink-muted">
              {snapshot.github?.status?.connected
                ? query.trim()
                  ? "No GitHub repositories match your search."
                  : "Sync GitHub to load your repository catalog."
                : "Connect GitHub in Source Control to load repositories."}
            </p>
          )}
        </div>
      </section>

      {adding && (
        <AddRepositoryPicker
          catalog={catalog?.account === account ? (catalog?.rows ?? []) : []}
          close={() => setAdding(false)}
          openLocal={() => {
            setAdding(false);
            setConnection({ path: "" });
          }}
          refresh={refresh}
        />
      )}

      {connection && (
        <ConnectLocalRepository
          distro={snapshot.execution_environment?.distro || "Configured WSL distribution"}
          initialPath={connection.path}
          repositories={snapshot.repositories}
          close={() => setConnection(undefined)}
          connected={refresh}
        />
      )}
    </div>
  );
};
