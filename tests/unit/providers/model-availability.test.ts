import { expect, it } from "vitest";

import { SettingsSchema, defaultSettings } from "../../../apps/core/domain";
import {
  comparisonSelection,
  offlineMemorySelection,
} from "../../../apps/core/execution/providers/comparison-model";
import {
  enabledCatalog,
  modelAvailabilityError,
  selectionError,
  type ProviderDetection,
} from "../../../apps/core/execution/providers/contracts";

const catalog = (provider: string, ids: string[], defaultId?: string): ProviderDetection => ({
  provider,
  installed: true,
  version: "fixture",
  connected: true,
  models: ids.map((id) => ({ id, supportedEfforts: ["high"], isDefault: id === defaultId })),
  efforts: ["high"],
  capabilities: [],
  error: null,
});

it("keeps every reported model available for settings saved before model overrides existed", () => {
  const { disabled_models: _removed, disabled_providers: _providers, ...legacy } = defaultSettings;
  const settings = SettingsSchema.parse(legacy);
  const codex = catalog("codex", ["sol", "luna"]);

  expect(settings.disabled_models).toEqual({});
  expect(settings.disabled_providers).toEqual([]);

  expect(enabledCatalog(codex, settings.disabled_models).models.map((m) => m.id)).toEqual([
    "sol",
    "luna",
  ]);

  expect(modelAvailabilityError(codex, "sol", settings.disabled_models)).toBeNull();
});

it("disables a model only for the provider it was disabled under", () => {
  const disabled = { codex: ["shared-id"] };

  expect(enabledCatalog(catalog("codex", ["shared-id", "sol"]), disabled).models).toHaveLength(1);
  expect(enabledCatalog(catalog("opencode", ["shared-id"]), disabled).models).toHaveLength(1);

  expect(modelAvailabilityError(catalog("opencode", ["shared-id"]), "shared-id", disabled)).toBe(
    null,
  );
});

it("refuses a disabled selection, including a CLI default that resolves to it", () => {
  const codex = catalog("codex", ["sol", "luna"], "sol");
  const disabled = { codex: ["sol"] };

  expect(modelAvailabilityError(codex, "sol", disabled)).toMatch(
    /Codex model 'sol' is disabled\. Choose another model/,
  );

  expect(modelAvailabilityError(codex, "", disabled)).toMatch(/'sol' is disabled/);
  expect(modelAvailabilityError(codex, "luna", disabled)).toBeNull();
});

it("reports when every model of a provider is disabled", () => {
  expect(
    modelAvailabilityError(catalog("opencode", ["a", "b"]), "a", { opencode: ["a", "b"] }),
  ).toMatch(/All OpenCode models are disabled/);
});

it("keeps a disabled choice through a failed refresh and applies it when the model returns", () => {
  const disabled = SettingsSchema.parse(
    JSON.parse(JSON.stringify({ ...defaultSettings, disabled_models: { codex: ["luna"] } })),
  ).disabled_models;

  const failedRefresh = { ...catalog("codex", []), connected: false, error: "Login expired" };
  expect(enabledCatalog(failedRefresh, disabled).models).toEqual([]);
  expect(modelAvailabilityError(failedRefresh, "luna", disabled)).toMatch(/'luna' is disabled/);
  expect(modelAvailabilityError(failedRefresh, "sol", disabled)).toBeNull();

  const recovered = catalog("codex", ["sol", "luna"]);
  expect(enabledCatalog(recovered, disabled).models.map((m) => m.id)).toEqual(["sol"]);
  expect(modelAvailabilityError(recovered, "luna", disabled)).toMatch(/'luna' is disabled/);
});

it("asks to reconnect a disconnected provider before reporting a disabled or missing model", () => {
  const config = { model: "luna", effort: "high", timeout_secs: 60 };
  const disconnected = { ...catalog("codex", []), connected: false };

  expect(selectionError(disconnected, config, { codex: ["luna"] })).toBe(
    "Connect Codex in Settings → AI Providers to send messages.",
  );

  expect(selectionError({ ...disconnected, error: "Login expired" }, config)).toBe("Login expired");

  expect(selectionError(catalog("codex", ["luna", "sol"]), config, { codex: ["luna"] })).toMatch(
    /'luna' is disabled/,
  );

  expect(selectionError(catalog("codex", ["luna"]), config)).toBeNull();
});

it("prefers Gemini Flash over Gemini Pro without substring collisions in comparisonSelection", () => {
  const antigravity: ProviderDetection = {
    ...catalog("antigravity", []),
    models: [
      { id: "gemini-2.5-pro", supportedEfforts: ["low", "high"] },
      { id: "gemini-2.5-flash-profile", supportedEfforts: ["medium", "high"] },
      { id: "gemini-2.5-flash", supportedEfforts: ["high"] },
    ],
  };

  expect(comparisonSelection(antigravity, {})).toEqual({
    model: "gemini-2.5-flash-profile",
    effort: "medium",
  });

  const flashAndPro = catalog("antigravity", ["gemini-2.5-pro", "gemini-2.5-flash"]);

  expect(comparisonSelection(flashAndPro, {})).toEqual({
    model: "gemini-2.5-flash",
    effort: "high",
  });
});

it("skips hidden and disabled models and chooses the lowest supported effort", () => {
  const antigravity: ProviderDetection = {
    ...catalog("antigravity", []),
    models: [
      { id: "gemini-2.5-flash-lite", supportedEfforts: ["none", "low"], hidden: true },
      { id: "gemini-2.5-flash", supportedEfforts: ["low", "high"] },
      { id: "gemini-2.5-pro", supportedEfforts: ["high", "minimal", "medium"] },
    ],
  };

  expect(comparisonSelection(antigravity, { antigravity: ["gemini-2.5-flash"] })).toEqual({
    model: "gemini-2.5-pro",
    effort: "minimal",
  });

  expect(
    comparisonSelection(antigravity, {
      antigravity: ["gemini-2.5-flash", "gemini-2.5-pro"],
    }),
  ).toBeUndefined();
});

it("uses only GPT-6 Luna at Low effort for offline memory comparison", () => {
  const detected: ProviderDetection = {
    ...catalog("codex", ["gpt-6.2-mini", "gpt-6.2-luna"]),
    models: [
      ...catalog("codex", ["gpt-6.2-mini", "gpt-6.2-luna"]).models,
      { id: "gpt-6-luna", supportedEfforts: ["none", "low", "high"] },
    ],
  };

  expect(offlineMemorySelection(detected, {})).toEqual({ model: "gpt-6-luna", effort: "low" });
  expect(offlineMemorySelection(detected, { codex: ["gpt-6-luna"] })).toBeUndefined();
});
