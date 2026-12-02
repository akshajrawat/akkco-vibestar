import { beforeEach, describe, expect, it, vi } from "vitest";

import { capture, checked, execute } from "../../apps/core/execution/runtime/process";
import {
  detectOpenCode,
  discoverOpenCodeModels,
} from "../../apps/core/execution/providers/opencode-models";

vi.mock("../../apps/core/execution/runtime/sandbox", () => ({
  openCodeProbeInvocation: async (_cwd: string, args: string[]) => ({ program: "bwrap", args }),
}));

vi.mock("../../apps/core/execution/runtime/process", () => ({
  execute: vi.fn(),
  checked: vi.fn(),
  capture: vi.fn(),
}));

const acpDiscovery = (
  probes?: (id: number, model?: string) => Record<string, unknown>,
  deletion: Record<string, unknown> | null = { result: {} },
) => {
  vi.mocked(execute).mockImplementation(async (request) => {
    if (request.args[0] === "auth") {
      return { code: 0, stdout: accountOutput, stderr: "", duration_ms: 1 };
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

beforeEach(() => {
  accountOutput = JSON.stringify([
    {
      id: "opencode",
      name: "OpenCode",
      connections: [{ label: "Personal", method: "oauth" }],
    },
  ]);

  vi.mocked(checked).mockResolvedValue("opencode v2.4.3");

  vi.mocked(capture).mockResolvedValue({
    code: 0,
    stdout: "SUBCOMMANDS\n  acp  Start an Agent Client Protocol server",
    stderr: "",
    duration_ms: 1,
  });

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
    expect(detection).toMatchObject({ connected: false, models: [] });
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
    vi.mocked(capture).mockResolvedValueOnce({ code: 1, stdout: "", stderr: "", duration_ms: 1 });
    const detection = await detectOpenCode("/tmp");
    expect(detection).toMatchObject({ installed: false, connected: false, error: null });
    expect(capture).toHaveBeenCalledWith("which", ["opencode"], "/tmp", undefined);
  });

  it("distinguishes an unsupported OpenCode version", async () => {
    vi.mocked(checked).mockResolvedValue("opencode v1.9.0");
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
      if (request.args[0] === "auth") {
        return { code: 0, stdout: accountOutput, stderr: "", duration_ms: 1 };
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
});
