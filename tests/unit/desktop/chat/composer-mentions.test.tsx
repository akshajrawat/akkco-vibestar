// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  Composer,
  composerMentions,
  type ComposerMentionOption,
} from "../../../../apps/desktop/features/chat/Composer";
import { getTaskView } from "../../../../apps/desktop/features/chat/drafts";
import {
  composerValue,
  dispatchComposerEdit as dispatchEdit,
  setComposerValue,
} from "../../../helpers/composer";
import { testProfileIds } from "../../../helpers/viber-fixtures";

beforeEach(() => {
  localStorage.clear();
});

afterEach(cleanup);

const options: ComposerMentionOption[] = [
  {
    id: testProfileIds.implementer,
    label: "Implementer",
    description: "Work directly on the requested goal.",
  },
  {
    id: testProfileIds.reviewer,
    label: "Reviewer",
    description: "Independently review changes.",
  },
  {
    id: testProfileIds.planner,
    label: "Planner",
    description: "Plan the requested work.",
  },
];

const renderComposer = () => {
  const id = `team-mentions-${crypto.randomUUID()}`;
  const onSend = vi.fn();

  render(
    <Composer
      compact
      id={id}
      label="Message Team"
      placeholder="Message the team"
      sendLabel="Send message"
      onSend={onSend}
      model={<span>Team</span>}
      context={[]}
      mentions={options}
      busy={false}
      hint="Mentions keep their Viber."
    />,
  );

  return {
    id,
    onSend,
    field: screen.getByRole("textbox", { name: "Message Team" }),
  };
};

it("filters the mention picker and stores the chosen stable profile ID", () => {
  const { id, field } = renderComposer();

  setComposerValue(field, "@");

  const list = screen.getByRole("listbox", { name: "Mention a Viber" });
  expect(list.querySelectorAll('[role="option"]')).toHaveLength(3);

  dispatchEdit(field, { from: 1, to: 1, insert: "rev" });

  expect(screen.getAllByRole("option")).toHaveLength(1);
  expect(screen.getByRole("option", { name: /Reviewer/ })).not.toBeNull();

  fireEvent.keyDown(field, { key: "Enter" });

  expect(composerValue(field)).toBe("@Reviewer ");
  expect(screen.queryByRole("listbox", { name: "Mention a Viber" })).toBeNull();

  expect(composerMentions(getTaskView(id))).toEqual([
    { profile_id: testProfileIds.reviewer, start: 0, end: 9 },
  ]);
});

it("supports mouse selection, multiple mentions and drops tokens that were edited away", () => {
  const { id, field } = renderComposer();

  setComposerValue(field, "@");
  fireEvent.click(screen.getByRole("option", { name: /Reviewer/ }));
  expect(composerValue(field)).toBe("@Reviewer ");

  dispatchEdit(field, { from: 10, to: 10, insert: "and @" });
  fireEvent.click(screen.getByRole("option", { name: /Implementer/ }));

  expect(composerValue(field)).toBe("@Reviewer and @Implementer ");

  expect(composerMentions(getTaskView(id))).toEqual([
    { profile_id: testProfileIds.reviewer, start: 0, end: 9 },
    { profile_id: testProfileIds.implementer, start: 14, end: 26 },
  ]);

  dispatchEdit(field, { from: 14, to: 15, insert: "" });
  expect(composerValue(field)).toBe("@Reviewer and Implementer ");

  expect(composerMentions(getTaskView(id))).toEqual([
    { profile_id: testProfileIds.reviewer, start: 0, end: 9 },
  ]);
});

it("keeps mention positions aligned when text is inserted before the token", () => {
  const { id, field } = renderComposer();

  setComposerValue(field, "@");
  fireEvent.click(screen.getByRole("option", { name: /Reviewer/ }));

  dispatchEdit(field, { from: 0, to: 0, insert: "Hi " });

  expect(composerMentions(getTaskView(id))).toEqual([
    { profile_id: testProfileIds.reviewer, start: 3, end: 12 },
  ]);

  dispatchEdit(field, { from: 13, to: 13, insert: "please" });

  expect(composerMentions(getTaskView(id))).toEqual([
    { profile_id: testProfileIds.reviewer, start: 3, end: 12 },
  ]);
});

it("drops a picked mention when its token is deleted even if the same text remains", () => {
  const { id, field } = renderComposer();

  setComposerValue(field, "@");
  fireEvent.click(screen.getByRole("option", { name: /Reviewer/ }));
  dispatchEdit(field, { from: 10, to: 10, insert: "@Reviewer " });

  expect(composerValue(field)).toBe("@Reviewer @Reviewer ");

  expect(composerMentions(getTaskView(id))).toEqual([
    { profile_id: testProfileIds.reviewer, start: 0, end: 9 },
  ]);

  dispatchEdit(field, { from: 0, to: 10, insert: "" });

  expect(composerValue(field)).toBe("@Reviewer ");
  expect(composerMentions(getTaskView(id))).toEqual([]);
});

it("drops a picked mention when text is inserted inside its token", () => {
  const { id, field } = renderComposer();

  setComposerValue(field, "@");
  fireEvent.click(screen.getByRole("option", { name: /Reviewer/ }));

  dispatchEdit(field, { from: 4, to: 4, insert: "X" });

  expect(composerValue(field)).toBe("@RevXiewer ");
  expect(composerMentions(getTaskView(id))).toEqual([]);
});

it("drops a mention when forward-deleting its leading @", () => {
  const { id, field } = renderComposer();

  setComposerValue(field, "x @");
  fireEvent.click(screen.getByRole("option", { name: /Reviewer/ }));
  expect(composerValue(field)).toBe("x @Reviewer ");

  dispatchEdit(field, { from: 2, to: 3, insert: "" });

  expect(composerValue(field)).toBe("x Reviewer ");
  expect(composerMentions(getTaskView(id))).toEqual([]);
});

it("shifts a mention when backspacing immediately before it", () => {
  const { id, field } = renderComposer();

  setComposerValue(field, "x @");
  fireEvent.click(screen.getByRole("option", { name: /Reviewer/ }));
  expect(composerValue(field)).toBe("x @Reviewer ");

  dispatchEdit(field, { from: 1, to: 2, insert: "" });

  expect(composerValue(field)).toBe("x@Reviewer ");

  expect(composerMentions(getTaskView(id))).toEqual([
    { profile_id: testProfileIds.reviewer, start: 1, end: 10 },
  ]);
});

it("drops a mention when backspacing inside its token", () => {
  const { id, field } = renderComposer();

  setComposerValue(field, "@");
  fireEvent.click(screen.getByRole("option", { name: /Reviewer/ }));

  dispatchEdit(field, { from: 2, to: 3, insert: "" });

  expect(composerValue(field)).toBe("@Rviewer ");
  expect(composerMentions(getTaskView(id))).toEqual([]);
});

it("renders live Markdown heading and bold while keeping the raw draft unchanged and sending", () => {
  const { field, id, onSend } = renderComposer();

  const draft = "# Workspace\n\n**Changes**";
  setComposerValue(field, draft);

  const heading = field.querySelector(".composer-markdown-heading.heading-1");
  expect(heading?.textContent).toContain("Workspace");
  const bold = field.querySelector("strong");
  expect(bold?.textContent).toBe("Changes");
  expect(getTaskView(id).draft).toBe(draft);

  fireEvent.keyDown(field, { key: "Enter" });
  expect(onSend).toHaveBeenCalledTimes(1);
});
