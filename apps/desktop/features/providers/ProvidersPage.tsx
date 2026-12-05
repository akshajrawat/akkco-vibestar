import { useState, type FormEvent } from "react";
import { RefreshCw, CheckCircle2, X } from "lucide-react";

import {
  providerIds,
  type ProviderId,
  type ProviderPreferences as Preferences,
} from "../../../core/domain";
import type { Detection } from "../../lib/types";
import { errorMessage, rpc } from "../../lib/api";
import { useProviders } from "../../hooks/useWorkspace";
import { AuthDialog } from "./AuthDialog";
import { Button } from "../../components/ui/button";
import { PageHeader, ListSkeleton } from "../../components/ui/PageHeader";
import { WorkspaceOverlay } from "../../components/ui/WorkspaceOverlay";
import { ProviderIcon } from "../../components/ui/ProviderIcon";
import { ProviderPreferences } from "./ProviderPreferences";

const providerTitles: Record<string, { name: string; short: string }> = {
  github: { name: "GitHub", short: "GitHub" },
  codex: { name: "OpenAI Codex", short: "Codex" },
  opencode: { name: "OpenCode", short: "OpenCode" },
  claude: { name: "Claude Code", short: "Claude Code" },
  antigravity: { name: "Google Antigravity", short: "Antigravity" },
};

const headers = {
  all: {
    title: "Providers",
    description: "Connect your developer tools through their official command-line sign-in.",
  },
  ai: {
    title: "AI Providers",
  },
  github: {
    title: "Source Control",
    description: "Connect GitHub through the official gh sign-in for repository access.",
  },
};

/** Lists provider connections; `scope` limits it to AI providers or GitHub inside Settings. */
export const ProvidersPage = ({
  scope = "all",
  preferences,
  changePreferences,
}: {
  scope?: "all" | "ai" | "github";
  preferences?: Preferences;
  changePreferences?: (preferences: Preferences) => void;
}) => {
  const { providers, loading, error, refresh } = useProviders();
  const [login, setLogin] = useState<{ provider: string; initiallyConnected: boolean }>();
  const [configureClaude, setConfigureClaude] = useState(false);

  const ai = providers.filter((p): p is Detection & { provider: ProviderId } =>
    providerIds.some((id) => id === p.provider),
  );

  const claude = ai.find((provider) => provider.provider === "claude");
  const github = providers.filter((p) => p.provider === "github");

  const groups = [
    ...(scope !== "github" ? [{ id: "ai", title: "AI Providers", items: ai }] : []),
    ...(scope !== "ai" ? [{ id: "github", title: "GitHub", items: github }] : []),
  ];

  const empty = !loading && !error && groups.every((group) => !group.items.length);

  const [apiKeyInput, setApiKeyInput] = useState("");
  const [claudeBusy, setClaudeBusy] = useState(false);
  const [claudeError, setClaudeError] = useState("");

  const runClaudeAction = async (action: () => Promise<void>) => {
    setClaudeBusy(true);
    setClaudeError("");
    try {
      await action();
      await refresh(true, true);
    } catch (e) {
      setClaudeError(errorMessage(e));
    } finally {
      setClaudeBusy(false);
    }
  };

  const switchClaudeMode = (mode: "api_key" | "subscription") =>
    runClaudeAction(async () => {
      await rpc("claude.auth.setMode", { mode });
    });

  const saveApiKey = (event: FormEvent) => {
    event.preventDefault();
    const apiKey = apiKeyInput.trim();
    if (!apiKey) {
      return;
    }

    void runClaudeAction(async () => {
      await rpc("claude.apiKey.set", { apiKey });
      setApiKeyInput("");
    });
  };

  const removeApiKey = () =>
    runClaudeAction(async () => {
      await rpc("claude.apiKey.clear");
      setApiKeyInput("");
    });

  const logoutClaudeSubscription = () =>
    runClaudeAction(async () => {
      await rpc("claude.subscription.logout");
    });

  const connect = (provider: ProviderId) => {
    if (provider === "claude") {
      setConfigureClaude(true);
      return;
    }

    setLogin({
      provider,
      initiallyConnected: !!providers.find((entry) => entry.provider === provider)?.connected,
    });
  };

  const renderProvider = (p: Detection, showModels = true) => {
    const title = providerTitles[p.provider] ?? { name: p.provider, short: p.provider };
    const isClaude = p.provider === "claude";

    const claudeAuth = isClaude
      ? (p.claudeAuth ?? { mode: "api_key" as const, apiKeyConfigured: false })
      : undefined;

    const subscription = claudeAuth?.subscription;
    const connected = p.connected;
    const models = p.models.filter((model) => !model.hidden);

    const subscriptionSummary = subscription?.loggedIn
      ? [
          "Native CLI: Signed in",
          subscription.authMethod,
          subscription.planTier || subscription.subscriptionType,
          subscription.email,
          subscription.orgName,
        ]
          .filter(Boolean)
          .join(" · ")
      : subscription?.error || "Native CLI: Not signed in";

    return (
      <section
        className="provider-row flex items-start gap-3.5 p-6 border border-border-subtle"
        key={p.provider}
      >
        <div className="provider-icon border border-border-default grid place-items-center text-ink-secondary">
          <ProviderIcon provider={p.provider} size={20} />
        </div>

        <div className="provider-info flex-1 min-w-0">
          <h2>{title.name}</h2>
          <p className={connected ? "success" : "subtle"}>
            {connected && <CheckCircle2 size={12} />}{" "}
            {connected
              ? "Connected"
              : p.installed
                ? "Not connected"
                : "Provider runtime unavailable"}
          </p>
          {p.accountLabel && <p className="subtle">{p.accountLabel}</p>}
          {p.error && <p className="warning">{p.error}</p>}

          {isClaude && claudeAuth && (
            <div className="mt-3 flex flex-col gap-2.5">
              <div
                className="inline-flex w-fit items-center gap-1 rounded-control bg-surface-app p-1"
                role="group"
                aria-label="Claude authentication mode"
              >
                <button
                  type="button"
                  aria-pressed={claudeAuth.mode === "api_key"}
                  disabled={claudeBusy || !!login}
                  className={`rounded-[6px] [border:0] px-2.5 py-1 text-[12px] font-medium [transition:background_var(--motion-fast),_color_var(--motion-fast)] disabled:opacity-50 ${
                    claudeAuth.mode === "api_key"
                      ? "bg-surface-selected text-foreground"
                      : "bg-transparent text-ink-muted hover:text-foreground"
                  }`}
                  onClick={() => void switchClaudeMode("api_key")}
                >
                  Claude API key
                </button>
                <button
                  type="button"
                  aria-pressed={claudeAuth.mode === "subscription"}
                  disabled={claudeBusy || !!login}
                  className={`rounded-[6px] [border:0] px-2.5 py-1 text-[12px] font-medium [transition:background_var(--motion-fast),_color_var(--motion-fast)] disabled:opacity-50 ${
                    claudeAuth.mode === "subscription"
                      ? "bg-surface-selected text-foreground"
                      : "bg-transparent text-ink-muted hover:text-foreground"
                  }`}
                  onClick={() => void switchClaudeMode("subscription")}
                >
                  Claude Code subscription
                </button>
              </div>

              {claudeAuth.mode === "api_key" ? (
                <div className="flex flex-col gap-2">
                  <p className="subtle">
                    Uses your Claude Console API key (ANTHROPIC_API_KEY) billed through Anthropic
                    Console. Never falls back to subscription credentials.
                  </p>
                  <form className="flex flex-wrap items-center gap-2" onSubmit={saveApiKey}>
                    <input
                      type="password"
                      aria-label="Claude API key"
                      autoComplete="off"
                      value={apiKeyInput}
                      onChange={(event) => setApiKeyInput(event.target.value)}
                      placeholder={
                        claudeAuth.apiKeyConfigured
                          ? "API key saved — enter sk-ant-api… to replace"
                          : "sk-ant-api03-..."
                      }
                      disabled={claudeBusy}
                      className="min-w-[260px] flex-1 max-w-[380px] rounded-control [border:0] bg-surface-input px-3 py-1.5 text-[12px] text-foreground [outline:none] hover:bg-surface-hover focus:bg-surface-hover disabled:opacity-50"
                    />
                    <Button type="submit" disabled={claudeBusy || !apiKeyInput.trim()}>
                      Save API key
                    </Button>
                    {claudeAuth.apiKeyConfigured && (
                      <Button
                        variant="destructive"
                        disabled={claudeBusy}
                        onClick={() => void removeApiKey()}
                      >
                        Remove API key
                      </Button>
                    )}
                  </form>
                </div>
              ) : (
                <div className="flex flex-col gap-1">
                  <p className="subtle">
                    Uses the same login as the Claude Code CLI. Sign in here or run
                    <code>claude auth login</code> in a terminal.
                  </p>
                  <p className="subtle">
                    {p.installed
                      ? subscriptionSummary
                      : "Install Claude Code to check native CLI sign-in status."}
                  </p>
                </div>
              )}

              {claudeError && (
                <p
                  role="alert"
                  className="error-box px-3 py-2 mx-0 my-1 text-[12px] whitespace-pre-wrap wrap-anywhere"
                >
                  {claudeError}
                </p>
              )}
            </div>
          )}

          {showModels && p.provider !== "github" && (
            <details>
              <summary>
                {models.length ? `${models.length} available models` : "Model availability"}
              </summary>
              <p className="subtle">{p.version || "Provider runtime unavailable"}</p>
              <p className="subtle">{p.capabilities.join(" · ") || "Capabilities unavailable"}</p>

              {models.length > 0 && (
                <pre>
                  {models
                    .map(
                      (model) =>
                        `${model.label || model.id} · ${model.supportedEfforts.join(", ")}`,
                    )
                    .join("\n")}
                </pre>
              )}
              {!models.length && <p className="subtle">No models reported by this provider.</p>}
            </details>
          )}
          {p.provider === "github" && <p className="subtle">{p.version || "CLI not installed"}</p>}
        </div>

        {isClaude ? (
          claudeAuth?.mode === "subscription" ? (
            <div className="flex items-center gap-2">
              {subscription?.loggedIn ? (
                <>
                  <button
                    type="button"
                    className="ghost-action-button inline-flex items-center gap-1.5 [border:0] px-2.5 py-1.5 text-[12px] font-medium [transition:background_var(--motion-fast),_color_var(--motion-fast)] disabled:opacity-50 focus-visible:[outline:1px_solid_var(--focus-ring)] focus-visible:outline-offset-[2px]"
                    disabled={!p.installed || !!login || claudeBusy}
                    onClick={() =>
                      setLogin({
                        provider: p.provider,
                        initiallyConnected: !!subscription?.loggedIn,
                      })
                    }
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    <span>Reconnect</span>
                  </button>
                  <Button
                    variant="destructive"
                    disabled={!p.installed || !!login || claudeBusy}
                    onClick={() => void logoutClaudeSubscription()}
                  >
                    Sign out
                  </Button>
                </>
              ) : (
                <Button
                  disabled={!p.installed || !!login || claudeBusy}
                  onClick={() =>
                    setLogin({
                      provider: p.provider,
                      initiallyConnected: !!subscription?.loggedIn,
                    })
                  }
                >
                  Connect Claude Code
                </Button>
              )}
            </div>
          ) : null
        ) : connected ? (
          <button
            type="button"
            className="ghost-action-button inline-flex items-center gap-1.5 [border:0] px-2.5 py-1.5 text-[12px] font-medium [transition:background_var(--motion-fast),_color_var(--motion-fast)] disabled:opacity-50 focus-visible:[outline:1px_solid_var(--focus-ring)] focus-visible:outline-offset-[2px]"
            disabled={!p.installed || !!login}
            onClick={() => setLogin({ provider: p.provider, initiallyConnected: connected })}
          >
            <RefreshCw size={13} aria-hidden="true" />
            <span>Reconnect</span>
          </button>
        ) : (
          <Button
            disabled={!p.installed || !!login}
            onClick={() => setLogin({ provider: p.provider, initiallyConnected: connected })}
          >
            {`Connect ${title.short}`}
          </Button>
        )}
      </section>
    );
  };

  return (
    <div
      className={`page px-[clamp(20px,_3vw,_48px)] py-7.5 flex-1 min-h-0 providers-page${scope === "ai" ? " provider-preferences-page" : ""}`}
    >
      <PageHeader
        title={headers[scope].title}
        description={scope !== "ai" ? headers[scope].description : undefined}
        actions={
          <button
            type="button"
            className="ghost-action-button inline-flex items-center gap-1.5 [border:0] px-2.5 py-1.5 text-[12px] font-medium [transition:background_var(--motion-fast),_color_var(--motion-fast)] disabled:opacity-50 focus-visible:[outline:1px_solid_var(--focus-ring)] focus-visible:outline-offset-[2px]"
            disabled={loading}
            onClick={() => void refresh()}
            aria-label="Refresh providers"
          >
            <RefreshCw size={13} className={loading ? "spinning" : ""} aria-hidden="true" />
            <span>{loading ? "Detecting installed CLIs…" : "Refresh"}</span>
          </button>
        }
      />
      {error && (
        <p
          className="error-box px-3 py-2 mx-0 my-2 text-[12px] whitespace-pre-wrap wrap-anywhere"
          role="alert"
        >
          {error}
        </p>
      )}
      {loading && !providers.length && <ListSkeleton label="Detecting providers" />}
      {empty && (
        <p className="text-ink-muted text-[12px]" role="status">
          No providers detected. Refresh to check the execution environment again.
        </p>
      )}
      {scope === "ai" && ai.length > 0 && (
        <ProviderPreferences
          providers={ai}
          preferences={preferences}
          change={changePreferences}
          connecting={!!login}
          connect={connect}
        />
      )}
      {scope !== "ai" &&
        groups.map(
          (group) =>
            group.items.length > 0 && (
              <section
                key={group.id}
                className="provider-group"
                aria-labelledby={scope === "all" ? `provider-group-${group.id}` : undefined}
              >
                {scope === "all" && <h2 id={`provider-group-${group.id}`}>{group.title}</h2>}
                <div className="provider-list grid gap-3.5">
                  {group.items.map((provider) => renderProvider(provider))}
                </div>
              </section>
            ),
        )}

      {scope !== "ai" && (
        <p className="provider-footnote text-ink-muted text-[11px]">
          Provider sign-in is managed by each tool’s official CLI or configured Console API key.
        </p>
      )}

      {configureClaude && claude && (
        <WorkspaceOverlay
          label="Claude authentication"
          className="workspace-confirmation provider-auth-settings"
          onClose={() => setConfigureClaude(false)}
        >
          <div className="max-h-[calc(100dvh-34px)] overflow-y-auto p-4">
            <header className="flex justify-end">
              <Button
                size="icon"
                variant="ghost"
                aria-label="Close Claude authentication"
                onClick={() => setConfigureClaude(false)}
              >
                <X size={17} aria-hidden="true" />
              </Button>
            </header>
            {renderProvider(claude, false)}
          </div>
        </WorkspaceOverlay>
      )}

      {login && (
        <AuthDialog
          provider={login.provider}
          initiallyConnected={login.initiallyConnected}
          done={() => {
            setLogin(undefined);
            void refresh(true, true);
          }}
        />
      )}
    </div>
  );
};
