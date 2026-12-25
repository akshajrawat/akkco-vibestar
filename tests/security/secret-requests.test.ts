import { describe, expect, it } from "vitest";

import { registerSecretValue } from "../../apps/core/execution/output/stream-redactor";
import { execute } from "../../apps/core/execution/runtime/process";
import { SecretEnvVarSchema, SecretValueSchema } from "../../apps/core/tools/secrets/contracts";

describe("Secret Card environment variable names", () => {
  it.each(["OPENAI_API_KEY", "STRIPE_TOKEN", "_PRIVATE", "DB_PASSWORD_2"])("accepts %s", (name) => {
    expect(SecretEnvVarSchema.safeParse(name).success).toBe(true);
  });

  it.each([
    "PATH",
    "HOME",
    "NODE_OPTIONS",
    "BASH_ENV",
    "LD_PRELOAD",
    "DYLD_INSERT_LIBRARIES",
    "GIT_SSH_COMMAND",
    "PYTHONPATH",
    "VIBESTAR_COMPUTER_SOCKET",
    "openai_api_key",
    "1TOKEN",
    "API-KEY",
    "",
  ])("rejects %j", (name) => {
    expect(SecretEnvVarSchema.safeParse(name).success).toBe(false);
  });

  it("rejects values that could break out of a single line", () => {
    expect(SecretValueSchema.safeParse("line-one\nline-two").success).toBe(false);
  });
});

describe("provided secret masking", () => {
  const secret = "sv-Streamed-Value-48213";
  let lines: string[] = [];

  const echoInPieces = () =>
    execute({
      program: process.execPath,
      args: [
        "-e",
        `const [a, b] = [${JSON.stringify(secret.slice(0, 7))}, ${JSON.stringify(secret.slice(7))}];
         process.stdout.write("token=" + a);
         setTimeout(() => { process.stdout.write(b + " done\\n"); process.stderr.write(a + b + "\\n"); }, 50);`,
      ],
      cwd: process.cwd(),
      onLine: (stream, line) => lines.push(`${stream}:${line}`),
    });

  it("masks a registered value in streamed lines and captured output, even when split across writes", async () => {
    lines = [];
    const unregister = registerSecretValue(secret);
    try {
      const output = await echoInPieces();

      expect(lines).toEqual(["stdout:token=[REDACTED] done", "stderr:[REDACTED]"]);
      expect(output.stdout + output.stderr).not.toContain(secret);
    } finally {
      unregister();
    }
  });

  it("stops masking once the value is released", async () => {
    lines = [];
    registerSecretValue(secret)();

    await echoInPieces();

    expect(lines).toContain(`stdout:token=${secret} done`);
  });
});
