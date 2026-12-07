import type { Database } from "../../storage/database";
import { localMemoryModels, memoryEmbeddingModel } from "./local";

export interface VectorRow {
  id: string;
  revision: number;
  text: string;
  digest: string | null;
  dimensions: number | null;
  vector: Buffer | null;
}

export const writeVector = (
  db: Database,
  owner: string,
  fact: Pick<VectorRow, "id" | "revision">,
  digest: string,
  values: number[],
) => {
  const vector = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => vector.writeFloatLE(value, index * 4));

  db.run(
    `INSERT OR IGNORE INTO viber_memory_details(profile_id,fact_id)
     SELECT profile_id,id FROM viber_memory_facts WHERE profile_id=? AND id=?`,
    owner,
    fact.id,
  );

  db.run(
    `INSERT OR REPLACE INTO viber_memory_vectors(profile_id,fact_id,revision,model,digest,dimensions,vector)
     SELECT profile_id,fact_id,revision,?,?,?,? FROM viber_memory_details WHERE profile_id=? AND fact_id=? AND revision=?`,
    memoryEmbeddingModel,
    digest,
    values.length,
    vector,
    owner,
    fact.id,
    fact.revision,
  );
};

const cosine = (left: number[], right: number[]) => {
  if (left.length !== right.length) {
    return 0;
  }

  let product = 0;
  let normLeft = 0;
  let normRight = 0;

  for (const [index, value] of left.entries()) {
    product += value * right[index];
    normLeft += value * value;
    normRight += right[index] * right[index];
  }

  return normLeft && normRight ? product / Math.sqrt(normLeft * normRight) : 0;
};

export const embedMemory = async <Row extends VectorRow>(
  db: Database,
  owner: string,
  rows: Row[],
  query: string,
  signal: AbortSignal,
) => {
  try {
    const digest = await localMemoryModels.identify(memoryEmbeddingModel, signal);
    if (!digest) {
      return;
    }

    // Populate older facts and recover missing vectors in bounded batches.
    const cached = (row: VectorRow) =>
      row.digest === digest &&
      row.vector &&
      row.dimensions &&
      row.vector.length === row.dimensions * 4;

    const missing = rows.filter((row) => !cached(row)).slice(0, 32);

    const [queryVector, ...vectors] = await localMemoryModels.embed(
      [query, ...missing.map(({ text }) => `search_document: ${text}`)],
      signal,
    );

    signal.throwIfAborted();

    const generated = new Map(missing.map((row, index) => [row.id, vectors[index]]));

    db.transaction(() => {
      for (const row of missing) {
        writeVector(db, owner, row, digest, generated.get(row.id)!);
      }
    });

    const ranked = rows.flatMap((row) => {
      const vector = cached(row)
        ? Array.from({ length: row.dimensions! }, (_, index) => row.vector!.readFloatLE(index * 4))
        : generated.get(row.id);

      return vector ? [{ row, score: cosine(queryVector, vector) }] : [];
    });

    return {
      digest,
      vector: queryVector,
      ranked: ranked.sort(
        (left, right) => right.score - left.score || left.row.id.localeCompare(right.row.id),
      ),
    };
  } catch {
    return;
  }
};
