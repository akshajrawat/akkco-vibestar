// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  Composer,
  composerMentions,
  type ComposerMentionOption,
} from "../../apps/desktop/features/chat/Composer";
import { getTaskView } from "../../apps/desktop/lib/taskView";
import { testProfileIds } from "../helpers/viber-fixtures";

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
    field: screen.getByRole("textbox", { name: "Message Team" }) as HTMLTextAreaElement,
  };
};

it("filters the mention picker and stores the chosen stable profile ID", () => {
  const { id, field } = renderComposer();

  fireEvent.change(field, { target: { value: "@" } });

  const list = screen.getByRole("listbox", { name: "Mention a Viber" });
  expect(list.querySelectorAll('[role="option"]')).toHaveLength(3);

  fireEvent.change(field, { target: { value: "@rev" } });

  expect(screen.getAllByRole("option")).toHaveLength(1);
  expect(screen.getByRole("option", { name: /Reviewer/ })).not.toBeNull();

  fireEvent.keyDown(field, { key: "Enter" });

  expect(field.value).toBe("@Reviewer ");
  expect(screen.queryByRole("listbox", { name: "Mention a Viber" })).toBeNull();

  expect(composerMentions(getTaskView(id))).toEqual([
    { profile_id: testProfileIds.reviewer, start: 0, end: 9 },
  ]);
});

it("supports mouse selection, multiple mentions and drops tokens that were edited away", () => {
  const { id, field } = renderComposer();

  fireEvent.change(field, { target: { value: "@" } });
  fireEvent.click(screen.getByRole("option", { name: /Reviewer/ }));
  expect(field.value).toBe("@Reviewer ");

  fireEvent.change(field, { target: { value: "@Reviewer and @" } });
  fireEvent.click(screen.getByRole("option", { name: /Implementer/ }));

  expect(field.value).toBe("@Reviewer and @Implementer ");

  expect(composerMentions(getTaskView(id))).toEqual([
    { profile_id: testProfileIds.reviewer, start: 0, end: 9 },
    { profile_id: testProfileIds.implementer, start: 14, end: 26 },
  ]);

  fireEvent.change(field, { target: { value: "@Reviewer and Implementer " } });

  expect(composerMentions(getTaskView(id))).toEqual([
    { profile_id: testProfileIds.reviewer, start: 0, end: 9 },
  ]);
});

it("keeps mention positions aligned when text is inserted before the token", () => {
  const { id, field } = renderComposer();

  fireEvent.change(field, { target: { value: "@" } });
  fireEvent.click(screen.getByRole("option", { name: /Reviewer/ }));

  fireEvent.change(field, { target: { value: "Hi @Reviewer " } });

  expect(composerMentions(getTaskView(id))).toEqual([
    { profile_id: testProfileIds.reviewer, start: 3, end: 12 },
  ]);

  fireEvent.change(field, { target: { value: "Hi @Reviewer please" } });

  expect(composerMentions(getTaskView(id))).toEqual([
    { profile_id: testProfileIds.reviewer, start: 3, end: 12 },
  ]);
});
