import { useState } from "react";
import { RefreshCw, CheckCircle2 } from "lucide-react";

import type { DisabledModels, ProviderId } from "../../../core/domain";
import type { Detection } from "../../lib/types";
import { useProviders } from "../../hooks/useWorkspace";
import { AuthDialog } from "./AuthDialog";
import { Button } from "../../components/ui/button";
import { PageHeader, ListSkeleton } from "../../components/ui/PageHeader";
import { ProviderIcon } from "../../components/ui/ProviderIcon";

const providerTitles: Record<string, { name: string; short: string }> = {
  github: { name: "GitHub", short: "GitHub" },
  codex: { name: "OpenAI Codex", short: "Codex" },
  opencode: { name: "OpenCode", short: "OpenCode" },
  antigravity: { name: "Google Antigravity", short: "Antigravity" },
};

const headers = {
  all: {
    title: "Providers",
    description: "Connect your developer tools through their official command-line sign-in.",
  },
  ai: {
    title: "AI Providers",
    description: "Connect AI providers and choose which of their models Vibers can use.",
  },
  github: {
    title: "GitHub",
    description: "Connect GitHub through the official gh sign-in for repository access.",
  },
};

export interface ModelControls {
  disabled: DisabledModels;
  change: (disabled: DisabledModels) => void;
}

const ModelList = ({ provider, controls }: { provider: Detection; controls?: ModelControls }) => {
  const id = provider.provider as ProviderId;
  const off = controls?.disabled[id] ?? [];

  if (!controls) {
    return (
      <pre>
        {provider.models
          .map((m) => `${m.label || m.id} · ${m.supportedEfforts.join(", ")}`)
          .join("\n")}
      </pre>
    );
  }

  const toggle = (model: string, enabled: boolean) => {
    const others = off.filter((item) => item !== model);
    controls.change({ ...controls.disabled, [id]: enabled ? others : [...others, model] });
  };

  return (
    <ul className="provider-models" aria-label={`${providerTitles[id]?.short ?? id} models`}>
      {provider.models.map((model) => {
        const enabled = !off.includes(model.id);
        const label = model.label || model.id;

        return (
          <li key={model.id}>
            <span>
              {label}
              <small>{model.supportedEfforts.join(", ") || "No adjustable reasoning"}</small>
            </span>
            <button
              type="button"
              role="switch"
              aria-label={label}
              aria-checked={enabled}
              className="group relative h-6 w-11 shrink-0 rounded-full bg-neutral-950 aria-checked:bg-neutral-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
              onClick={() => toggle(model.id, !enabled)}
            >
              <span className="absolute top-0.5 left-0.5 size-5 rounded-full bg-neutral-500 transition-transform group-aria-checked:translate-x-5 group-aria-checked:bg-neutral-400 motion-reduce:transition-none" />
            </button>
          </li>
        );
      })}
    </ul>
  );
};

const ProviderRow = ({
  provider: p,
  login,
  connect,
  controls,
}: {
  provider: Detection;
  login: string;
  connect: (provider: string) => void;
  controls?: ModelControls;
}) => {
  const title = providerTitles[p.provider] ?? { name: p.provider, short: p.provider };
  const off = controls?.disabled[p.provider as ProviderId] ?? [];
  const enabledCount = p.models.filter((model) => !off.includes(model.id)).length;

  const summary = !p.models.length
    ? "Model availability"
    : controls
      ? `${enabledCount} of ${p.models.length} models enabled`
      : `${p.models.length} available models`;

  return (
    <section className="provider-row flex items-start gap-3.5 p-6 border border-border-subtle">
      <div className="provider-icon border border-border-default grid place-items-center text-ink-secondary">
        <ProviderIcon provider={p.provider} size={20} />
      </div>

      <div className="provider-info flex-1 min-w-0">
        <h2>{title.name}</h2>
        <p className={p.connected ? "success" : "subtle"}>
          {p.connected && <CheckCircle2 size={12} />}{" "}
          {p.connected ? "Connected" : p.installed ? "Not connected" : "CLI not installed"}
        </p>
        {p.accountLabel && <p className="subtle">{p.accountLabel}</p>}
        {p.error && <p className="warning">{p.error}</p>}
        {p.provider !== "github" && (
          <details>
            <summary>{summary}</summary>
            <p className="subtle">{p.version || "CLI not installed"}</p>
            <p className="subtle">{p.capabilities.join(" · ") || "Capabilities unavailable"}</p>
            {p.models.length > 0 ? (
              <ModelList provider={p} controls={controls} />
            ) : (
              <p className="subtle">
                {controls && off.length
                  ? "No models reported by this CLI. Your model choices are kept until it reports them again."
                  : "No models reported by this CLI."}
              </p>
            )}
          </details>
        )}
        {p.provider === "github" && <p className="subtle">{p.version || "CLI not installed"}</p>}
      </div>

      {p.connected ? (
        <button
          type="button"
          className="ghost-action-button inline-flex items-center gap-1.5 [border:0] px-2.5 py-1.5 text-[12px] font-medium [transition:background_var(--motion-fast),_color_var(--motion-fast)] disabled:opacity-50 focus-visible:[outline:1px_solid_var(--focus-ring)] focus-visible:outline-offset-[2px]"
          disabled={!p.installed || !!login}
          onClick={() => connect(p.provider)}
        >
          <RefreshCw size={13} aria-hidden="true" />
          <span>Reconnect</span>
        </button>
      ) : (
        <Button disabled={!p.installed || !!login} onClick={() => connect(p.provider)}>
          {`Connect ${title.short}`}
        </Button>
      )}
    </section>
  );
};

/** Lists provider connections; `scope` limits it to AI providers or GitHub inside Settings. */
export const ProvidersPage = ({
  scope = "all",
  models,
}: {
  scope?: "all" | "ai" | "github";
  models?: ModelControls;
}) => {
  const { providers, loading, error, refresh } = useProviders();
  const [login, setLogin] = useState("");
  const ai = providers.filter((p) => p.provider !== "github");
  const github = providers.filter((p) => p.provider === "github");

  const groups = [
    ...(scope !== "github" ? [{ id: "ai", title: "AI Providers", items: ai }] : []),
    ...(scope !== "ai" ? [{ id: "github", title: "GitHub", items: github }] : []),
  ];

  const empty = !loading && !error && groups.every((group) => !group.items.length);

  return (
    <div className="page px-[clamp(20px,_3vw,_48px)] py-7.5 flex-1 min-h-0 providers-page">
      <PageHeader
        title={headers[scope].title}
        description={headers[scope].description}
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
      {groups.map(
        (group) =>
          group.items.length > 0 && (
            <section
              key={group.id}
              className="provider-group"
              aria-labelledby={scope === "all" ? `provider-group-${group.id}` : undefined}
            >
              {scope === "all" && <h2 id={`provider-group-${group.id}`}>{group.title}</h2>}
              <div className="provider-list grid gap-3.5">
                {group.items.map((p) => (
                  <ProviderRow
                    key={p.provider}
                    provider={p}
                    login={login}
                    connect={setLogin}
                    controls={group.id === "ai" ? models : undefined}
                  />
                ))}
              </div>
            </section>
          ),
      )}

      <p className="provider-footnote text-ink-muted text-[11px]">
        Subscriptions and authentication are managed by the official CLIs in your execution
        environment.
      </p>

      {login && (
        <AuthDialog
          provider={login}
          initiallyConnected={providers.find((p) => p.provider === login)?.connected}
          done={() => {
            setLogin("");
            void refresh();
          }}
        />
      )}
    </div>
  );
};
