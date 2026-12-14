import { execute } from "../../runtime/process";
import { object, parseLine, providerCapability, type ProviderDetection } from "../contracts";

import { openCodeProbeInvocation } from "../../runtime/sandbox";

type Model = ProviderDetection["models"][number];

interface Discovery {
  models: Model[];
  defaultModel?: string;
}

const modelOptions = (result: Record<string, unknown>) =>
  (Array.isArray(result.configOptions) ? result.configOptions : [])
    .map(object)
    .find((option) => option.id === "model");

const efforts = (result: Record<string, unknown>) => {
  const option = (Array.isArray(result.configOptions) ? result.configOptions : [])
    .map(object)
    .find((entry) => entry.id === "effort");

  if (!option) {
    return ["default"];
  }

  return Array.isArray(option.options)
    ? option.options
        .map((value) => object(value).value)
        .filter((value): value is string => typeof value === "string")
    : [];
};

/**
 * Reads the model catalog and per-model effort levels from the official ACP
 * session configuration. A throwaway session is removed afterwards.
 */
export const discoverOpenCodeModels = async (
  cwd: string,
  signal?: AbortSignal,
  deadline = Date.now() + 20000,
): Promise<Discovery> => {
  let send: ((message: unknown) => void) | undefined;
  let end: (() => void) | undefined;
  let phase: "initialize" | "session" | "models" | "deleting" | "done" = "initialize";
  let sessionId: string | undefined;
  let deletionConfirmed = false;
  let defaultModel: string | undefined;
  let queue: string[] = [];
  let index = 0;
  let discovered: Discovery | undefined;
  let failure: Error | undefined;
  let probeError: string | undefined;
  const names = new Map<string, string>();
  const deleteRequestId = () => 3 + queue.length;

  const close = () => {
    phase = "done";
    end?.();
  };

  const finish = () => {
    if (sessionId) {
      phase = "deleting";

      send?.({
        jsonrpc: "2.0",
        id: deleteRequestId(),
        method: "session/delete",
        params: { sessionId },
      });

      return;
    }

    close();
  };

  const inputProtocol = {
    start: (write: (message: unknown) => void, close: () => void) => {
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
    receive: (line: string) => {
      if (phase === "done") {
        return;
      }

      const raw = parseLine(line);
      if (phase === "deleting") {
        if (raw.jsonrpc === "2.0" && raw.method === undefined && raw.id === deleteRequestId()) {
          deletionConfirmed = "result" in raw && !("error" in raw);
          if (!deletionConfirmed) {
            const detail = object(raw.error).message ?? "invalid response";
            failure ??= new Error(`OpenCode discovery session cleanup failed: ${String(detail)}`);
          }

          close();
        }

        return;
      }

      try {
        if (raw.id === 1 && phase === "initialize") {
          const result = object(raw.result);
          const protocolVersion = result.protocolVersion ?? result.protocol_version;
          if (protocolVersion !== 1) {
            throw new Error(
              `OpenCode ACP protocol ${String(protocolVersion ?? "unknown")} is not supported. Update OpenCode.`,
            );
          }

          send?.({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
          phase = "session";

          send?.({
            jsonrpc: "2.0",
            id: 2,
            method: "session/new",
            params: { cwd: "/tmp", mcpServers: [] },
          });

          return;
        }

        if (raw.id === 2 && phase === "session") {
          if (!("result" in raw)) {
            throw new Error(
              `OpenCode model discovery failed: ${String(object(raw.error).message)}`,
            );
          }

          const result = object(raw.result);
          sessionId = typeof result.sessionId === "string" ? result.sessionId : undefined;
          if (!sessionId) {
            throw new Error("OpenCode returned no session identity during model discovery.");
          }

          const model = modelOptions(result);

          const options = Array.isArray(model?.options)
            ? model.options.map(object).filter((value) => typeof value.value === "string")
            : [];

          defaultModel = typeof model?.currentValue === "string" ? model.currentValue : undefined;
          queue = options.map((value) => String(value.value));
          for (const option of options) {
            if (typeof option.value === "string" && typeof option.name === "string") {
              names.set(option.value, option.name);
            }
          }

          if (!queue.length) {
            discovered = { models: [], defaultModel };
            finish();
            return;
          }

          phase = "models";
          discovered = { models: [], defaultModel };

          send?.({
            jsonrpc: "2.0",
            id: 3,
            method: "session/set_config_option",
            params: { sessionId, configId: "model", value: queue[index] },
          });

          return;
        }

        if (
          phase === "models" &&
          raw.jsonrpc === "2.0" &&
          raw.method === undefined &&
          raw.id === 3 + index &&
          discovered
        ) {
          const current = queue[index]!;
          const result = object(raw.result);
          const model = modelOptions(result);
          const supported = efforts(result);

          if ("error" in raw) {
            probeError ??= `${current}: ${String(object(raw.error).message ?? "probe rejected")}`;
          } else if (model?.currentValue !== current) {
            probeError ??= `${current}: OpenCode did not select the requested model`;
          } else if (!supported.length) {
            probeError ??= `${current}: OpenCode returned no supported efforts`;
          } else {
            const option = Array.isArray(model.options)
              ? model.options.map(object).find((entry) => entry.value === current)
              : undefined;

            const label = typeof option?.name === "string" ? option.name : names.get(current);

            discovered.models.push({
              id: current,
              ...(label ? { label } : {}),
              supportedEfforts: supported,
              ...(current === defaultModel ? { isDefault: true } : {}),
            });
          }

          index++;
          const next = queue[index];
          if (next === undefined) {
            if (!discovered.models.length) {
              throw new Error(`OpenCode model discovery failed: ${probeError}`);
            }

            finish();
            return;
          }

          send?.({
            jsonrpc: "2.0",
            id: 3 + index,
            method: "session/set_config_option",
            params: { sessionId, configId: "model", value: next },
          });
        }
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
        finish();
      }
    },
  };

  const probeInvocation = await openCodeProbeInvocation(
    cwd,
    ["acp", "--log-level", "error"],
    deadline,
  );

  let output;
  try {
    output = await execute({
      ...probeInvocation,
      cwd,
      signal,
      deadline,
      inputProtocol,
    });
  } finally {
    await probeInvocation.cleanup();
  }

  if (failure) {
    throw failure;
  }

  if (output.code !== 0) {
    throw new Error(
      `OpenCode ACP exited ${output.code}: ${output.stderr.trim().slice(-2000) || "no diagnostics"}`,
    );
  }

  if (sessionId && !deletionConfirmed) {
    throw new Error("OpenCode exited before confirming discovery session cleanup.");
  }

  return discovered ?? { models: [] };
};

const version = (value: string) => value.match(/(\d+)\.(\d+)\./);

/** Bounds every OpenCode probe so a hung CLI cannot hold up other providers' detection. */
const detectionBudgetMs = 30000;

export const detectOpenCode = async (
  cwd: string,
  signal?: AbortSignal,
): Promise<ProviderDetection> => {
  const detection: ProviderDetection = {
    provider: "opencode",
    installed: false,
    version: "",
    connected: false,
    models: [],
    efforts: [],
    capabilities: [],
    error: null,
  };

  const deadline = Date.now() + detectionBudgetMs;

  const runProbe = async (command: string[]) => {
    const invocation = await openCodeProbeInvocation(cwd, command, deadline);
    try {
      return await execute({
        ...invocation,
        cwd,
        signal,
        deadline,
      });
    } finally {
      await invocation.cleanup();
    }
  };

  try {
    const lookup = await execute({ program: "which", args: ["opencode"], cwd, signal, deadline });
    if (lookup.code !== 0) {
      return detection;
    }

    const versionOutput = await runProbe(["--version"]);
    if (versionOutput.code !== 0) {
      throw new Error(
        `OpenCode --version exited ${versionOutput.code}: ${versionOutput.stderr.trim().slice(-1000)}`,
      );
    }

    detection.version = versionOutput.stdout.trim();
    detection.installed = true;

    const help = await runProbe(["--help"]);
    if (!/\bacp\b/.test(help.stdout + help.stderr)) {
      detection.error = "Installed OpenCode has no ACP server. Update OpenCode.";
      return detection;
    }

    const major = Number(version(detection.version)?.[1] ?? 0);
    if (major < 2) {
      detection.error = "OpenCode ACP requires OpenCode 2 or newer.";
      return detection;
    }

    const auth = await runProbe(["auth", "list", "--standalone", "--format", "json"]);

    if (auth.code !== 0) {
      detection.error = `OpenCode authentication could not be read: ${auth.stderr.trim().slice(-1000)}`;
      return detection;
    }

    let accounts: { name?: string; connections?: { label?: string }[] }[] = [];
    try {
      const parsed: unknown = JSON.parse(auth.stdout);
      if (!Array.isArray(parsed)) {
        throw new Error("unexpected authentication output");
      }

      accounts = parsed as typeof accounts;
    } catch {
      detection.error = "OpenCode authentication output is unsupported. Update OpenCode.";
      return detection;
    }

    const connected = accounts.filter((account) => (account.connections ?? []).length > 0);
    if (!connected.length) {
      detection.error = "Sign in required. Run `opencode auth login` to connect OpenCode Go.";
      return detection;
    }

    const discovery = await discoverOpenCodeModels(cwd, signal, deadline);
    detection.models = discovery.models;
    detection.connected = true;

    detection.capabilities = [
      providerCapability.officialCli,
      providerCapability.acp,
      providerCapability.nativeConversations,
    ];

    detection.accountLabel = connected
      .flatMap((account) => {
        const name = account.name || "OpenCode";
        return (account.connections ?? []).map((connection) =>
          connection.label ? `${name} · ${connection.label}` : name,
        );
      })
      .join(", ");

    if (!detection.models.length) {
      detection.error =
        "OpenCode reported no available models. Check your OpenCode Go subscription.";

      detection.connected = false;
    }

    // Without a reported CLI default, the user must choose a model explicitly.
    detection.efforts = detection.models.find((model) => model.isDefault)?.supportedEfforts ?? [];
  } catch (error) {
    detection.error = String(error instanceof Error ? error.message : error);
  }

  return detection;
};
