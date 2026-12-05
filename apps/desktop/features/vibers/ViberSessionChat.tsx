import { ViberGreeting } from "./ViberGreeting";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowRight, ArrowRightLeft } from "lucide-react";

import {
  continueLabel,
  pendingViberMessage,
  threadContextUsage,
  type ViberMessage,
  type AgentProfile,
  type ViberSessionDetail,
} from "../../../core/vibers/contracts";
import type { AgentEvent, Run, Settings } from "../../lib/types";
import { rpc, errorMessage } from "../../lib/api";
import { getTaskView, useTaskView, updateTaskView } from "../../lib/taskView";
import { Button } from "../../components/ui/button";
import { ProviderIcon } from "../../components/ui/ProviderIcon";
import { Composer, composerContent } from "../chat/Composer";
import { ChatSurface } from "../chat/ChatSurface";
import { AgentTimeline } from "../chat/AgentTimeline";
import { RunError } from "../chat/RunError";
import { modelName, ViberModelPicker } from "./ViberModelPicker";
import { ContextMeter, contextModelLabel } from "./ContextMeter";
import { SelectionNotice } from "../chat/SelectionNotice";
import { WaitingBanner } from "./WaitingBanner";
import { ViberProfileAvatar } from "./ViberAvatar";
import { viberMessageStyle } from "./messageColor";
import { SharedWorkspaceDialog } from "./SharedWorkspaceDialog";
import { useProviders } from "../../hooks/useWorkspace";
import {
  providerDisabledError,
  providerNames,
  selectionError,
} from "../../../core/execution/providers/contracts";

type SessionDetail = ViberSessionDetail & {
  runs: (Run & { context_recovery?: number | null })[];
  events: AgentEvent[];
  user_actions?: { id: string; hostname: string; initiating_hostname?: string }[];
};

export const ViberSessionChat = (props: {
  sessionId: string;
  profile: AgentProfile;
  profiles?: AgentProfile[];
  revision: number;
  computerSupported?: boolean;
  settings?: Settings;
  openComputer?: () => void;
}) => <SessionChat key={props.sessionId} {...props} />;

const SessionChat = ({
  sessionId,
  profile,
  profiles = [],
  revision,
  computerSupported = false,
  settings,
  openComputer,
}: {
  sessionId: string;
  profile: AgentProfile;
  profiles?: AgentProfile[];
  revision: number;
  computerSupported?: boolean;
  settings?: Settings;
  openComputer?: () => void;
}) => {
  const id = `viber-session:${sessionId}`;
  const view = useTaskView(id);
  const { providers } = useProviders();
  const [data, setData] = useState<SessionDetail>();
  const [error, setError] = useState<{ message: string; requestId?: string }>();
  const [submitted, setSubmitted] = useState<ViberMessage>();
  const [busy, setBusy] = useState(false);
  const [selectionAttempted, setSelectionAttempted] = useState(false);
  const [stopping, setStopping] = useState(false);

  const [sharePrompt, setSharePrompt] = useState<{
    content: string;
    continueMessageId?: string;
  }>();

  const sending = useRef(false);
  const cancelling = useRef(false);
  const requested = useRef({ sequence: 0 });

  const refresh = useCallback(async () => {
    const sequence = ++requested.current.sequence;

    const next = await rpc<SessionDetail>("viber.session.detail", {
      session_id: sessionId,
      profile_id: profile.id,
    });

    if (sequence === requested.current.sequence) {
      setData(next);
    }
  }, [sessionId, profile.id]);

  useEffect(() => {
    let alive = true;
    const pending = requested.current;

    void refresh().catch((reason) => {
      if (alive) {
        setError({ message: errorMessage(reason) });
      }
    });

    return () => {
      alive = false;
      pending.sequence++;
    };
  }, [refresh, revision]);

  const selection = {
    provider:
      view.followupProvider || data?.session.selection.provider || profile.execution.provider,
    model: view.followupModel ?? data?.session.selection.model ?? profile.execution.model,
    effort: view.followupEffort || data?.session.selection.effort || profile.execution.effort,
  };

  // Core decides whether the stopped turn still has a usable native session for Continue.
  const eligibleContinueMessageId =
    data?.continuable_message_id &&
    !data.user_actions?.length &&
    (!data.continuation_provider || data.continuation_provider === selection.provider)
      ? data.continuable_message_id
      : undefined;

  const userTurns =
    data?.messages.filter((message) => message.role === "user" && !message.local_schedule) ?? [];

  const previousTurn = userTurns.at(-1);

  const stopped = previousTurn?.status === "cancelled" || previousTurn?.status === "interrupted";
  const sessionLost = data?.claude_session_lost === true;
  const reopenFailed = data?.native_session_lost === true;

  const failedResume =
    !sessionLost &&
    !reopenFailed &&
    previousTurn?.status === "failed" &&
    !!previousTurn.continue_message_id;

  const canEditOriginal = failedResume || (stopped && data?.claude_can_continue !== undefined);
  let originalTurn = previousTurn;
  if (data && canEditOriginal) {
    while (originalTurn?.continue_message_id) {
      const sourceId = originalTurn.continue_message_id;
      originalTurn = data.messages.find(({ id }) => id === sourceId);
    }
  }

  const active = data?.messages.some((message) => message.status === "pending");
  const waitingFor = !active && !submitted && data?.waiting_for?.length ? data.waiting_for : [];
  const provider = providers.find((provider) => provider.provider === selection.provider);
  const reset = userTurns.map(({ content }) => content === "/clear").lastIndexOf(true);

  const contextModel =
    selection.model || provider?.models.find((model) => model.isDefault)?.id || "";

  const contextUsage = threadContextUsage(
    data?.session.threads?.[selection.provider],
    contextModel,
  );

  const historyTurn = userTurns
    .slice(reset + 1)
    .filter(({ status }) => ["completed", "cancelled", "interrupted"].includes(status))
    .at(-1);

  const previousRun = data?.runs.find(({ id }) => id === historyTurn?.run_id);
  const previousSelection = data?.session.thread ?? previousRun ?? data?.session.selection;

  const showHandoff =
    !active &&
    !busy &&
    previousSelection &&
    previousSelection.provider !== selection.provider &&
    historyTurn;

  const recovering = data?.runs.some((run) => run.status === "running" && run.context_recovery);

  const renderModel = ({ provider, model }: Pick<Run, "provider" | "model">) => {
    const catalog = providers.find((entry) => entry.provider === provider);

    const label = catalog?.models.find((entry) =>
      model ? entry.id === model : entry.isDefault,
    )?.label;

    return (
      <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-ink-secondary">
        <ProviderIcon provider={provider} model={model} size={15} />
        <span className="truncate">
          {label ||
            (model
              ? modelName(model)
              : (providerNames[provider as keyof typeof providerNames] ?? provider))}
        </span>
      </span>
    );
  };

  const providerDisabled = providerDisabledError(selection.provider, settings?.disabled_providers);

  const invalid =
    providerDisabled ||
    (provider
      ? selectionError(provider, { ...profile.execution, ...selection }, settings?.disabled_models)
      : null);

  const visibleError =
    error && (!error.requestId || !data?.messages.some((message) => message.id === error.requestId))
      ? error.message
      : "";

  const handlesLocally = (content: string) => content.trim() === "/clear";

  const composerInvalid = handlesLocally(composerContent(view)) ? null : invalid;

  const send = async (
    content = composerContent(getTaskView(id)),
    continueMessageId?: string,
    shareChoice?: boolean,
  ) => {
    const local = !continueMessageId && handlesLocally(content);
    if (
      sending.current ||
      cancelling.current ||
      !data ||
      active ||
      (continueMessageId && continueMessageId !== eligibleContinueMessageId) ||
      !content.trim() ||
      content.length > 32000
    ) {
      return;
    }

    setSelectionAttempted(Boolean(invalid && !local));
    if (invalid && !local) {
      return;
    }

    const inputFor = (acknowledge: boolean, share: boolean) => ({
      session_id: sessionId,
      profile_id: profile.id,
      content,
      history_ids: [],
      ...(share && !local ? { shared_computer: true } : {}),
      ...(acknowledge ? { acknowledge_uncertain: true } : {}),
      ...(continueMessageId ? { continue_message_id: continueMessageId } : {}),
      ...(continueMessageId && !view.followupProvider ? {} : { selection }),
    });

    const previous = getTaskView(id).messageRequest;

    const saved = data.messages.some(
      (message) => message.id === previous?.id && message.status !== "pending",
    )
      ? null
      : previous;

    // A lost-response resend retains the original flags even after a remount.
    const savedInput = saved
      ? [
          inputFor(false, false),
          inputFor(true, false),
          inputFor(false, true),
          inputFor(true, true),
        ].find(
          (candidate) =>
            (shareChoice === undefined || Boolean(candidate.shared_computer) === shareChoice) &&
            JSON.stringify(candidate) === saved.signature,
        )
      : undefined;

    let input = savedInput;
    if (!input) {
      const canShare = Boolean(computerSupported && settings?.allow_viber_communication && !local);

      let share = false;
      if (shareChoice !== undefined) {
        share = canShare && shareChoice;
      } else if (canShare) {
        if (settings?.viber_workspace_permission === "full-permission") {
          share = true;
        } else {
          setSharePrompt({ content, continueMessageId });
          return;
        }
      }

      input = inputFor(!local, share);
    }

    sending.current = true;
    setBusy(true);
    setError(undefined);
    let requestId: string | undefined;
    let accepted = false;
    const previousDraft = getTaskView(id);
    const clearDraft = !continueMessageId && composerContent(previousDraft) === content;
    try {
      const signature = JSON.stringify(input);
      let request = saved;
      if (request?.signature !== signature) {
        request = { signature, id: crypto.randomUUID() };
        updateTaskView(id, { messageRequest: request });
      }

      requestId = request.id;
      setSubmitted(pendingViberMessage(request.id, sessionId, content));
      if (clearDraft) {
        updateTaskView(id, { draft: "", draftContext: [] });
      }

      const message = await rpc<ViberMessage>("viber.session.send", {
        ...input,
        request_id: request.id,
      });

      accepted = true;
      updateTaskView(id, { messageRequest: null });
      if (reopenFailed) {
        setData((current) =>
          current?.native_session_lost
            ? {
                ...current,
                native_session_lost: undefined,
                messages: [...current.messages, message],
              }
            : current,
        );
      }

      await refresh();
      if (!local && input.selection) {
        updateTaskView(id, { followupProvider: null, followupModel: null, followupEffort: null });
      }
    } catch (reason) {
      const kind = reason && typeof reason === "object" && "kind" in reason ? reason.kind : null;
      if (!accepted && kind === "cancelled") {
        updateTaskView(id, { messageRequest: null });
      } else {
        if (clearDraft && !accepted && !composerContent(getTaskView(id))) {
          updateTaskView(id, {
            draft: previousDraft.draft,
            draftContext: previousDraft.draftContext,
          });
        }

        setError({ message: errorMessage(reason), requestId });
      }

      if (!accepted && continueMessageId) {
        // A transport failure can hide an accepted request. Retry with its original identity.
        if (
          typeof kind === "string" &&
          !["helper_disconnected", "operation_failed"].includes(kind)
        ) {
          updateTaskView(id, { messageRequest: null });

          setData((current) =>
            current?.continuable_message_id === continueMessageId
              ? { ...current, continuable_message_id: null }
              : current,
          );
        }

        void refresh().catch(() => {
          // Keep the send error and current eligibility until a later refresh succeeds.
        });
      }
    } finally {
      setSubmitted(undefined);
      sending.current = false;
      setBusy(false);
    }
  };

  const stop = async () => {
    if (cancelling.current) {
      return;
    }

    cancelling.current = true;
    setStopping(true);
    try {
      await rpc("viber.session.cancel", { session_id: sessionId, profile_id: profile.id });
      await refresh();
    } catch (reason) {
      setError({ message: errorMessage(reason) });
    } finally {
      cancelling.current = false;
      setStopping(false);
    }
  };

  const changeModel = (execution: AgentProfile["execution"]) => {
    const { provider, model, effort } = execution;

    updateTaskView(id, {
      followupProvider: provider,
      followupModel: model,
      followupEffort: effort,
    });
  };

  /** Messages from other Vibers show their avatars and the first sender's color. */
  const sender = (ids: string[]) => {
    const senders = ids.flatMap((senderId) => profiles.filter(({ id }) => id === senderId));
    return senders.length
      ? {
          avatar: senders.map((viber) => (
            <ViberProfileAvatar key={viber.id} profile={viber} className="size-4 shrink-0" />
          )),
          style: viberMessageStyle(senders[0]),
        }
      : undefined;
  };

  const renderTimeline = () =>
    data ? (
      <AgentTimeline
        typing
        sender={sender}
        runs={data.runs}
        events={data.events}
        pendingLabel={
          data.queued
            ? "Waiting for an execution slot…"
            : data.user_actions?.length
              ? "Waiting for sign-in…"
              : recovering
                ? "Restoring conversation context…"
                : "Working…"
        }
        messages={
          submitted && !data.messages.some(({ id }) => id === submitted.id)
            ? [...data.messages, submitted]
            : data.messages
        }
      />
    ) : (
      <p className="px-1.5 py-3 text-[12px] text-ink-muted">Opening conversation…</p>
    );

  return (
    <>
      <ContextMeter
        usage={contextUsage}
        model={contextModelLabel(provider, selection.provider, contextModel)}
      />
      <ChatSurface
        id={id}
        revision={`${revision}:${submitted?.id ?? ""}`}
        conversation={
          <>
            {data && <ViberGreeting name={profile.name} />}
            {renderTimeline()}
            {data?.user_actions?.map(({ id: actionId, hostname, initiating_hostname }) => {
              const scope = { session_id: sessionId, profile_id: profile.id, action_id: actionId };

              const settle = (dismiss: boolean) =>
                void rpc("viber.userAction.resolve", { ...scope, dismiss })
                  .then(refresh)
                  .catch((reason) => setError({ message: errorMessage(reason) }));

              return (
                <div key={actionId} className="my-3 rounded-lg bg-surface-hover p-3 text-sm">
                  <p>Sign in to {hostname} on Shared Computer to continue.</p>
                  {initiating_hostname && initiating_hostname !== hostname && (
                    <p>Shared Computer will reopen {initiating_hostname} to start sign-in.</p>
                  )}
                  <div className="mt-2 flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      onClick={() => {
                        void rpc("viber.userAction.takeControl", scope)
                          .then(() => openComputer?.())
                          .catch((reason) => setError({ message: errorMessage(reason) }));
                      }}
                    >
                      Take control
                    </Button>
                    <Button size="sm" variant="secondary" onClick={() => settle(false)}>
                      Continue after sign-in
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => settle(true)}>
                      Dismiss
                    </Button>
                  </div>
                </div>
              );
            })}
            {visibleError && <RunError error={visibleError} />}
            {selectionAttempted && composerInvalid && <SelectionNotice message={composerInvalid} />}
            {showHandoff && (
              <div className="viber-context-handoff" role="status">
                <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap">
                  <ArrowRightLeft size={15} aria-hidden="true" />
                  Context handoff pending
                </span>
                <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                  {renderModel(previousSelection)}
                  <ArrowRight className="shrink-0" size={14} aria-hidden="true" />
                  <span className="sr-only">to</span>
                  {renderModel(selection)}
                </span>
              </div>
            )}
          </>
        }
        actions={
          !busy && waitingFor.length > 0 ? (
            <WaitingBanner vibers={waitingFor} stopping={stopping} stop={() => void stop()} />
          ) : (
            !active &&
            !busy &&
            !stopping &&
            (stopped || failedResume || sessionLost || reopenFailed) &&
            previousTurn && (
              <>
                {reopenFailed && (
                  <p role="status" className="text-xs text-ink-muted">
                    Couldn’t reopen the previous session. Your next message will start a new
                    session.
                  </p>
                )}
                {sessionLost && (
                  <p role="alert" className="failure text-xs">
                    Claude couldn’t save this session. Send a new message to start a fresh Claude
                    session.
                  </p>
                )}
                {data?.claude_can_continue === false && (
                  <p role="status" className="text-xs text-ink-muted">
                    This Claude session can’t be resumed. Send a new message to continue.
                  </p>
                )}
                {canEditOriginal && originalTurn && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      updateTaskView(id, { draft: originalTurn.content, draftContext: [] })
                    }
                  >
                    Edit original prompt
                  </Button>
                )}
              </>
            )
          )
        }
        composer={
          <Composer
            compact
            id={id}
            label={`Message ${profile.name}`}
            placeholder={`Ask ${profile.name} anything…`}
            sendLabel="Send message"
            onSend={() => void send()}
            onContinue={
              eligibleContinueMessageId && !active
                ? {
                    label: continueLabel,
                    run: () => void send(continueLabel, eligibleContinueMessageId),
                  }
                : undefined
            }
            context={[
              {
                label: "Text",
                input: "Context text",
                load: async (text) => ({ label: "Attached text", text }),
              },
            ]}
            busy={!!busy || active || stopping}
            draftLocked={busy}
            disabled={!data}
            stop={active || submitted || stopping ? () => void stop() : undefined}
            stopping={stopping}
            model={
              <ViberModelPicker
                execution={{ ...profile.execution, ...selection }}
                disabled={!!busy || active || stopping}
                providerPreferences={settings}
                change={(execution) => void changeModel(execution)}
              />
            }
            hint="Message your Viber."
          />
        }
      />
      {sharePrompt !== undefined && (
        <SharedWorkspaceDialog
          viberName={profile.name}
          cancel={() => setSharePrompt(undefined)}
          keepIsolated={() => {
            const prompt = sharePrompt;
            setSharePrompt(undefined);
            void send(prompt.content, prompt.continueMessageId, false);
          }}
          allow={() => {
            const prompt = sharePrompt;
            setSharePrompt(undefined);
            void send(prompt.content, prompt.continueMessageId, true);
          }}
        />
      )}
    </>
  );
};
