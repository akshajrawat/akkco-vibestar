import {
  AdeError,
  memoryProviderIds,
  type DisabledModels,
  type ProviderId,
  type Settings,
} from "../../domain";
import {
  enabledCatalog,
  providerCapability,
  providerDisabledError,
  type ProviderDetection,
} from "../../execution/providers/contracts";

export type MemoryProviderId = (typeof memoryProviderIds)[number];

export interface MemoryModel {
  provider: MemoryProviderId;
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
 * Memory runs in the background, where Antigravity needs ACP. The runner rejects background
 * Antigravity turns without it.
 */
export const runsMemoryInBackground = (provider: MemoryProviderId, detection: ProviderDetection) =>
  provider !== "antigravity" || detection.capabilities.includes(providerCapability.acp);

/** The cheapest model across the installed, connected providers that can run memory updates. */
export const cheapestMemoryModel = (
  detections: { provider: MemoryProviderId; detection: ProviderDetection | undefined }[],
  settings: Pick<Settings, "disabled_providers" | "disabled_models">,
): MemoryModel | undefined =>
  detections
    .flatMap(({ provider, detection }) => {
      if (
        !detection?.installed ||
        !detection.connected ||
        settings.disabled_providers.includes(provider) ||
        !runsMemoryInBackground(provider, detection)
      ) {
        return [];
      }

      const selection = economicalSelection(detection, settings.disabled_models);
      return selection ? [{ provider, ...selection }] : [];
    })
    .sort((a, b) => rank(a) - rank(b))[0];

/**
 * Resolves the configured memory model, or the cheapest one when none is chosen. A configured
 * model is never swapped.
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

  const detections = [];
  for (const provider of memoryProviderIds) {
    if (!settings.disabled_providers.includes(provider)) {
      detections.push({
        provider,
        detection: await detect(provider, signal).catch(() => undefined),
      });

      signal.throwIfAborted();
    }
  }

  const best = cheapestMemoryModel(detections, settings);
  if (!best) {
    throw new AdeError(
      "provider_unavailable",
      "Memory needs a connected Codex, Antigravity (with ACP) or Claude model. Connect one in Settings → AI Providers, or choose a memory model.",
    );
  }

  return best;
};
