import { EditorView } from "@codemirror/view";
import { act } from "@testing-library/react";

export const editorView = (field: HTMLElement) => {
  const view = EditorView.findFromDOM(field);
  if (!view) {
    throw new Error("Expected CodeMirror EditorView");
  }

  return view;
};

export const composerValue = (field: HTMLElement) => editorView(field).state.doc.toString();

export const dispatchComposerEdit = (
  field: HTMLElement,
  { from, to, insert, anchor }: { from: number; to: number; insert: string; anchor?: number },
) => {
  act(() => {
    editorView(field).dispatch({
      changes: { from, to, insert },
      selection: { anchor: anchor ?? from + insert.length },
    });
  });
};

export const setComposerValue = (field: HTMLElement, value: string, anchor = value.length) => {
  const view = editorView(field);
  dispatchComposerEdit(field, { from: 0, to: view.state.doc.length, insert: value, anchor });
};
