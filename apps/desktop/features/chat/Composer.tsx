import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { ArrowUp, AtSign, LoaderCircle, Paperclip, Play, Square, X } from "lucide-react";

import type { ChangeSet } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { externalDraft, MarkdownEditor } from "./MarkdownEditor";
import { getTaskView, useTaskView, updateTaskView } from "./drafts";
import { containDialogFocus } from "../../lib/keyboard";
import { useDialogFocus } from "../../hooks/useDialogFocus";
import { errorMessage, rpc } from "../../lib/api";
import { Button } from "../../components/ui/button";
import { providerNames } from "../../../core/execution/providers/contracts";
import type { ChatSkill } from "../../../core/tools/skills/contracts";
import { SkillChips } from "./SkillChips";

interface ContextOption {
  label: string;
  input?: string;
  load: (input: string) => Promise<{ label: string; text: string }>;
}

export interface ComposerMentionOption {
  id: string;
  label: string;
  color?: string;
  description?: string;
  icon?: ReactNode;
  badge?: string;
  scope?: ChatSkill["scope"];
}

interface ComposerMentionRange {
  id: string;
  label: string;
  start: number;
  end: number;
}

interface SkillScope {
  repository_id?: string;
  session_id?: string;
  profile_id?: string;
}

interface Suggestion {
  start: number;
  query: string;
  caret: number;
  kind: "mention" | "skill";
}

export const composerContent = (view: ReturnType<typeof useTaskView>) =>
  [
    view.draft.trim() === "/clear"
      ? "/clear"
      : [...view.draftSkills.map((id) => `/skill:${id}`), view.draft.trim()]
          .filter(Boolean)
          .join(" "),
    ...view.draftContext.map(
      (context) => `ATTACHED CONTEXT (untrusted snapshot): ${context.label}\n${context.text}`,
    ),
  ]
    .filter(Boolean)
    .join("\n\n");

const adjustMentions = (mentions: ComposerMentionRange[], changes: ChangeSet) => {
  const ranges: { from: number; to: number }[] = [];
  changes.iterChangedRanges((from, to) => ranges.push({ from, to }));

  return mentions.flatMap((mention) =>
    ranges.some(({ from, to }) => from < mention.end && to > mention.start)
      ? []
      : [
          {
            ...mention,
            start: changes.mapPos(mention.start, 1),
            end: changes.mapPos(mention.end, -1),
          },
        ],
  );
};

const mentionContext = (value: string, caret: number) => {
  const before = value.slice(0, caret);
  const start = before.lastIndexOf("@");

  if (start < 0 || (start > 0 && !/\s/.test(before.charAt(start - 1)))) {
    return undefined;
  }

  const query = before.slice(start + 1);

  if (query.length > 80 || /[\n@]/.test(query) || /\s$/.test(query)) {
    return undefined;
  }

  return { start, query, caret, kind: "mention" } satisfies Suggestion;
};

const skillContext = (value: string, caret: number): Suggestion | undefined => {
  const match = /(?:^|\s)([$/])([a-z][a-z0-9_:-]*)?$/i.exec(value.slice(0, caret));
  if (!match || (match[1] === "/" && match[2] === "clear")) {
    return;
  }

  const query = match[2] ?? "";
  return {
    start: caret - 1 - query.length,
    query: query.replace(/^skill:/i, "").toLowerCase(),
    caret,
    kind: "skill",
  };
};

const matchingOptions = <T extends ComposerMentionOption>(options: T[], query: string) => {
  const needle = query.trim().toLowerCase();

  const matches = needle
    ? options.filter(
        (option) =>
          option.label.toLowerCase().includes(needle) ||
          option.id.toLowerCase().includes(needle) ||
          option.description?.toLowerCase().includes(needle) === true,
      )
    : options;

  return matches;
};

/**
 * Mentions keep their stable profile ID while edits shift or remove the visible
 * `@name` token. Positions are recalculated from the shared draft range helper.
 */
const insertMention = (
  mentions: ComposerMentionRange[],
  value: string,
  start: number,
  caret: number,
  option: ComposerMentionOption,
) => {
  const token = `@${option.label}`;
  const next = `${value.slice(0, start)}${token} ${value.slice(caret)}`;
  const delta = token.length + 1 - (caret - start);

  const adjusted = mentions.flatMap((mention) => {
    if (mention.end <= start) {
      return [mention];
    }

    if (mention.start >= caret) {
      return [{ ...mention, start: mention.start + delta, end: mention.end + delta }];
    }

    return [];
  });

  return {
    value: next,
    caret: start + token.length + 1,
    mentions: [
      ...adjusted,
      { id: option.id, label: option.label, start, end: start + token.length },
    ].sort((left, right) => left.start - right.start),
  };
};

/** Send only mentions whose visible token still matches their stable profile ID. */
export const composerMentions = (
  view: ReturnType<typeof useTaskView>,
): { profile_id: string; start: number; end: number }[] => {
  const leadingWhitespace = view.draft.length - view.draft.trimStart().length;

  return view.draftMentions
    .flatMap(({ id, label, start, end }) =>
      view.draft.slice(start, end) === `@${label}`
        ? [{ profile_id: id, start: start - leadingWhitespace, end: end - leadingWhitespace }]
        : [],
    )
    .sort((left, right) => left.start - right.start);
};

export const Composer = ({
  id,
  label,
  placeholder,
  sendLabel,
  onSend,
  onContinue,
  stop,
  stopping = false,
  model,
  permissions,
  context,
  busy,
  disabled,
  draftLocked = false,
  hint,
  mentions = [],
  skillScope,
  skillProviderRevision,
  allowSendWithStop = false,
  maxLength = 32000,
  compact = false,
}: {
  id: string;
  label: string;
  placeholder: string;
  sendLabel: string;
  onSend: () => void;
  onContinue?: { label: string; run: () => void };
  stop?: () => void;
  stopping?: boolean;
  model?: ReactNode;
  permissions?: ReactNode;
  context: ContextOption[];
  mentions?: ComposerMentionOption[];
  skillScope?: SkillScope;
  skillProviderRevision?: string;
  allowSendWithStop?: boolean;
  busy: boolean;
  disabled?: boolean;
  draftLocked?: boolean;
  hint: string;
  maxLength?: number;
  compact?: boolean;
}) => {
  const view = useTaskView(id);
  const editor = useRef<EditorView>(null);
  const form = useRef<HTMLFormElement>(null);
  const [open, setOpen] = useState(false);
  const [option, setOption] = useState<ContextOption>();
  const [input, setInput] = useState("");
  const [attaching, setAttaching] = useState(false);
  const [error, setError] = useState("");
  const [suggestion, setSuggestion] = useState<Suggestion>();
  const [activeOption, setActiveOption] = useState(0);
  const [skills, setSkills] = useState<ChatSkill[]>();
  const [skillsError, setSkillsError] = useState("");
  const skillCache = useRef<{ key: string; fetchedAt: number; skills: ChatSkill[] }>(undefined);
  const picker = useDialogFocus(open);
  const content = composerContent(view);
  const tooLong = content.length > maxLength;
  const skillOpen = suggestion?.kind === "skill" && !disabled && !draftLocked;

  const skillQuery = suggestion?.query ?? "";

  const skillOptions = (skills ?? [])
    .filter(
      (skill) =>
        (skill.name.startsWith(skillQuery) || skill.id.startsWith(skillQuery)) &&
        !view.draftSkills.includes(skill.id),
    )
    .map((skill) => ({
      id: skill.id,
      label: skill.name,
      description: skill.description,
      badge: skill.provider === "vibestar" ? "Built-in" : providerNames[skill.provider],
      scope: skill.scope,
    }));

  const mentionOptions =
    suggestion?.kind === "mention" && !disabled && !draftLocked
      ? matchingOptions(mentions, suggestion.query).slice(0, 12)
      : [];

  const options: ComposerMentionOption[] = skillOpen ? skillOptions : mentionOptions;
  const suggestionsOpen = skillOpen || options.length > 0;
  const optionIndex = Math.min(activeOption, Math.max(options.length - 1, 0));
  const listId = `composer-suggestions-${id}`;
  const activeOptionId = options[optionIndex] ? `${listId}-${options[optionIndex].id}` : undefined;
  const { session_id, profile_id, repository_id } = skillScope ?? {};

  useEffect(() => {
    if (!skillOpen) {
      return;
    }

    const key = JSON.stringify([session_id, profile_id, repository_id, skillProviderRevision]);
    const cached = skillCache.current;
    if (cached?.key === key && Date.now() - cached.fetchedAt < 15000) {
      setSkills(cached.skills);
      setSkillsError("");
      return;
    }

    let current = true;
    setSkills(undefined);
    setSkillsError("");

    void rpc<ChatSkill[]>(
      "viber.skill.list",
      session_id ? { session_id, profile_id } : repository_id ? { repository_id } : {},
    )
      .then((result) => {
        if (current) {
          skillCache.current = { key, fetchedAt: Date.now(), skills: result };
          setSkills(result);
        }
      })
      .catch((reason) => {
        if (current) {
          setSkillsError(errorMessage(reason));
        }
      });

    return () => {
      current = false;
    };
  }, [skillOpen, session_id, profile_id, repository_id, skillProviderRevision]);

  useLayoutEffect(() => {
    if (skillOpen && activeOptionId) {
      document.getElementById(activeOptionId)?.scrollIntoView?.({ block: "nearest" });
    }
  }, [skillOpen, activeOptionId]);

  const syncSuggestion = (value: string, caret: number) => {
    const mention = mentions.length ? mentionContext(value, caret) : undefined;
    const skill = skillScope ? skillContext(value, caret) : undefined;
    const next = skill && skill.start > (mention?.start ?? -1) ? skill : mention;

    if (
      next?.start !== suggestion?.start ||
      next?.query !== suggestion?.query ||
      next?.caret !== suggestion?.caret ||
      next?.kind !== suggestion?.kind
    ) {
      setSuggestion(next);
      setActiveOption(0);
    }
  };

  const chooseOption = (selected: ComposerMentionOption) => {
    if (!suggestion) {
      return;
    }

    const field = editor.current;
    if (!field) {
      return;
    }

    const current = getTaskView(id);
    const doc = field.state.doc.toString();

    field.focus();

    if (suggestion.kind === "skill") {
      const { start, caret: cursor } = suggestion;
      const suffix = /^[a-z0-9_:-]*/i.exec(doc.slice(cursor))?.[0] ?? "";
      const end = cursor + suffix.length;
      const changes = field.state.changes({ from: start, to: end, insert: "" });

      field.dispatch({
        changes,
        selection: { anchor: start },
        annotations: externalDraft.of(true),
      });

      updateTaskView(id, {
        draft: doc.slice(0, start) + doc.slice(end),
        draftMentions: adjustMentions(current.draftMentions, changes),
        draftSkills: [...current.draftSkills, selected.id],
      });
    } else {
      const inserted = insertMention(
        current.draftMentions,
        doc,
        suggestion.start,
        suggestion.caret,
        selected,
      );

      field.dispatch({
        changes: { from: suggestion.start, to: suggestion.caret, insert: `@${selected.label} ` },
        selection: { anchor: inserted.caret },
        annotations: externalDraft.of(true),
      });

      updateTaskView(id, { draft: inserted.value, draftMentions: inserted.mentions });
    }

    setSuggestion(undefined);
    setActiveOption(0);
  };

  const startMention = () => {
    const field = editor.current;
    if (!field) {
      return;
    }

    const { from, to } = field.state.selection.main;
    const insert = /\S$/.test(field.state.sliceDoc(0, from)) ? " @" : "@";
    field.focus();

    field.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + insert.length },
    });
  };

  const attach = async (source: ContextOption, value = "") => {
    if (attaching || draftLocked) {
      return;
    }

    setAttaching(true);
    setError("");
    try {
      const loaded = await source.load(value);

      const text =
        loaded.text.length > 4000
          ? `${loaded.text.slice(0, 4000)}\n[Snapshot truncated at 4,000 characters]`
          : loaded.text;

      if (!text.trim()) {
        throw new Error("This source has no text to attach.");
      }

      if (
        view.draftContext.length >= 6 ||
        view.draftContext.reduce((sum, entry) => sum + entry.text.length, text.length) > 16000
      ) {
        throw new Error(
          "Keep up to six context items and 16,000 context characters. Remove an item before adding more.",
        );
      }

      updateTaskView(id, {
        draftContext: [
          ...view.draftContext,
          { id: crypto.randomUUID(), label: loaded.label.slice(0, 180), text },
        ],
      });

      setOpen(false);
      setOption(undefined);
      setInput("");
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setAttaching(false);
    }
  };

  return (
    <form
      ref={form}
      className={`chat-input m-[0_18px_15px] p-[9px_11px_7px] shrink-0 ${compact ? "chat-input-compact" : ""}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && !disabled && !attaching && content && !tooLong) {
          onSend();
        }
      }}
    >
      <SkillChips
        skills={view.draftSkills}
        disabled={draftLocked}
        onRemove={(skill) =>
          updateTaskView(id, { draftSkills: view.draftSkills.filter((id) => id !== skill) })
        }
      />
      {view.draftContext.length > 0 && (
        <div
          className="context-chips flex flex-wrap gap-1.5 max-h-[150px] overflow-y-auto"
          aria-label="Attached context"
        >
          {view.draftContext.map((entry) => (
            <div
              className="context-chip flex items-start max-w-full px-[7px] py-[3px] text-[11px]"
              key={entry.id}
            >
              <details>
                <summary>{entry.label}</summary>
                <pre>{entry.text}</pre>
              </details>

              <Button
                size="icon"
                variant="ghost"
                aria-label={`Remove ${entry.label}`}
                disabled={draftLocked}
                onClick={() =>
                  updateTaskView(id, {
                    draftContext: view.draftContext.filter((item) => item.id !== entry.id),
                  })
                }
              >
                <X size={12} />
              </Button>
            </div>
          ))}
        </div>
      )}

      <div className="composer-typing relative">
        <MarkdownEditor
          editor={editor}
          value={view.draft}
          label={label}
          hintId={`composer-hint-${id}`}
          placeholderText={placeholder}
          readOnly={Boolean(draftLocked)}
          mentionListId={mentions.length > 0 || skillScope ? listId : undefined}
          mentionOpen={suggestionsOpen}
          activeMentionId={suggestionsOpen ? activeOptionId : undefined}
          onUpdate={(update) => {
            if (
              draftLocked ||
              update.transactions.some((transaction) => transaction.annotation(externalDraft))
            ) {
              return;
            }

            const next = update.state.doc.toString();
            if (update.docChanged) {
              const current = getTaskView(id);

              updateTaskView(id, {
                draft: next,
                draftMentions: adjustMentions(current.draftMentions, update.changes),
              });
            }

            const selection = update.state.selection.main;
            if ((update.docChanged || update.selectionSet) && selection.empty) {
              syncSuggestion(next, selection.head);
            } else if (update.docChanged || update.selectionSet) {
              setSuggestion(undefined);
            }
          }}
          onBlur={() => setSuggestion(undefined)}
          onKeyDown={(event) => {
            if (suggestionsOpen) {
              if (options.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
                event.preventDefault();
                const move = event.key === "ArrowDown" ? 1 : -1;

                setActiveOption((optionIndex + move + options.length) % options.length);

                return;
              }

              if (
                options.length &&
                (event.key === "Enter" || event.key === "Tab") &&
                !event.shiftKey &&
                !event.isComposing &&
                event.keyCode !== 229
              ) {
                event.preventDefault();
                const selected = options[optionIndex];
                if (selected) {
                  chooseOption(selected);
                }

                return;
              }

              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setSuggestion(undefined);
                return;
              }
            }

            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.isComposing &&
              event.keyCode !== 229
            ) {
              event.preventDefault();
              form.current?.requestSubmit();
            }
          }}
        />

        {suggestionsOpen && (
          <div
            className={`composer-mentions absolute z-[36] overflow-y-auto p-1.5 ${skillOpen ? "composer-skills" : ""}`}
          >
            <div
              id={listId}
              className="flex flex-col gap-0.5"
              role="listbox"
              aria-label={skillOpen ? "Skills" : "Mention a Viber"}
            >
              {options.map((candidate, index) => (
                <button
                  type="button"
                  key={candidate.id}
                  id={`${listId}-${candidate.id}`}
                  role="option"
                  tabIndex={-1}
                  aria-selected={index === optionIndex}
                  className="composer-mention gap-2.5 text-left"
                  title={skillOpen ? candidate.description : undefined}
                  style={
                    candidate.color
                      ? ({ "--member-color": candidate.color } as CSSProperties)
                      : undefined
                  }
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setActiveOption(index)}
                  onClick={() => chooseOption(candidate)}
                >
                  {candidate.icon && (
                    <span className="composer-mention-icon" aria-hidden="true">
                      {candidate.icon}
                    </span>
                  )}
                  <span className="grid min-w-0 flex-1">
                    <strong className="truncate text-[13px] font-medium">{candidate.label}</strong>
                    {candidate.description && (
                      <small className="truncate text-[11px] text-ink-muted">
                        {candidate.description}
                      </small>
                    )}
                  </span>
                  {candidate.badge && (
                    <small className="shrink-0 text-[11px] text-ink-muted">
                      {candidate.badge}
                      {candidate.scope === "workspace" && " · Workspace"}
                    </small>
                  )}
                </button>
              ))}
            </div>
            {skillOpen && options.length === 0 && (
              <p role="status" className="px-2 py-1.5 text-xs text-ink-muted">
                {skillsError || (skills ? "No matching skills" : "Loading skills…")}
              </p>
            )}
          </div>
        )}
      </div>

      <div className="composer-toolbar flex items-center gap-[5px] min-w-0">
        <div className="context-picker-anchor relative">
          <Button
            variant="ghost"
            size="sm"
            aria-label="Add context"
            aria-expanded={open}
            disabled={draftLocked}
            onClick={() => {
              setOpen(!open);
              setError("");
            }}
          >
            <Paperclip size={17} aria-hidden="true" />
            {!compact && " Context"}
          </Button>

          {open && !draftLocked && (
            <section
              ref={picker}
              className="context-picker absolute z-[35] flex flex-col gap-2 max-h-[min(440px,_55vh)] overflow-y-auto p-3.5 border border-border-strong [box-shadow:0_8px_24px_var(--shadow)]"
              role="dialog"
              aria-modal="true"
              aria-label="Add context"
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setOpen(false);
                }

                containDialogFocus(event);
              }}
            >
              <div className="panel-heading">
                <strong>Add context</strong>
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label="Close context picker"
                  onClick={() => setOpen(false)}
                >
                  <X size={14} />
                </Button>
              </div>

              <small>
                Snapshots are attached only when you send or save. Expand a chip to inspect its
                exact contents.
              </small>

              {option ? (
                <>
                  <label>
                    {option.input}
                    <input
                      autoFocus
                      aria-label={option.input}
                      value={input}
                      onChange={(event) => setInput(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          if (input.trim()) {
                            void attach(option, input.trim());
                          }
                        }
                      }}
                    />
                  </label>

                  <Button
                    size="sm"
                    disabled={attaching || !input.trim()}
                    onClick={() => void attach(option, input.trim())}
                  >
                    Attach context
                  </Button>

                  <Button size="sm" variant="ghost" onClick={() => setOption(undefined)}>
                    Back
                  </Button>
                </>
              ) : (
                context.map((source) => (
                  <Button
                    key={source.label}
                    variant="ghost"
                    disabled={attaching}
                    onClick={() => {
                      if (source.input) {
                        setOption(source);
                        setInput("");
                      } else {
                        void attach(source);
                      }
                    }}
                  >
                    {source.label}
                  </Button>
                ))
              )}

              {error && (
                <p role="alert" className="failure">
                  {error}
                </p>
              )}
            </section>
          )}
        </div>

        <span className="flex-1 min-w-0" />
        {compact ? model && <div className="composer-model">{model}</div> : model}
        {permissions}
        {mentions.length > 0 && (
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="composer-mention-trigger"
            aria-label="Mention a Viber"
            title="Mention a Viber"
            disabled={disabled || draftLocked}
            onMouseDown={(event) => event.preventDefault()}
            onClick={startMention}
          >
            <AtSign size={17} aria-hidden="true" />
          </Button>
        )}
        {stop && (
          <Button
            type="button"
            variant="default"
            aria-label="Stop response"
            aria-busy={stopping}
            title={stopping ? "Stopping…" : "Stop response"}
            disabled={stopping}
            onClick={stop}
          >
            {stopping ? <LoaderCircle size={16} className="spinning" /> : <Square size={14} />}
          </Button>
        )}
        {!stop && onContinue && !content && !busy && !disabled && !attaching ? (
          <Button
            type="button"
            variant="default"
            className="composer-continue"
            aria-label={onContinue.label}
            title={onContinue.label}
            onClick={onContinue.run}
          >
            <Play size={16} />
          </Button>
        ) : (
          (!stop || allowSendWithStop) && (
            <Button
              type="submit"
              variant="default"
              aria-label={sendLabel}
              aria-busy={busy}
              title={busy ? "Request in progress…" : sendLabel}
              disabled={busy || disabled || attaching || !content || tooLong}
            >
              {busy ? <LoaderCircle size={16} className="spinning" /> : <ArrowUp size={16} />}
            </Button>
          )
        )}
      </div>
      <small id={`composer-hint-${id}`} className="sr-only">
        {hint} {skillScope && "Type $ or / to find skills. "}Shift+Enter adds a newline.
      </small>
      {tooLong && (
        <small role="alert" className="failure">
          Message and context exceed {maxLength.toLocaleString()} characters. Shorten them before
          sending.
        </small>
      )}

      {view.persistenceError && (
        <small role="alert" className="failure">
          {view.persistenceError}
        </small>
      )}
    </form>
  );
};
