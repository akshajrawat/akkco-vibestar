import { useEffect, useRef, useState } from "react";
import {
  pendingViberMessage,
  type AgentProfile,
  type ViberMessage,
  type ViberSession,
} from "../../../../core/vibers/contracts";
import type { Settings } from "../../../lib/types";
import { rpc, errorMessage } from "../../../lib/api";
import { getTaskView, useTaskView, updateTaskView } from "../../chat/drafts";
import { Composer, composerContent } from "../../chat/Composer";
import { AgentTimeline } from "../../chat/AgentTimeline";
import { ChatSurface } from "../../chat/ChatSurface";
import { ViberModelPicker } from "../ViberModelPicker";
import { ContextMeter, contextModelLabel } from "./ContextMeter";
import { SelectionNotice } from "../../chat/SelectionNotice";
import { ViberGreeting } from "./ViberGreeting";
import { ViberSessionChat } from "./ViberSessionChat";
import { viberMessageStyle } from "./messageColor";
import { SharedWorkspaceDialog } from "../SharedWorkspaceDialog";
import { RunError } from "../../chat/RunError";
import { useProviders } from "../../../hooks/useWorkspace";
import {
  providerDisabledError,
  selectionError,
} from "../../../../core/execution/providers/contracts";
import { Button } from "../../../components/ui/button";

export const ViberChat = ({
  profile,
  profiles = [],
  revision,
  computerSupported = false,
  settings,
  closeComputerPanel,
}: {
  profile: AgentProfile;
  /** Every Viber, so messages another Viber sent show its avatar and color. */
  profiles?: AgentProfile[];
  revision: number;
  computerSupported?: boolean;
  settings?: Settings;
  closeComputerPanel?: () => void;
}) => {
  const [sessionId, setSessionId] = useState<string | null>();
  const [lookupError, setLookupError] = useState<string>();
  const [lookupAttempt, setLookupAttempt] = useState(0);
  const [error, setError] = useState("");
  const [submitted, setSubmitted] = useState<ViberMessage>();
  const [busy, setBusy] = useState(false);
  const [selectionAttempted, setSelectionAttempted] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [sharePrompt, setSharePrompt] = useState<{ content: string }>();
  const request = useRef({ signature: "", id: "", session: null as ViberSession | null });
  const starting = useRef(false);
  const aborted = useRef(false);
  const draftId = `viber:${profile.id}:new-chat`;
  const view = useTaskView(draftId);
  const { providers } = useProviders();

  const selection = {
    provider: view.followupProvider || profile.execution.provider,
    model: view.followupModel ?? profile.execution.model,
    effort: view.followupEffort || profile.execution.effort,
  };

  const provider = providers.find((provider) => provider.provider === selection.provider);

  const providerDisabled = providerDisabledError(selection.provider, settings?.disabled_providers);

  const invalid =
    providerDisabled ||
    (provider
      ? selectionError(provider, { ...profile.execution, ...selection }, settings?.disabled_models)
      : null);

  useEffect(() => {
    let active = true;

    void rpc<ViberSession[]>("viber.session.list", { profile_id: profile.id })
      .then(([session]) => {
        if (active && !starting.current) {
          setSessionId((current) => session?.id ?? current ?? null);
          setLookupError(undefined);
        }
      })
      .catch((reason) => {
        if (active) {
          setLookupError(errorMessage(reason));
        }
      });

    return () => {
      active = false;
    };
  }, [profile.id, revision, lookupAttempt]);

  const handlesLocally = (content: string) => content.trim() === "/clear";

  const start = async (content = composerContent(getTaskView(draftId)), shareChoice?: boolean) => {
    const local = handlesLocally(content);
    if (starting.current || !content.trim() || content.length > 32000) {
      return;
    }

    setSelectionAttempted(Boolean(invalid && !local));
    if (invalid && !local) {
      return;
    }

    const signatureFor = (share: boolean) =>
      JSON.stringify({
        content,
        ...(share && !local ? { shared_computer: true } : {}),
        profile_id: profile.id,
        selection,
        // Preserve the request signature used by existing managed-workspace drafts.
        repositoryId: "",
      });

    const saved = getTaskView(draftId).messageRequest;

    const savedChoice =
      saved?.signature === signatureFor(false)
        ? false
        : saved?.signature === signatureFor(true)
          ? true
          : undefined;

    const canShare = Boolean(computerSupported && settings?.allow_viber_communication && !local);

    let share = false;
    if (shareChoice !== undefined) {
      share = canShare && shareChoice;
    } else if (savedChoice !== undefined) {
      share = savedChoice;
    } else if (canShare) {
      if (settings?.viber_workspace_permission === "full-permission") {
        share = true;
      } else {
        setSharePrompt({ content });
        return;
      }
    }

    starting.current = true;
    aborted.current = false;
    setBusy(true);
    setError("");
    const previousDraft = getTaskView(draftId);
    const clearDraft = composerContent(previousDraft) === content;
    try {
      const computer = share ? { shared_computer: true as const } : {};
      const signature = signatureFor(share);

      if (request.current.signature !== signature) {
        request.current = {
          signature,
          id: saved?.signature === signature ? saved.id : crypto.randomUUID(),
          session: null,
        };

        updateTaskView(draftId, { messageRequest: { signature, id: request.current.id } });
      }

      setSubmitted(
        pendingViberMessage(
          request.current.id,
          request.current.session?.id ?? request.current.id,
          content,
        ),
      );

      if (clearDraft) {
        updateTaskView(draftId, { draft: "", draftContext: [] });
      }

      const session =
        request.current.session ||
        (await rpc<ViberSession>("viber.session.create", {
          request_id: request.current.id,
          profile_id: profile.id,
          selection,
        }));

      request.current.session = session;
      if (aborted.current) {
        updateTaskView(draftId, { messageRequest: null });
        setSessionId(session.id);
        request.current = { signature: "", id: "", session: null };
        return;
      }

      await rpc("viber.session.send", {
        session_id: session.id,
        profile_id: profile.id,
        request_id: request.current.id,
        content,
        history_ids: [],
        ...computer,
        selection,
      });

      updateTaskView(draftId, {
        followupProvider: null,
        followupModel: null,
        followupEffort: null,
        messageRequest: null,
      });

      setSessionId(session.id);
      request.current = { signature: "", id: "", session: null };
    } catch (reason) {
      if (reason && typeof reason === "object" && "kind" in reason && reason.kind === "cancelled") {
        updateTaskView(draftId, { messageRequest: null });
        if (request.current.session) {
          setSessionId(request.current.session.id);
        }

        request.current = { signature: "", id: "", session: null };
      } else {
        if (clearDraft && !composerContent(getTaskView(draftId))) {
          updateTaskView(draftId, {
            draft: previousDraft.draft,
            draftContext: previousDraft.draftContext,
          });
        }

        setError(errorMessage(reason));
      }
    } finally {
      setSubmitted(undefined);
      starting.current = false;
      aborted.current = false;
      setBusy(false);
    }
  };

  const stop = async () => {
    if (stopping || !submitted) {
      return;
    }

    aborted.current = true;
    const session = request.current.session;
    if (!session) {
      return;
    }

    setStopping(true);
    try {
      await rpc("viber.session.cancel", { session_id: session.id, profile_id: profile.id });
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setStopping(false);
    }
  };

  const modelControl = (
    <ViberModelPicker
      execution={{ ...profile.execution, ...selection }}
      disabled={busy}
      providerPreferences={settings}
      change={(execution) => {
        updateTaskView(draftId, {
          followupProvider: execution.provider,
          followupModel: execution.model,
          followupEffort: execution.effort,
        });
      }}
    />
  );

  const composerInvalid = handlesLocally(composerContent(view)) ? null : invalid;
  return (
    <section
      className="viber-chat-page flex flex-1 flex-col min-h-0 min-w-[260px] chat-workspace"
      aria-label={`Chat with ${profile.name}`}
      style={viberMessageStyle(profile)}
    >
      {!sessionId && lookupError && (
        <div className="px-5 py-3 text-xs">
          <p role="alert">Couldn’t open conversation. {lookupError}</p>
          <Button
            variant="secondary"
            className="mt-2"
            onClick={() => {
              setLookupError(undefined);
              setLookupAttempt((attempt) => attempt + 1);
            }}
          >
            Retry
          </Button>
        </div>
      )}
      {error && <RunError error={error} />}
      {sessionId === null && (
        <ContextMeter
          usage={null}
          model={contextModelLabel(
            provider,
            selection.provider,
            selection.model || provider?.models.find((model) => model.isDefault)?.id || "",
          )}
        />
      )}
      {sessionId ? (
        <ViberSessionChat
          key={sessionId}
          sessionId={sessionId}
          profile={profile}
          profiles={profiles}
          revision={revision}
          computerSupported={computerSupported}
          settings={settings}
          closeComputerPanel={closeComputerPanel}
        />
      ) : sessionId === null ? (
        <ChatSurface
          id={draftId}
          revision={`${revision}:${submitted?.id ?? ""}`}
          conversation={
            <>
              <ViberGreeting name={profile.name} />
              {submitted && (
                <AgentTimeline
                  typing
                  runs={[]}
                  events={[]}
                  messages={[submitted]}
                  pendingLabel="Working…"
                />
              )}
              {selectionAttempted && composerInvalid && (
                <SelectionNotice message={composerInvalid} />
              )}
            </>
          }
          composer={
            <Composer
              compact
              id={draftId}
              label={`Message ${profile.name}`}
              placeholder={`Ask ${profile.name} anything…`}
              sendLabel="Send message"
              onSend={() => void start()}
              context={[
                {
                  label: "Text",
                  input: "Context text",
                  load: async (text) => ({ label: "Attached text", text }),
                },
              ]}
              busy={busy || stopping}
              draftLocked={busy}
              stop={submitted ? () => void stop() : undefined}
              model={modelControl}
              hint="Each Viber uses its own workspace."
            />
          }
        />
      ) : !lookupError ? (
        <p role="status" className="px-5 py-3 text-xs text-ink-muted">
          Opening conversation…
        </p>
      ) : null}
      {sharePrompt && (
        <SharedWorkspaceDialog
          viberName={profile.name}
          cancel={() => setSharePrompt(undefined)}
          keepIsolated={() => {
            const prompt = sharePrompt;
            setSharePrompt(undefined);
            void start(prompt.content, false);
          }}
          allow={() => {
            const prompt = sharePrompt;
            setSharePrompt(undefined);
            void start(prompt.content, true);
          }}
        />
      )}
    </section>
  );
};
