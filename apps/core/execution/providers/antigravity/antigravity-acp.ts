import { AdeError, type NormalizedEvent } from "../../../domain";
import type { ProcessInputProtocol } from "../../runtime/process";
import {
  corruptSessionData,
  object,
  parseLine,
  withSystemInstructions,
  type AgentRunRequest,
} from "../contracts";

import { withdrawablePermissions } from "../../permissions/tool";
import {
  acpCancelRequestMethod,
  acpNormalize,
  answerAcpPermission,
  isResponse,
  sharedDirectories,
  successResult,
} from "../acp/protocol";

export const antigravitySharedDirectories = (
  request: Pick<AgentRunRequest, "sharedComputer" | "sharedComputerPaths" | "access">,
) => sharedDirectories(request).flatMap((directory) => ["--add-dir", directory]);

/** Only modes that may write without asking auto-accept edits; the rest plan. */
export const antigravityMode = (request: Pick<AgentRunRequest, "access" | "permissionMode">) =>
  request.access === "read-only" || request.permissionMode === "supervised"
    ? "plan"
    : "accept-edits";

type AcpPhase =
  | "initialize"
  | "session_setup"
  | "setting_mode"
  | "setting_model"
  | "setting_effort"
  | "turn_active"
  | "finished";

const requireResult = (raw: Record<string, unknown>, action: string) => {
  const result = successResult(raw);
  if (!result) {
    const detail = isResponse(raw) ? object(raw.error).message : undefined;
    throw new AdeError(
      "provider_failed",
      `Antigravity ${action} failed: ${typeof detail === "string" ? detail : "invalid response"}`,
    );
  }

  return result;
};

/**
 * Executes a conversational turn against the official Antigravity ACP stdio server.
 * Manages protocol v1 negotiation, scoped session permissions, verified thread resume,
 * prompt cancellation, and streamed output events.
 */
export const antigravityAcpConversation = (request: AgentRunRequest) => {
  let send: (message: unknown) => void;
  let end: () => void;
  let phase: AcpPhase = "initialize";
  let threadId = request.conversation?.threadId;
  let cancelled = false;
  const permissions = withdrawablePermissions();
  let supportsSessionResume = false;

  const tools = new Map<unknown, { name: unknown; kind: unknown }>();

  const isSessionReply = (raw: Record<string, unknown>) =>
    raw.id === 2 && phase === "session_setup";

  const sessionIdentity = (raw: Record<string, unknown>) => {
    const error = isResponse(raw) && !("result" in raw) ? object(raw.error) : {};
    if (
      threadId &&
      typeof error.code === "number" &&
      typeof error.message === "string" &&
      ((error.code === -32002 && object(error.data).sessionId === threadId) ||
        corruptSessionData(error.message) ||
        /^(?:ACP )?session (?:not found|does not exist)(?:$|[:.])/i.test(error.message) ||
        error.message === `Session ${threadId} not found` ||
        (error.message.startsWith(`Failed to read session ${threadId}:`) &&
          /:\s*(?:file not found\b|ENOENT\b|no such file or directory\b)/i.test(error.message)))
    ) {
      throw new AdeError("thread_resume_rejected", "Antigravity could not load the saved thread.");
    }

    const result = requireResult(raw, "session setup");
    const returnedId = "sessionId" in result ? result.sessionId : threadId;
    if (typeof returnedId !== "string" || !returnedId) {
      throw new AdeError("provider_failed", "Antigravity returned no conversation identity.");
    }

    if (threadId && returnedId !== threadId) {
      throw new AdeError(
        "thread_resume_rejected",
        "Antigravity returned a different session identity.",
      );
    }

    return returnedId;
  };

  const matchesActiveSession = (raw: Record<string, unknown>) =>
    phase === "turn_active" && raw.jsonrpc === "2.0" && object(raw.params).sessionId === threadId;

  const shouldObserveStdout = (raw: Record<string, unknown>) =>
    raw.method !== "session/update" || matchesActiveSession(raw);

  const inputProtocol: ProcessInputProtocol = {
    start: (write, close) => {
      send = write;
      end = close;

      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "akkco-vibestar", version: "0.1.0" },
        },
      });
    },

    cancel: (write) => {
      cancelled = true;
      if (phase === "turn_active" && threadId) {
        write({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: threadId },
        });
      }
    },

    receiveCancellation: (line, write) => {
      if (phase !== "turn_active") {
        return;
      }

      const raw = parseLine(line);
      if (
        raw.jsonrpc === "2.0" &&
        raw.method === "session/request_permission" &&
        (typeof raw.id === "number" || typeof raw.id === "string")
      ) {
        write({ jsonrpc: "2.0", id: raw.id, result: { outcome: { outcome: "cancelled" } } });
      } else if (raw.id === 6 && successResult(raw)?.stopReason === "cancelled") {
        phase = "finished";
        end();
      }
    },

    validate: (line) => {
      const raw = parseLine(line);
      if (isSessionReply(raw) && raw.method === undefined) {
        sessionIdentity(raw);
      }
    },

    receive: (line) => {
      const response = parseLine(line);
      if (phase === "finished" || cancelled) {
        return;
      }

      if (response.method === acpCancelRequestMethod) {
        permissions.withdraw(object(response.params).requestId);
        return;
      }

      if (
        response.id != null &&
        response.method === "session/request_permission" &&
        matchesActiveSession(response)
      ) {
        const requestId = response.id;
        const params = object(response.params);
        const signal = permissions.open(requestId);

        answerAcpPermission(
          request,
          params,
          tools.get(object(params.toolCall).toolCallId),
          (outcome) => {
            if (permissions.settle(requestId) && phase !== "finished" && !cancelled) {
              send({ jsonrpc: "2.0", id: requestId, result: { outcome } });
            }
          },
          signal,
          (name) =>
            request.nativeToolNames?.some((tool) => name === `mcp_vibestar_${tool}`) ?? false,
        );

        return;
      }

      // Actively reject any out-of-band server request (e.g. permission escalation or interactive forms)
      // so the ACP server does not hang waiting for user interaction.
      if (response.id != null && typeof response.method === "string") {
        send({
          jsonrpc: "2.0",
          id: response.id,
          error: {
            code: -32601,
            message:
              "Out-of-band host permission escalation or interactive forms are not supported in this session.",
          },
        });

        return;
      }

      // Handle initialize response
      if (response.id === 1 && phase === "initialize") {
        const res = requireResult(response, "initialize");
        const protocolVersion = res.protocolVersion ?? res.protocol_version;
        if (protocolVersion !== 1) {
          throw new AdeError(
            "provider_failed",
            `Unsupported Antigravity ACP protocol version: ${String(res.protocolVersion ?? res.protocol_version ?? "unknown")}`,
          );
        }

        const agentCaps = object(res.agentCapabilities);
        const sessionCaps = object(agentCaps.sessionCapabilities || agentCaps.session_capabilities);
        const supportsResume = !!sessionCaps.resume;

        const supportsLoad =
          !!sessionCaps.load || !!agentCaps.loadSession || !!agentCaps.load_session;

        send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });

        supportsSessionResume = supportsResume || supportsLoad;
        if (threadId && !supportsSessionResume) {
          throw new AdeError(
            "thread_resume_rejected",
            "Antigravity ACP server does not advertise session resume or load.",
          );
        }

        phase = "session_setup";

        send({
          jsonrpc: "2.0",
          id: 2,
          method: threadId ? (supportsResume ? "session/resume" : "session/load") : "session/new",
          params: {
            ...(threadId ? { sessionId: threadId } : {}),
            cwd: request.cwd,
            mcpServers: request.nativeTools
              ? [{ name: "vibestar", ...request.nativeTools, env: [] }]
              : [],
          },
        });

        return;
      }

      const proceedToPrompt = () => {
        const promptText = withSystemInstructions(request.prompt, request.systemInstructions);

        phase = "turn_active";
        request.onPromptDispatch?.(supportsSessionResume);

        send({
          jsonrpc: "2.0",
          id: 6,
          method: "session/prompt",
          params: {
            sessionId: threadId,
            prompt: [{ type: "text", text: promptText }],
          },
        });
      };

      // Handle session setup response (session/new, session/resume, or session/load)
      if (isSessionReply(response)) {
        threadId = sessionIdentity(response);

        // Matches print mode: read-only and supervised turns plan, so edits never skip the broker.
        phase = "setting_mode";

        const modeId = antigravityMode(request);

        send({
          jsonrpc: "2.0",
          id: 3,
          method: "session/set_mode",
          params: { sessionId: threadId, modeId },
        });

        return;
      }

      if (
        (response.id === 3 && phase === "setting_mode") ||
        (response.id === 4 && phase === "setting_model")
      ) {
        requireResult(response, response.id === 3 ? "set_mode" : "set_model");

        if (response.id === 3 && request.config.model) {
          phase = "setting_model";

          send({
            jsonrpc: "2.0",
            id: 4,
            method: "session/set_model",
            params: { sessionId: threadId, modelId: request.config.model },
          });

          return;
        }

        if (request.config.effort && request.config.effort !== "default") {
          phase = "setting_effort";

          send({
            jsonrpc: "2.0",
            id: 5,
            method: "session/set_config_option",
            params: {
              sessionId: threadId,
              configId: "thought_level",
              value: request.config.effort,
            },
          });

          return;
        }

        proceedToPrompt();
        return;
      }

      // Handle session/set_config_option response
      if (response.id === 5 && phase === "setting_effort") {
        requireResult(response, "set_config_option");

        proceedToPrompt();
        return;
      }

      // Handle streaming updates
      if (response.method === "session/update") {
        return;
      }

      // Handle prompt turn resolution
      if (response.id === 6 && phase === "turn_active") {
        requireResult(response, "prompt");

        phase = "finished";
        end();
      }
    },
  };

  return {
    program: "agy",
    args: ["acp", "--sandbox", ...antigravitySharedDirectories(request)],
    inputProtocol,
    shouldObserveStdout,
    conversationId: (raw: Record<string, unknown>) =>
      isSessionReply(raw) && successResult(raw) ? sessionIdentity(raw) : null,
    normalize: (raw: Record<string, unknown>): NormalizedEvent[] => {
      if (isSessionReply(raw) && successResult(raw)) {
        return [{ kind: "run.started", data: { conversation_id: sessionIdentity(raw) } }];
      }

      if (cancelled || phase !== "turn_active" || !shouldObserveStdout(raw)) {
        return [];
      }

      return acpNormalize(raw, tools);
    },
  };
};
