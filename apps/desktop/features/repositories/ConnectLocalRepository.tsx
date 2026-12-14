import { useRef, useState } from "react";
import { X, Check, Folder, ArrowUp } from "lucide-react";

import type { VerifiedLocalRepository } from "../../../core/workspace/discovery";
import { rpc, errorMessage } from "../../lib/api";
import { Button } from "../../components/ui/button";
import type { Repository } from "../../lib/types";
import { useDialogFocus } from "../../hooks/useDialogFocus";
import { containDialogFocus } from "../../lib/keyboard";
import { DiscardChangesDialog } from "../../components/ui/DiscardChangesDialog";
import { Select } from "../../components/ui/Select";

export const ConnectLocalRepository = ({
  distro,
  initialPath = "",
  initialEnvironment = "wsl",
  close,
  connected,
  repositories = [],
  selectRepository,
  configureRemotes = false,
}: {
  distro: string;
  initialPath?: string;
  initialEnvironment?: "wsl" | "windows";
  close: () => void;
  connected: () => Promise<void>;
  repositories?: Repository[];
  selectRepository?: (id: string) => void;
  configureRemotes?: boolean;
}) => {
  const [environment, setEnvironment] = useState(initialEnvironment);
  const [path, setPath] = useState(initialPath);
  const [verification, setVerification] = useState<VerifiedLocalRepository>();
  const [upstream, setUpstream] = useState("");
  const [origin, setOrigin] = useState("");
  const [base, setBase] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [located, setLocated] = useState<Repository | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);

  const [directories, setDirectories] = useState<{
    path: string;
    parent: string;
    directories: string[];
  }>();

  const [directoryIndex, setDirectoryIndex] = useState(0);
  const browseRequest = useRef(0);

  const browse = async (value: string) => {
    const request = ++browseRequest.current;
    try {
      const result = await rpc<NonNullable<typeof directories>>("repository.browse", {
        environment,
        path: value || (environment === "wsl" ? "~" : "C:\\"),
      });

      if (request === browseRequest.current) {
        setDirectories(result);
        setPath(result.path);
        setLocated(null);
        setVerification(undefined);
        setDirectoryIndex(0);
        setError("");
      }
    } catch (error) {
      if (request === browseRequest.current) {
        setError(errorMessage(error));
      }
    }
  };

  const chooseDirectory = (name: string) => {
    if (!directories) {
      return;
    }

    const separator = environment === "wsl" ? "/" : "\\";

    const selected = directories.path.endsWith(separator)
      ? directories.path + name
      : directories.path + separator + name;

    setPath(selected);
    setLocated(null);
    setVerification(undefined);
    void browse(selected);
  };

  const focus = useDialogFocus();

  const requestClose = () => {
    if (busy) {
      return;
    }

    const dirty =
      path !== initialPath ||
      environment !== initialEnvironment ||
      (verification &&
        (upstream !== (verification.upstream_remote || "") ||
          origin !== ((verification.upstream_remote && verification.origin_remote) || "") ||
          base !== (verification.base_branch || "")));

    if (dirty) {
      setConfirmClose(true);
    } else {
      close();
    }
  };

  const existing =
    located ||
    repositories.find((repo) =>
      [repo.path, repo.windows_path].some(
        (location) =>
          location && location.replace(/[\\/]+$/, "") === path.trim().replace(/[\\/]+$/, ""),
      ),
    );

  const useExisting =
    existing &&
    (!configureRemotes || existing.source !== "imported") &&
    (existing.connected !== false || existing.source !== "imported");

  const githubRemotes = (verification?.remotes ?? []).filter((r) => r.identity);
  const forkRemotes = githubRemotes.filter((r) => r.name !== upstream);

  const verify = async () => {
    browseRequest.current++;
    setBusy(true);
    setError("");
    setVerification(undefined);
    try {
      const known = await rpc<Repository | null>("repository.locateLocal", { environment, path });
      if (
        known?.id &&
        (!configureRemotes || known.source !== "imported") &&
        (known.connected !== false || known.source !== "imported")
      ) {
        setLocated(known);
        return;
      }

      const result = await rpc<VerifiedLocalRepository>("repository.verifyLocal", {
        environment,
        path,
      });

      setVerification(result);
      setUpstream(result.upstream_remote || "");
      setOrigin((result.upstream_remote && result.origin_remote) || "");
      setBase(result.base_branch || "");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop fixed inset-[var(--titlebar-height)_0_0] flex items-center justify-center z-[50]">
      <section
        ref={focus}
        className="modal border border-border-strong p-6 max-w-[94vw] max-h-[90%] overflow-auto [box-shadow:0_12px_45px_var(--overlay)] animate-[surface-enter_var(--motion-enter)_ease-out] compact-dialog repository-connect"
        role="dialog"
        aria-modal="true"
        aria-labelledby="connect-repository-title"
        onKeyDown={(e) => {
          containDialogFocus(e);
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            requestClose();
          }
        }}
      >
        <div className="modal-heading flex items-center justify-between gap-2 mb-[9px]">
          <h2 id="connect-repository-title">Connect local repository</h2>
          <Button
            variant="ghost"
            size="icon"
            aria-label="Close"
            disabled={busy}
            onClick={requestClose}
          >
            <X size={16} />
          </Button>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!useExisting) {
              void verify();
            }
          }}
        >
          <fieldset className="scope-options p-0 [border:0] mt-[13px] flex flex-wrap gap-[0_15px]">
            <legend>Environment</legend>
            {(["wsl", "windows"] as const).map((value) => (
              <label key={value}>
                <input
                  type="radio"
                  name="repository-environment"
                  checked={environment === value}
                  disabled={busy}
                  onChange={() => {
                    setEnvironment(value);
                    browseRequest.current++;
                    setDirectories(undefined);
                    setPath("");
                    setVerification(undefined);
                    setLocated(null);
                    setError("");
                  }}
                />
                {value === "wsl" ? "WSL" : "Windows"}
              </label>
            ))}
          </fieldset>
          <p className="subtle">Execution: {distro}</p>
          <label>
            Path
            <input
              autoFocus
              required
              disabled={busy}
              value={path}
              placeholder={
                environment === "wsl" ? "~/projects/repository" : "D:\\projects\\my-repo"
              }
              onChange={(e) => {
                setPath(e.target.value);
                browseRequest.current++;
                setVerification(undefined);
                setLocated(null);
                setError("");
              }}
              onKeyDown={(event) => {
                const visible = directories?.directories ?? [];
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  if (visible.length) {
                    setDirectoryIndex(
                      (index) =>
                        (index + (event.key === "ArrowDown" ? 1 : visible.length - 1)) %
                        visible.length,
                    );
                  } else {
                    void browse(path);
                  }
                } else if (event.key === "Enter" && event.ctrlKey && path.trim()) {
                  event.preventDefault();
                  void verify();
                } else if (
                  event.key === "Enter" &&
                  visible[directoryIndex] &&
                  directories?.path === path
                ) {
                  event.preventDefault();
                  chooseDirectory(visible[directoryIndex]);
                } else if (
                  event.key === "Tab" &&
                  path &&
                  directories &&
                  path !== directories.path
                ) {
                  const match = visible.find((name) =>
                    (directories.path + (environment === "wsl" ? "/" : "\\") + name)
                      .toLowerCase()
                      .startsWith(path.toLowerCase()),
                  );

                  if (match) {
                    event.preventDefault();
                    chooseDirectory(match);
                  }
                }
              }}
            />
          </label>
          <Button size="sm" disabled={busy} onClick={() => void browse(path)}>
            <Folder size={14} /> Browse folders
          </Button>
          {directories && (
            <div className="my-2 rounded-control border border-border-default p-2">
              <div className="flex items-center gap-2">
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label="Parent folder"
                  disabled={busy || directories.parent === directories.path}
                  onClick={() => {
                    setPath(directories.parent);
                    setLocated(null);
                    setVerification(undefined);
                    void browse(directories.parent);
                  }}
                >
                  <ArrowUp size={14} />
                </Button>
                <code className="min-w-0 flex-1 truncate">{directories.path}</code>
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    setPath(directories.path);
                    setLocated(null);
                    setVerification(undefined);
                    setDirectories(undefined);
                  }}
                >
                  Use this folder
                </Button>
              </div>
              <ul className="m-0 max-h-44 list-none overflow-auto p-0" aria-label="Folders">
                {directories.directories.map((name, index) => (
                  <li key={name}>
                    <button
                      type="button"
                      disabled={busy}
                      className={`flex w-full items-center gap-2 rounded-control border-0 px-2 py-1 text-left ${index === directoryIndex ? "bg-surface-selected" : "bg-transparent"}`}
                      onMouseEnter={() => setDirectoryIndex(index)}
                      onClick={() => chooseDirectory(name)}
                    >
                      <Folder size={14} /> {name}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {!useExisting && (
            <Button type="submit" disabled={busy || !path.trim()}>
              {busy ? "Checking…" : "Verify repository"}
            </Button>
          )}
        </form>

        {useExisting && (
          <div className="verified-repository grid grid-cols-[minmax(0,_1fr)] gap-2.5 border-t border-t-border-default mt-3.5 pt-3">
            <h3>
              {existing.owner}/{existing.name}
            </h3>
            <p className="subtle">
              {existing.source === "imported" ? "Already connected" : "Vibestar-managed clone"} ·{" "}
              {existing.base_branch}
            </p>
            <Button
              variant="default"
              busy={busy}
              onClick={async () => {
                setBusy(true);
                setError("");
                try {
                  if (existing.connected === false) {
                    await rpc("repository.reconnectManaged", { id: existing.id });
                  }

                  await connected();
                  selectRepository?.(existing.id);
                  close();
                } catch (e) {
                  setError(errorMessage(e));
                } finally {
                  setBusy(false);
                }
              }}
            >
              Select connected repository
            </Button>
          </div>
        )}

        {verification && !useExisting && (
          <div className="verified-repository grid grid-cols-[minmax(0,_1fr)] gap-2.5 border-t border-t-border-default mt-3.5 pt-3">
            <h3 className="success">
              <Check size={14} /> Repository verified
            </h3>

            {githubRemotes.length > 0 && (
              <label>
                Upstream repository
                <Select
                  label="Upstream repository"
                  value={upstream}
                  disabled={busy}
                  onChange={(name) => {
                    const remote = githubRemotes.find((r) => r.name === name);
                    setUpstream(name);
                    if (!name || origin === name) {
                      setOrigin("");
                    }

                    setBase(remote?.default_branch || "");
                  }}
                  options={[
                    { value: "", label: "No GitHub upstream" },
                    ...githubRemotes.map((r) => ({
                      value: r.name,
                      label: r.identity!,
                      description: githubRemotes.length > 1 ? r.name : undefined,
                    })),
                  ]}
                />
              </label>
            )}

            {upstream && forkRemotes.length > 0 && (
              <label>
                Origin / fork
                <Select
                  label="Origin / fork"
                  value={origin}
                  disabled={busy}
                  onChange={setOrigin}
                  options={[
                    { value: "", label: "None" },
                    ...forkRemotes.map((r) => ({
                      value: r.name,
                      label: r.identity!,
                      description: r.name,
                    })),
                  ]}
                />
              </label>
            )}

            <label>
              Base branch
              <Select
                label="Base branch"
                value={base}
                disabled={busy}
                onChange={setBase}
                searchable
                options={[
                  { value: "", label: "Select base explicitly…" },
                  ...verification.branches.map((branch) => ({ value: branch, label: branch })),
                ]}
              />
            </label>

            {verification.dirty && <p className="subtle">This checkout has uncommitted changes.</p>}

            <Button
              variant="default"
              disabled={busy || !base || Boolean(origin && !upstream)}
              onClick={async () => {
                setBusy(true);
                setError("");
                try {
                  await rpc("repository.connectLocal", {
                    verification_id: verification.verification_id,
                    upstream_remote: upstream,
                    origin_remote: origin || null,
                    base_branch: base,
                  });

                  await connected();
                  close();
                } catch (e) {
                  setError(errorMessage(e));
                } finally {
                  setBusy(false);
                }
              }}
            >
              Connect repository
            </Button>
          </div>
        )}

        {error && (
          <p
            className="error-box px-3 py-2 mx-0 my-2 text-[12px] whitespace-pre-wrap wrap-anywhere"
            role="alert"
          >
            {error}
          </p>
        )}
      </section>
      {confirmClose && <DiscardChangesDialog keep={() => setConfirmClose(false)} discard={close} />}
    </div>
  );
};
