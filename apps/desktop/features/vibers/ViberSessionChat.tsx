import { ViberGreeting } from "./ViberGreeting";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowRight, ArrowRightLeft } from "lucide-react";

import {
  continueLabel,
  pendingViberMessage,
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
import { modelName, providerNames, ViberModelPicker } from "./ViberModelPicker";
import { ViberRecoveryDialog } from "./ViberRecoveryDialog";
import { SharedWorkspaceDialog } from "./SharedWorkspaceDialog";
import { useProviders } from "../../hooks/useWorkspace";
import { configurationError } from "../../../core/execution/providers/contracts";

type SessionDetail = ViberSessionDetail & {
  runs: (Run & { context_recovery?: number | null })[];
  events: AgentEvent[];
  user_actions?: { id: string; hostname: string; initiating_hostname?: string }[];
};

export const ViberSessionChat = (props: {
  sessionId: string;
  profile: AgentProfile;
  revision: number;
  computerSupported?: boolean;
  settings?: Settings;
  openComputer?: () => void;
}) => <SessionChat key={props.sessionId} {...props} />;

const SessionChat = ({
  sessionId,
  profile,
  revision,
  computerSupported = false,
  settings,
  openComputer,
}: {
  sessionId: string;
  profile: AgentProfile;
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
  const [stopping, setStopping] = useState(false);
  const [recovery, setRecovery] = useState<{ content: string; continueMessageId?: string }>();

  const [sharePrompt, setSharePrompt] = useState<{
    content: string;
    acknowledged: boolean;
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

  const userTurns =
    data?.messages.filter((message) => message.role === "user" && !message.local_schedule) ?? [];

  const previousTurn = userTurns.at(-1);

  const uncertain =
    data?.session.threads?.[selection.provider]?.status === "uncertain" ||
    (data?.recovery_required ??
      (data?.session.thread?.status === "uncertain" ||
        !!(previousTurn && ["failed", "cancelled", "interrupted"].includes(previousTurn.status))));

  const active = data?.messages.some((message) => message.status === "pending");
  const resumable = data?.resumable_turn;

  const canResume =
    resumable &&
    !active &&
    !busy &&
    !stopping &&
    !data?.user_actions?.length &&
    (!resumable.provider || resumable.provider === selection.provider);

  const provider = providers.find((provider) => provider.provider === selection.provider);
  const reset = userTurns.map(({ content }) => content === "/clear").lastIndexOf(true);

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

  const invalid = provider
    ? !selection.model && !provider.models.some((model) => model.isDefault)
      ? "Choose a model before sending a message."
      : configurationError(provider, { ...profile.execution, ...selection })
    : null;

  const visibleError =
    error && (!error.requestId || !data?.messages.some((message) => message.id === error.requestId))
      ? error.message
      : "";

  const handlesLocally = (content: string) => content.trim() === "/clear";

  const composerInvalid = handlesLocally(composerContent(view)) ? null : invalid;

  const send = async (
    content = composerContent(getTaskView(id)),
    acknowledged = false,
    continueMessageId?: string,
    shareChoice?: boolean,
  ) => {
    const local = !continueMessageId && handlesLocally(content);
    if (
      sending.current ||
      cancelling.current ||
      !data ||
      active ||
      (continueMessageId && (!canResume || resumable.id !== continueMessageId)) ||
      (invalid && !local) ||
      !content.trim() ||
      content.length > 32000
    ) {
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
            (!acknowledged || candidate.acknowledge_uncertain) &&
            (shareChoice === undefined || Boolean(candidate.shared_computer) === shareChoice) &&
            JSON.stringify(candidate) === saved.signature,
        )
      : undefined;

    let input = savedInput;
    if (!input) {
      if (uncertain && !acknowledged) {
        setRecovery({ content, continueMessageId });
        return;
      }

      const canShare = Boolean(computerSupported && settings?.allow_viber_communication && !local);

      let share = false;
      if (shareChoice !== undefined) {
        share = canShare && shareChoice;
      } else if (canShare) {
        if (settings?.viber_workspace_permission === "full-permission") {
          share = true;
        } else {
          setSharePrompt({ content, acknowledged, continueMessageId });
          return;
        }
      }

      input = inputFor(acknowledged, share);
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

      await rpc("viber.session.send", { ...input, request_id: request.id });
      accepted = true;
      updateTaskView(id, { messageRequest: null });
      await refresh();
      if (!local && input.selection) {
        updateTaskView(id, { followupProvider: null, followupModel: null, followupEffort: null });
      }
    } catch (reason) {
      if (reason && typeof reason === "object" && "kind" in reason && reason.kind === "cancelled") {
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

  const renderTimeline = (typing: boolean) =>
    data ? (
      <AgentTimeline
        typing={typing}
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
      <ChatSurface
        id={id}
        revision={`${revision}:${submitted?.id ?? ""}`}
        conversation={
          <>
            {data && <ViberGreeting name={profile.name} />}
            {renderTimeline(true)}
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
            {(visibleError || composerInvalid) && (
              <RunError error={visibleError || composerInvalid!} />
            )}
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
        composer={
          <Composer
            compact
            id={id}
            label={`Message ${profile.name}`}
            placeholder={`Ask ${profile.name} anything…`}
            sendLabel="Send message"
            onSend={() => void send()}
            context={[
              {
                label: "Text",
                input: "Context text",
                load: async (text) => ({ label: "Attached text", text }),
              },
            ]}
            busy={!!busy || active || stopping}
            draftLocked={busy}
            disabled={!data || !!composerInvalid}
            stop={active || submitted ? () => void stop() : undefined}
            resume={
              canResume
                ? {
                    label: continueLabel,
                    run: () => void send(continueLabel, false, resumable.id),
                  }
                : undefined
            }
            model={
              <ViberModelPicker
                execution={{ ...profile.execution, ...selection }}
                disabled={!!busy || active}
                change={changeModel}
              />
            }
            hint="Message your Viber."
          />
        }
      />
      {recovery !== undefined && (
        <ViberRecoveryDialog
          sessionId={sessionId}
          profileId={profile.id}
          activity={renderTimeline(false)}
          cancel={() => setRecovery(undefined)}
          confirm={() => {
            setRecovery(undefined);
            void send(recovery.content, true, recovery.continueMessageId);
          }}
        />
      )}
      {sharePrompt !== undefined && (
        <SharedWorkspaceDialog
          viberName={profile.name}
          cancel={() => setSharePrompt(undefined)}
          keepIsolated={() => {
            const prompt = sharePrompt;
            setSharePrompt(undefined);
            void send(prompt.content, prompt.acknowledged, prompt.continueMessageId, false);
          }}
          allow={() => {
            const prompt = sharePrompt;
            setSharePrompt(undefined);
            void send(prompt.content, prompt.acknowledged, prompt.continueMessageId, true);
          }}
        />
      )}
    </>
  );
};
