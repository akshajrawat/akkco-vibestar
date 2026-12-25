import { useState } from "react";
import { Search } from "lucide-react";

import type {
  DisabledModels,
  ProviderId,
  ProviderPreferences as Preferences,
} from "../../../core/domain";
import { providerNames } from "../../../core/execution/providers/contracts";
import type { Detection } from "../../lib/types";
import { ProviderIcon } from "../../components/ui/ProviderIcon";

type AiProvider = Detection & { provider: ProviderId };

const PreferenceSwitch = ({
  label,
  enabled,
  change,
}: {
  label: string;
  enabled: boolean;
  change?: () => void;
}) => (
  <button
    type="button"
    role="switch"
    className="provider-switch"
    aria-label={label}
    aria-checked={enabled}
    disabled={!change}
    onClick={change}
  >
    <span />
  </button>
);

const ModelPreferences = ({
  provider,
  disabled,
  change,
  connect,
}: {
  provider: AiProvider;
  disabled: DisabledModels;
  change?: (disabled: DisabledModels) => void;
  connect?: () => void;
}) => {
  const [query, setQuery] = useState("");
  const id = provider.provider;
  const off = new Set(disabled[id]);
  const search = query.trim().toLowerCase();

  const catalog = provider.models.filter((model) => !model.hidden);

  const models = catalog.filter(
    (model) =>
      model.id.toLowerCase().includes(search) || model.label?.toLowerCase().includes(search),
  );

  const update = (ids: string[], enabled: boolean) => {
    for (const model of ids) {
      if (enabled) {
        off.delete(model);
      } else {
        off.add(model);
      }
    }

    change?.({ ...disabled, [id]: [...off] });
  };

  const allIds = catalog.map((model) => model.id);
  const authAction = id === "claude" ? "Configure" : provider.connected ? "Reconnect" : "Connect";

  return (
    <section className="provider-model-pane" aria-label={`${providerNames[id]} model settings`}>
      <header className="provider-model-toolbar">
        <div className="provider-model-heading">
          <h2>Models</h2>
          {connect && (
            <button
              type="button"
              className="ghost-action-button"
              aria-label={`${authAction} ${providerNames[id]}`}
              onClick={connect}
            >
              {authAction}
            </button>
          )}
        </div>
        {allIds.length > 0 && (
          <>
            <label className="provider-model-search">
              <Search size={15} aria-hidden="true" />
              <input
                type="search"
                aria-label="Search models"
                placeholder="Search models…"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && query) {
                    event.preventDefault();
                    event.stopPropagation();
                    setQuery("");
                  }
                }}
              />
            </label>
            <div className="provider-model-actions">
              <span>
                {allIds.filter((model) => !off.has(model)).length} of {allIds.length} enabled
              </span>
              <div>
                <button
                  type="button"
                  className="ghost-action-button"
                  disabled={!change || allIds.every((model) => !off.has(model))}
                  onClick={() => update(allIds, true)}
                >
                  Enable all
                </button>
                <button
                  type="button"
                  className="ghost-action-button"
                  disabled={!change || allIds.every((model) => off.has(model))}
                  onClick={() => update(allIds, false)}
                >
                  Disable all
                </button>
              </div>
            </div>
          </>
        )}
      </header>
      {models.length > 0 ? (
        <ul className="provider-models" aria-label={`${providerNames[id]} models`}>
          {models.map((model) => {
            const label = model.label?.trim() || model.id;
            const enabled = !off.has(model.id);

            return (
              <li key={model.id}>
                <span>
                  {label}
                  {label !== model.id && <code>{model.id}</code>}
                </span>
                <PreferenceSwitch
                  label={label}
                  enabled={enabled}
                  change={change && (() => update([model.id], !enabled))}
                />
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="provider-model-empty" role="status">
          {allIds.length ? "No matching models." : "No models reported by this CLI."}
        </p>
      )}
    </section>
  );
};

export const ProviderPreferences = ({
  providers,
  preferences,
  change,
  connecting,
  connect,
}: {
  providers: AiProvider[];
  preferences?: Preferences;
  change?: (preferences: Preferences) => void;
  connecting: boolean;
  connect: (id: ProviderId) => void;
}) => {
  const [selected, select] = useState<ProviderId>();
  const active = providers.find((provider) => provider.provider === selected) ?? providers[0];
  const disabledProviders = preferences?.disabled_providers ?? [];
  const disabledModels = preferences?.disabled_models ?? {};
  const canEdit = !!preferences && !!change;

  return (
    <div className="provider-preferences">
      <aside className="provider-sidebar" aria-label="Providers">
        {providers.map((provider) => {
          const id = provider.provider;
          const name = providerNames[id];
          const enabled = !disabledProviders.includes(id);

          const connection = provider.connected
            ? provider.accountLabel || "Connected"
            : provider.installed
              ? "Not connected"
              : "CLI not installed";

          return (
            <div className="provider-choice" key={id}>
              <button
                type="button"
                className="provider-choice-select"
                aria-label={name}
                aria-pressed={id === active?.provider}
                onClick={() => select(id)}
              >
                <ProviderIcon provider={id} size={19} />
                <span>
                  <strong>{name}</strong>
                  <small>{enabled ? connection : "Disabled"}</small>
                </span>
              </button>
              <PreferenceSwitch
                label={`Enable ${name}`}
                enabled={enabled}
                change={
                  canEdit
                    ? () =>
                        change({
                          disabled_models: disabledModels,
                          disabled_providers: enabled
                            ? [...disabledProviders, id]
                            : disabledProviders.filter((off) => off !== id),
                        })
                    : undefined
                }
              />
              {enabled && provider.error && (
                <p className="provider-choice-error warning">{provider.error}</p>
              )}
            </div>
          );
        })}
      </aside>
      {active && (
        <ModelPreferences
          key={active.provider}
          provider={active}
          disabled={disabledModels}
          connect={
            (active.installed || active.provider === "claude") &&
            !disabledProviders.includes(active.provider) &&
            !connecting
              ? () => connect(active.provider)
              : undefined
          }
          change={
            canEdit
              ? (disabled_models) =>
                  change({
                    disabled_models,
                    disabled_providers: disabledProviders,
                  })
              : undefined
          }
        />
      )}
    </div>
  );
};
