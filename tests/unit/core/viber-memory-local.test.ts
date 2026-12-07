import { EventEmitter } from "node:events";
import { request } from "node:http";
import { beforeEach, expect, it, vi } from "vitest";

import { Database } from "../../../apps/core/storage/database";
import { localMemoryModels, memoryEmbeddingModel } from "../../../apps/core/vibers/memory/local";
import { embedMemory } from "../../../apps/core/vibers/memory/vectors";
import { createTestProfiles, testProfileIds } from "../../helpers/viber-fixtures";

vi.mock("node:http", () => ({ request: vi.fn() }));

const responses = new Map<string, unknown>();
const statuses = new Map<string, number>();
const received = new Map<string, unknown>();

beforeEach(() => {
  responses.clear();
  statuses.clear();
  received.clear();
  vi.mocked(request).mockReset();

  vi.mocked(request).mockImplementation((options, callback) => {
    if (typeof options !== "object" || !("path" in options) || typeof options.path !== "string") {
      throw new Error("Expected a loopback HTTP request with a path.");
    }

    const { path } = options;

    const req = Object.assign(new EventEmitter(), {
      end: (body: string | undefined) => {
        received.set(path, body === undefined ? undefined : JSON.parse(body));

        const response = Object.assign(new EventEmitter(), {
          statusCode: statuses.get(path) ?? (responses.has(path) ? 200 : 302),
          destroy: () => {},
          setEncoding: () => {},
        });

        queueMicrotask(() => {
          (callback as (res: unknown) => void)(response);
          response.emit("data", JSON.stringify(responses.get(path) ?? {}));
          response.emit("end");
        });
      },
    });

    return req as ReturnType<typeof request>;
  });
});

const signal = () => new AbortController().signal;

it("sends no embedding input until Ollama confirms local-only mode and an installed model", async () => {
  const db = await Database.open(":memory:");
  try {
    responses.set("/api/status", { cloud: { disabled: false } });

    expect(
      await embedMemory(db, testProfileIds.implementer, [], "Private query", signal()),
    ).toBeUndefined();

    expect([...received.keys()]).toEqual(["/api/status"]);
    expect(received.get("/api/status")).toBeUndefined();

    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ hostname: "127.0.0.1", port: 11434, agent: false }),
      expect.any(Function),
    );

    responses.set("/api/status", { cloud: { disabled: true } });
    responses.set("/api/tags", { models: [{ name: "other:latest", digest: "abc" }] });

    expect(
      await embedMemory(db, testProfileIds.implementer, [], "Private query", signal()),
    ).toBeUndefined();

    expect([...received.keys()]).toEqual(["/api/status", "/api/tags"]);
    await expect(localMemoryModels.identify("fixture:cloud", signal())).resolves.toBeNull();
  } finally {
    db.close();
  }
});

it("fails on redirects, rejects invalid vectors, and caches local nomic-embed-text vectors", async () => {
  await expect(localMemoryModels.identify(memoryEmbeddingModel, signal())).rejects.toThrow(
    "unavailable",
  );

  expect([...received.keys()]).toEqual(["/api/status"]);

  responses.set("/api/status", { cloud: { disabled: true } });

  responses.set("/api/tags", {
    models: [{ name: `${memoryEmbeddingModel}:latest`, digest: "dig-1" }],
  });

  responses.set("/api/embed", { embeddings: [[0, 0, 0]] });

  await expect(localMemoryModels.embed(["hello"], signal())).rejects.toThrow("invalid vectors");

  const db = await Database.open(":memory:");
  try {
    createTestProfiles(db);
    const owner = testProfileIds.implementer;

    db.run(
      "INSERT INTO viber_memory_facts(profile_id,id,text) VALUES(?,?,?)",
      owner,
      "f1",
      "Use Java",
    );

    db.run(
      "INSERT INTO viber_memory_details(profile_id,fact_id,repository_id,revision) VALUES(?,?,NULL,1)",
      owner,
      "f1",
    );

    responses.set("/api/embed", {
      embeddings: [
        [1, 0],
        [0.9, 0.1],
      ],
    });

    const first = await embedMemory(
      db,
      owner,
      [{ id: "f1", revision: 1, text: "Use Java", digest: null, dimensions: null, vector: null }],
      "java",
      signal(),
    );

    expect(received.get("/api/embed")).toEqual({
      model: "nomic-embed-text",
      input: ["java", "search_document: Use Java"],
    });

    expect(first?.ranked[0].row.id).toBe("f1");
    expect(first?.ranked[0].score).toBeGreaterThan(0.9);

    const cached = db.all<{ digest: string; dimensions: number; vector: Buffer }>(
      "SELECT digest,dimensions,vector FROM viber_memory_vectors WHERE profile_id=? AND fact_id='f1'",
      owner,
    );

    expect(cached).toHaveLength(1);
    expect(cached[0]).toMatchObject({ digest: "dig-1", dimensions: 2 });

    // Second call uses cached vector and only embeds the query.
    responses.set("/api/embed", { embeddings: [[1, 0]] });

    const second = await embedMemory(
      db,
      owner,
      [{ id: "f1", revision: 1, text: "Use Java", ...cached[0] }],
      "java",
      signal(),
    );

    expect(received.get("/api/embed")).toEqual({
      model: "nomic-embed-text",
      input: ["java"],
    });

    expect(second?.ranked[0].row.id).toBe("f1");
  } finally {
    db.close();
  }
});
