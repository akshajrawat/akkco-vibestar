import { beforeEach, describe, expect, it, vi } from "vitest";

import { execute, type ProcessRequest } from "../../../apps/core/execution/runtime/process";
import { configurationError } from "../../../apps/core/execution/providers/contracts";
import {
  detectOpenCode,
  discoverOpenCodeModels,
} from "../../../apps/core/execution/providers/opencode/opencode-models";

vi.mock("../../../apps/core/execution/runtime/sandbox", () => ({
  openCodeProbeInvocation: async (_cwd: string, args: string[], setupDeadline?: number) => ({
    program: "bwrap",
    args,
    setupDeadline,
  }),
}));

vi.mock("../../../apps/core/execution/runtime/process", () => ({
  execute: vi.fn(),
}));

const output = (stdout: string, code = 0) => ({ code, stdout, stderr: "", duration_ms: 1 });

// Answers the CLI lookup, version, help and sign-in probes that precede ACP discovery.
const cliProbe = (request: ProcessRequest) => {
  if (request.program === "which") {
    return output("/usr/bin/opencode", lookupCode);
  }

  if (request.args[0] === "--version") {
    return output(versionOutput);
  }

  if (request.args[0] === "--help") {
    return output("SUBCOMMANDS\n  acp  Start an Agent Client Protocol server");
  }

  if (request.args[0] === "auth") {
    return output(accountOutput);
  }

  return undefined;
};

const acpDiscovery = (
  probes?: (id: number, model?: string) => Record<string, unknown>,
  deletion: Record<string, unknown> | null = { result: {} },
) => {
  vi.mocked(execute).mockImplementation(async (request) => {
    const probe = cliProbe(request);
    if (probe) {
      return probe;
    }

    expect(request.program).toBe("bwrap");

    const send = (message: unknown) => {
      const value = message as {
        id?: number;
        method?: string;
        params?: { value?: string };
      };

      if (value.method === "initialize") {
        request.inputProtocol?.receive(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { protocolVersion: 1 },
          }),
        );
      } else if (value.method === "session/new") {
        expect(value.params).toEqual({ cwd: "/tmp", mcpServers: [] });

        request.inputProtocol?.receive(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            result: {
              sessionId: "discovery-session",
              configOptions: [
                {
                  id: "model",
                  currentValue: "opencode-go/step-5",
                  options: [
                    { value: "opencode-go/step-5", name: "OpenCode Go / Step 5" },
                    {
                      value: "opencode-go/deepseek-v4.1-flash",
                      name: "OpenCode Go / DeepSeek V4.1 Flash 1017",
                    },
                  ],
                },
              ],
            },
          }),
        );
      } else if (value.method === "session/set_config_option" && value.id) {
        const model = value.params?.value;

        const reply = (id: number, body: Record<string, unknown>) => {
          request.inputProtocol?.receive(JSON.stringify({ jsonrpc: "2.0", id, ...body }));
        };

        reply(value.id + 100, {
          error: { message: "unrelated response" },
        });

        reply(
          value.id,
          probes?.(value.id, model) ?? {
            result: {
              configOptions: [
                { id: "model", currentValue: model },
                ...(model === "opencode-go/deepseek-v4.1-flash"
                  ? [
                      {
                        id: "effort",
                        options: [{ value: "low" }, { value: "high" }, { value: "max" }],
                      },
                    ]
                  : []),
              ],
            },
          },
        );
      } else if (value.method === "session/delete" && value.id && deletion) {
        request.inputProtocol?.receive(
          JSON.stringify({ jsonrpc: "2.0", id: value.id, ...deletion }),
        );
      } else {
        expect(value.method).not.toBe("session/prompt");
      }
    };

    request.inputProtocol?.start(send, () => {});
    return {
      code: 0,
      stdout: "",
      stderr: "",
      duration_ms: 1,
    };
  });
};

let accountOutput: string;
let versionOutput: string;
let lookupCode: number;

beforeEach(() => {
  accountOutput = JSON.stringify([
    {
      id: "opencode",
      name: "OpenCode",
      connections: [{ label: "Personal", method: "oauth" }],
    },
  ]);

  versionOutput = "opencode v2.4.3";
  lookupCode = 0;
  vi.mocked(execute).mockReset();
  acpDiscovery();
});

describe("OpenCode discovery", () => {
  it("reads the model catalog and per-model effort from ACP config options", async () => {
    const discovery = await discoverOpenCodeModels("/tmp");
    expect(discovery.defaultModel).toBe("opencode-go/step-5");

    expect(discovery.models).toEqual([
      {
        id: "opencode-go/step-5",
        label: "OpenCode Go / Step 5",
        supportedEfforts: ["default"],
        isDefault: true,
      },
      {
        id: "opencode-go/deepseek-v4.1-flash",
        label: "OpenCode Go / DeepSeek V4.1 Flash 1017",
        supportedEfforts: ["low", "high", "max"],
      },
    ]);
  });

  it("marks a signed-in OpenCode provider as connected", async () => {
    const detection = await detectOpenCode("/tmp");

    expect(detection).toMatchObject({
      provider: "opencode",
      installed: true,
      connected: true,
      accountLabel: "OpenCode · Personal",
      error: null,
    });

    expect(detection.models).toHaveLength(2);
    expect(detection.capabilities).toContain("official-cli");
    expect(detection.capabilities).toContain("acp");
  });

  it("keeps successful probes when a catalog entry has no valid effort", async () => {
    acpDiscovery((id, model) => ({
      result: {
        configOptions: [
          { id: "model", currentValue: model },
          ...(id === 3 ? [{ id: "effort", options: [] }] : []),
        ],
      },
    }));

    const detection = await detectOpenCode("/tmp");
    expect(detection.connected).toBe(true);
    expect(detection.models.map((model) => model.id)).toEqual(["opencode-go/deepseek-v4.1-flash"]);
  });

  it("reports disconnection when all probes are rejected or select a different model", async () => {
    acpDiscovery((id) =>
      id === 3
        ? { error: { message: "model unavailable" } }
        : { result: { configOptions: [{ id: "model", currentValue: "unexpected-model" }] } },
    );

    const detection = await detectOpenCode("/tmp");
    expect(detection).toMatchObject({ connected: false, models: [] });
    expect(detection.error).toContain("OpenCode model discovery failed");
    expect(detection.error).toContain("model unavailable");
  });

  it("reports a discovery session deletion failure", async () => {
    acpDiscovery(undefined, { error: { message: "delete rejected" } });

    const detection = await detectOpenCode("/tmp");
    expect(detection).toMatchObject({ connected: false, models: [], capabilities: [] });
    expect(detection.error).toContain("discovery session cleanup failed: delete rejected");
  });

  it("reports when ACP exits without confirming discovery session deletion", async () => {
    acpDiscovery(undefined, null);

    const detection = await detectOpenCode("/tmp");
    expect(detection).toMatchObject({ connected: false, models: [] });

    expect(detection.error).toContain(
      "OpenCode exited before confirming discovery session cleanup",
    );
  });

  it("reports a missing binary as not installed without a lookup error", async () => {
    lookupCode = 1;
    const detection = await detectOpenCode("/tmp");
    expect(detection).toMatchObject({ installed: false, connected: false, error: null });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("distinguishes an unsupported OpenCode version", async () => {
    versionOutput = "opencode v1.9.0";
    const detection = await detectOpenCode("/tmp");
    expect(detection).toMatchObject({ installed: true, connected: false });
    expect(detection.error).toContain("requires OpenCode 2");
  });

  it("distinguishes sign-in required from a model or provider error", async () => {
    accountOutput = "[]";

    const detection = await detectOpenCode("/tmp");
    expect(detection).toMatchObject({ installed: true, connected: false, models: [] });
    expect(detection.error).toContain("Sign in required");
  });

  it("reports an ACP protocol error distinctly", async () => {
    vi.mocked(execute).mockImplementation(async (request) => {
      const probe = cliProbe(request);
      if (probe) {
        return probe;
      }

      request.inputProtocol?.start(
        () =>
          request.inputProtocol?.receive(
            JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 2 } }),
          ),
        () => {},
      );

      return { code: 0, stdout: "", stderr: "", duration_ms: 1 };
    });

    const detection = await detectOpenCode("/tmp");
    expect(detection.connected).toBe(false);
    expect(detection.error).toContain("protocol 2 is not supported");
  });

  it("publishes no implicit effort when the CLI default model fails discovery", async () => {
    acpDiscovery((id, model) =>
      id === 3
        ? { error: { message: "default model unavailable" } }
        : {
            result: {
              configOptions: [
                { id: "model", currentValue: model },
                { id: "effort", options: [{ value: "low" }, { value: "high" }] },
              ],
            },
          },
    );

    const detection = await detectOpenCode("/tmp");
    expect(detection).toMatchObject({ connected: true, efforts: [] });

    expect(detection.models).toEqual([
      {
        id: "opencode-go/deepseek-v4.1-flash",
        label: "OpenCode Go / DeepSeek V4.1 Flash 1017",
        supportedEfforts: ["low", "high"],
      },
    ]);

    expect(configurationError(detection, { model: "", effort: "low", timeout_secs: 60 })).toBe(
      "Choose a model. The opencode CLI did not report its default model.",
    );

    expect(
      configurationError(detection, {
        model: "opencode-go/deepseek-v4.1-flash",
        effort: "low",
        timeout_secs: 60,
      }),
    ).toBeNull();
  });

  it("bounds every probe with one shared detection deadline", async () => {
    const started = Date.now();
    await detectOpenCode("/tmp");
    const requests = vi.mocked(execute).mock.calls.map(([request]) => request);

    expect(requests.map((request) => request.program === "which" || request.args[0])).toEqual([
      true,
      "--version",
      "--help",
      "auth",
      "acp",
    ]);

    const [deadline] = requests.map((request) => request.deadline);
    expect(deadline).toBeGreaterThan(started);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 30000);
    for (const request of requests) {
      expect(request).toMatchObject({ deadline });
      if (request.program === "bwrap") {
        // Sandbox preparation shares the same deadline as the probe it prepares.
        expect(request).toMatchObject({ setupDeadline: deadline });
      }

      expect(request.timeoutMs).toBeUndefined();
    }
  });
});
