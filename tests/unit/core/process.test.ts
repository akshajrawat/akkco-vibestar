import { it, expect, vi } from "vitest";

import { z } from "zod";
import { ClaudeProvider } from "../../../apps/core/execution/providers/claude/claude";
import { tmpdir } from "node:os";

import {
  execute,
  cleanEnvironment,
  desktopEnvironment,
  redact,
} from "../../../apps/core/execution/runtime/process";

const filesystem = vi.hoisted(() => ({ afterRealpath: vi.fn() }));

vi.mock("node:fs/promises", async (original) => {
  const module = await original<typeof import("node:fs/promises")>();
  return {
    ...module,
    realpath: async (path: string) => {
      const resolved = await module.realpath(path);
      filesystem.afterRealpath();
      return resolved;
    },
  };
});

it("passes shell metacharacters literally through argv", async () => {
  const value = 'a ; $(touch /tmp/vibestar-injection)\n "quoted"';

  const output = await execute({
    program: process.execPath,
    args: ["-e", "process.stdout.write(process.argv[1])", value],
    cwd: tmpdir(),
  });

  expect(output.stdout).toBe(value);
});

it("filters credential override environment variables", () => {
  process.env.OPENAI_API_KEY = "test-should-not-inherit";
  process.env.CODEX_API_KEY = "test-should-not-inherit";
  expect(cleanEnvironment()).not.toHaveProperty("OPENAI_API_KEY");
  expect(cleanEnvironment()).not.toHaveProperty("CODEX_API_KEY");
  delete process.env.OPENAI_API_KEY;
  delete process.env.CODEX_API_KEY;
  expect(redact("Authorization: Bearer secret\napi_key=abc cookie: xyz")).not.toContain("secret");
});

it("keeps host session sockets out of provider environments", async () => {
  const sockets = {
    SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    XDG_RUNTIME_DIR: "/run/user/1000",
    DISPLAY: ":0",
    WAYLAND_DISPLAY: "wayland-0",
  };

  for (const [key, value] of Object.entries(sockets)) {
    vi.stubEnv(key, value);
  }

  try {
    for (const key of Object.keys(sockets)) {
      expect(cleanEnvironment()).not.toHaveProperty(key);
    }

    const output = await execute({
      program: "sh",
      args: ["-c", 'printf "%s" "${SSH_AUTH_SOCK-}${DBUS_SESSION_BUS_ADDRESS-}${DISPLAY-}"'],
      cwd: process.cwd(),
    });

    expect(output.stdout).toBe("");

    vi.stubEnv("ANTHROPIC_API_KEY", "secret-key");
    vi.stubEnv("OPENAI_API_KEY", "secret-key");

    expect(desktopEnvironment()).toMatchObject({
      DISPLAY: ":0",
      WAYLAND_DISPLAY: "wayland-0",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      XDG_RUNTIME_DIR: "/run/user/1000",
    });

    expect(desktopEnvironment()).not.toHaveProperty("SSH_AUTH_SOCK");
    expect(desktopEnvironment()).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(desktopEnvironment()).not.toHaveProperty("OPENAI_API_KEY");
  } finally {
    vi.unstubAllEnvs();
  }
});

it("streams stdout and stderr independently with exit status", async () => {
  const lines: string[] = [];

  const o = await execute({
    program: process.execPath,
    args: ["-e", "console.log('out');console.error('err');process.exitCode=7"],
    cwd: tmpdir(),
    onLine: (stream, line) => lines.push(`${stream}:${line}`),
  });

  expect(o.code).toBe(7);
  expect(lines).toContain("stdout:out");
  expect(lines).toContain("stderr:err");
});

it.each(["another private value", "\\u0061nother private value"])(
  "preserves JSON worker frames while masking quoted credentials (%s)",
  async (encodedValue) => {
    const frame = {
      type: "tool",
      input: {
        command: String.raw`echo "C:\\workspace"; api_key = "sample\"private\\value"; echo done`,
        api_key: "another private value",
        ghp_abcdefghijklmnopqrstuvwxyz123456: "secret in a key",
      },
      count: 2,
    };

    const wire = JSON.stringify(frame).replace("another private value", encodedValue);

    const expected = {
      ...frame,
      input: {
        command: String.raw`echo "C:\\workspace"; api_key = "[REDACTED]"; echo done`,
        api_key: "[REDACTED]",
        "[REDACTED]": "secret in a key",
      },
    };

    const validate = vi.fn((line: string) => {
      expect(JSON.parse(line)).toEqual(expected);
    });

    const receive = vi.fn();
    const onLine = vi.fn();

    const output = await execute({
      program: process.execPath,
      args: ["-e", "process.stdout.write(process.argv[1])", wire + "\n"],
      cwd: tmpdir(),
      inputProtocol: { stdoutFormat: "jsonl", start: () => {}, validate, receive },
      onLine,
    });

    const safe = JSON.stringify(expected);
    expect(validate).toHaveBeenCalledExactlyOnceWith(safe);
    expect(receive).toHaveBeenCalledExactlyOnceWith(safe);
    expect(onLine).toHaveBeenCalledExactlyOnceWith("stdout", safe);
    expect(output.stdout).toBe(safe + "\n");
  },
);

it("validates typed Claude results and masks synthetic credentials before exposing worker output", async () => {
  const frame = {
    type: "complete",
    structured_output: {
      authorization: false,
      count: 2,
      access_token: "synthetic-private-value",
      nested: { cookie: ["synthetic-private-cookie", null] },
    },
  };

  const onLine = vi.fn();

  const output = await execute({
    program: process.execPath,
    args: ["-e", "console.log(process.argv[1])", JSON.stringify(frame)],
    cwd: tmpdir(),
    inputProtocol: { stdoutFormat: "jsonl", start: (_send, end) => end(), receive: () => {} },
    onLine,
  });

  const schema = z.object({
    authorization: z.boolean(),
    count: z.number(),
    access_token: z.string(),
    nested: z.object({ cookie: z.array(z.string().nullable()) }),
  });

  const provider = new ClaudeProvider();
  const safe = JSON.parse(output.stdout);

  expect(schema.parse(provider.result(safe))).toEqual({
    authorization: false,
    count: 2,
    access_token: "[REDACTED]",
    nested: { cookie: ["[REDACTED]", null] },
  });

  expect(provider.normalize(safe)).toEqual([{ kind: "run.completed", data: null }]);
  expect(onLine).toHaveBeenCalledExactlyOnceWith("stdout", output.stdout.trim());
  expect(output.stdout).not.toContain("synthetic-private");
});

it("cancels process groups without waiting for full timeout", async () => {
  const controller = new AbortController();

  const run = execute({
    program: process.execPath,
    args: ["-e", "console.log('ready');process.stdin.resume()"],
    cwd: tmpdir(),
    signal: controller.signal,
    onLine: () => controller.abort(),
  });

  await expect(run).rejects.toThrow("cancelled");
});

it("allows a provider to finish persisting its turn after cancellation", async () => {
  const controller = new AbortController();
  const acknowledged = vi.fn();
  let endInput: () => void = () => {};

  await expect(
    execute({
      program: process.execPath,
      args: [
        "-e",
        `process.stdin.once("data", () => setTimeout(() => console.log("saved"), 700));
         console.log("ready");`,
      ],
      cwd: tmpdir(),
      signal: controller.signal,
      timeoutMs: 4000,
      inputProtocol: {
        start: (_send, end) => {
          endInput = end;
        },
        receive: (line) => {
          if (line === "ready") {
            controller.abort();
          }
        },
        cancel: (send) => send({ method: "cancel" }),
        cancelGraceMs: 3000,
        receiveCancellation: (line) => {
          acknowledged(line);
          endInput();
        },
      },
    }),
  ).rejects.toMatchObject({ kind: "cancelled" });

  expect(acknowledged).toHaveBeenCalledExactlyOnceWith("saved");
});

it("preserves UTF-8 split across independent stdout/stderr chunks before redaction", async () => {
  const lines: string[] = [];

  const output = await execute({
    program: process.execPath,
    args: [
      "-e",
      "process.stdout.write(Buffer.from([0xf0,0x9f]));process.stderr.write(Buffer.from([0xe2]));setTimeout(()=>{process.stdout.write(Buffer.from([0x90,0x88,0x0a]));process.stderr.write(Buffer.from([0x9c,0x93,0x0a]));},50)",
    ],
    cwd: tmpdir(),
    onLine: (stream, line) => lines.push(`${stream}:${line}`),
  });

  expect(output.stdout).toBe("🐈\n");
  expect(output.stderr).toBe("✓\n");
  expect(lines).toEqual(expect.arrayContaining(["stdout:🐈", "stderr:✓"]));
});

it("enforces process timeout", async () => {
  const validateExit = vi.fn();

  await expect(
    execute({
      program: process.execPath,
      args: ["-e", "setInterval(()=>{},1000)"],
      cwd: tmpdir(),
      timeoutMs: 50,
      inputProtocol: { start: () => {}, receive: () => {}, validateExit },
    }),
  ).rejects.toThrow("timeout");

  expect(validateExit).not.toHaveBeenCalled();
});

it.each([
  { deadline: 1000, timeout: undefined },
  { deadline: 2000, timeout: 1000 },
  { deadline: undefined, timeout: 1500 },
])(
  "charges cwd resolution only against an absolute deadline (%j)",
  async ({ deadline, timeout }) => {
    let now = 500;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const timer = vi.spyOn(globalThis, "setTimeout");
    const beforeSpawn = vi.fn();
    filesystem.afterRealpath.mockClear();

    filesystem.afterRealpath.mockImplementation(() => {
      now = 1000;
    });

    try {
      const run = execute({
        program: process.execPath,
        args: ["-e", "process.stdout.write('dispatched')"],
        cwd: tmpdir(),
        deadline,
        timeoutMs: 1500,
        beforeSpawn,
      });

      if (timeout === undefined) {
        await expect(run).rejects.toThrow("deadline expired before provider dispatch");
        expect(beforeSpawn).not.toHaveBeenCalled();
      } else {
        await expect(run).resolves.toMatchObject({ stdout: "dispatched" });
        expect(beforeSpawn).toHaveBeenCalledOnce();
        expect(timer).toHaveBeenCalledWith(expect.any(Function), timeout);
      }

      expect(filesystem.afterRealpath).toHaveBeenCalledOnce();
    } finally {
      filesystem.afterRealpath.mockReset();
      timer.mockRestore();
      clock.mockRestore();
    }
  },
);

it("masks longer credential fields before emitting or returning process output", async () => {
  const seen: string[] = [];

  const result = await execute({
    program: process.execPath,
    cwd: process.cwd(),
    args: [
      "-e",
      `console.log("ANTHROPIC_API_KEY:\\n  fakeCredential123");
      console.error("upstreamOAuthToken: 'fakeQuoted value'");`,
    ],
    onLine: (_stream, line) => seen.push(line),
  });

  expect(seen.join("\n")).toContain("ANTHROPIC_API_KEY:\n  [REDACTED]");
  expect(result.stdout).toContain("ANTHROPIC_API_KEY:\n  [REDACTED]");
  expect(result.stderr).toContain("upstreamOAuthToken: '[REDACTED]'");
  expect(seen.join("\n")).not.toMatch(/fakeCredential123|fakeQuoted value/);
});

it("masks credential fields with prefixes and suffixes in JSON protocol frames", async () => {
  const frame = {
    vendorAccessTokenValue: "fakeCredential123",
    text: "api_key: \n 'fakeQuoted value'",
  };

  const seen: unknown[] = [];

  await execute({
    program: process.execPath,
    cwd: process.cwd(),
    args: ["-e", "console.log(process.argv[1])", JSON.stringify(frame)],
    inputProtocol: {
      stdoutFormat: "jsonl",
      start: (_send, end) => end(),
      receive: (line) => seen.push(JSON.parse(line)),
    },
  });

  expect(seen).toEqual([
    { vendorAccessTokenValue: "[REDACTED]", text: "api_key: \n '[REDACTED]'" },
  ]);
});
