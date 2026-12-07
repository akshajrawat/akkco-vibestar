import {
  AdeError,
  memoryProviderIds,
  type DisabledModels,
  type ProviderId,
  type Settings,
} from "../../domain";
import {
  enabledCatalog,
  providerDisabledError,
  type ProviderDetection,
} from "../../execution/providers/contracts";

export interface MemoryModel {
  provider: ProviderId;
  model: string;
  effort: string;
}

// Official CLI catalogs provide capabilities and model IDs, but do not expose token prices.
const economyTier = (id: string) => {
  const parts = id.toLowerCase().split(/[^a-z0-9]+/);
  if (["nano", "lite", "free"].some((tier) => parts.includes(tier))) {
    return 0;
  }

  if (["mini", "spark", "luna", "haiku", "flash"].some((tier) => parts.includes(tier))) {
    return 1;
  }

  if (["sol", "terra", "sonnet", "pro"].some((tier) => parts.includes(tier))) {
    return 2;
  }

  return 3;
};

const efforts = [
  "none",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "ultrathink",
  "default",
];

const rank = (selection: { model: string; effort: string }) =>
  economyTier(selection.model) * efforts.length + efforts.indexOf(selection.effort);

/** The cheapest visible model of one provider, at its lowest reasoning effort. */
export const economicalSelection = (catalog: ProviderDetection, disabled: DisabledModels) =>
  enabledCatalog(catalog, disabled)
    .models.flatMap((model) => {
      const effort = efforts.find((value) => model.supportedEfforts.includes(value));
      return !model.hidden && effort ? [{ model: model.id, effort }] : [];
    })
    .sort((a, b) => rank(a) - rank(b))[0];

/**
 * Resolves the configured memory model. Automatic selection picks the cheapest model across the
 * connected providers that can run isolated turns; a configured model is never swapped.
 */
export const selectMemoryModel = async (
  settings: Pick<Settings, "viber_memory" | "disabled_providers" | "disabled_models">,
  detect: (provider: ProviderId, signal: AbortSignal) => Promise<ProviderDetection>,
  signal: AbortSignal,
): Promise<MemoryModel> => {
  const configured = settings.viber_memory.model;
  if (configured) {
    const disabled = providerDisabledError(configured.provider, settings.disabled_providers);
    if (disabled) {
      throw new AdeError("provider_unavailable", disabled);
    }

    return configured;
  }

  const candidates: (MemoryModel & { rank: number })[] = [];
  for (const provider of memoryProviderIds) {
    if (settings.disabled_providers.includes(provider)) {
      continue;
    }

    const detected = await detect(provider, signal).catch(() => undefined);
    signal.throwIfAborted();

    const selection =
      detected?.installed && detected.connected
        ? economicalSelection(detected, settings.disabled_models)
        : undefined;

    if (selection) {
      candidates.push({ provider, ...selection, rank: rank(selection) });
    }
  }

  const [best] = candidates.sort((a, b) => a.rank - b.rank);
  if (!best) {
    throw new AdeError(
      "provider_unavailable",
      "Memory needs a connected Codex, Antigravity or Claude model. Connect one in Settings → AI Providers, or choose a memory model.",
    );
  }

  return { provider: best.provider, model: best.model, effort: best.effort };
};
