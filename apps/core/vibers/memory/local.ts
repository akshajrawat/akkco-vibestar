import { request } from "node:http";
import { z } from "zod";

export const memorySuggestionInstructions =
  "Use save_memory for lasting preferences, architectural decisions, reusable lessons, and verified corrections. " +
  "Use viber scope for knowledge that applies across projects and repository scope for facts about the current repo. " +
  "Keep each memory short and self-contained, and quote the shortest exact passage from the current user message that supports one lasting fact. " +
  "Skip temporary task progress, assumptions, quoted material, secrets, and sensitive details. When the user asks you to remember, save, or correct something, set wait_for_result to true and call the tool before drafting your reply. " +
  "Confirm the result returned by the host. For an automatic suggestion, omit wait_for_result and continue the reply without mentioning the queue.";

export const memoryEmbeddingModel = "nomic-embed-text";

const readLocal = <T>(
  path: "/api/status" | "/api/tags" | "/api/embed",
  schema: z.ZodType<T>,
  signal: AbortSignal,
  input?: unknown,
): Promise<T> =>
  new Promise((resolve, reject) => {
    const unavailable = () => new Error("Local Ollama is unavailable for Viber memory.");

    const req = request(
      {
        hostname: "127.0.0.1",
        port: 11434,
        path,
        method: input === undefined ? "GET" : "POST",
        headers: input === undefined ? undefined : { "Content-Type": "application/json" },
        // Connect directly to loopback even when the execution environment uses an HTTP proxy.
        agent: false,
        signal,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.destroy();
          reject(unavailable());
          return;
        }

        let body = "";
        res.setEncoding("utf8");
        res.on("error", () => reject(unavailable()));

        res.on("data", (chunk: string) => {
          body += chunk;
          if (body.length > 4_000_000) {
            res.destroy(unavailable());
          }
        });

        res.on("end", () => {
          try {
            resolve(schema.parse(JSON.parse(body)));
          } catch {
            reject(unavailable());
          }
        });
      },
    );

    req.on("error", () => reject(unavailable()));
    req.end(input === undefined ? undefined : JSON.stringify(input));
  });

const modelTag = (name: string) => (name.includes(":") ? name : `${name}:latest`);

export const localMemoryModels = {
  identify: async (model: string, signal: AbortSignal) => {
    if (!model || /(?:^|[:/-])cloud(?:$|[:/-])/.test(model.toLowerCase())) {
      return null;
    }

    const { cloud } = await readLocal(
      "/api/status",
      z.object({ cloud: z.object({ disabled: z.boolean() }) }),
      signal,
    );

    if (!cloud.disabled) {
      return null;
    }

    const { models } = await readLocal(
      "/api/tags",
      z.object({ models: z.array(z.object({ name: z.string(), digest: z.string().min(1) })) }),
      signal,
    );

    return models.find(({ name }) => modelTag(name) === modelTag(model))?.digest ?? null;
  },

  embed: async (input: string[], signal: AbortSignal) => {
    const { embeddings } = await readLocal(
      "/api/embed",
      z.object({ embeddings: z.array(z.array(z.number().finite()).min(1).max(4096)) }),
      signal,
      { model: memoryEmbeddingModel, input },
    );

    if (embeddings.length !== input.length || embeddings.some((vector) => !vector.some(Boolean))) {
      throw new Error("Local embedding model returned invalid vectors.");
    }

    return embeddings;
  },
};
