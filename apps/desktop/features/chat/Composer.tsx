import { useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ArrowUp, AtSign, LoaderCircle, Paperclip, Play, Square, X } from "lucide-react";

import type { ChangeSet } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { externalDraft, MarkdownEditor } from "./MarkdownEditor";
import { getTaskView, useTaskView, updateTaskView } from "./drafts";
import { containDialogFocus } from "../../lib/keyboard";
import { useDialogFocus } from "../../hooks/useDialogFocus";
import { errorMessage } from "../../lib/api";
import { Button } from "../../components/ui/button";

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
}

interface ComposerMentionRange {
  id: string;
  label: string;
  start: number;
  end: number;
}

export const composerContent = (view: ReturnType<typeof useTaskView>) =>
  [
    view.draft.trim(),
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

  if (start < 0 || (start > 0 && !/\s/.test(before[start - 1]))) {
    return undefined;
  }

  const query = before.slice(start + 1);

  if (query.length > 80 || /[\n@]/.test(query) || /\s$/.test(query)) {
    return undefined;
  }

  return { start, query, caret };
};

const matchingMentions = (options: ComposerMentionOption[], query: string) => {
  const needle = query.trim().toLowerCase();

  const matches = needle
    ? options.filter(
        (option) =>
          option.label.toLowerCase().includes(needle) ||
          option.description?.toLowerCase().includes(needle) === true,
      )
    : options;

  return matches.slice(0, 12);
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
  context,
  busy,
  disabled,
  draftLocked = false,
  hint,
  mentions = [],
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
  context: ContextOption[];
  mentions?: ComposerMentionOption[];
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
  const [mention, setMention] = useState<{ start: number; query: string; caret: number }>();
  const [activeMention, setActiveMention] = useState(0);
  const picker = useDialogFocus(open);
  const content = composerContent(view);
  const tooLong = content.length > maxLength;
  const mentionOptions = mention ? matchingMentions(mentions, mention.query) : [];
  const mentionOpen = Boolean(mention) && mentionOptions.length > 0 && !disabled && !draftLocked;
  const mentionIndex = Math.min(activeMention, Math.max(mentionOptions.length - 1, 0));
  const mentionListId = `composer-mentions-${id}`;

  const syncMention = (value: string, caret: number) => {
    const context = mentionContext(value, caret);

    setMention((current) =>
      current &&
      context &&
      current.start === context.start &&
      current.query === context.query &&
      current.caret === context.caret
        ? current
        : context,
    );

    setActiveMention(0);
  };

  const chooseMention = (selected: ComposerMentionOption) => {
    if (!mention) {
      return;
    }

    const inserted = insertMention(
      view.draftMentions,
      view.draft,
      mention.start,
      mention.caret,
      selected,
    );

    const field = editor.current;
    if (!field) {
      return;
    }

    field.focus();

    field.dispatch({
      changes: { from: mention.start, to: mention.caret, insert: `@${selected.label} ` },
      selection: { anchor: inserted.caret },
      annotations: externalDraft.of(true),
    });

    updateTaskView(id, { draft: inserted.value, draftMentions: inserted.mentions });
    setMention(undefined);
    setActiveMention(0);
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
          mentionListId={mentions.length ? mentionListId : undefined}
          mentionOpen={mentionOpen}
          activeMentionId={
            mentionOpen ? `${mentionListId}-${mentionOptions[mentionIndex]?.id}` : undefined
          }
          onUpdate={(update) => {
            if (update.transactions.some((transaction) => transaction.annotation(externalDraft))) {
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
              syncMention(next, selection.head);
            } else if (update.selectionSet) {
              setMention(undefined);
            }
          }}
          onBlur={() => setMention(undefined)}
          onKeyDown={(event) => {
            if (mentionOpen) {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const move = event.key === "ArrowDown" ? 1 : -1;

                setActiveMention(
                  (current) => (current + move + mentionOptions.length) % mentionOptions.length,
                );

                return;
              }

              if ((event.key === "Enter" || event.key === "Tab") && !event.isComposing) {
                event.preventDefault();
                const selected = mentionOptions[mentionIndex];
                if (selected) {
                  chooseMention(selected);
                }

                return;
              }

              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setMention(undefined);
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

        {mentionOpen && mention && (
          <div
            id={mentionListId}
            className="composer-mentions absolute z-[36] flex flex-col overflow-y-auto p-1.5"
            role="listbox"
            aria-label="Mention a Viber"
          >
            {mentionOptions.map((candidate, index) => (
              <button
                type="button"
                key={candidate.id}
                id={`${mentionListId}-${candidate.id}`}
                role="option"
                aria-selected={index === mentionIndex}
                className="composer-mention flex items-center gap-2.5 text-left"
                style={
                  candidate.color
                    ? ({ "--member-color": candidate.color } as CSSProperties)
                    : undefined
                }
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActiveMention(index)}
                onClick={() => chooseMention(candidate)}
              >
                {candidate.icon && (
                  <span className="composer-mention-icon" aria-hidden="true">
                    {candidate.icon}
                  </span>
                )}
                <span className="grid min-w-0">
                  <strong className="truncate text-[13px] font-medium">{candidate.label}</strong>
                  {candidate.description && (
                    <small className="truncate text-[11px] text-ink-muted">
                      {candidate.description}
                    </small>
                  )}
                </span>
              </button>
            ))}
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
        {hint} Shift+Enter adds a newline.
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
