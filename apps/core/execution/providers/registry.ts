import type { ProviderId } from "../../domain";
import { AntigravityProvider } from "./antigravity/antigravity";
import { CodexProvider } from "./codex/codex";
import { OpenCodeProvider } from "./opencode/opencode";
import type { AgentProvider, ProviderTraits } from "./contracts";

export const providerFactories: Record<ProviderId, () => AgentProvider> = {
  codex: () => new CodexProvider(),
  antigravity: () => new AntigravityProvider(),
  opencode: () => new OpenCodeProvider(),
};

export const createProvider = (provider: ProviderId = "codex"): AgentProvider =>
  providerFactories[provider]();

export const providerTraits = (provider: ProviderId): ProviderTraits =>
  createProvider(provider).traits;

export const detectProviders = (cwd: string) =>
  Promise.all(
    (Object.keys(providerFactories) as ProviderId[]).map((provider) =>
      createProvider(provider).detect(cwd),
    ),
  );
