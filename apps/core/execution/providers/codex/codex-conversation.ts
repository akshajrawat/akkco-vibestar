import { basename, isAbsolute } from "node:path";

import { AdeError } from "../../../domain";
import type { ProcessInputProtocol } from "../../runtime/process";
import type { PermissionDecision, PermissionMode } from "../../permissions/contracts";
import { shellInterpreters } from "../../permissions/safety";
import { extractToolPaths, withdrawablePermissions } from "../../permissions/tool";
import { sharedDirectories } from "../acp/protocol";
import {
  contextReading,
  contextReset,
  corruptSessionData,
  object,
  type AgentRunRequest,
  type ContextTelemetry,
} from "../contracts";

/**
 * Auto mode lets Codex's sandbox approve routine commands and asks only for escalations. Other
 * modes send every untrusted command and patch to the broker, which applies the mode and the
 * safety floor; full mode still widens the sandbox. A read-only background turn has no one to ask.
 */
const codexApprovalPolicy = (mode: PermissionMode | undefined, quiet: boolean) =>
  quiet ? "never" : mode === "auto" ? "on-request" : "untrusted";

const shellQuote = (arg: string) =>
  /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;

const approvalMethods = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "execCommandApproval",
  "applyPatchApproval",
]);

/** Dispatch one authorized turn, then close the owned process. */
export const codexConversation = (request: AgentRunRequest) => {
  const writable = request.access === "workspace-write";
  const quiet = Boolean(request.background) && !writable;
  const approvalPolicy = codexApprovalPolicy(request.permissionMode, quiet);
  const fullAccess = writable && request.permissionMode === "full";
  let send: (message: unknown) => void;
  let end: () => void;
  let phase: "initialize" | "thread" | "turn" | "finished" = "initialize";
  let threadId = request.conversation?.threadId;
  let turnId: string | undefined;
  const permissions = withdrawablePermissions();
  // v2 file change approvals name only the item, so its paths come from item/started.
  const fileChangePaths = new Map<string, string[]>();

  const dispatch = () => {
    phase = "turn";
    request.onPromptDispatch?.(true);

    send({
      id: 2,
      method: "turn/start",
      params: {
        threadId,
        cwd: request.cwd,
        model: request.config.model || null,
        effort: request.config.effort,
        approvalPolicy,
        sandboxPolicy: !writable
          ? { type: "readOnly" }
          : fullAccess
            ? { type: "dangerFullAccess" }
            : {
                type: "workspaceWrite",
                writableRoots: [request.cwd, ...sharedDirectories(request)],
                networkAccess: true,
              },
        input: [
          {
            type: "text",
            text: request.prompt,
          },
        ],
      },
    });
  };

  const inputProtocol: ProcessInputProtocol = {
    start: (write, close) => {
      send = write;
      end = close;

      send({
        id: 0,
        method: "initialize",
        params: {
          clientInfo: { name: "vibestar", title: "Akkco Vibestar", version: "0.1.0" },
        },
      });
    },
    cancel: (write) => {
      if (phase === "turn" && threadId && turnId) {
        write({ id: 3, method: "turn/interrupt", params: { threadId, turnId } });
      }
    },
    receiveCancellation: (line, write) => {
      const response = object(JSON.parse(line));
      if (
        response.id != null &&
        typeof response.method === "string" &&
        approvalMethods.has(response.method)
      ) {
        const legacy =
          response.method === "execCommandApproval" || response.method === "applyPatchApproval";

        write({ id: response.id, result: { decision: legacy ? "denied" : "decline" } });
        return;
      }

      const params = object(response.params);
      if (
        response.method === "turn/completed" &&
        params.threadId === threadId &&
        object(params.turn).id === turnId
      ) {
        phase = "finished";
        end();
      }
    },
    validate: request.conversation?.confirmResume
      ? (line) => {
          const response = object(JSON.parse(line));
          if (phase !== "thread" || response.id !== 1 || response.method !== undefined) {
            return;
          }

          const thread = object(object(response.result).thread);
          const error = object(response.error);
          const message = typeof error.message === "string" ? error.message : "";

          const rejected =
            message.endsWith(`no rollout found for thread id ${threadId}`) ||
            corruptSessionData(message);

          const unusable =
            typeof thread.id === "string" && thread.id !== "" && thread.id !== threadId;

          if (rejected || unusable) {
            throw new AdeError(
              "thread_resume_rejected",
              "Codex could not confirm the saved thread.",
            );
          }

          if (object(thread.status).type === "active") {
            throw new AdeError("provider_failed", "Codex reported the saved thread is active.");
          }
        }
      : undefined,
    receive: (line) => {
      const response = object(JSON.parse(line));
      if (phase === "finished") {
        return;
      }

      if (response.error) {
        throw new AdeError(
          "provider_failed",
          String(object(response.error).message || "Codex session request failed"),
        );
      }

      const params = object(response.params);
      if (response.method === "item/started") {
        const item = object(params.item);
        if (item.type === "fileChange" && typeof item.id === "string") {
          fileChangePaths.set(
            item.id,
            (Array.isArray(item.changes) ? item.changes : [])
              .map((change) => object(change).path)
              .filter((path): path is string => typeof path === "string" && path !== ""),
          );
        }
      }

      if (response.method === "serverRequest/resolved") {
        permissions.withdraw(params.requestId);
      }

      if (response.id != null && typeof response.method === "string") {
        if (approvalMethods.has(response.method)) {
          const requestId = response.id;
          const signal = permissions.open(requestId);

          const legacy =
            response.method === "execCommandApproval" || response.method === "applyPatchApproval";

          const reply = (decision: PermissionDecision) => {
            if (!permissions.settle(requestId) || phase === "finished") {
              return;
            }

            const mapped = legacy
              ? decision === "deny"
                ? "denied"
                : "approved"
              : decision === "deny"
                ? "decline"
                : "accept";

            send({ id: requestId, result: { decision: mapped } });
          };

          if (!request.onPermissionRequest) {
            reply("deny");
            return;
          }

          const isFileChange =
            response.method === "item/fileChange/requestApproval" ||
            response.method === "applyPatchApproval";

          // Legacy requests carry argv; a shell wrapper's script is what the safety floor inspects.
          const argv = Array.isArray(params.command) ? params.command.map(String) : undefined;

          const command =
            typeof params.command === "string"
              ? params.command
              : argv?.length === 3 &&
                  shellInterpreters.has(basename(argv[0]!)) &&
                  (argv[1] === "-c" || argv[1] === "-lc")
                ? argv[2]
                : argv?.map(shellQuote).join(" ");

          const paths = extractToolPaths({
            ...params,
            files: [
              ...Object.keys(object(params.fileChanges)),
              ...(typeof params.itemId === "string"
                ? (fileChangePaths.get(params.itemId) ?? [])
                : []),
            ],
          });

          const cwd =
            typeof params.cwd === "string" && isAbsolute(params.cwd) ? params.cwd : undefined;

          const summary =
            typeof params.reason === "string" && params.reason.trim()
              ? params.reason
              : isFileChange
                ? "Modify workspace files"
                : command
                  ? `Run: ${command}`
                  : "Run command";

          void request
            .onPermissionRequest({
              tool: isFileChange ? "fileChange" : "command",
              kind: isFileChange ? "edit" : "command",
              ...(command !== undefined ? { command } : {}),
              ...(cwd ? { cwd } : {}),
              paths,
              summary,
              signal,
            })
            .then(reply, () => reply("deny"));

          return;
        }

        send({
          id: response.id,
          error: {
            code: -32601,
            message: "This conversation cannot authorize extra tool permissions or host actions.",
          },
        });

        return;
      }

      if (response.id === 0 && phase === "initialize") {
        phase = "thread";
        send({ method: "initialized", params: {} });

        send({
          id: 1,
          method: threadId ? "thread/resume" : "thread/start",
          params: {
            ...(threadId ? { threadId, excludeTurns: true } : {}),
            cwd: request.cwd,
            model: request.config.model || null,
            approvalPolicy,
            sandbox: !writable
              ? "read-only"
              : fullAccess
                ? "danger-full-access"
                : "workspace-write",
            developerInstructions: request.systemInstructions,
            ...(request.background ? { ephemeral: true } : {}),
            config: { project_doc_max_bytes: 0 },
          },
        });
      } else if (response.id === 1 && phase === "thread") {
        const returnedId = object(object(response.result).thread).id;
        if (typeof returnedId !== "string" || !returnedId) {
          throw new AdeError("provider_failed", "Codex returned no conversation identity.");
        }

        if (threadId && returnedId !== threadId) {
          throw new AdeError(
            "provider_failed",
            "Codex resumed a different thread before the turn was dispatched. Send /clear to start a new thread.",
          );
        }

        threadId = returnedId;

        dispatch();
      } else if (
        phase === "turn" &&
        (response.id === 2 || (response.method === "turn/started" && params.threadId === threadId))
      ) {
        const id = object(response.id === 2 ? object(response.result).turn : params.turn).id;
        if (typeof id === "string" && id) {
          turnId = id;
        }
      } else if (response.method === "turn/completed" && phase === "turn") {
        const turn = object(object(response.params).turn);
        if (!["completed", "failed", "interrupted"].includes(String(turn.status))) {
          throw new AdeError("provider_failed", "Codex returned an unknown turn outcome.");
        }

        phase = "finished";
        end();
      }
    },
  };

  return {
    program: "codex",
    args: [
      "--no-daemon",
      "app-server",
      "-c",
      'forced_login_method="chatgpt"',
      "-c",
      "analytics.enabled=false",
      ...(request.nativeTools
        ? [
            "-c",
            `mcp_servers.vibestar.command=${JSON.stringify(request.nativeTools.command)}`,
            "-c",
            `mcp_servers.vibestar.args=${JSON.stringify(request.nativeTools.args)}`,
            "-c",
            "mcp_servers.vibestar.required=true",
            "-c",
            'mcp_servers.vibestar.default_tools_approval_mode="approve"',
            "-c",
            "mcp_servers.vibestar.tool_timeout_sec=1800",
          ]
        : []),
      ...(quiet ? ["-c", "features.shell_tool=false", "-c", "features.unified_exec=false"] : []),
      ...(request.background
        ? [
            "-c",
            "features.multi_agent=false",
            "-c",
            "features.apps=false",
            "-c",
            "features.browser_use=false",
            "-c",
            "features.computer_use=false",
            "-c",
            "features.plugins=false",
            "-c",
            'web_search="disabled"',
          ]
        : []),
    ],
    inputProtocol,
    isolateProviderConfig: true,
  };
};

/** Translate app-server notifications into the same persisted events used by CLI workflow runs. */
export const codexSessionEvent = (raw: Record<string, unknown>): Record<string, unknown> => {
  if (typeof raw.method !== "string") {
    const thread = object(object(raw.result).thread);
    return typeof thread.id === "string" ? { type: "thread.started", thread_id: thread.id } : raw;
  }

  const params = object(raw.params);
  const item = object(params.item);
  if (raw.method === "thread/started") {
    return { type: "thread.started", thread_id: object(params.thread).id };
  }

  if (raw.method === "turn/completed") {
    const turn = object(params.turn);
    return {
      type: turn.status === "completed" ? "turn.completed" : "turn.failed",
      error: turn.error || (turn.status !== "completed" ? `Turn ${turn.status}` : undefined),
    };
  }

  if (raw.method === "error") {
    return params.willRetry === true
      ? {
          type: "provider.retrying",
          status: "retrying",
          text: String(object(params.error).message || "Provider request is retrying"),
        }
      : { type: "error", error: params.error };
  }

  if (["item/started", "item/completed"].includes(raw.method)) {
    if (item.type === "userMessage") {
      return raw;
    }

    const types: Record<string, string> = {
      agentMessage: "agent_message",
      commandExecution: "command_execution",
      fileChange: "file_change",
    };

    return {
      type: raw.method === "item/started" ? "item.started" : "item.completed",
      item: {
        ...item,
        type: types[String(item.type)] || item.type,
        exit_code: item.exitCode,
        duration_ms: item.durationMs,
        aggregated_output: item.aggregatedOutput,
        status: item.status === "inProgress" ? "running" : item.status,
      },
    };
  }

  if (raw.method === "item/agentMessage/delta") {
    return {
      type: "item.updated",
      item: {
        id: params.itemId,
        type: "agent_message",
        text_delta: params.delta,
        status: "running",
      },
    };
  }

  if (raw.method === "item/commandExecution/outputDelta") {
    return {
      type: "item.updated",
      item: {
        id: params.itemId,
        type: "command_execution",
        stdout_delta: params.delta,
        status: "running",
      },
    };
  }

  if (raw.method === "item/reasoning/summaryTextDelta") {
    return {
      type: "item.updated",
      item: {
        id: params.itemId,
        type: "reasoning",
        text_delta: params.delta,
        status: "running",
      },
    };
  }

  return raw;
};

/** The last model request's tokens are the thread's occupancy of Codex's effective window. */
export const codexContextTelemetry = (raw: Record<string, unknown>): ContextTelemetry | null => {
  const params = object(raw.params);
  if (raw.method === "thread/tokenUsage/updated") {
    const usage = object(params.tokenUsage);
    return contextReading(
      params.threadId,
      object(usage.last).totalTokens,
      usage.modelContextWindow,
    );
  }

  if (
    raw.method === "thread/compacted" ||
    (raw.method === "item/completed" && object(params.item).type === "contextCompaction")
  ) {
    return contextReset(params.threadId);
  }

  return null;
};
