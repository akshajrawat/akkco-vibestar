import { dirname } from "node:path";

import { sharedFilesMount, sharedServicesMount } from "../../computers/contracts";
import { AdeError, type NormalizedEvent } from "../../domain";
import type { ProcessInputProtocol } from "../runtime/process";
import {
  object,
  parseLine,
  withMemoryReference,
  withSystemInstructions,
  type AgentRunRequest,
} from "./contracts";
import { antigravityAcpNormalize } from "./antigravity-acp";

type OpenCodePhase =
  | "initialize"
  | "session_setup"
  | "setting_model"
  | "setting_effort"
  | "setting_mode"
  | "turn_active"
  | "finished";

const isResponse = (raw: Record<string, unknown>) =>
  raw.jsonrpc === "2.0" && raw.method === undefined;

const successResult = (raw: Record<string, unknown>) => {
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

const errorMessage = (raw: Record<string, unknown>) => {
  const detail = object(raw.error).message;
  return typeof detail === "string" ? detail : "invalid response";
};

const errorKind = (raw: Record<string, unknown>) => {
  const error = object(raw.error);
  const data = object(error.data);

  const text = [
    typeof error.message === "string" ? error.message : "",
    typeof data.errorName === "string" ? data.errorName : "",
    typeof data.message === "string" ? data.message : "",
  ].join(" ");

  if (/rate limit|usage limit|quota|too many requests|\b429\b/i.test(text)) {
    return "rate_limit";
  }

  if (/auth|credential|unauthori[sz]ed|sign in|login/i.test(text)) {
    return "authentication";
  }

  if (/unknown model|model .*not (?:found|available)|invalid model/i.test(text)) {
    return "model";
  }

  return "provider_failed";
};

const providerFailure = (raw: Record<string, unknown>, action: string) => {
  const message = errorMessage(raw);
  return new AdeError(errorKind(raw), `OpenCode ${action} failed: ${message}`);
};

const requireResult = (raw: Record<string, unknown>, action: string) => {
  const result = successResult(raw);
  if (!result) {
    throw providerFailure(raw, action);
  }

  return result;
};

const configOptions = (result: Record<string, unknown>) =>
  (Array.isArray(result.configOptions) ? result.configOptions : []).map(object);

const configOption = (result: Record<string, unknown>, id: string) =>
  configOptions(result).find((option) => option.id === id);

const optionValues = (option: Record<string, unknown> | undefined) =>
  Array.isArray(option?.options)
    ? option.options
        .map(object)
        .map((value) => value.value)
        .filter((value): value is string => typeof value === "string")
    : [];

const additionalDirectories = (request: AgentRunRequest) =>
  request.sharedComputer
    ? [
        sharedFilesMount,
        ...(request.access === "workspace-write" ? [dirname(sharedServicesMount)] : []),
      ]
    : [];

/**
 * Executes a conversational turn against the official OpenCode ACP stdio server.
 * Uses OpenCode's reported model/effort/mode config options, verifies the exact
 * selected model, scopes MCP tools to the session, and gates permissions.
 */
export const openCodeAcpConversation = (request: AgentRunRequest) => {
  let send: (message: unknown) => void;
  let end: () => void;
  let phase: OpenCodePhase = "initialize";
  let threadId = request.conversation?.threadId;
  let inputAccepted = false;
  let cancelled = false;
  let supportsAdditionalDirectories = false;
  let modeValues: string[] = [];

  const tools = new Map<unknown, { name: unknown; kind: unknown }>();

  const isSessionReply = (raw: Record<string, unknown>) =>
    raw.id === 2 && phase === "session_setup";

  const sessionIdentity = (raw: Record<string, unknown>) => {
    const error = isResponse(raw) && !("result" in raw) ? object(raw.error) : {};
    const message = typeof error.message === "string" ? error.message : "";

    if (
      threadId &&
      ((error.code === -32602 &&
        object(error.data).sessionId === threadId &&
        /session not found/i.test(message)) ||
        /^session (?:not found|does not exist)(?:$|[:.])/i.test(message) ||
        message === `Session ${threadId} not found`)
    ) {
      throw new AdeError("thread_resume_rejected", "OpenCode could not find the saved session.");
    }

    if (!isResponse(raw) || "error" in raw) {
      throw providerFailure(raw, "session setup");
    }

    const result = requireResult(raw, "session setup");
    const returnedId = "sessionId" in result ? result.sessionId : threadId;
    if (typeof returnedId !== "string" || !returnedId) {
      throw new AdeError("provider_failed", "OpenCode returned no conversation identity.");
    }

    if (threadId && returnedId !== threadId) {
      throw new AdeError("provider_failed", "OpenCode returned a different session identity.");
    }

    return returnedId;
  };

  const matchesActiveSession = (raw: Record<string, unknown>) =>
    raw.jsonrpc === "2.0" && object(raw.params).sessionId === threadId;

  const shouldObserveStdout = (raw: Record<string, unknown>) =>
    raw.method !== "session/update" || (phase === "turn_active" && matchesActiveSession(raw));

  const nativeTool = (name: unknown) => {
    if (typeof name !== "string") {
      return false;
    }

    return (request.nativeToolNames ?? []).some(
      (tool) =>
        name === tool ||
        name === `vibestar_${tool}` ||
        name === `mcp_vibestar_${tool}` ||
        (name.startsWith("vibestar") && name.endsWith(`_${tool}`)),
    );
  };

  const setConfig = (id: number, configId: string, value: string) => {
    send({
      jsonrpc: "2.0",
      id,
      method: "session/set_config_option",
      params: { sessionId: threadId, configId, value },
    });
  };

  const selectedValue = (result: Record<string, unknown>, id: string) =>
    configOption(result, id)?.currentValue;

  const proceedToPrompt = () => {
    const memory = request.viberMemory?.recall
      ? request.viberMemory.recall(threadId)
      : request.memory;

    const promptText = withMemoryReference({
      prompt: withSystemInstructions(request.prompt, request.systemInstructions),
      memory,
    });

    phase = "turn_active";

    send({
      jsonrpc: "2.0",
      id: 6,
      method: "session/prompt",
      params: { sessionId: threadId, prompt: [{ type: "text", text: promptText }] },
    });
  };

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
        write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: threadId } });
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
      if (isSessionReply(raw)) {
        sessionIdentity(raw);
      }
    },

    receive: (line) => {
      const response = parseLine(line);
      if (phase === "finished" || cancelled) {
        return;
      }

      if (
        response.id != null &&
        response.method === "session/request_permission" &&
        matchesActiveSession(response)
      ) {
        const params = object(response.params);
        const call = object(params.toolCall);
        const name = call.name ?? call.title ?? tools.get(call.toolCallId)?.name;
        const options = Array.isArray(params.options) ? params.options.map(object) : [];

        const allowed = nativeTool(name)
          ? options.find(({ kind }) => kind === "allow_once")?.optionId
          : undefined;

        send({
          jsonrpc: "2.0",
          id: response.id,
          result: {
            outcome:
              typeof allowed === "string"
                ? { outcome: "selected", optionId: allowed }
                : { outcome: "cancelled" },
          },
        });

        return;
      }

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

      if (response.id === 1 && phase === "initialize") {
        const res = requireResult(response, "initialize");
        const protocolVersion = res.protocolVersion ?? res.protocol_version;
        if (protocolVersion !== 1) {
          throw new AdeError(
            "provider_unavailable",
            `Unsupported OpenCode ACP protocol version: ${String(protocolVersion ?? "unknown")}. Update OpenCode.`,
          );
        }

        const agentCaps = object(res.agentCapabilities);
        const sessionCaps = object(agentCaps.sessionCapabilities || agentCaps.session_capabilities);
        const supportsResume = !!sessionCaps.resume;

        const supportsLoad =
          !!sessionCaps.load || !!agentCaps.loadSession || !!agentCaps.load_session;

        supportsAdditionalDirectories = !!sessionCaps.additionalDirectories;

        send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });

        if (threadId && !supportsResume && !supportsLoad) {
          throw new AdeError(
            "provider_unavailable",
            "OpenCode ACP does not advertise session resume or load.",
          );
        }

        phase = "session_setup";
        const directories = supportsAdditionalDirectories ? additionalDirectories(request) : [];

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
            ...(directories.length ? { additionalDirectories: directories } : {}),
          },
        });

        return;
      }

      if (isSessionReply(response)) {
        threadId = sessionIdentity(response);

        const result = successResult(response)!;
        const model = configOption(result, "model");
        if (!model) {
          throw new AdeError(
            "authentication",
            "OpenCode reported no model configuration. Sign in with `opencode auth login`.",
          );
        }

        if (!request.config.model) {
          throw new AdeError("model", "Choose an OpenCode model before sending a message.");
        }

        phase = "setting_model";
        setConfig(3, "model", request.config.model);
        return;
      }

      if (response.id === 3 && phase === "setting_model") {
        const result = requireResult(response, "set_model");
        if (selectedValue(result, "model") !== request.config.model) {
          throw new AdeError(
            "model",
            `OpenCode did not select the requested model '${request.config.model}'. Refresh model discovery.`,
          );
        }

        const effort = configOption(result, "effort");
        const efforts = optionValues(effort);
        const modelMode = configOption(result, "mode");
        const modelModes = optionValues(modelMode);
        if (modelModes.length) {
          modeValues = modelModes;
        }

        if (!effort) {
          if (request.config.effort !== "default") {
            throw new AdeError(
              "model",
              `OpenCode model '${request.config.model}' does not expose '${request.config.effort}' effort.`,
            );
          }

          phase = "setting_mode";
          const mode = configOption(result, "mode");
          const modes = optionValues(mode);
          if (modes.length) {
            modeValues = modes;
          }

          const desired =
            request.nativeTools || request.access === "workspace-write" ? "build" : "plan";

          if (!modeValues.includes(desired)) {
            throw new AdeError("provider_failed", `OpenCode has no '${desired}' session mode.`);
          }

          setConfig(5, "mode", desired);
          return;
        }

        if (!efforts.includes(request.config.effort)) {
          throw new AdeError(
            "model",
            `OpenCode model '${request.config.model}' does not support '${request.config.effort}' effort. Supported: ${efforts.join(", ")}.`,
          );
        }

        phase = "setting_effort";
        setConfig(4, "effort", request.config.effort);
        return;
      }

      if (response.id === 4 && phase === "setting_effort") {
        const result = requireResult(response, "set_effort");
        if (selectedValue(result, "effort") !== request.config.effort) {
          throw new AdeError(
            "model",
            `OpenCode did not apply '${request.config.effort}' effort to '${request.config.model}'.`,
          );
        }

        const mode = configOption(result, "mode");
        const modes = optionValues(mode);
        if (modes.length) {
          modeValues = modes;
        }

        const desired =
          request.nativeTools || request.access === "workspace-write" ? "build" : "plan";

        if (!modeValues.includes(desired)) {
          throw new AdeError("provider_failed", `OpenCode has no '${desired}' session mode.`);
        }

        phase = "setting_mode";
        setConfig(5, "mode", desired);
        return;
      }

      if (response.id === 5 && phase === "setting_mode") {
        const result = requireResult(response, "set_mode");
        if (
          selectedValue(result, "mode") !==
          (request.nativeTools || request.access === "workspace-write" ? "build" : "plan")
        ) {
          throw new AdeError(
            "provider_failed",
            "OpenCode did not apply the requested session mode.",
          );
        }

        proceedToPrompt();
        return;
      }

      if (response.method === "session/update") {
        if (phase !== "turn_active" || !matchesActiveSession(response)) {
          return;
        }

        const update = object(object(response.params).update);
        const updateType = String(update.sessionUpdate || "");

        const isPromptActivity =
          updateType === "agent_message_chunk" ||
          updateType === "agent_thought_chunk" ||
          updateType === "tool_call" ||
          updateType === "tool_call_update";

        if (!inputAccepted && threadId && !cancelled && isPromptActivity) {
          inputAccepted = true;
          request.viberMemory?.onInputAccepted?.(threadId);
        }

        return;
      }

      if (response.id === 6 && phase === "turn_active") {
        const res = requireResult(response, "prompt");
        if (!inputAccepted && threadId && !cancelled && res.stopReason === "end_turn") {
          inputAccepted = true;
          request.viberMemory?.onInputAccepted?.(threadId);
        }

        phase = "finished";
        end();
      }
    },
  };

  return {
    program: "opencode",
    args: ["acp", "--log-level", "error"],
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

      return antigravityAcpNormalize(raw, tools);
    },
  };
};
