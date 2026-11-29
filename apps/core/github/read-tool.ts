import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { z } from "zod";

import type { GitHubClient } from "./client";
import { managedPath } from "../workspace/paths";
import { readToolSocketMount } from "../execution/providers/contracts";

const input = z.strictObject({ path: z.string().startsWith("/").max(3000) });

const protocol = String.raw`
const readline = require("node:readline").createInterface({ input: process.stdin });
const { request } = require("node:http");
const tool = {
  name: "github_read",
  description: "Read GitHub's authenticated PR, commit check, and issue data. Use /user for the current login and /search/issues?q=<encoded query> for lists, including is:open is:pr review-requested:LOGIN for open review requests. Read /repos/OWNER/REPO/pulls/NUMBER/requested_reviewers for actual reviewer and team requests, independently of submitted /reviews. Also supports /comments, /commits, or /files for PR state, and /repos/OWNER/REPO/commits/REF/check-runs or /status for checks. Only GET is available.",
  inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
  annotations: { readOnlyHint: true }
};
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
const reply = (id, text) => send(id, { content: [{ type: "text", text }] });
readline.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (!message || message.id === undefined) { return; }
  const params = message.params && typeof message.params === "object" ? message.params : {};
  if (message.method === "initialize") {
    send(message.id, { protocolVersion: params.protocolVersion || "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "vibestar-github", version: "1" } });
  } else if (message.method === "tools/list") {
    send(message.id, { tools: [tool] });
  } else if (message.method === "tools/call" && params.name === tool.name) {
    const req = request({ socketPath: process.argv[2], method: "POST", path: "/" }, (res) => {
      const parts = [];
      res.on("data", (part) => parts.push(part));
      res.on("end", () => {
        const body = Buffer.concat(parts).toString("utf8");
        if (res.statusCode && res.statusCode >= 400) {
          reply(message.id, '{"outcome":"temporary_failure","message":"The GitHub read request could not be accepted."}');
          return;
        }
        reply(message.id, body || '{"outcome":"temporary_failure","message":"The GitHub read tool returned an empty response."}');
      });
    });
    req.on("error", () => reply(message.id, '{"outcome":"temporary_failure","message":"The GitHub read tool is unavailable."}'));
    req.end(JSON.stringify(params.arguments ?? {}));
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }) + "\n");
  }
});
`;

const supported =
  /^\/(?:user|search\/issues|repos\/[\w.-]+\/[\w.-]+\/(?:(?:pulls|issues)(?:\/\d+(?:\/(?:reviews|requested_reviewers|comments|commits|files|events))?)?|commits\/[\w.-]+\/(?:check-runs|status|statuses)))$/;

const read = async (client: GitHubClient, value: unknown, signal: AbortSignal) => {
  const parsed = input.safeParse(value);

  const unsupported = {
    outcome: "unsupported",
    message: "Choose a GitHub user, issue, commit check, or pull request read path.",
  };

  if (!parsed.success) {
    return unsupported;
  }

  const { path } = parsed.data;
  const url = new URL(path, "https://api.github.com");

  const hasTraversal = url.pathname
    .split("/")
    .some((segment) => segment === "." || segment === "..");

  if (url.origin !== "https://api.github.com" || hasTraversal || !supported.test(url.pathname)) {
    return unsupported;
  }

  try {
    return {
      outcome: "observed",
      data: await client.api(`${url.pathname.slice(1)}${url.search}`, signal),
    };
  } catch (error) {
    if (signal.aborted) {
      throw error;
    }

    const message = error instanceof Error ? error.message : "";
    if (
      /HTTP 401|HTTP 403|gh auth login|not logged|bad credentials/i.test(message) &&
      !/rate limit|abuse detection/i.test(message)
    ) {
      return {
        outcome: "access_required",
        message: "Check the account and permissions in Providers → GitHub.",
      };
    }

    const status = await client.detect(signal);
    if (!status.connected && !status.error) {
      return {
        outcome: "access_required",
        message: "Connect GitHub in Providers → GitHub before checking this target.",
      };
    }

    if (/HTTP 404|HTTP 410/.test(message)) {
      return {
        outcome: "target_missing",
        message: "GitHub could not find the target or grant access with this account.",
      };
    }

    if (/HTTP 400|HTTP 422/.test(message)) {
      return {
        outcome: "unsupported",
        message: "GitHub rejected this read query. Verify the endpoint and refine the query.",
      };
    }

    return {
      outcome: "temporary_failure",
      message: "GitHub did not return data. Try again later.",
    };
  }
};

export const openGitHubReadTool = async (
  root: string,
  client: GitHubClient,
  signal: AbortSignal,
) => {
  const directory = await mkdtemp(await managedPath(root, join(root, "cache", "read-tool-")));
  const script = join(directory, "stdio.cjs");
  let socketDirectory: string | undefined;
  const controller = new AbortController();
  const runSignal = AbortSignal.any([controller.signal, signal]);
  const active = new Set<Promise<void>>();
  let dataRead = false;

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > 8192) {
          response.writeHead(413).end();
          return;
        }

        chunks.push(chunk);
      }

      const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const data = await read(client, value, runSignal);

      const body = JSON.stringify(data);
      if (
        data.outcome === "observed" &&
        body.length <= 1_000_000 &&
        new URL(input.parse(value).path, "https://api.github.com").pathname !== "/user"
      ) {
        dataRead = true;
      }

      response.end(
        body.length > 1_000_000
          ? JSON.stringify({
              outcome: "unsupported",
              message: "Narrow the query or use smaller pages.",
            })
          : body,
      );
    } catch {
      response.end(
        '{"outcome":"temporary_failure","message":"The read request could not complete."}',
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
    socketDirectory = await mkdtemp("/tmp/vibestar-read-");
    const socket = join(socketDirectory, "tool.sock");
    const listening = once(server, "listening");
    server.listen(socket);
    await listening;
    return {
      directory,
      socket,
      server: { command: "node", args: [script, readToolSocketMount] },
      hasDataRead: () => dataRead,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
};
