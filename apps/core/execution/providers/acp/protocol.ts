import { dirname } from "node:path";
import { sharedFilesMount, sharedServicesMount } from "../../../computers/contracts";
import type { NormalizedEvent } from "../../../domain";
import { contextReading, object, type AgentRunRequest, type ContextTelemetry } from "../contracts";

export const sharedDirectories = (request: Pick<AgentRunRequest, "sharedComputer" | "access">) =>
  request.sharedComputer
    ? [
        sharedFilesMount,
        ...(request.access === "workspace-write" ? [dirname(sharedServicesMount)] : []),
      ]
    : [];

export const isResponse = (raw: Record<string, unknown>) =>
  raw.jsonrpc === "2.0" && raw.method === undefined;

export const successResult = (raw: Record<string, unknown>) => {
  if (
    !isResponse(raw) ||
    "error" in raw ||
    !raw.result ||
    typeof raw.result !== "object" ||
    Array.isArray(raw.result)
  ) {
    return null;
  }

  return object(raw.result);
};

/**
 * Normalizes ACP JSON-RPC notifications and results into unified Vibestar NormalizedEvents.
 */
export const acpNormalize = (
  raw: Record<string, unknown>,
  tools = new Map<unknown, { name: unknown; kind: unknown }>(),
): NormalizedEvent[] => {
  // Session update notification
  if (raw.method === "session/update") {
    const params = object(raw.params);
    let update = object(params.update);
    const type = String(update.sessionUpdate);

    if (type === "agent_message_chunk") {
      const content = object(update.content);

      const text =
        typeof content.text === "string"
          ? content.text
          : typeof update.content === "string"
            ? update.content
            : "";

      return [
        {
          kind: "message",
          data: {
            call_id: update.messageId || "agent_message",
            text_delta: text,
          },
        },
      ];
    }

    if (type === "agent_thought_chunk") {
      const content = object(update.content);

      const text =
        typeof content.text === "string"
          ? content.text
          : typeof update.content === "string"
            ? update.content
            : "";

      return [
        {
          kind: "analysis.status",
          data: {
            text_delta: text,
          },
        },
      ];
    }

    if ((type === "tool_call" || type === "tool_call_update") && update.toolCallId != null) {
      const prior = tools.get(update.toolCallId);

      const classification = {
        name: update.name ?? prior?.name ?? update.title,
        kind: update.kind ?? prior?.kind,
      };

      tools.set(update.toolCallId, classification);
      update = { ...update, ...classification };
    }

    if (type === "tool_call" || type === "tool_call_update") {
      const toolName = String(update.name || "");
      const kindName = String(update.kind || "");
      const reportedStatus = typeof update.status === "string" ? update.status : undefined;
      let status = reportedStatus ?? (type === "tool_call" ? "running" : undefined);
      let kind: NormalizedEvent["kind"] = "analysis.status";

      if (
        kindName === "read" ||
        ["read_file", "view_file", "list_dir", "grep_search", "find_by_name"].includes(toolName)
      ) {
        kind = "file.read";
      } else if (
        kindName === "edit" ||
        ["write_to_file", "replace_file_content", "edit_file", "write_file"].includes(toolName)
      ) {
        kind = "file.changed";
      } else if (
        kindName === "execute" ||
        ["run_command", "send_command_input", "Bash", "shell", "execute"].includes(toolName)
      ) {
        status = reportedStatus ?? (type === "tool_call" ? "pending" : undefined);

        if (status === "in_progress") {
          kind = "command.started";
        } else if (status && ["completed", "failed", "DONE", "ERROR"].includes(status)) {
          kind = "command.finished";
        } else {
          kind = "command.output";
        }
      }

      const args = object(update.args ?? update.rawInput ?? update.raw_input);
      const location = Array.isArray(update.locations) ? object(update.locations[0]) : {};

      const contentText = Array.isArray(update.content)
        ? update.content
            .flatMap((entry) => {
              const block = object(entry);
              const content = object(block.content);
              return block.type === "content" &&
                content.type === "text" &&
                typeof content.text === "string" &&
                content.text.length
                ? [content.text]
                : [];
            })
            .join("\n")
        : "";

      return [
        {
          kind,
          data: {
            call_id: update.toolCallId,
            tool: toolName,
            arguments: args,
            command: args.CommandLine ?? args.command,
            path:
              args.Path ??
              args.AbsolutePath ??
              args.TargetFile ??
              args.file_path ??
              location.path ??
              args.path,
            status: status === "failed" || status === "ERROR" ? "failed" : status,
            exit_code: update.exitCode ?? update.exit_code,
            stdout:
              contentText ||
              (update.stdout ?? update.output ?? update.rawOutput ?? update.raw_output),
            stderr: update.stderr ?? object(update.error).message,
          },
        },
      ];
    }

    if (type === "usage_update") {
      return [{ kind: "analysis.status", data: { usage: update } }];
    }

    return [];
  }

  const result = successResult(raw);
  if (!result || raw.id !== 6 || result.stopReason === "cancelled") {
    return [];
  }

  return result.stopReason === "end_turn"
    ? [{ kind: "run.completed", data: result }]
    : [{ kind: "run.failed", data: { stopReason: result.stopReason ?? "missing stop reason" } }];
};

/** ACP `usage_update` reports tokens in context (`used`) and the context window (`size`). */
export const acpContextTelemetry = (raw: Record<string, unknown>): ContextTelemetry | null => {
  const params = object(raw.params);
  const update = object(params.update);
  if (
    raw.method !== "session/update" ||
    update.sessionUpdate !== "usage_update" ||
    (update.used === undefined && update.size === undefined)
  ) {
    return null;
  }

  return contextReading(params.sessionId, update.used, update.size);
};
