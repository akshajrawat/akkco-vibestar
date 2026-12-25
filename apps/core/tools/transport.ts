import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { z } from "zod";

import { managedPath } from "../workspace/paths";

import { redact } from "../execution/runtime/process";

export interface NativeTool {
  name: string;
  description: string;
  input: z.ZodType;
  rawResponse?: boolean;
  run: (input: unknown, signal: AbortSignal) => unknown;
}

// A scheduled result can contain 250 observations with 3,500 UTF-16 code
// units each. Each unit can take six JSON bytes when escaped.
const maxRequestBytes = 6 * 1024 * 1024;

/** Header carrying the turn's capability token on every tool socket request. */
export const nativeToolTokenHeader = "x-vibestar-tool-token";

/**
 * The turn's capability token lives beside the stdio script in Vibestar's data directory, which
 * the safety floor protects, rather than in argv or the environment where other processes see it.
 */
export const nativeToolTokenFile = (directory: string) => join(directory, "token");

export const readNativeToolToken = async (tokenFile: string) =>
  (await readFile(tokenFile, "utf8")).trim();

export const nativeToolCallBytes = (name: string, input: unknown) =>
  Buffer.byteLength(JSON.stringify({ name, arguments: input }));

const protocol = String.raw`
const readline = require("node:readline").createInterface({ input: process.stdin });
const { request } = require("node:http");
const token = require("node:fs/promises").readFile(require("node:path").join(__dirname, "token"), "utf8");
token.catch(() => {});
const tools = JSON.parse(process.argv[3]);
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
const reply = (id, text) => {
  let isError = false;
  try { isError = JSON.parse(text).ok === false; } catch {}
  send(id, { content: [{ type: "text", text }], ...(isError ? { isError } : {}) });
};
const pending = new Map();
readline.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (!message) { return; }
  const params = message.params && typeof message.params === "object" ? message.params : {};
  if (message.method === "notifications/cancelled") {
    pending.get(params.requestId)?.destroy();
    pending.delete(params.requestId);
    return;
  }
  if (message.id === undefined) { return; }
  if (message.method === "initialize") {
    send(message.id, { protocolVersion: params.protocolVersion || "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "vibestar", version: "1" } });
  } else if (message.method === "tools/list") {
    send(message.id, { tools: tools });
  } else if (message.method === "tools/call" && tools.some((tool) => tool.name === params.name)) {
    token.then((value) => call(message, params, value.trim()), () => reply(message.id, '{"ok":false,"error":"The tool is unavailable."}'));
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }) + "\n");
  }
});
const call = (message, params, value) => {
    const req = request({ socketPath: process.argv[2], method: "POST", path: "/", agent: false, headers: { "${nativeToolTokenHeader}": value } }, (res) => {
      const parts = [];
      res.on("data", (part) => parts.push(part));
      res.on("end", () => {
        pending.delete(message.id);
        const body = Buffer.concat(parts).toString("utf8");
        if (res.statusCode && res.statusCode >= 400) {
          reply(message.id, '{"ok":false,"error":"The tool request could not be accepted."}');
          return;
        }
        reply(message.id, body || '{"ok":false,"error":"The tool returned an empty response."}');
      });
    });
    pending.set(message.id, req);
    req.on("error", () => {
      if (pending.delete(message.id)) {
        reply(message.id, '{"ok":false,"error":"The tool is unavailable."}');
      }
    });
    req.end(JSON.stringify({ name: params.name, arguments: params.arguments ?? {} }));
};
`;

export const openNativeTools = async (root: string, tools: NativeTool[], signal: AbortSignal) => {
  const directory = await mkdtemp(await managedPath(root, join(root, "cache", "native-tool-")));
  const script = join(directory, "stdio.cjs");
  let socketDirectory: string | undefined;
  const controller = new AbortController();
  const runSignal = AbortSignal.any([controller.signal, signal]);
  const active = new Set<Promise<void>>();
  const registry = new Map(tools.map((tool) => [tool.name, tool]));
  // Bound to this turn: a new token is minted per turn and dies with this server.
  const tokenText = randomBytes(32).toString("hex");

  const authorized = (header: string | string[] | undefined) => {
    const presented = typeof header === "string" ? Buffer.from(header) : undefined;
    return (
      presented?.length === tokenText.length &&
      timingSafeEqual(presented, Buffer.from(tokenText)) &&
      !runSignal.aborted
    );
  };

  const definitions = tools.map(({ name, description, input }) => ({
    name,
    description,
    inputSchema: { type: "object", ...z.toJSONSchema(input, { io: "input" }) },
  }));

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    // A caller that disconnects abandons its call, so a pending permission prompt settles too.
    const abandoned = new AbortController();

    response.once("close", () => {
      if (!response.writableFinished) {
        abandoned.abort();
      }
    });

    const callSignal = AbortSignal.any([runSignal, abandoned.signal]);

    if (!authorized(request.headers[nativeToolTokenHeader])) {
      request.resume();
      response.writeHead(401).end();
      return;
    }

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
      const result = await tool.run(input, callSignal);
      const body = JSON.stringify(tool.rawResponse ? result : { ok: true, result });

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
    await writeFile(nativeToolTokenFile(directory), tokenText, { mode: 0o600 });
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
        args: [script, socket, JSON.stringify(definitions)],
      },

      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
};
