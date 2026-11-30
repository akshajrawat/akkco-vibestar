import { execute, checked, capture } from "../runtime/process";
import { object, parseLine, providerCapability, type ProviderDetection } from "./contracts";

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

  return Array.isArray(option?.options)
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
): Promise<Discovery> => {
  let send: ((message: unknown) => void) | undefined;
  let end: (() => void) | undefined;
  let phase: "initialize" | "session" | "models" | "done" = "initialize";
  let sessionId: string | undefined;
  let defaultModel: string | undefined;
  let queue: string[] = [];
  let current = "";
  let index = 0;
  let discovered: Discovery | undefined;
  let failure: Error | undefined;
  const names = new Map<string, string>();

  const finish = () => {
    if (phase === "done") {
      return;
    }

    phase = "done";
    if (sessionId) {
      send?.({ jsonrpc: "2.0", id: 10000, method: "session/delete", params: { sessionId } });
    }

    end?.();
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
      if (phase === "done" || failure) {
        return;
      }

      const raw = parseLine(line);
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
            params: { cwd, mcpServers: [] },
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
          current = queue[index]!;

          send?.({
            jsonrpc: "2.0",
            id: 3,
            method: "session/set_config_option",
            params: { sessionId, configId: "model", value: current },
          });

          return;
        }

        if (phase === "models" && typeof raw.id === "number" && raw.id >= 3) {
          const result = object(raw.result);
          const supported = "error" in raw ? [] : efforts(result);

          const label = (() => {
            const options = modelOptions(result)?.options;

            const option = Array.isArray(options)
              ? options.map(object).find((entry) => entry.value === current)
              : undefined;

            return typeof option?.name === "string" ? option.name : names.get(current);
          })();

          discovered ||= { models: [], defaultModel };

          discovered.models.push({
            id: current,
            ...(label ? { label } : {}),
            supportedEfforts: "error" in raw ? [] : supported.length ? supported : ["default"],
            ...(current === defaultModel ? { isDefault: true } : {}),
          });

          index++;
          const next = queue[index];
          if (!next) {
            finish();
            return;
          }

          current = next;

          send?.({
            jsonrpc: "2.0",
            id: 3 + index,
            method: "session/set_config_option",
            params: { sessionId, configId: "model", value: current },
          });
        }
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
        finish();
      }
    },
  };

  const output = await execute({
    program: "opencode",
    args: ["acp", "--log-level", "error"],
    cwd,
    signal,
    timeoutMs: 20000,
    inputProtocol,
  });

  if (failure) {
    throw failure;
  }

  if (output.code !== 0) {
    throw new Error(
      `OpenCode ACP exited ${output.code}: ${output.stderr.trim().slice(-2000) || "no diagnostics"}`,
    );
  }

  return discovered ?? { models: [] };
};

const version = (value: string) => value.match(/(\d+)\.(\d+)\./);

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

  try {
    detection.version = await checked("opencode", ["--version"], cwd, signal);
    detection.installed = true;

    const help = await capture("opencode", ["--help"], cwd, signal);
    if (!/\bacp\b/.test(help.stdout + help.stderr)) {
      detection.error = "Installed OpenCode has no ACP server. Update OpenCode.";
      return detection;
    }

    const major = Number(version(detection.version)?.[1] ?? 0);
    if (major < 2) {
      detection.error = "OpenCode ACP requires OpenCode 2 or newer.";
      return detection;
    }

    const auth = await capture(
      "opencode",
      ["auth", "list", "--standalone", "--format", "json"],
      cwd,
      signal,
    );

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

    detection.capabilities = [
      providerCapability.officialCli,
      providerCapability.acp,
      providerCapability.nativeConversations,
    ];

    const discovery = await discoverOpenCodeModels(cwd, signal);
    detection.models = discovery.models;
    detection.connected = true;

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

    const selected = detection.models.find((model) => model.isDefault) || detection.models[0];
    detection.efforts = selected?.supportedEfforts ?? [];
  } catch (error) {
    detection.error = String(error instanceof Error ? error.message : error);
  }

  return detection;
};
