import { useId, useState } from "react";
import { ArrowLeft, Folder, FolderPlus, GitFork, Link, X } from "lucide-react";

import { ProviderIcon } from "../../components/ui/ProviderIcon";
import { Button } from "../../components/ui/button";
import { useDialogFocus } from "../../hooks/useDialogFocus";
import { errorMessage, rpc } from "../../lib/api";
import { containDialogFocus } from "../../lib/keyboard";
import type { GitHubCatalogRepository, GitHubRepository } from "../../../core/github/contracts";

const sources = [
  {
    id: "new",
    icon: FolderPlus,
    title: "New project",
    detail: "Initialize a Git repository",
    key: "n",
  },
  {
    id: "local",
    icon: Folder,
    title: "Local folder",
    detail: "Connect a Windows or WSL checkout",
    key: "l",
  },
  { id: "url", icon: Link, title: "Git URL", detail: "Clone a repository from a URL", key: "g" },
  {
    id: "github",
    icon: GitFork,
    title: "GitHub repository",
    detail: "Find a repository by owner and name",
    key: "h",
  },
] as const;

type Source = (typeof sources)[number]["id"];

type ResolvedRepository = { repository: GitHubRepository; origin_url: string | null };

export const AddRepositoryPicker = ({
  close,
  openLocal,
  refresh,
  catalog,
}: {
  close: () => void;
  openLocal: () => void;
  refresh: () => Promise<void>;
  catalog: GitHubCatalogRepository[];
}) => {
  const [source, setSource] = useState<Source>();
  const [input, setInput] = useState("");
  const [active, setActive] = useState(0);
  const [github, setGithub] = useState(false);
  const [resolved, setResolved] = useState<ResolvedRepository>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const focus = useDialogFocus();
  const id = useId();

  const choices = sources.filter(({ title, detail }) =>
    `${title} ${detail}`.toLowerCase().includes(input.trim().toLowerCase()),
  );

  const matches =
    source === "github" && input
      ? catalog
          .filter((repo) => repo.full_name.toLowerCase().includes(input.toLowerCase()))
          .slice(0, 8)
      : [];

  const choose = (value: Source) => {
    if (value === "local") {
      openLocal();
      return;
    }

    setSource(value);
    setInput("");
    setActive(0);
    setError("");
  };

  const back = () => {
    setSource(undefined);
    setResolved(undefined);
    setInput("");
    setActive(0);
    setError("");
  };

  const add = async (repository = input.trim()) => {
    if (!repository || busy) {
      return;
    }

    setBusy(true);
    setError("");
    try {
      if (source === "new") {
        await rpc("repository.createProject", { name: repository, github });
      } else if (source === "url") {
        await rpc("repository.cloneUrl", { url: repository });
      } else if (!resolved) {
        const found = await rpc<ResolvedRepository>("github.resolve", { repository });
        setResolved(found);
        setInput(found.repository.full_name);
        return;
      } else {
        await rpc("github.clone", { repository: resolved.repository.full_name });
      }

      await refresh();
      close();
    } catch (reason) {
      setError(errorMessage(reason));
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const label =
    source === "new"
      ? "Project name"
      : source === "url"
        ? "Git clone URL"
        : source === "github"
          ? "GitHub repository (owner/repository)"
          : "Find a repository source";

  const forkAndClone = async () => {
    if (!resolved || busy) {
      return;
    }

    setBusy(true);
    setError("");
    try {
      const fork = await rpc<GitHubRepository>("github.fork", {
        repository: resolved.repository.full_name,
      });

      await rpc("github.clone", { repository: fork.full_name });
      await refresh();
      close();
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const count = source ? (resolved ? 0 : matches.length) : choices.length;
  const index = Math.min(active, Math.max(0, count - 1));

  return (
    <div className="modal-backdrop fixed inset-[var(--titlebar-height)_0_0] z-50 grid place-items-center">
      <section
        ref={focus}
        className="modal w-[min(520px,94vw)] overflow-hidden rounded-xl border border-border-strong p-0 shadow-xl"
        role="dialog"
        aria-modal="true"
        aria-label="Add repository"
        onKeyDown={(event) => {
          containDialogFocus(event);
          if (event.defaultPrevented) {
            return;
          }

          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            if (!busy) {
              close();
            }
          } else if (
            !busy &&
            source &&
            event.key === "Backspace" &&
            !input &&
            event.target instanceof HTMLInputElement
          ) {
            event.preventDefault();
            back();
          }
        }}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (source) {
              void add(matches[index]?.full_name ?? input.trim());
            } else if (choices[index]) {
              choose(choices[index].id);
            }
          }}
        >
          <div className="flex items-center gap-2 border-b border-border-default p-3">
            {source && (
              <Button variant="ghost" size="icon" aria-label="Back" disabled={busy} onClick={back}>
                <ArrowLeft size={16} />
              </Button>
            )}
            <input
              className="min-w-0 flex-1"
              aria-label={label}
              aria-controls={count ? id : undefined}
              aria-expanded={count > 0}
              aria-activedescendant={count ? `${id}-${index}` : undefined}
              role="combobox"
              autoFocus
              disabled={busy}
              placeholder={label}
              value={input}
              onChange={(event) => {
                setInput(event.target.value);
                setResolved(undefined);
                setActive(0);
              }}
              onKeyDown={(event) => {
                if (
                  count &&
                  (event.key === "ArrowDown" ||
                    event.key === "ArrowUp" ||
                    event.key === "Home" ||
                    event.key === "End")
                ) {
                  event.preventDefault();

                  const next =
                    event.key === "Home"
                      ? 0
                      : event.key === "End"
                        ? count - 1
                        : (index + (event.key === "ArrowDown" ? 1 : count - 1)) % count;

                  setActive(next);
                } else if (!source && event.altKey) {
                  const shortcut = sources.find(({ key }) => key === event.key.toLowerCase());
                  if (shortcut) {
                    event.preventDefault();
                    choose(shortcut.id);
                  }
                }
              }}
            />
            {source ? (
              <Button
                variant="default"
                type="submit"
                size="sm"
                disabled={!input.trim()}
                busy={busy}
              >
                {source === "new"
                  ? "Create"
                  : source === "github" && !resolved
                    ? "Look up"
                    : "Clone"}
              </Button>
            ) : (
              <Button variant="ghost" size="icon" aria-label="Close" onClick={close}>
                <X size={16} />
              </Button>
            )}
          </div>
          {count > 0 && (
            <ul
              id={id}
              className="m-0 grid list-none gap-1 p-2"
              role="listbox"
              aria-label={source ? "GitHub results" : "Repository sources"}
            >
              {(source
                ? matches.map((repo) => ({
                    title: repo.full_name,
                    detail: repo.description || repo.default_branch,
                    run: () => void add(repo.full_name),
                  }))
                : choices.map(({ id: choice, title, detail, icon, key }) => ({
                    title,
                    detail,
                    icon,
                    key,
                    run: () => choose(choice),
                  }))
              ).map(({ title, detail, run, ...row }, position) => (
                <li key={title} role="presentation">
                  <button
                    type="button"
                    id={`${id}-${position}`}
                    className={`flex w-full items-center gap-3 rounded-control border-0 px-3 py-2 text-left ${index === position ? "bg-surface-selected" : "bg-transparent"}`}
                    role="option"
                    aria-selected={index === position}
                    disabled={busy}
                    onMouseEnter={() => setActive(position)}
                    onClick={run}
                  >
                    {"icon" in row &&
                      row.icon &&
                      (title === "GitHub repository" ? (
                        <ProviderIcon provider="github" size={17} />
                      ) : (
                        <row.icon size={17} aria-hidden="true" />
                      ))}
                    <span className="grid min-w-0 flex-1">
                      <strong className="truncate text-sm font-medium">{title}</strong>
                      <small className="truncate text-ink-secondary">{detail}</small>
                    </span>
                    {"key" in row && (
                      <kbd className="text-xs text-ink-muted">
                        Alt+{String(row.key).toUpperCase()}
                      </kbd>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {resolved && (
            <div className="grid gap-2 px-4 py-3 text-sm">
              <strong>{resolved.repository.full_name}</strong>
              <span className="text-xs text-ink-secondary">
                {resolved.repository.default_branch} ·{" "}
                {resolved.repository.private ? "Private" : "Public"}
              </span>
              {resolved.repository.parent && (
                <span className="text-xs">Fork of {resolved.repository.parent.full_name}</span>
              )}
              {resolved.origin_url && (
                <span className="text-xs text-ink-secondary">
                  Existing fork will be configured as origin
                </span>
              )}
              {!resolved.origin_url &&
                !resolved.repository.fork &&
                !resolved.repository.permissions?.push && (
                  <Button
                    size="sm"
                    className="justify-self-start"
                    disabled={busy}
                    onClick={() => void forkAndClone()}
                  >
                    Fork and clone
                  </Button>
                )}
            </div>
          )}
          {source === "new" && (
            <label className="flex items-center gap-2 p-4 text-sm">
              <input
                type="checkbox"
                checked={github}
                disabled={busy}
                onChange={(event) => setGithub(event.target.checked)}
              />
              Create a private GitHub repository
            </label>
          )}
          {error && (
            <p role="alert" className="px-4 py-2 text-sm text-accent-red">
              {error}
            </p>
          )}
          <div className="border-t border-border-default px-4 py-2 text-xs text-ink-secondary">
            {count > 0 && (
              <span className="mr-3">
                <kbd>↑</kbd> <kbd>↓</kbd> Navigate
              </span>
            )}
            <span className="mr-3">
              <kbd>Enter</kbd> {source ? "Submit" : "Select"}
            </span>
            {source && (
              <span className="mr-3">
                <kbd>Backspace</kbd> Back
              </span>
            )}
            <span>
              <kbd>Esc</kbd> Close
            </span>
          </div>
        </form>
      </section>
    </div>
  );
};
