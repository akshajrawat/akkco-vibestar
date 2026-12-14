import { useLayoutEffect, useRef, type RefObject } from "react";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { GFM, parser } from "@lezer/markdown";
import {
  Annotation,
  Compartment,
  EditorState,
  Prec,
  StateField,
  Transaction,
  type Range,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  keymap,
  placeholder,
  type ViewUpdate,
} from "@codemirror/view";

const marks = new Map<string, Decoration>([
  ["StrongEmphasis", Decoration.mark({ tagName: "strong" })],
  ["Emphasis", Decoration.mark({ tagName: "em" })],
  ["Strikethrough", Decoration.mark({ tagName: "s" })],
  ["InlineCode", Decoration.mark({ class: "composer-markdown-code" })],
  ["FencedCode", Decoration.mark({ class: "composer-markdown-code" })],
  ["Link", Decoration.mark({ class: "composer-markdown-link" })],
]);

const syntaxMarker = Decoration.mark({ class: "composer-markdown-syntax" });
const hiddenMarker = Decoration.replace({});

const heading = (level: string) =>
  Decoration.mark({ class: `composer-markdown-heading heading-${level}` });

const markdownParser = parser.configure(GFM);

const markdownTree = StateField.define({
  create: (state: EditorState) => markdownParser.parse(state.doc.toString()),
  update: (tree, transaction) =>
    transaction.docChanged ? markdownParser.parse(transaction.newDoc.toString()) : tree,
});

const decorate = ({ state, hasFocus }: EditorView) => {
  const ranges: Range<Decoration>[] = [];

  state.field(markdownTree).iterate({
    enter: ({ name, from, to }) => {
      const headingLevel = /^(?:ATX|Setext)Heading([1-6])$/.exec(name)?.[1];
      const mark = headingLevel ? heading(headingLevel) : marks.get(name);

      if (mark && from < to) {
        ranges.push(mark.range(from, to));
      }

      if (
        ["HeaderMark", "EmphasisMark", "CodeMark", "StrikethroughMark"].includes(name) &&
        from < to
      ) {
        const line = state.doc.lineAt(from);

        const editing =
          hasFocus &&
          state.selection.ranges.some(
            (selection) => selection.from <= line.to && selection.to >= line.from,
          );

        const end =
          !editing &&
          name === "HeaderMark" &&
          /^\s$/.test(state.sliceDoc(to, to + 1)) &&
          to < line.to
            ? to + 1
            : to;

        ranges.push((editing ? syntaxMarker : hiddenMarker).range(from, end));
      }
    },
  });

  return Decoration.set(ranges, true);
};

const markdownPreview = ViewPlugin.fromClass(
  class {
    decorations;

    constructor(view: EditorView) {
      this.decorations = decorate(view);
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.focusChanged) {
        this.decorations = decorate(update.view);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

const composerTheme = EditorView.theme(
  {
    "&": {
      maxHeight: "min(240px, 32dvh)",
      backgroundColor: "transparent",
      fontSize: "var(--composer-font-size, 13px)",
    },
    "&.cm-focused": { outline: "none" },
    ".cm-content": {
      minHeight: "var(--composer-min-height, 56px)",
      padding: "0",
      fontFamily: "inherit",
      lineHeight: "1.6",
      caretColor: "currentColor",
    },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "currentColor" },
    ".cm-scroller": { overflow: "auto", fontFamily: "inherit" },
    ".cm-line": { padding: "0 4px" },
  },
  { dark: true },
);

export const externalDraft = Annotation.define<boolean>();

interface MarkdownEditorProps {
  editor: RefObject<EditorView | null>;
  value: string;
  label: string;
  hintId: string;
  placeholderText: string;
  readOnly: boolean;
  mentionListId?: string;
  mentionOpen: boolean;
  activeMentionId?: string;
  onUpdate: (update: ViewUpdate) => void;
  onKeyDown: (event: KeyboardEvent) => void;
  onBlur: () => void;
}

export const MarkdownEditor = (props: MarkdownEditorProps) => {
  const parent = useRef<HTMLDivElement>(null);
  const config = useRef(new Compartment());
  const undoHistory = useRef(new Compartment());
  const latest = useRef(props);

  const {
    editor,
    value,
    label,
    hintId,
    placeholderText,
    readOnly,
    mentionListId,
    mentionOpen,
    activeMentionId,
  } = props;

  useLayoutEffect(() => {
    latest.current = props;
  });

  useLayoutEffect(() => {
    const view = new EditorView({
      parent: parent.current ?? undefined,
      doc: latest.current.value,
      extensions: [
        markdownTree,
        markdownPreview,
        composerTheme,
        undoHistory.current.of(history()),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.lineWrapping,
        config.current.of([]),
        EditorView.updateListener.of((update) => latest.current.onUpdate(update)),
        Prec.highest(
          EditorView.domEventHandlers({
            keydown: (event) => {
              latest.current.onKeyDown(event);
              return event.defaultPrevented;
            },
            blur: () => latest.current.onBlur(),
          }),
        ),
      ],
    });

    editor.current = view;
    return () => {
      editor.current = null;
      view.destroy();
    };
  }, [editor]);

  useLayoutEffect(() => {
    editor.current?.dispatch({
      effects: config.current.reconfigure([
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
        placeholder(placeholderText),
        EditorView.contentAttributes.of({
          "aria-label": label,
          "aria-describedby": hintId,
          ...(readOnly ? { tabindex: "0" } : {}),
          ...(mentionListId
            ? {
                "aria-autocomplete": "list",
                ...(mentionOpen ? { "aria-controls": mentionListId } : {}),
                "aria-expanded": String(mentionOpen),
              }
            : {}),
          ...(activeMentionId ? { "aria-activedescendant": activeMentionId } : {}),
          spellcheck: "true",
        }),
      ]),
    });
  }, [
    editor,
    label,
    hintId,
    placeholderText,
    readOnly,
    mentionListId,
    mentionOpen,
    activeMentionId,
  ]);

  useLayoutEffect(() => {
    const view = editor.current;
    if (view && view.state.doc.toString() !== value) {
      view.dispatch({ effects: undoHistory.current.reconfigure([]) });

      view.dispatch({
        effects: undoHistory.current.reconfigure(history()),
        changes: { from: 0, to: view.state.doc.length, insert: value },
        annotations: [externalDraft.of(true), Transaction.addToHistory.of(false)],
      });
    }
  }, [editor, value]);

  return <div className="composer-markdown-editor" ref={parent} />;
};
