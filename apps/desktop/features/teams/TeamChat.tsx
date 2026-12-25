import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
} from "react";
import { ArrowLeft, Check, CircleUserRound, Copy, CornerUpLeft, Square, X } from "lucide-react";

import type { ComputerStatus } from "../../../core/computers/contracts";
import type { AgentProfile } from "../../../core/vibers/contracts";
import {
  teamMessageLimit,
  teamMessagePageSize,
  type TeamDetail,
  type TeamMessage,
  type TeamSummary,
} from "../../../core/teams/contracts";
import { Button } from "../../components/ui/button";
import { ResizeHandle } from "../../components/ui/ResizeHandle";
import { errorMessage, rpc } from "../../lib/api";
import { getTaskView, updateTaskView } from "../chat/drafts";
import { usePaneSize } from "../../hooks/usePaneSize";
import { AgentResponse } from "../chat/AgentResponse";
import { ChatSurface } from "../chat/ChatSurface";
import { Composer, composerContent, composerMentions } from "../chat/Composer";
import { RunError } from "../chat/RunError";
import { ComputerPanel } from "../computer/ComputerPanel";
import { ComputerSignIn } from "../computer/ComputerSignIn";
import { PermissionCard } from "../permissions/PermissionCard";
import { SecretCard } from "../secrets/SecretCard";
import { PermissionModePicker } from "../permissions/PermissionModePicker";
import { usePermissionRequests } from "../permissions/usePermissionRequests";
import {
  defaultPermissionMode,
  type PermissionMode,
} from "../../../core/execution/permissions/contracts";
import { ViberProfileAvatar } from "../vibers/appearance/ViberAvatar";
import { TeamMembersPanel } from "./TeamMembersPanel";
import type { Settings } from "../../../core/domain";
import { TeamWelcome } from "./TeamWelcome";
import { useTeamDetail } from "./useTeams";
import {
  markTeamMentions,
  resolveTeamMembers,
  splitTeamAttachments,
  teamActivityStatus,
  teamMemberColors,
  teamMessagePreview,
  type ResolvedTeamMember,
} from "./team-utils";

const messageTime = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const messageDate = new Intl.DateTimeFormat(undefined, { dateStyle: "short" });
const groupWindow = 5 * 60 * 1000;

const messageStamp = (createdAt: string) => {
  const date = new Date(createdAt);
  if (!Number.isFinite(date.getTime())) {
    return "";
  }

  return (date.toDateString() === new Date().toDateString() ? messageTime : messageDate).format(
    date,
  );
};

const isActive = (message: TeamMessage) =>
  message.status === "queued" || message.status === "running";

export const TeamChat = ({
  team,
  profiles,
  revision,
  membersOpen = false,
  membersMaxWidth = 720,
  onActivity,
  computerSupported = false,
  computerStatus,
  computerReset,
  closeComputerPanel,
  settings,
}: {
  team: TeamSummary;
  profiles: AgentProfile[];
  revision: number;
  membersOpen?: boolean;
  membersMaxWidth?: number;
  onActivity?: (activity?: string) => void;
  computerSupported?: boolean;
  computerStatus?: ComputerStatus;
  computerReset?: () => Promise<void>;
  closeComputerPanel?: () => void;
  settings?: Settings;
}) => {
  const id = `team:${team.id}`;
  const [messageLimit, setMessageLimit] = useState(teamMessagePageSize);
  const { detail, error, refresh } = useTeamDetail(team.id, revision, messageLimit);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [actionError, setActionError] = useState("");
  const [selectedPermissionMode, setSelectedPermissionMode] = useState<PermissionMode>();
  const [replyTo, setReplyTo] = useState<TeamMessage>();
  const [copied, setCopied] = useState<string>();
  const [highlighted, setHighlighted] = useState<string>();
  const [openMember, setOpenMember] = useState<ResolvedTeamMember>();
  const [membersWidth, setMembersWidth] = usePaneSize("teamMembersWidth", () => 400, 320, 720);
  const visibleMembersWidth = Math.min(membersWidth, membersMaxWidth);
  const sendingRequest = useRef(false);
  const cancelling = useRef(false);

  const teamSummary = detail?.team ?? team;

  const permissionMode =
    selectedPermissionMode ?? settings?.default_permission_mode ?? defaultPermissionMode;

  const {
    requests: permissionRequests,
    error: permissionError,
    respond: respondPermission,
  } = usePermissionRequests({
    listMethod: "viber.team.permission.list",
    respondMethod: "viber.team.permission.respond",
    scope: { team_id: team.id },
    scopeId: team.id,
    enabled: Boolean(detail),
    revision,
    onResponded: () => void refresh(),
  });

  const activity = teamActivityStatus(detail);

  const activeMessages = useMemo(
    () => (detail?.messages ?? []).filter(isActive),
    [detail?.messages],
  );

  const messagesById = useMemo(
    () => new Map((detail?.messages ?? []).map((message) => [message.id, message])),
    [detail?.messages],
  );

  const groups = useMemo(() => {
    let previous: TeamMessage | undefined;

    return (detail?.messages ?? []).map((message) => {
      const previousTime = previous ? new Date(previous.created_at).getTime() : Number.NaN;
      const time = new Date(message.created_at).getTime();

      const grouped = Boolean(
        previous &&
        !message.reply_to_id &&
        previous.profile_id === message.profile_id &&
        Number.isFinite(previousTime) &&
        Number.isFinite(time) &&
        time - previousTime <= groupWindow,
      );

      // A reply to the message directly above needs no quote to show what it answers.
      const adjacentReply = Boolean(previous && message.reply_to_id === previous.id);
      previous = message;

      return { message, grouped, adjacentReply };
    });
  }, [detail?.messages]);

  useEffect(() => {
    onActivity?.(activity);
    return () => onActivity?.(undefined);
  }, [activity, onActivity]);

  useEffect(() => {
    if (!membersOpen) {
      setOpenMember(undefined);
    }
  }, [membersOpen]);

  useEffect(() => {
    if (!copied) {
      return;
    }

    const timer = setTimeout(() => setCopied(undefined), 1600);
    return () => clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    if (!highlighted) {
      return;
    }

    const timer = setTimeout(() => setHighlighted(undefined), 1400);
    return () => clearTimeout(timer);
  }, [highlighted]);

  const { participants } = teamSummary;

  const memberColors = useMemo(
    () => teamMemberColors(resolveTeamMembers({ participants }, profiles)),
    [participants, profiles],
  );

  const colorStyle = (profileId: string | null) => {
    const color = profileId && memberColors.get(profileId)?.color;
    return color ? ({ "--member-color": color } as CSSProperties) : undefined;
  };

  const MentionLink = useMemo(() => {
    const Link = ({ href, children }: ComponentProps<"a">) => {
      if (!href?.startsWith("mention:")) {
        return <a href={href}>{children}</a>;
      }

      const member = memberColors.get(href.slice("mention:".length));

      return (
        <a
          href={href}
          style={member && ({ "--member-color": member.color } as CSSProperties)}
          onClick={(event) => event.preventDefault()}
        >
          {member?.shared && <ViberProfileAvatar profile={member.profile} />}
          {children}
        </a>
      );
    };

    return Link;
  }, [memberColors]);

  const mentionOptions = resolveTeamMembers(teamSummary, profiles).flatMap(
    ({ profile_id, profile, name }) =>
      profile
        ? [
            {
              id: profile_id,
              label: name,
              color: memberColors.get(profile_id)?.color,
              description: profile.description || "Viber",
              icon: <ViberProfileAvatar profile={profile} className="size-6" />,
            },
          ]
        : [],
  );

  const send = async () => {
    if (sendingRequest.current) {
      return;
    }

    const current = getTaskView(id);
    const content = composerContent(current);
    const mentions = composerMentions(current);
    const replyId = replyTo?.id ?? null;

    if (!content.trim() || content.length > 32000) {
      return;
    }

    const signature = JSON.stringify({
      team_id: team.id,
      content,
      reply_to_id: replyId,
      mentions,
      ...(selectedPermissionMode ? { permission_mode: selectedPermissionMode } : {}),
    });

    const previous = current.messageRequest;

    const request =
      previous?.signature === signature ? previous : { signature, id: crypto.randomUUID() };

    const submitted = {
      draft: current.draft,
      draftContext: current.draftContext,
      draftMentions: current.draftMentions,
      replyId,
      request,
    };

    sendingRequest.current = true;
    setSending(true);
    setActionError("");
    updateTaskView(id, { messageRequest: request });
    try {
      await rpc<TeamDetail>("viber.team.send", {
        team_id: team.id,
        request_id: request.id,
        content,
        reply_to_id: replyId,
        mentions,
        ...(selectedPermissionMode ? { permission_mode: selectedPermissionMode } : {}),
      });

      const latest = getTaskView(id);

      const update: {
        draft?: string;
        draftContext?: typeof latest.draftContext;
        draftMentions?: typeof latest.draftMentions;
        messageRequest?: typeof latest.messageRequest;
      } = {};

      if (latest.draft === submitted.draft && latest.draftMentions === submitted.draftMentions) {
        update.draft = "";
        update.draftMentions = [];
      }

      if (latest.draftContext === submitted.draftContext) {
        update.draftContext = [];
      }

      if (latest.messageRequest?.id === submitted.request.id) {
        update.messageRequest = null;
      }

      if (Object.keys(update).length) {
        updateTaskView(id, update);
      }

      await refresh();
      setReplyTo((selected) => (selected?.id === submitted.replyId ? undefined : selected));
    } catch (reason) {
      setActionError(errorMessage(reason));
    } finally {
      sendingRequest.current = false;
      setSending(false);
    }
  };

  const cancelMessages = async (messageIds: string[]) => {
    if (cancelling.current || messageIds.length === 0) {
      return;
    }

    cancelling.current = true;
    setStopping(true);
    setActionError("");
    try {
      for (const messageId of messageIds) {
        await rpc<TeamDetail>("viber.team.cancel", {
          team_id: team.id,
          message_id: messageId,
        });
      }

      await refresh();
    } catch (reason) {
      setActionError(errorMessage(reason));
    } finally {
      cancelling.current = false;
      setStopping(false);
    }
  };

  const scrollToMessage = (messageId: string) => {
    const element = document.getElementById(`team-message-${messageId}`);
    if (!element) {
      return;
    }

    element.scrollIntoView?.({ behavior: "smooth", block: "center" });
    setHighlighted(messageId);
  };

  const profileFor = (profileId: string | null) =>
    profileId ? profiles.find((profile) => profile.id === profileId) : undefined;

  const renderMessage = ({
    message,
    grouped,
    adjacentReply,
  }: {
    message: TeamMessage;
    grouped: boolean;
    adjacentReply: boolean;
  }) => {
    const profile = profileFor(message.profile_id);
    const reply = message.reply_to_id ? messagesById.get(message.reply_to_id) : undefined;
    const { body, attachments } = splitTeamAttachments(message.content);
    const marked = markTeamMentions(body ?? "", message.mentions);
    const failed = message.status === "failed";
    const active = isActive(message);

    return (
      <article
        id={`team-message-${message.id}`}
        key={message.id}
        className={`team-message-group${grouped ? " team-message-continuation" : ""}${highlighted === message.id ? " team-message-highlight" : ""}`}
        data-message-id={message.id}
        data-state={message.status}
        aria-label={`${message.sender_name} message`}
      >
        {message.reply_to_id && !adjacentReply && (
          <button
            type="button"
            className="team-reply-preview"
            aria-label={`Reply to ${reply?.sender_name ?? "an earlier message"}`}
            onClick={() => scrollToMessage(message.reply_to_id!)}
          >
            <strong style={colorStyle(reply?.profile_id ?? null)}>
              {reply?.sender_name ?? "Earlier message"}
            </strong>
            <span aria-hidden="true">—</span>
            <small>
              {reply
                ? teamMessagePreview(reply.content, 160) || "Message unavailable"
                : "Message unavailable"}
            </small>
          </button>
        )}

        <span className="team-message-avatar" aria-hidden="true">
          {profile ? (
            <ViberProfileAvatar profile={profile} />
          ) : message.profile_id ? (
            <span className="team-message-initial">
              {message.sender_name.slice(0, 1).toUpperCase()}
            </span>
          ) : (
            <CircleUserRound size={27} strokeWidth={1.6} />
          )}
        </span>

        <div className="team-message-main">
          {!grouped && (
            <header className="team-message-heading">
              <strong style={colorStyle(message.profile_id)}>{message.sender_name}</strong>
              <time
                dateTime={message.created_at}
                title={new Date(message.created_at).toLocaleString()}
              >
                {messageStamp(message.created_at)}
              </time>
            </header>
          )}

          <div className="team-message-body">
            {marked.trim() ? (
              <AgentResponse
                text={marked}
                MentionLink={message.mentions.length > 0 ? MentionLink : undefined}
              />
            ) : active ? (
              <span className="team-message-pending" role="status">
                <span className="typing-dots" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </span>
                {message.status === "queued"
                  ? "Queued"
                  : message.activity === "working"
                    ? "Working"
                    : message.activity === "typing"
                      ? "Typing"
                      : "Starting"}
              </span>
            ) : message.status === "cancelled" ? (
              <span className="text-ink-muted">Cancelled</span>
            ) : failed || attachments.length > 0 ? null : (
              <span className="text-ink-muted">No response</span>
            )}
          </div>

          {attachments.length > 0 && (
            <div className="team-message-attachments" aria-label="Attached context">
              {attachments.map((attachment, index) => (
                <details key={`${message.id}-attachment-${index}`} className="team-attachment">
                  <summary>{attachment.label || "Attached context"}</summary>
                  <pre>{attachment.text}</pre>
                </details>
              ))}
            </div>
          )}

          {failed && <RunError error={message.error || "This team response failed."} />}
          {message.status === "completed" && message.error && (
            <p className="subtle" role="status">
              {message.error}
            </p>
          )}

          <div className="team-message-actions">
            <Button
              size="icon"
              variant="ghost"
              aria-label={copied === message.id ? "Message copied" : "Copy message"}
              title="Copy message"
              onClick={() => {
                void navigator.clipboard
                  .writeText(message.content)
                  .then(() => {
                    setActionError("");
                    setCopied(message.id);
                  })
                  .catch(() => setActionError("Could not copy this message."));
              }}
            >
              {copied === message.id ? <Check size={15} /> : <Copy size={15} />}
            </Button>
            <Button
              size="icon"
              variant="ghost"
              aria-label="Reply to message"
              title="Reply"
              onClick={() => setReplyTo(message)}
            >
              <CornerUpLeft size={15} />
            </Button>
            {active && (
              <Button
                size="icon"
                variant="ghost"
                aria-label="Cancel message"
                title="Cancel message"
                disabled={stopping}
                onClick={() => void cancelMessages([message.id])}
              >
                <Square size={14} />
              </Button>
            )}
          </div>
        </div>
      </article>
    );
  };

  return (
    <section
      className="viber-chat-page team-chat-page flex flex-1 flex-col min-h-0 min-w-[260px] chat-workspace"
      aria-label={`Team ${teamSummary.name}`}
    >
      <div className="flex flex-1 min-h-0 min-w-0">
        <ChatSurface
          id={id}
          revision={revision}
          conversation={
            <>
              {!detail ? (
                <p role="status" className="px-1.5 py-3 text-[12px] text-ink-muted">
                  {error ? "" : "Opening team…"}
                </p>
              ) : groups.length === 0 ? (
                <TeamWelcome team={teamSummary} profiles={profiles} />
              ) : (
                <>
                  {detail.has_more && messageLimit < teamMessageLimit && (
                    <Button
                      className="self-center"
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        setMessageLimit((limit) =>
                          Math.min(limit + teamMessagePageSize, teamMessageLimit),
                        )
                      }
                    >
                      Load earlier messages
                    </Button>
                  )}
                  {groups.map(renderMessage)}
                </>
              )}
              {detail?.user_actions?.map((action) => {
                const scope = { team_id: team.id, action_id: action.id };
                return (
                  <ComputerSignIn
                    key={action.id}
                    action={action}
                    closeComputerPanel={closeComputerPanel}
                    activate={() => rpc("viber.team.userAction.takeControl", scope)}
                    resolve={(dismiss) =>
                      rpc("viber.team.userAction.resolve", { ...scope, dismiss })
                    }
                    refresh={() => void refresh()}
                  />
                );
              })}
              {permissionRequests.map((request) => (
                <PermissionCard
                  key={request.id}
                  request={request}
                  respond={(decision) => respondPermission(request.id, decision)}
                />
              ))}
              {detail?.secret_requests?.map((request) => (
                <SecretCard
                  key={request.id}
                  request={request}
                  respond={async (secret) => {
                    await rpc("viber.team.secret.respond", {
                      team_id: team.id,
                      request_id: request.id,
                      ...(secret === undefined ? {} : { secret }),
                    });

                    void refresh();
                  }}
                />
              ))}
              {permissionError && <RunError error={permissionError} />}
              {error && <RunError error={error} />}
              {actionError && <RunError error={actionError} />}
            </>
          }
          composer={
            <>
              {replyTo && (
                <div className="team-reply-banner" role="status">
                  <CornerUpLeft size={14} aria-hidden="true" />
                  <span className="min-w-0 flex-1">
                    <strong>Replying to {replyTo.sender_name}</strong>
                    <small>{teamMessagePreview(replyTo.content, 140)}</small>
                  </span>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label="Cancel reply"
                    onClick={() => setReplyTo(undefined)}
                  >
                    <X size={14} />
                  </Button>
                </div>
              )}
              <Composer
                compact
                id={id}
                label={`Message ${teamSummary.name}`}
                placeholder={`Message ${teamSummary.name}…`}
                sendLabel="Send message"
                onSend={() => void send()}
                context={[
                  {
                    label: "Text",
                    input: "Context text",
                    load: async (text) => ({ label: "Attached text", text }),
                  },
                ]}
                mentions={mentionOptions}
                allowSendWithStop
                busy={sending}
                disabled={!detail}
                permissions={
                  <PermissionModePicker
                    value={permissionMode}
                    disabled={!detail || sending || activeMessages.length > 0 || stopping}
                    disabledReason={
                      !detail
                        ? "Loading team…"
                        : "Permissions can’t be changed while a team turn is in progress."
                    }
                    onChange={setSelectedPermissionMode}
                  />
                }
                stop={
                  activeMessages.length > 0 && !stopping
                    ? () => void cancelMessages(activeMessages.map((message) => message.id))
                    : undefined
                }
                hint="Messages and mentions are shared with the whole team."
              />
            </>
          }
        />

        {membersOpen && (
          <>
            <ResizeHandle
              label="Resize team members panel"
              value={visibleMembersWidth}
              onChange={setMembersWidth}
              min={320}
              max={membersMaxWidth}
              reverse
            />
            <div
              id="team-members-panel"
              className="team-members-lane min-h-0 max-w-[70vw] shrink-0 border-l border-l-border-default"
              style={{ width: visibleMembersWidth }}
            >
              {openMember ? (
                <div className="flex h-full min-h-0 flex-col">
                  <header className="flex shrink-0 items-center gap-2 border-b border-b-border-default px-3 py-2">
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      aria-label="Back to team members"
                      title="Back to team members"
                      onClick={() => setOpenMember(undefined)}
                    >
                      <ArrowLeft size={15} />
                    </Button>
                    <span className="min-w-0 truncate text-sm font-semibold">
                      {openMember.name}
                    </span>
                  </header>
                  <div className="min-h-0 flex-1 overflow-hidden">
                    <ComputerPanel
                      supported={computerSupported}
                      status={computerStatus}
                      reset={computerReset}
                      profileId={openMember.profile_id}
                      teamId={team.id}
                      revision={revision}
                    />
                  </div>
                </div>
              ) : (
                <TeamMembersPanel
                  revision={revision}
                  detail={detail}
                  team={teamSummary}
                  profiles={profiles}
                  onOpenMember={setOpenMember}
                  providerPreferences={settings}
                />
              )}
            </div>
          </>
        )}
      </div>
    </section>
  );
};
