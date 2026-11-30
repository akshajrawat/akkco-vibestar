import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, CornerUpLeft, Square, UserRound, X } from "lucide-react";

import type { ComputerStatus } from "../../../core/computers/contracts";
import type { AgentProfile } from "../../../core/vibers/contracts";
import type { TeamDetail, TeamMessage, TeamSummary } from "../../../core/teams/contracts";
import { Button } from "../../components/ui/button";
import { errorMessage, rpc } from "../../lib/api";
import { getTaskView, updateTaskView } from "../../lib/taskView";
import { AgentResponse } from "../chat/AgentResponse";
import { AgentTimeline } from "../chat/AgentTimeline";
import { ChatSurface } from "../chat/ChatSurface";
import { Composer, composerContent, composerMentions } from "../chat/Composer";
import { RunError } from "../chat/RunError";
import { ViberFace } from "../vibers/ViberFace";
import { TeamMembersPanel } from "./TeamMembersPanel";
import { useTeamDetail } from "./useTeams";
import {
  markTeamMentions,
  resolveTeamMembers,
  splitTeamAttachments,
  teamActivityStatus,
  teamMessagePreview,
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
  onActivity,
  onEditTeam,
  computerSupported = false,
  computerStatus,
  computerReset,
}: {
  team: TeamSummary;
  profiles: AgentProfile[];
  revision: number;
  membersOpen?: boolean;
  onActivity?: (activity?: string) => void;
  onEditTeam?: () => void;
  computerSupported?: boolean;
  computerStatus?: ComputerStatus;
  computerReset?: () => Promise<void>;
}) => {
  const id = `team:${team.id}`;
  const { detail, error, refresh, apply } = useTeamDetail(team.id, revision);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [actionError, setActionError] = useState("");
  const [replyTo, setReplyTo] = useState<TeamMessage>();
  const [copied, setCopied] = useState<string>();
  const [highlighted, setHighlighted] = useState<string>();
  const sendingRequest = useRef(false);
  const cancelling = useRef(false);

  const teamSummary = detail?.team ?? team;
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

      previous = message;

      return { message, grouped };
    });
  }, [detail?.messages]);

  useEffect(() => {
    onActivity?.(activity);
    return () => onActivity?.(undefined);
  }, [activity, onActivity]);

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

  const mentionOptions = resolveTeamMembers(teamSummary, profiles).flatMap(
    ({ profile_id, profile, name }) =>
      profile
        ? [
            {
              id: profile_id,
              label: name,
              description: profile.description || "Viber",
              icon: <ViberFace profile={profile} className="size-6" />,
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
      const next = await rpc<TeamDetail>("viber.team.send", {
        team_id: team.id,
        request_id: request.id,
        content,
        reply_to_id: replyId,
        mentions,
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

      apply(next);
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
      let latest: TeamDetail | undefined;
      for (const messageId of messageIds) {
        latest = await rpc<TeamDetail>("viber.team.cancel", {
          team_id: team.id,
          message_id: messageId,
        });
      }

      if (latest) {
        apply(latest);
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

  const renderRunActivity = (message: TeamMessage) => {
    if (!message.run_id || !detail) {
      return null;
    }

    const run = detail.runs.find((candidate) => candidate.id === message.run_id);

    const events = detail.events.filter(
      (event) => event.run_id === message.run_id && event.kind !== "message",
    );

    if (!run || events.length === 0) {
      return null;
    }

    return (
      <div className="team-run-activity">
        <AgentTimeline runs={[{ ...run, output: null }]} events={events} />
      </div>
    );
  };

  const renderMessage = ({ message, grouped }: { message: TeamMessage; grouped: boolean }) => {
    const profile = profileFor(message.profile_id);
    const reply = message.reply_to_id ? messagesById.get(message.reply_to_id) : undefined;
    const { body, attachments } = splitTeamAttachments(message.content);
    const marked = markTeamMentions(body, message.mentions);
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
        <span className="team-message-avatar" aria-hidden="true">
          {profile ? (
            <ViberFace profile={profile} />
          ) : message.profile_id ? (
            <span className="team-message-initial">
              {message.sender_name.slice(0, 1).toUpperCase()}
            </span>
          ) : (
            <UserRound size={17} />
          )}
        </span>

        <div className="team-message-main">
          {!grouped && (
            <header className="team-message-heading">
              <strong>{message.sender_name}</strong>
              <time
                dateTime={message.created_at}
                title={new Date(message.created_at).toLocaleString()}
              >
                {messageStamp(message.created_at)}
              </time>
            </header>
          )}

          {message.reply_to_id && (
            <button
              type="button"
              className="team-reply-preview"
              aria-label={`Reply to ${reply?.sender_name ?? "an earlier message"}`}
              onClick={() => scrollToMessage(message.reply_to_id!)}
            >
              <CornerUpLeft size={13} aria-hidden="true" />
              <span className="min-w-0">
                <strong>{reply?.sender_name ?? "Earlier message"}</strong>
                <small>
                  {reply
                    ? teamMessagePreview(reply.content, 120) || "Message unavailable"
                    : "Message unavailable"}
                </small>
              </span>
            </button>
          )}

          <div
            className="team-message-body"
            onClick={(event) => {
              if ((event.target as HTMLElement).closest('a[href^="mention:"]')) {
                event.preventDefault();
              }
            }}
          >
            {marked.trim() ? (
              <AgentResponse text={marked} allowMentions={message.mentions.length > 0} />
            ) : message.status === "running" ? (
              <span
                className="working-shimmer inline-block text-ink-secondary animate-[working-shine_2s_linear_infinite] [@media(prefers-reduced-motion:reduce)]:animate-[none]"
                role="status"
              >
                {message.activity === "working"
                  ? "Working…"
                  : message.activity === "typing"
                    ? "Typing…"
                    : "Starting…"}
              </span>
            ) : message.status === "queued" ? (
              <span className="text-ink-muted" role="status">
                Queued…
              </span>
            ) : message.status === "cancelled" ? (
              <span className="text-ink-muted">Cancelled</span>
            ) : attachments.length > 0 ? null : (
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

          {renderRunActivity(message)}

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
      <div className="flex flex-1 min-h-0">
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
                <div className="team-welcome">
                  <h2>{teamSummary.name}</h2>
                  {teamSummary.description && <p>{teamSummary.description}</p>}
                  <p>
                    {profiles.length > 0
                      ? "Start the conversation, then mention Vibers with @ to bring them in."
                      : "Start the conversation once you have created a Viber."}
                  </p>
                </div>
              ) : (
                groups.map(renderMessage)
              )}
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
                placeholder={
                  profiles.length > 0
                    ? "Message the team. Use @ to mention a Viber…"
                    : "Message the team…"
                }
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
                stop={
                  activeMessages.length > 0 && !stopping
                    ? () => void cancelMessages(activeMessages.map((message) => message.id))
                    : undefined
                }
                model={
                  <span
                    className="text-[11px] text-ink-muted"
                    title="Each Viber uses its own model"
                  >
                    Team
                  </span>
                }
                hint="Messages and mentions are shared with the whole team."
              />
            </>
          }
        />

        {membersOpen && (
          <div className="team-members-lane min-h-0 w-[280px] max-w-[45vw] shrink-0 border-l border-l-border-default">
            <TeamMembersPanel
              detail={detail}
              team={teamSummary}
              profiles={profiles}
              onEditTeam={onEditTeam}
              computer={{
                supported: computerSupported,
                status: computerStatus,
                reset: computerReset,
              }}
            />
          </div>
        )}
      </div>
    </section>
  );
};
