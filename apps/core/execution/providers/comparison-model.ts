import type { DisabledModels } from "../../domain";
import { enabledCatalog, type ProviderDetection } from "./contracts";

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

export const comparisonSelection = (catalog: ProviderDetection, disabled: DisabledModels) => {
  const candidates = enabledCatalog(catalog, disabled).models.flatMap((model) => {
    const effort = efforts.find((value) => model.supportedEfforts.includes(value));
    return !model.hidden && effort ? [{ model: model.id, effort }] : [];
  });

  return candidates.sort(
    (a, b) =>
      economyTier(a.model) - economyTier(b.model) ||
      efforts.indexOf(a.effort) - efforts.indexOf(b.effort),
  )[0];
};

export const offlineMemorySelection = (catalog: ProviderDetection, disabled: DisabledModels) => {
  const model = enabledCatalog(catalog, disabled).models.find(
    ({ id, hidden, supportedEfforts }) =>
      id === "gpt-6-luna" && !hidden && supportedEfforts.includes("low"),
  );

  return model && { model: model.id, effort: "low" };
};
