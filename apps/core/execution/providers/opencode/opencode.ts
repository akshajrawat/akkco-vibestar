import { AdeError, type NormalizedEvent } from "../../../domain";
import type { AgentProvider, AgentRunRequest, ProviderDetection } from "../contracts";
import { detectOpenCode } from "./opencode-models";
import { openCodeAcpConversation } from "./opencode-acp";
import { acpContextTelemetry } from "../antigravity/antigravity-acp";

export class OpenCodeProvider implements AgentProvider {
  readonly name = "opencode";

  readonly label = "OpenCode";

  readonly traits = {
    acp: true,
    printConversations: false,
    nativeConversations: true,
    preload: false,
    memory: true,
    systemInstructionsOnce: false,
    schedules: false,
    fixedSessionDirectory: true,
  } as const;

  private activeAcp?: ReturnType<typeof openCodeAcpConversation>;

  detect = (cwd: string, signal?: AbortSignal): Promise<ProviderDetection> =>
    detectOpenCode(cwd, signal);

  invocation = (r: AgentRunRequest) => {
    if (!r.conversation) {
      throw new AdeError(
        "provider_unavailable",
        "OpenCode supports persistent Viber conversations. Choose OpenCode inside a Viber.",
      );
    }

    const conversation = openCodeAcpConversation(r);
    this.activeAcp = conversation;
    return conversation;
  };

  shouldObserveStdout = (raw: Record<string, unknown>) =>
    this.activeAcp?.shouldObserveStdout(raw) ?? true;

  normalize = (raw: Record<string, unknown>): NormalizedEvent[] =>
    this.activeAcp?.normalize(raw) ?? [];

  result = () => undefined;

  contextTelemetry = acpContextTelemetry;

  conversationId = (raw: Record<string, unknown>) => this.activeAcp?.conversationId(raw) ?? null;
}
