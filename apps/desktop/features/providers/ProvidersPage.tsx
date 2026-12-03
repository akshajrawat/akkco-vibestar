import { useState, type FormEvent } from "react";
import { RefreshCw, CheckCircle2 } from "lucide-react";

import { errorMessage, rpc } from "../../lib/api";
import { useProviders } from "../../hooks/useWorkspace";
import { AuthDialog } from "./AuthDialog";
import { Button } from "../../components/ui/button";
import { PageHeader, ListSkeleton } from "../../components/ui/PageHeader";
import { ProviderIcon } from "../../components/ui/ProviderIcon";

export const ProvidersPage = () => {
  const { providers, loading, error, refresh } = useProviders();
  const [login, setLogin] = useState<{ provider: string; initiallyConnected: boolean }>();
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

  return (
    <div className="page px-[clamp(20px,_3vw,_48px)] py-7.5 flex-1 min-h-0 providers-page">
      <PageHeader
        title="Providers"
        description="Connect developer tools in the Vibestar Core environment."
        actions={
          <button
            type="button"
            className="ghost-action-button inline-flex items-center gap-1.5 [border:0] px-2.5 py-1.5 text-[12px] font-medium [transition:background_var(--motion-fast),_color_var(--motion-fast)] disabled:opacity-50 focus-visible:[outline:1px_solid_var(--focus-ring)] focus-visible:outline-offset-[2px]"
            disabled={loading}
            onClick={() => void refresh()}
            aria-label="Refresh providers"
          >
            <RefreshCw size={13} className={loading ? "spinning" : ""} aria-hidden="true" />
            <span>{loading ? "Detecting providers…" : "Refresh"}</span>
          </button>
        }
      />
      {error && (
        <p className="error-box px-3 py-2 mx-0 my-2 text-[12px] whitespace-pre-wrap wrap-anywhere">
          {error}
        </p>
      )}
      {loading && !providers.length && <ListSkeleton label="Detecting providers" />}
      <div className="provider-list grid gap-3.5">
        {providers.map((p) => {
          const name =
            p.provider === "github"
              ? "GitHub"
              : p.provider === "codex"
                ? "OpenAI Codex"
                : p.provider === "claude"
                  ? "Claude Code"
                  : p.provider === "opencode"
                    ? "OpenCode"
                    : "Google Antigravity";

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
                <h2>{name}</h2>
                <p className={connected ? "success" : "subtle"}>
                  {connected && <CheckCircle2 size={12} />}{" "}
                  {connected
                    ? "Connected"
                    : isClaude && claudeAuth?.mode === "subscription"
                      ? p.installed
                        ? "Subscription gated"
                        : "Provider runtime unavailable"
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
                          Uses your Claude Console API key (ANTHROPIC_API_KEY) billed through
                          Anthropic Console. Never falls back to subscription credentials.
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
                          Native CLI browser sign-in and status use the unmodified Claude Code
                          binary without copying tokens. Subscription discovery and Vibestar turns
                          remain gated without Anthropic approval.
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

                <details>
                  <summary>
                    {models.length ? `${models.length} available models` : "Model availability"}
                  </summary>
                  <p className="subtle">{p.version || "Provider runtime unavailable"}</p>
                  <p className="subtle">
                    {p.capabilities.join(" · ") || "Capabilities unavailable"}
                  </p>

                  {models.length > 0 && (
                    <pre>
                      {models
                        .map((m) => `${m.label || m.id} · ${m.supportedEfforts.join(", ")}`)
                        .join("\n")}
                    </pre>
                  )}
                  {!models.length && <p className="subtle">No models reported by this provider.</p>}
                </details>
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
                  {`Connect ${
                    p.provider === "github"
                      ? "GitHub"
                      : p.provider === "codex"
                        ? "Codex"
                        : p.provider === "opencode"
                          ? "OpenCode"
                          : "Antigravity"
                  }`}
                </Button>
              )}
            </section>
          );
        })}
      </div>

      <p className="provider-footnote text-ink-muted text-[11px]">
        Provider sign-in is managed by each tool’s official CLI or configured Console API key.
      </p>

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
