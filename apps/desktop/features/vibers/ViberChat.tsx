import { useEffect, useRef, useState, type CSSProperties } from "react";
import { appearanceAccent } from "../../../core/vibers/appearance";
import {
  pendingViberMessage,
  type AgentProfile,
  type ViberMessage,
  type ViberSession,
} from "../../../core/vibers/contracts";
import type { Settings } from "../../lib/types";
import { rpc, errorMessage } from "../../lib/api";
import { getTaskView, useTaskView, updateTaskView } from "../../lib/taskView";
import { Composer, composerContent } from "../chat/Composer";
import { AgentTimeline } from "../chat/AgentTimeline";
import { ChatSurface } from "../chat/ChatSurface";
import { ViberModelPicker } from "./ViberModelPicker";
import { ViberGreeting } from "./ViberGreeting";
import { ViberSessionChat } from "./ViberSessionChat";
import { SharedWorkspaceDialog } from "./SharedWorkspaceDialog";
import { RunError } from "../chat/RunError";
import { useProviders } from "../../hooks/useWorkspace";
import {
  configurationError,
  modelAvailabilityError,
} from "../../../core/execution/providers/contracts";
import { Button } from "../../components/ui/button";

const messageTextColor = (color: string) => {
  const [red, green, blue] = [1, 3, 5].map((index) => {
    const channel = Number.parseInt(color.slice(index, index + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });

  const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  return luminance > 0.179 ? "#000" : "#fff";
};

export const ViberChat = ({
  profile,
  revision,
  computerSupported = false,
  settings,
  openComputer,
}: {
  profile: AgentProfile;
  revision: number;
  computerSupported?: boolean;
  settings?: Settings;
  openComputer?: () => void;
}) => {
  const [sessionId, setSessionId] = useState<string | null>();
  const [lookupError, setLookupError] = useState<string>();
  const [lookupAttempt, setLookupAttempt] = useState(0);
  const [error, setError] = useState("");
  const [submitted, setSubmitted] = useState<ViberMessage>();
  const [busy, setBusy] = useState(false);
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

  const invalid = provider
    ? modelAvailabilityError(provider, selection.model, settings?.disabled_models) ||
      (!selection.model && !provider.models.some((model) => model.isDefault)
        ? "Choose a model before sending a message."
        : configurationError(provider, { ...profile.execution, ...selection }))
    : null;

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
    if (starting.current || (invalid && !local)) {
      return;
    }

    if (!content.trim() || content.length > 32000) {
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
      disabledModels={settings?.disabled_models}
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
  const color = appearanceAccent(profile.appearance);

  return (
    <section
      className="viber-chat-page flex flex-1 flex-col min-h-0 min-w-[260px] chat-workspace"
      aria-label={`Chat with ${profile.name}`}
      style={
        {
          "--viber-message-bg": color,
          "--viber-message-ink": messageTextColor(color),
        } as CSSProperties
      }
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
      {(error || (sessionId === null && composerInvalid)) && (
        <RunError error={error || composerInvalid!} />
      )}
      {sessionId ? (
        <ViberSessionChat
          key={sessionId}
          sessionId={sessionId}
          profile={profile}
          revision={revision}
          computerSupported={computerSupported}
          settings={settings}
          openComputer={openComputer}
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
              disabled={!!composerInvalid}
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
