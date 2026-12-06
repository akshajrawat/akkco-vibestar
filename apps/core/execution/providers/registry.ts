import { providerIds, type ProviderId } from "../../domain";
import { AntigravityProvider } from "./antigravity/antigravity";
import { ClaudeProvider } from "./claude/claude";
import { CodexProvider } from "./codex/codex";
import { OpenCodeProvider } from "./opencode/opencode";
import type { AgentProvider, ProviderTraits } from "./contracts";

/**
 * Implementation of new provider : Each viber will open a new provider session for itself and will resuse that session till the user
 * explicitly types `/clear` or there is any external error and the old session cannot be recovered. The session should behave the
 * same way it behaves when ran directly through its native cli/ui. It will retain its own compaction, history saving etc - Vibestar
 * will just be a UI above it
 */
const providerFactories: Record<ProviderId, () => AgentProvider> = {
  codex: () => new CodexProvider(),
  antigravity: () => new AntigravityProvider(),
  opencode: () => new OpenCodeProvider(),
  claude: () => new ClaudeProvider(),
};

export const createProvider = (provider: ProviderId = "codex"): AgentProvider =>
  providerFactories[provider]();

export const providerTraits = (provider: ProviderId): ProviderTraits =>
  createProvider(provider).traits;

/** Saved runs name their provider as a string, so unknown names classify nothing. */
export const routineDiagnostic = (provider: unknown) =>
  providerIds.includes(provider as ProviderId)
    ? createProvider(provider as ProviderId).routineDiagnostic
    : undefined;

export const detectProviders = (cwd: string) =>
  Promise.all(
    (Object.keys(providerFactories) as ProviderId[]).map((provider) =>
      createProvider(provider).detect(cwd),
    ),
  );
