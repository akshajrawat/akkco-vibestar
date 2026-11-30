import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ViberSchedules } from "../../apps/core/runtime/scheduler/schedules";
import { schedulingTools } from "../../apps/core/tools/scheduling/tools";
import { openNativeTools, type NativeTool } from "../../apps/core/tools/transport";
import { ScheduledOutputSchema } from "../../apps/core/vibers/scheduled-output";

const withTools = async (
  tools: NativeTool[],
  verify: (transport: Awaited<ReturnType<typeof openNativeTools>>) => Promise<void>,
) => {
  const root = await mkdtemp(join(tmpdir(), "vibestar-tool-test-"));
  try {
    await mkdir(join(root, "cache"));
    const transport = await openNativeTools(root, tools, new AbortController().signal);
    try {
      await verify(transport);
    } finally {
      await transport.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const exchange = async (
  { server, socket }: Awaited<ReturnType<typeof openNativeTools>>,
  calls: { method: string; params?: object }[],
) => {
  const [script, , definitions] = server.args;
  const bridge = spawn(process.execPath, [script, socket, definitions], { stdio: "pipe" });
  const closed = once(bridge, "close");
  const output: Buffer[] = [];
  bridge.stdout.on("data", (chunk: Buffer) => output.push(chunk));

  const written = new Promise<void>((resolve, reject) => {
    bridge.stdin.once("error", reject);

    bridge.stdin.end(
      calls.map((call, id) => JSON.stringify({ jsonrpc: "2.0", id, ...call }) + "\n").join(""),
      resolve,
    );
  });

  await written;
  expect(await closed).toEqual([0, null]);

  const replies = Buffer.concat(output)
    .toString("utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

  return calls.map((_, id) => replies.find((reply) => reply.id === id).result);
};

const call = (name: string, args: object) => ({
  method: "tools/call",
  params: { name, arguments: args },
});

const toolReply = (reply: { content: { text: string }[] }) => JSON.parse(reply.content[0].text);

it("advertises and enforces the trigger action fields and combined encoded limit", async () => {
  const trigger = vi.fn(() => ({ schedules: [] }));
  const schedules = { trigger } as unknown as ViberSchedules;
  const scope = { profileId: "profile", sessionId: "session" };

  const create = {
    action: "create",
    name: "Check issues",
    task: "instruction",
    minutes: 15,
    instructions: "界".repeat(32000),
    initial_result: {
      outcome: "observed",
      summary: "",
      observations: Array.from({ length: 11 }, (_, index) => ({
        key: String(index + 1),
        value: index === 0 ? "a".repeat(1000) : "",
        notice: "界".repeat(1000),
      })),
    },
  };

  const observations = create.initial_result.observations;
  const bytes = Buffer.byteLength(JSON.stringify({ name: "trigger", arguments: create }));
  observations[1].value = "a".repeat(128 * 1024 - bytes);

  await withTools(
    schedulingTools(schedules, scope, () => undefined),
    async (transport) => {
      const tooLarge = {
        ...create,
        initial_result: {
          ...create.initial_result,
          observations: observations.map((observation, index) =>
            index === 1 ? { ...observation, value: observation.value + "a" } : observation,
          ),
        },
      };

      const [list, pause, missingTargets, missingFields, unexpectedFields, accepted, rejected] =
        await exchange(transport, [
          { method: "tools/list" },
          call("trigger", { action: "pause", targets: "all" }),
          call("trigger", { action: "pause" }),
          call("trigger", { action: "create" }),
          call("trigger", { action: "pause", targets: "all", name: "Unexpected" }),
          call("trigger", create),
          call("trigger", tooLarge),
        ]);

      const { inputSchema } = list.tools.find(({ name }: { name: string }) => name === "trigger");

      expect(inputSchema).toMatchObject({
        type: "object",
        properties: {
          targets: { anyOf: expect.arrayContaining([{ type: "string", const: "all" }]) },
        },
        oneOf: expect.arrayContaining([
          expect.objectContaining({
            properties: expect.objectContaining({ action: { type: "string", const: "create" } }),
            required: expect.arrayContaining(["action", "name", "instructions", "task"]),
          }),
          expect.objectContaining({
            properties: expect.objectContaining({
              action: { type: "string", enum: ["pause", "resume", "run_now"] },
            }),
            required: ["action", "targets"],
            not: { anyOf: expect.arrayContaining([{ required: ["name"] }]) },
          }),
        ]),
      });

      expect(toolReply(pause)).toEqual({ ok: true, result: { schedules: [] } });
      expect(missingTargets.isError).toBe(true);
      expect(missingFields.isError).toBe(true);
      expect(unexpectedFields.isError).toBe(true);
      expect(toolReply(accepted)).toMatchObject({ ok: true });

      expect(toolReply(rejected)).toMatchObject({
        ok: false,
        error: expect.stringContaining("128 KiB"),
      });

      expect(trigger).toHaveBeenCalledTimes(2);
    },
  );
});

it("accepts the largest escaped scheduled result and rejects a request over the transport cap", async () => {
  const save = vi.fn(() => ({ saved: true }));
  const name = "save_scheduled_result";

  const result = {
    outcome: "observed",
    summary: "\0".repeat(8000),
    observations: Array.from({ length: 250 }, (_, index) => ({
      key: String.fromCharCode(0xd800 + index).repeat(500),
      value: "\0".repeat(1000),
      notice: "\0".repeat(2000),
    })),
  };

  await withTools(
    [{ name, description: "Save the scheduled result.", input: ScheduledOutputSchema, run: save }],
    async (transport) => {
      const [reply] = await exchange(transport, [call(name, result)]);
      expect(toolReply(reply)).toEqual({ ok: true, result: { saved: true } });
      expect(save).toHaveBeenCalledWith(result, expect.any(AbortSignal));

      const status = await new Promise<number | undefined>((resolve, reject) => {
        const req = request(
          { socketPath: transport.socket, method: "POST", path: "/", agent: false },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode));
          },
        );

        req.on("error", reject);
        req.end("{}" + " ".repeat(6 * 1024 * 1024 - 1));
      });

      expect(status).toBe(413);
      expect(save).toHaveBeenCalledTimes(1);
    },
  );
});
