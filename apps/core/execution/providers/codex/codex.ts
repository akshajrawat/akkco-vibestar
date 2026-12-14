import { sharedDirectories } from "../acp/protocol";
import { capture, checked } from "../../runtime/process";
import {
  object,
  providerCapability,
  verifyFlags,
  type AgentProvider,
  type AgentRunRequest,
  type ProviderDetection,
} from "../contracts";
import type { NormalizedEvent } from "../../../domain";
import { discoverCodexModels } from "./codex-models";
import { codexSchema, codexResult } from "./codex-schema";
import { codexContextTelemetry, codexConversation, codexSessionEvent } from "./codex-conversation";

export class CodexProvider implements AgentProvider {
  readonly name = "codex";

  readonly label = "Codex";

  readonly traits = {
    acp: false,
    printConversations: false,
    nativeConversations: true,
    systemInstructionsOnce: false,
    schedules: true,
    fixedSessionDirectory: false,
  } as const;

  outputSchema = codexSchema;

  parseStructuredOutput = codexResult;

  detect = async (cwd: string, signal?: AbortSignal): Promise<ProviderDetection> => {
    const d: ProviderDetection = {
      provider: this.name,
      installed: false,
      version: "",
      connected: false,
      models: [],
      efforts: [],
      capabilities: [],
      error: null,
    };

    try {
      d.version = await checked("codex", ["--version"], cwd, signal);
      d.installed = true;
      const rootHelp = await checked("codex", ["--help"], cwd, signal);
      verifyFlags(rootHelp, ["--no-daemon"]);
      const help = await checked("codex", ["exec", "--help"], cwd, signal);

      verifyFlags(help, [
        "--json",
        "--sandbox",
        "--output-schema",
        "--ignore-user-config",
        "--ignore-rules",
        "--skip-git-repo-check",
      ]);

      d.capabilities = [
        "read-only",
        "workspace-write",
        "structured-events",
        "schema",
        "subscription-auth",
        providerCapability.officialCli,
      ];

      if (rootHelp.includes("app-server")) {
        d.capabilities.push(providerCapability.nativeConversations);
      }

      const login = await capture("codex", ["login", "status"], cwd, signal);
      const output = login.stdout + login.stderr;
      d.connected = login.code === 0 && output.includes("ChatGPT");
      d.accountLabel = d.connected ? "ChatGPT subscription" : undefined;
      if (login.code === 0 && !d.connected) {
        d.error = "API-key login detected. Connect with ChatGPT to use your subscription.";
      }

      if (d.connected) {
        Object.assign(d, await discoverCodexModels(cwd, signal));
        d.efforts = d.models.find((m) => m.isDefault)?.supportedEfforts || [];
      }
    } catch (e) {
      d.error = String(e);
    }

    return d;
  };

  /** One-shot exec never asks the broker, so it may write only when full mode already allows it. */
  private execWritable = (r: AgentRunRequest) =>
    !r.background && r.access === "workspace-write" && r.permissionMode === "full";

  invocation = (r: AgentRunRequest) =>
    r.conversation
      ? codexConversation(r)
      : {
          program: "codex",
          args: [
            "--no-daemon",
            "exec",
            "--ignore-user-config",
            "--ignore-rules",
            ...(r.workspaceType === "utility" ? ["--skip-git-repo-check"] : []),
            ...sharedDirectories(r).flatMap((directory) => ["--add-dir", directory]),
            "--json",
            "--color",
            "never",
            "--sandbox",
            this.execWritable(r) ? "workspace-write" : "read-only",
            "-C",
            r.cwd,
            "-c",
            `model_reasoning_effort=${JSON.stringify(r.config.effort)}`,
            "-c",
            'approval_policy="never"',
            "-c",
            'forced_login_method="chatgpt"',
            "-c",
            "analytics.enabled=false",
            "-c",
            `sandbox_workspace_write.network_access=${this.execWritable(r)}`,
            "--output-schema",
            r.schemaPath,
            ...(r.config.model ? ["--model", r.config.model] : []),
            "-",
          ],
          input: r.prompt,
        };

  normalize = (raw: Record<string, unknown>): NormalizedEvent[] => {
    if (typeof raw.method === "string" || raw.result) {
      const translated = codexSessionEvent(raw);
      if (translated === raw) {
        return [];
      }

      raw = translated;
    }

    const event = raw.type;
    const item = object(raw.item);
    if (["userMessage", "user_message", "user_input"].includes(String(item.type))) {
      return [];
    }

    let kind: NormalizedEvent["kind"] = "analysis.status";
    if (event === "thread.started") {
      kind = "run.started";
    } else if (event === "turn.completed") {
      kind = "run.completed";
    } else if (event === "turn.failed" || event === "error") {
      kind = "run.failed";
    } else if (["item.started", "item.updated", "item.completed"].includes(String(event))) {
      if (item.type === "agent_message") {
        kind = "message";
      } else if (item.type === "file_change") {
        kind = "file.changed";
      } else if (item.type === "command_execution") {
        kind =
          event === "item.started"
            ? "command.started"
            : event === "item.completed"
              ? "command.finished"
              : "command.output";
      }
    }

    return [
      {
        kind,
        data: Object.keys(item).length
          ? {
              call_id: item.id,
              tool: item.name || item.tool || item.type,
              arguments: item.arguments ?? item.input,
              query: item.query,
              path: item.path,
              text: item.text,
              text_delta: item.text_delta,
              phase: item.phase,
              command: item.command,
              stdout: item.stdout ?? item.aggregated_output,
              stdout_delta: item.stdout_delta,
              output_source:
                item.stdout !== undefined
                  ? "stdout"
                  : item.aggregated_output !== undefined
                    ? "aggregate"
                    : undefined,
              stderr: item.stderr,
              exit_code: item.exit_code,
              duration_ms: item.duration_ms,
              status: item.status || (event === "item.completed" ? "completed" : "running"),
              files: Array.isArray(item.changes)
                ? item.changes.map((change) => object(change).path)
                : undefined,
            }
          : raw,
      },
    ];
  };

  result = (raw: Record<string, unknown>) => {
    if (typeof raw.method === "string") {
      raw = codexSessionEvent(raw);
    }

    const item = object(raw.item);
    if (
      raw.type === "item.completed" &&
      item.type === "agent_message" &&
      typeof item.text === "string"
    ) {
      try {
        return JSON.parse(item.text);
      } catch {
        return undefined;
      }
    }

    return undefined;
  };

  contextTelemetry = codexContextTelemetry;

  conversationId = (raw: Record<string, unknown>) => {
    if (typeof raw.method === "string" || raw.result) {
      raw = codexSessionEvent(raw);
    }

    return typeof raw.thread_id === "string" ? raw.thread_id : null;
  };
}
