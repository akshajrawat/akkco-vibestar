// @vitest-environment jsdom
import { composerValue, dispatchComposerEdit, setComposerValue } from "../../../helpers/composer";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { defaultAppearance } from "../../../../apps/core/vibers/appearance";
import type { AgentProfile } from "../../../../apps/core/vibers/contracts";
import type { ProviderDetection } from "../../../../apps/core/execution/providers/contracts";
import type { TeamDetail, TeamMessage, TeamSummary } from "../../../../apps/core/teams/contracts";
import { TeamChat } from "../../../../apps/desktop/features/teams/TeamChat";
import { CreateViberDialog } from "../../../../apps/desktop/features/vibers/CreateViberDialog";
import { ViberSchedules } from "../../../../apps/desktop/features/computer/ViberSchedules";
import { splitTeamAttachments } from "../../../../apps/desktop/features/teams/team-utils";
import { CreateTeamForm } from "../../../../apps/desktop/features/teams/CreateTeamForm";
import { TeamMembersPanel } from "../../../../apps/desktop/features/teams/TeamMembersPanel";
import { mockDialog } from "../../../helpers/dialog";
import { defined } from "../../../helpers/defined";
import { testProfileIds, viberProfile } from "../../../helpers/viber-fixtures";

const teamId = "6f2a4c8e-1b3d-4e5f-8a7b-9c0d1e2f3a4b";
const userMessageId = "7a3b5d9f-2c4e-4f6a-9b8c-0d1e2f3a4b5c";
const agentMessageId = "8b4c6e0a-3d5f-4a7b-8c9d-1e2f3a4b5c6d";
const implementer: AgentProfile = { ...viberProfile, name: "Implementer" };

const reviewer: AgentProfile = {
  ...viberProfile,
  id: testProfileIds.reviewer,
  name: "Reviewer",
};

const planner: AgentProfile = {
  ...viberProfile,
  id: testProfileIds.planner,
  name: "Planner",
};

const summary: TeamSummary = {
  id: teamId,
  name: "Product Team",
  description: "Ship the release.",
  logo: null,
  chief_id: null,
  created_at: "2026-01-01T09:00:00.000Z",
  updated_at: "2026-01-02T09:00:00.000Z",
  participants: [
    { profile_id: implementer.id, name: implementer.name },
    { profile_id: reviewer.id, name: reviewer.name },
  ],
  latest_message: null,
};

const userMessage: TeamMessage = {
  id: userMessageId,
  profile_id: null,
  sender_name: "You",
  content: "Please @Reviewer check this.",
  created_at: "2026-01-02T10:00:00.000Z",
  reply_to_id: null,
  mentions: [{ profile_id: reviewer.id, start: 7, end: 16 }],
  status: "completed",
  run_id: null,
  error: null,
  activity: null,
};

const agentMessage: TeamMessage = {
  id: agentMessageId,
  profile_id: implementer.id,
  sender_name: implementer.name,
  content: "On it.",
  created_at: "2026-01-02T10:01:00.000Z",
  reply_to_id: userMessageId,
  mentions: [],
  status: "completed",
  run_id: null,
  error: null,
  activity: null,
};

const detail: TeamDetail = {
  team: summary,
  messages: [userMessage, agentMessage],
  has_more: false,
};

const rpc = vi.fn();
let scrollIntoView: ReturnType<typeof vi.fn>;

beforeEach(() => {
  localStorage.clear();
  mockDialog();
  rpc.mockReset();

  rpc.mockImplementation((method: string) => {
    if (method === "viber.team.get" || method === "viber.team.send") {
      return Promise.resolve(detail);
    }

    return Promise.reject(new Error(`Unexpected RPC ${method}`));
  });

  Object.defineProperty(window, "vibestar", {
    configurable: true,
    value: { rpc, subscribe: async () => () => {} },
  });

  scrollIntoView = vi.fn();

  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: scrollIntoView,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const renderChat = () =>
  render(<TeamChat team={summary} profiles={[implementer, reviewer]} revision={0} />);

it("opens the Shared Computer browser from the team's sign-in card and resumes the turn", async () => {
  const action = {
    id: "sign-in",
    hostname: "github.com",
    created_at: "2026-01-02T10:01:00.000Z",
  };

  let pending = true;

  rpc.mockImplementation(async (method: string) => {
    if (method === "viber.team.get") {
      return pending ? { ...detail, user_actions: [action] } : detail;
    }

    if (method === "viber.team.userAction.resolve") {
      pending = false;
    }

    return null;
  });

  renderChat();
  fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));

  const signIn = await screen.findByRole("dialog", { name: "Sign in to github.com" });

  expect(
    within(signIn).getByRole("application", { name: "Live Shared Computer desktop" }),
  ).toBeTruthy();

  expect(within(signIn).queryByRole("textbox")).toBeNull();

  expect(rpc).toHaveBeenCalledWith("viber.team.userAction.takeControl", {
    team_id: teamId,
    action_id: action.id,
  });

  fireEvent.click(within(signIn).getByRole("button", { name: "Continue" }));

  expect(rpc).toHaveBeenCalledWith("viber.team.userAction.resolve", {
    team_id: teamId,
    action_id: action.id,
    dismiss: false,
  });

  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Sign in to github.com" })).toBeNull(),
  );
});

it("keeps sign-in open when resolution fails, but closes when only the chat refresh fails", async () => {
  const action = {
    id: "sign-in",
    hostname: "github.com",
    created_at: "2026-01-02T10:01:00.000Z",
  };

  let resolutionAttempts = 0;

  rpc.mockImplementation(async (method: string) => {
    if (method === "viber.team.get") {
      if (resolutionAttempts === 2) {
        throw new Error("Could not refresh the team chat.");
      }

      return { ...detail, user_actions: [action] };
    }

    if (method === "viber.team.userAction.resolve" && ++resolutionAttempts === 1) {
      throw new Error("Could not continue sign-in.");
    }

    return null;
  });

  renderChat();
  fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
  const signIn = await screen.findByRole("dialog", { name: "Sign in to github.com" });

  fireEvent.click(within(signIn).getByRole("button", { name: "Continue" }));
  expect(await within(signIn).findByText("Could not continue sign-in.")).toBeTruthy();

  fireEvent.click(within(signIn).getByRole("button", { name: "Continue" }));
  expect(await screen.findByText("Could not refresh the team chat.")).toBeTruthy();
  expect(screen.queryByRole("dialog", { name: "Sign in to github.com" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
});

it("hides the reply quote when the reply sits directly under its message", async () => {
  renderChat();

  const agent = await screen.findByLabelText("Implementer message");
  expect(within(agent).queryByRole("button", { name: "Reply to You" })).toBeNull();
});

it("renders stable-ID mentions and scrolls to the referenced message from a reply preview", async () => {
  const between: TeamMessage = {
    ...agentMessage,
    id: "00000000-0000-4000-8000-0000000000aa",
    profile_id: reviewer.id,
    sender_name: reviewer.name,
    content: "Looking too.",
  };

  rpc.mockImplementation((method: string) =>
    method === "viber.team.get"
      ? Promise.resolve({ ...detail, messages: [userMessage, between, agentMessage] })
      : Promise.reject(new Error(`Unexpected RPC ${method}`)),
  );

  renderChat();

  const user = await screen.findByLabelText("You message");
  const agent = screen.getByLabelText("Implementer message");
  const mention = user.querySelector(`a[href="mention:${reviewer.id}"]`);

  expect(mention?.textContent).toBe("@Reviewer");

  fireEvent.click(within(agent).getByRole("button", { name: "Reply to You" }));

  expect(scrollIntoView).toHaveBeenCalled();
  expect(user.classList.contains("team-message-highlight")).toBe(true);
});

it("sends the selected reply target and stable mention IDs", async () => {
  renderChat();

  const user = await screen.findByLabelText("You message");
  fireEvent.click(within(user).getByRole("button", { name: "Reply to message" }));

  expect(screen.getByText("Replying to You")).not.toBeNull();

  const field = screen.getByRole("textbox", {
    name: "Message Product Team",
  });

  setComposerValue(field, "  @rev");
  fireEvent.click(screen.getByRole("option", { name: /Reviewer/ }));
  expect(composerValue(field)).toBe("  @Reviewer ");

  dispatchComposerEdit(field, { from: 12, to: 12, insert: "please explain" });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));

  await waitFor(() => {
    expect(rpc.mock.calls.some(([method]) => method === "viber.team.send")).toBe(true);
  });

  const send = rpc.mock.calls.find(([method]) => method === "viber.team.send");

  expect(send?.[1]).toMatchObject({
    team_id: teamId,
    content: "@Reviewer please explain",
    reply_to_id: userMessageId,
    mentions: [{ profile_id: reviewer.id, start: 0, end: 9 }],
  });

  await waitFor(() => expect(composerValue(field)).toBe(""));
  expect(screen.queryByText("Replying to You")).toBeNull();
});

it("only suggests active team members in the mention picker", async () => {
  render(<TeamChat team={summary} profiles={[implementer, reviewer, planner]} revision={0} />);

  const field = await screen.findByRole("textbox", {
    name: "Message Product Team",
  });

  setComposerValue(field, "@");

  const options = screen.getAllByRole("option");
  expect(options).toHaveLength(2);
  expect(screen.queryByRole("option", { name: /Planner/ })).toBeNull();
});

it("groups consecutive messages from a sender while giving replies their own sender heading", async () => {
  const continuation = {
    ...userMessage,
    id: "60956ff5-c2fd-4b85-b4ac-c972c025e873",
    content: "One more note.",
    mentions: [],
  };

  const reply = {
    ...continuation,
    id: "e0e95cd0-3574-455b-b019-f2c587d65b91",
    content: "Replying to the original.",
    reply_to_id: userMessageId,
  };

  rpc.mockResolvedValueOnce({ ...detail, messages: [userMessage, continuation, reply] });
  renderChat();

  const messages = await screen.findAllByLabelText("You message");
  const secondMessage = defined(messages[1], "second user message");
  const thirdMessage = defined(messages[2], "third user message");
  expect(secondMessage.classList.contains("team-message-continuation")).toBe(true);
  expect(thirdMessage.classList.contains("team-message-continuation")).toBe(false);
  expect(within(thirdMessage).getByRole("button", { name: "Reply to You" })).toBeTruthy();
});

it("preserves newer draft text and a changed reply selection while a send is pending", async () => {
  let resolveSend: (value: TeamDetail) => void = () => {};

  rpc.mockImplementation((method: string) => {
    if (method === "viber.team.send") {
      return new Promise<TeamDetail>((resolve) => {
        resolveSend = resolve;
      });
    }

    return Promise.resolve(detail);
  });

  renderChat();

  const user = await screen.findByLabelText("You message");
  const agent = screen.getByLabelText("Implementer message");
  fireEvent.click(within(user).getByRole("button", { name: "Reply to message" }));

  const field = screen.getByRole("textbox", {
    name: "Message Product Team",
  });

  setComposerValue(field, "Original request");
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));

  setComposerValue(field, "Newer request");
  fireEvent.click(within(agent).getByRole("button", { name: "Reply to message" }));

  await act(async () => {
    resolveSend(detail);
  });

  await waitFor(() => expect(composerValue(field)).toBe("Newer request"));
  expect(screen.getByText("Replying to Implementer")).not.toBeNull();
});

it("reports clipboard failures instead of silently ignoring them", async () => {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
  });

  renderChat();

  const agent = await screen.findByLabelText("Implementer message");
  fireEvent.click(within(agent).getByRole("button", { name: "Copy message" }));

  expect(await screen.findByText("Could not copy this message.")).not.toBeNull();
});

it("shows attachment-only messages as expandable context", () => {
  const { body, attachments } = splitTeamAttachments(
    "ATTACHED CONTEXT (untrusted snapshot): Notes\nAttached body",
  );

  expect(body).toBe("");
  expect(attachments).toEqual([{ label: "Notes", text: "Attached body" }]);
});

it("renders attachment-only messages without a no-response body", async () => {
  const attachmentOnly: TeamMessage = {
    ...userMessage,
    id: "b9f4e7a1-2c3d-4e5f-8a7b-9c0d1e2f3a4b",
    content: "ATTACHED CONTEXT (untrusted snapshot): Notes\nAttached body",
    mentions: [],
  };

  rpc.mockResolvedValueOnce({ ...detail, messages: [attachmentOnly] });
  renderChat();

  const message = await screen.findByLabelText("You message");
  expect(within(message).queryByText("No response")).toBeNull();
  expect(within(message).getByText("Notes")).not.toBeNull();
});

it("colors mentions by member and adds a face when members share a color", async () => {
  const paint = (profile: AgentProfile, body: string): AgentProfile => ({
    ...profile,
    appearance: { ...defaultAppearance(), colors: { body } },
  });

  const draw = async (implementerColor: string) => {
    const { unmount } = render(
      <TeamChat
        team={summary}
        profiles={[paint(implementer, implementerColor), paint(reviewer, "#ffca58")]}
        revision={0}
      />,
    );

    const user = await screen.findByLabelText("You message");
    const mention = user.querySelector<HTMLElement>(`a[href="mention:${reviewer.id}"]`)!;

    const result = {
      color: mention.style.getPropertyValue("--member-color"),
      face: mention.querySelector(".viber-avatar") !== null,
    };

    unmount();
    return result;
  };

  expect(await draw("#3797ea")).toEqual({ color: "#ffca58", face: false });
  expect(await draw("#ffcb5a")).toEqual({ color: "#ffca58", face: true });
});

it("opens the mention picker from the composer button", async () => {
  renderChat();

  await screen.findByLabelText("You message");
  fireEvent.click(screen.getByRole("button", { name: "Mention a Viber" }));

  expect(screen.getAllByRole("option")).toHaveLength(2);
});

it("lists every member's schedules with their owner in the collapsible members panel", async () => {
  rpc.mockImplementation((method: string, params: { profile_id?: string }) =>
    Promise.resolve(
      method === "providers.detect"
        ? []
        : method !== "viber.schedule.list"
          ? detail
          : params.profile_id === reviewer.id
            ? [
                {
                  id: "schedule",
                  name: "Morning triage",
                  instructions: "Triage.",
                  task: { kind: "reminder" },
                  cadence: { kind: "interval", minutes: 30 },
                  timezone: "UTC",
                  error: null,
                  last_run_at: null,
                  next_run_at: null,
                  status: "paused",
                },
              ]
            : [],
    ),
  );

  render(<TeamChat team={summary} profiles={[implementer, reviewer]} revision={0} membersOpen />);

  const schedule = (await screen.findByText("Morning triage")).closest("li")!;
  expect(schedule.textContent).toContain("Reviewer · Every 30 min");

  const controlled = document.getElementById("team-members-panel");
  expect(controlled).not.toBeNull();

  const toggle = screen.getByRole("button", { name: "Collapse schedules" });
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
});

it("loads earlier messages when the feed is bounded", async () => {
  rpc.mockResolvedValue({ ...detail, has_more: true });
  renderChat();
  fireEvent.click(await screen.findByRole("button", { name: "Load earlier messages" }));

  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith("viber.team.get", { team_id: teamId, limit: 200 }),
  );
});

it("stops loading earlier messages at the request limit", async () => {
  rpc.mockResolvedValue({ ...detail, has_more: true });
  renderChat();

  for (let limit = 200; limit <= 10_000; limit += 100) {
    fireEvent.click(await screen.findByRole("button", { name: "Load earlier messages" }));

    await waitFor(() =>
      expect(rpc).toHaveBeenCalledWith("viber.team.get", { team_id: teamId, limit }),
    );
  }

  expect(screen.queryByRole("button", { name: "Load earlier messages" })).toBeNull();
});

it("hides schedules from a previous roster until the new roster loads", async () => {
  rpc.mockImplementation((_method: string, { profile_id }: { profile_id: string }) =>
    profile_id === planner.id
      ? new Promise(() => {})
      : Promise.resolve([
          {
            id: profile_id,
            name: "Previous schedule",
            instructions: "Check.",
            task: { kind: "reminder" },
            cadence: { kind: "interval", minutes: 30 },
            timezone: "UTC",
            error: null,
            next_run_at: null,
            status: "paused",
          },
        ]),
  );

  const view = render(<ViberSchedules profileIds={[reviewer.id]} revision={0} />);
  await screen.findByText("Previous schedule");

  view.rerender(<ViberSchedules profileIds={[reviewer.id]} revision={1} />);
  expect(screen.queryByText("Previous schedule")).not.toBeNull();

  view.rerender(<ViberSchedules profileIds={[planner.id]} revision={1} />);
  expect(screen.queryByText("Previous schedule")).toBeNull();
});

it("shows a schedule run waiting for approval instead of running", async () => {
  rpc.mockResolvedValue([
    {
      id: "build",
      name: "Nightly build",
      instructions: "Run the build.",
      task: { kind: "instruction", access: "workspace-write" },
      cadence: { kind: "interval", minutes: 30 },
      timezone: "UTC",
      error: null,
      last_run_at: null,
      next_run_at: Date.now(),
      status: "active",
      running: true,
      awaiting_approval: true,
    },
  ]);

  render(<ViberSchedules profileIds={[reviewer.id]} revision={0} />);
  const schedule = (await screen.findByText("Nightly build")).closest("li")!;
  expect(schedule.textContent).toContain("Needs approval");
  expect(schedule.textContent).toContain("Every 30 min · Can edit");

  expect(schedule.textContent).toContain(
    "Waiting for your answer to a permission request in chat.",
  );

  expect(schedule.textContent).not.toContain("Running");
});

it("confirms before discarding team edits and closes an unchanged form immediately", () => {
  const close = vi.fn();

  render(
    <CreateViberDialog
      profile={{ ...implementer, revision: 0 }}
      profiles={[implementer, reviewer]}
      close={close}
      saved={() => {}}
      initialTab="team"
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "Close create team dialog" }));
  expect(close).toHaveBeenCalledTimes(1);

  fireEvent.change(screen.getByPlaceholderText("Team name"), { target: { value: "Draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Close create team dialog" }));
  expect(close).toHaveBeenCalledTimes(1);
  expect(screen.getByText("Discard unsaved changes?")).not.toBeNull();
});

it("assigns a Chief of Staff and clears the choice when that member is removed", async () => {
  rpc.mockResolvedValue(summary);

  render(
    <CreateTeamForm
      team={{ ...summary, chief_id: reviewer.id }}
      profiles={[implementer, reviewer, { ...planner, id: testProfileIds.implementer }]}
      saved={() => {}}
      close={() => {}}
    />,
  );

  const save = async () => {
    rpc.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Save Team" }));
    await waitFor(() => expect(rpc).toHaveBeenCalledOnce());
    return (defined(rpc.mock.calls[0], "team save call")[1] as { chief_id: string | null })
      .chief_id;
  };

  expect(await save()).toBe(reviewer.id);

  const chief = screen.getByRole("combobox", { name: /Chief of Staff/ });
  fireEvent.click(chief);
  expect(screen.queryByRole("option", { name: /Planner/ })).toBeNull();
  fireEvent.click(screen.getByRole("option", { name: /Implementer/ }));
  expect(await save()).toBe(implementer.id);

  fireEvent.click(screen.getByRole("checkbox", { name: "Planner" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Implementer" }));
  expect(await save()).toBeNull();
});

it("marks the Chief of Staff and saves a member's model from the panel", async () => {
  const providers: Partial<ProviderDetection>[] = [
    {
      provider: "codex",
      connected: true,
      models: [
        {
          id: "gpt-team",
          label: "GPT Team",
          supportedEfforts: ["high"],
          isDefault: false,
        },
      ],
    },
  ];

  rpc.mockImplementation((method: string) =>
    Promise.resolve(method === "providers.detect" ? providers : []),
  );

  render(
    <TeamMembersPanel
      team={{ ...summary, chief_id: reviewer.id }}
      profiles={[implementer, reviewer]}
    />,
  );

  const chief = screen.getByText("Chief of Staff").closest("li")!;
  expect(chief.textContent).toContain("Reviewer");
  within(chief).getByRole("button", { name: "Open Reviewer computer, Chief of Staff" });
  screen.getByRole("button", { name: "Open Implementer computer" });

  const group = screen.getByRole("group", { name: "Implementer model" });
  expect(group.textContent).toContain("Follows Implementer's chat");
  const model = within(group);
  fireEvent.click(model.getByRole("combobox", { name: /Model/ }));
  fireEvent.click(await screen.findByRole("option", { name: /Team/ }));
  fireEvent.pointerDown(document.body);

  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith("viber.team.model", {
      team_id: summary.id,
      profile_id: implementer.id,
      selection: expect.objectContaining({ provider: "codex", model: "gpt-team" }),
    }),
  );

  expect(rpc.mock.calls.some(([method]) => method === "profile.save")).toBe(false);
});

it("renders team permission requests, responds, refreshes on permissions.changed, and sends selected permission_mode", async () => {
  let listener: ((event: { event: string; session_id?: string }) => void) | undefined;
  let requests = [
    {
      id: "team-perm-1",
      session_id: "team-session-1",
      team_id: teamId,
      run_id: "team-run-1",
      tool: "bash",
      kind: "command",
      command: "git status",
      cwd: "/workspace/team",
      paths: [],
      summary: "Check git status",
      created_at: "2026-01-02T10:02:00.000Z",
    },
  ];

  rpc.mockImplementation(async (method: string) => {
    if (method === "viber.team.get" || method === "viber.team.send") {
      return detail;
    }

    if (method === "viber.team.permission.list") {
      return requests;
    }

    if (method === "viber.team.permission.respond") {
      requests = [];
      return { ok: true };
    }

    return null;
  });

  Object.defineProperty(window, "vibestar", {
    configurable: true,
    value: {
      rpc,
      subscribe: async (cb: typeof listener) => {
        listener = cb;
        return () => {};
      },
    },
  });

  renderChat();

  await screen.findByRole("region", { name: "Permission request: bash" });
  fireEvent.click(screen.getByRole("button", { name: "Allow for this session" }));

  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith("viber.team.permission.respond", {
      team_id: teamId,
      request_id: "team-perm-1",
      decision: "allow_session",
    }),
  );

  await waitFor(() =>
    expect(screen.queryByRole("region", { name: "Permission request: bash" })).toBeNull(),
  );

  requests = [
    {
      id: "team-perm-2",
      session_id: "team-session-1",
      team_id: teamId,
      run_id: "team-run-2",
      tool: "bash",
      kind: "command",
      command: "ls",
      cwd: "/workspace/team",
      paths: [],
      summary: "List files",
      created_at: "2026-01-02T10:03:00.000Z",
    },
  ];

  act(() => {
    listener?.({ event: "permissions.changed", session_id: teamId });
  });

  await screen.findByRole("region", { name: "Permission request: bash" });

  fireEvent.click(screen.getByRole("button", { name: "Permissions" }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: /Full access/ }));

  const field = screen.getByRole("textbox", { name: "Message Product Team" });
  setComposerValue(field, "Ship it");
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));

  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith(
      "viber.team.send",
      expect.objectContaining({
        team_id: teamId,
        content: "Ship it",
        permission_mode: "full",
      }),
    ),
  );
});
