import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { z } from "zod";

import { managedPath } from "../workspace/paths";
import { nativeToolSocketMount } from "../execution/providers/contracts";

import { redact } from "../execution/runtime/process";

export interface NativeTool {
  name: string;
  description: string;
  input: z.ZodType;
  run: (input: unknown, signal: AbortSignal) => unknown;
}

// A scheduled result can contain 250 observations with 3,500 UTF-16 code
// units each. Each unit can take six JSON bytes when escaped.
const maxRequestBytes = 6 * 1024 * 1024;

export const nativeToolCallBytes = (name: string, input: unknown) =>
  Buffer.byteLength(JSON.stringify({ name, arguments: input }));

const protocol = String.raw`
const readline = require("node:readline").createInterface({ input: process.stdin });
const { request } = require("node:http");
const tools = JSON.parse(process.argv[3]);
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
const reply = (id, text) => {
  let isError = false;
  try { isError = JSON.parse(text).ok === false; } catch {}
  send(id, { content: [{ type: "text", text }], ...(isError ? { isError } : {}) });
};
readline.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (!message || message.id === undefined) { return; }
  const params = message.params && typeof message.params === "object" ? message.params : {};
  if (message.method === "initialize") {
    send(message.id, { protocolVersion: params.protocolVersion || "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "vibestar", version: "1" } });
  } else if (message.method === "tools/list") {
    send(message.id, { tools: tools });
  } else if (message.method === "tools/call" && tools.some((tool) => tool.name === params.name)) {
    const req = request({ socketPath: process.argv[2], method: "POST", path: "/", agent: false }, (res) => {
      const parts = [];
      res.on("data", (part) => parts.push(part));
      res.on("end", () => {
        const body = Buffer.concat(parts).toString("utf8");
        if (res.statusCode && res.statusCode >= 400) {
          reply(message.id, '{"ok":false,"error":"The tool request could not be accepted."}');
          return;
        }
        reply(message.id, body || '{"ok":false,"error":"The tool returned an empty response."}');
      });
    });
    req.on("error", () => reply(message.id, '{"ok":false,"error":"The tool is unavailable."}'));
    req.end(JSON.stringify({ name: params.name, arguments: params.arguments ?? {} }));
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }) + "\n");
  }
});
`;

export const openNativeTools = async (root: string, tools: NativeTool[], signal: AbortSignal) => {
  const directory = await mkdtemp(await managedPath(root, join(root, "cache", "native-tool-")));
  const script = join(directory, "stdio.cjs");
  let socketDirectory: string | undefined;
  const controller = new AbortController();
  const runSignal = AbortSignal.any([controller.signal, signal]);
  const active = new Set<Promise<void>>();
  const registry = new Map(tools.map((tool) => [tool.name, tool]));

  const definitions = tools.map(({ name, description, input }) => ({
    name,
    description,
    inputSchema: { type: "object", ...z.toJSONSchema(input, { io: "input" }) },
  }));

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > maxRequestBytes) {
          chunks.length = 0;
        } else {
          chunks.push(chunk);
        }
      }

      if (bytes > maxRequestBytes) {
        response.writeHead(413).end();
        return;
      }

      runSignal.throwIfAborted();
      if (request.method !== "POST" || request.url !== "/") {
        response.writeHead(404).end();
        return;
      }

      const call = z
        .strictObject({ name: z.string(), arguments: z.unknown() })
        .parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));

      const tool = registry.get(call.name);
      if (!tool) {
        response.end(JSON.stringify({ ok: false, error: "Tool unavailable for this execution." }));
        return;
      }

      const input = tool.input.parse(call.arguments);
      const result = await tool.run(input, runSignal);
      const body = JSON.stringify({ ok: true, result });

      response.end(
        Buffer.byteLength(body) > 1_000_000
          ? JSON.stringify({ ok: false, error: "The result is too large. Narrow the request." })
          : body,
      );
    } catch (error) {
      response.end(
        JSON.stringify({
          ok: false,
          error: runSignal.aborted
            ? "Execution ended."
            : redact(error instanceof Error ? error.message : "Tool request failed.").slice(
                0,
                4000,
              ),
        }),
      );
    }
  };

  const server = createServer((request, response) => {
    const done = handle(request, response).finally(() => active.delete(done));
    active.add(done);
  });

  const close = async () => {
    controller.abort();
    if (server.listening) {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }

    await Promise.allSettled(active);

    await Promise.all([
      rm(directory, { recursive: true, force: true }),
      socketDirectory && rm(socketDirectory, { recursive: true, force: true }),
    ]);
  };

  try {
    await writeFile(script, protocol, { mode: 0o600 });
    // Unix sockets have a fixed path-length limit, regardless of the data root.
    socketDirectory = await mkdtemp("/tmp/vibestar-tool-");
    const socket = join(socketDirectory, "tool.sock");
    const listening = once(server, "listening");
    server.listen(socket);
    await listening;
    return {
      directory,
      names: tools.map(({ name }) => name),
      socket,
      server: {
        command: "node",
        args: [script, nativeToolSocketMount, JSON.stringify(definitions)],
      },

      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
};
