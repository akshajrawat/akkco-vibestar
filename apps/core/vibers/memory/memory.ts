import { randomUUID } from "node:crypto";
import { z } from "zod";
import { type ProviderId, type Settings } from "../../domain";
import type { Database } from "../../storage/database";
import { localMemoryModels, memoryEmbeddingModel } from "./local";
import { canExtractMemory, memoryTextKey, validateMemorySuggestion } from "./evidence";
import { embedMemory, writeVector, type VectorRow } from "./vectors";

export interface MemoryTurnScope {
  profileId: string;
  sessionId: string;
  messageId: string;
  repositoryId: string | null;
  provider: ProviderId;
}

const comparisonSchema = z.discriminatedUnion("decision", [
  z.strictObject({ decision: z.enum(["new", "duplicate"]) }),
  z.strictObject({ decision: z.enum(["merge", "update"]), id: z.string() }),
]);

export type CompareMemories = (
  candidate: { text: string; explicit_correction: boolean },
  existing: { id: string; text: string }[],
  signal: AbortSignal,
  options?: { keywordFallback: true },
) => Promise<unknown>;

export type MemorySaveOutcome = "saved" | "updated" | "duplicate" | "skipped";

const matchesKey = (stored: string, key: string) =>
  memoryTextKey(stored) === key || stored.split("\n").some((part) => memoryTextKey(part) === key);

const correctionWords = (text: string) =>
  memoryTextKey(text)
    .replace(/\b(?:from now on|going forward|by default|as a rule|please|always)\b/g, "")
    .trim()
    .split(/\s+/);

const commonWords = new Set(
  "a an and always as by default for from i in is my of on or now prefer the to use using we with".split(
    " ",
  ),
);

const memoryKeywords = (text: string) =>
  new Set(
    memoryTextKey(text)
      .split(" ")
      .filter((term) => term.length > 1 && !commonWords.has(term)),
  );

const keywordMatches = <Row extends { text: string }>(rows: Row[], query: string) => {
  const terms = memoryKeywords(query);

  return rows
    .map((row) => {
      const words = memoryKeywords(row.text);
      const matches = [...terms].filter((term) => words.has(term)).length;

      return { row, matches, score: matches / (terms.size + words.size - matches || 1) };
    })
    .sort((a, b) => b.score - a.score);
};

interface FactRow extends VectorRow {
  repository_id: string | null;
  source_message_id: string | null;
  source_session_id: string | null;
  source_at: string | null;
  source_order: number | null;
  subject: string | null;
  merged_sources: string | null;
}

type SettingsValue = Settings["viber_memory"];

type Suggestion = NonNullable<ReturnType<typeof validateMemorySuggestion>>;

export class ViberMemory {
  private readonly learning = new Map<string, Promise<MemorySaveOutcome[]>>();

  private config = new AbortController();

  private closed = false;

  constructor(private readonly db: Database) {}

  close = async () => {
    this.closed = true;
    this.config.abort();
    await Promise.allSettled(this.learning.values());
  };

  reconfigure = (before: SettingsValue, after: SettingsValue) => {
    if (before.automatic_saving !== after.automatic_saving) {
      this.config.abort();
      this.config = new AbortController();
    }
  };

  wasPrivateThread = (scope: MemoryTurnScope, threadId: string) =>
    this.db.all(
      `SELECT 1 FROM utility_runs r JOIN viber_memory_private_runs p ON p.run_id=r.id
       WHERE r.viber_session_id=? AND r.provider=? AND r.conversation_id=? LIMIT 1`,
      scope.sessionId,
      scope.provider,
      threadId,
    ).length > 0;

  markPrivateRun = (runId: string) => {
    this.db.run("INSERT OR IGNORE INTO viber_memory_private_runs(run_id) VALUES(?)", runId);
  };

  suggestionSignal = (message: string) =>
    !this.closed &&
    this.db.displaySettings().viber_memory.automatic_saving &&
    canExtractMemory(message)
      ? this.config.signal
      : undefined;

  private facts = (owner: string, repo: string | null, includeViber: boolean) =>
    this.db.all<FactRow>(
      `SELECT f.id,f.text,coalesce(d.revision,1) AS revision,d.repository_id,d.source_message_id,d.source_session_id,
              d.source_at,d.merged_sources,d.subject,m.rowid AS source_order,v.digest,v.dimensions,v.vector
       FROM viber_memory_facts f LEFT JOIN viber_memory_details d ON d.profile_id=f.profile_id AND d.fact_id=f.id
       LEFT JOIN viber_messages m ON m.id=d.source_message_id
       LEFT JOIN viber_memory_vectors v ON v.profile_id=d.profile_id AND v.fact_id=d.fact_id AND v.revision=d.revision AND v.model=?
       WHERE f.profile_id=? AND (d.repository_id IS ? OR (? AND d.repository_id IS NULL))
       ORDER BY f.rowid`,
      memoryEmbeddingModel,
      owner,
      repo,
      Number(includeViber),
    );

  recall = async (
    scope: MemoryTurnScope,
    query: string,
    offset: number,
    limit: number,
    signal: AbortSignal,
  ) => {
    const rows = this.facts(scope.profileId, scope.repositoryId, true);
    if (!rows.length) {
      return { items: [], available: true };
    }

    const embedded = await embedMemory(
      this.db,
      scope.profileId,
      rows,
      `search_query: ${query}`,
      AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
    );

    const seen = new Set<string>();

    const ranked = embedded
      ? embedded.ranked.filter(({ score }) => score >= 0.43)
      : keywordMatches(rows, query).filter(({ matches }) => matches > 0);

    return {
      available: true,
      ...(!embedded ? { method: "keyword" as const } : {}),
      items: ranked
        .filter(({ row }) => {
          const key = memoryTextKey(row.text);
          if (seen.has(key)) {
            return false;
          }

          seen.add(key);
          return true;
        })
        .slice(offset, offset + limit)
        .map(({ row }) => ({
          id: row.id,
          text: row.text.slice(0, 320),
          scope: row.repository_id === null ? ("viber" as const) : ("repository" as const),
          source_message_id: row.source_message_id,
          source_session_id: row.source_session_id,
          created_at: row.source_at,
          ...(row.merged_sources
            ? { merged_sources: JSON.parse(row.merged_sources).slice(-5) }
            : {}),
        })),
    };
  };

  learn = (
    scope: MemoryTurnScope,
    message: string,
    providerSuggestions: unknown[],
    config: AbortSignal,
    compare?: CompareMemories,
    finished?: (outcomes: MemorySaveOutcome[]) => void,
    sourceStatus: "completed" | "pending" = "completed",
  ) => {
    const previous = this.learning.get(scope.profileId) ?? Promise.resolve();
    const outcomes: MemorySaveOutcome[] = [];

    const work = previous
      .then(async () => {
        if (config.aborted || this.closed) {
          return;
        }

        const source = this.db.all<{ created_at: string; submission_order: number }>(
          `SELECT m.created_at,m.rowid AS submission_order FROM viber_messages m JOIN viber_sessions s ON s.id=m.session_id
           WHERE m.id=? AND m.session_id=? AND s.profile_id=? AND s.repository_id IS ? AND m.content=?
             AND m.role='user' AND m.status=? AND s.profile_id NOT IN (SELECT profile_id FROM retired_viber_profiles)`,
          scope.messageId,
          scope.sessionId,
          scope.profileId,
          scope.repositoryId,
          message,
          sourceStatus,
        )[0];

        if (source) {
          for (const raw of providerSuggestions.slice(0, 3)) {
            const suggestion = validateMemorySuggestion(message, raw);

            outcomes.push(
              suggestion
                ? await this.save(scope, source, suggestion, config, compare).catch(
                    () => "skipped" as const,
                  )
                : "skipped",
            );
          }
        }
      })
      .catch(() => {
        outcomes.push("skipped");
      })
      .then(() => outcomes)
      .finally(() => {
        if (this.learning.get(scope.profileId) === work) {
          this.learning.delete(scope.profileId);
        }

        finished?.(outcomes);
      })
      .catch(() => outcomes);

    this.learning.set(scope.profileId, work);
    if (sourceStatus === "completed") {
      return work;
    }

    // A cancelled tool stops waiting immediately. The queue still serializes all writes.
    return new Promise<MemorySaveOutcome[]>((resolve) => {
      const abort = () => resolve([]);
      if (config.aborted) {
        abort();
        return;
      }

      config.addEventListener("abort", abort, { once: true });

      void work.then((result) => {
        config.removeEventListener("abort", abort);
        resolve(result);
      });
    });
  };

  private save = async (
    scope: MemoryTurnScope,
    source: { created_at: string; submission_order: number },
    suggestion: Suggestion,
    signal: AbortSignal,
    compare?: CompareMemories,
  ): Promise<MemorySaveOutcome> => {
    const repo = suggestion.scope === "repository" ? scope.repositoryId : null;
    if (
      signal.aborted ||
      (suggestion.scope === "repository" &&
        (!repo || !this.db.all("SELECT 1 FROM repositories WHERE id=?", repo).length))
    ) {
      return "skipped";
    }

    const key = memoryTextKey(suggestion.text);
    const rows = this.facts(scope.profileId, repo, false);
    if (!key || rows.some(({ text }) => matchesKey(text, key))) {
      return "duplicate";
    }

    const embedSignal = () => AbortSignal.any([signal, AbortSignal.timeout(5_000)]);

    const embedded = await embedMemory(
      this.db,
      scope.profileId,
      rows,
      `search_document: ${suggestion.text}`,
      embedSignal(),
    );

    const sameSubject =
      suggestion.correction && suggestion.subject
        ? rows.filter(({ subject }) => subject === suggestion.subject)
        : [];

    const [previous] = sameSubject.length === 1 ? sameSubject : [];

    const similar = (
      embedded
        ? embedded.ranked.filter(({ score }) => score >= 0.68)
        : keywordMatches(rows, suggestion.text).filter(
            ({ matches, score }) => matches >= 2 && score >= 0.4,
          )
    ).map(({ row }) => row);

    const candidates = previous
      ? [previous, ...similar.filter(({ id }) => id !== previous.id)].slice(0, 3)
      : similar.slice(0, 3);

    let replacement: FactRow | undefined;
    let text = suggestion.text;
    let vector = embedded?.vector;
    let compared = false;

    if (compare && candidates.length && !signal.aborted) {
      const decision = await Promise.resolve()
        .then(() =>
          compare(
            { text, explicit_correction: suggestion.correction },
            candidates.map(({ id, text }) => ({ id, text })),
            AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
            ...(!embedded ? [{ keywordFallback: true as const }] : []),
          ),
        )
        .then(
          (value) => comparisonSchema.safeParse(value).data,
          () => undefined,
        );

      compared = decision?.decision === "new";
      if (decision?.decision === "duplicate") {
        return "duplicate";
      }

      if (decision && "id" in decision) {
        const selected = candidates.find(({ id }) => id === decision.id);
        compared = Boolean(selected);
        if (
          selected &&
          ((selected.source_order ?? 0) > source.submission_order ||
            (decision.decision === "update" && !suggestion.correction))
        ) {
          return "skipped";
        }

        if (selected && decision.decision === "update") {
          replacement = selected;
        } else if (selected) {
          const merged = `${selected.text}\n${text}`;
          if (merged.length <= 320 && !embedded) {
            replacement = selected;
            text = merged;
          } else if (merged.length <= 320) {
            const regenerated = await localMemoryModels
              .embed([`search_document: ${merged}`], embedSignal())
              .catch(() => undefined);

            if (regenerated) {
              replacement = selected;
              text = merged;
              vector = regenerated[0];
            }
          }
        }
      }
    }

    if (!compared && previous && !previous.text.includes("\n")) {
      const oldWords = correctionWords(previous.text);
      const correctedWords = correctionWords(suggestion.text);
      // Without a comparison, only replace one value in an otherwise identical rule.
      if (
        oldWords.length === correctedWords.length &&
        oldWords.filter((word, index) => word !== correctedWords[index]).length === 1
      ) {
        if ((previous.source_order ?? 0) > source.submission_order) {
          return "skipped";
        }

        replacement = previous;
      }
    }

    if (signal.aborted || this.closed) {
      return "skipped";
    }

    return this.db.transaction(() => {
      const current = this.facts(scope.profileId, repo, false);
      if (
        this.db.all("SELECT 1 FROM retired_viber_profiles WHERE profile_id=?", scope.profileId)
          .length
      ) {
        return "skipped";
      }

      if (current.some((row) => matchesKey(row.text, key))) {
        return "duplicate";
      }

      if (
        replacement &&
        !current.some(
          ({ id, revision }) => id === replacement?.id && revision === replacement.revision,
        )
      ) {
        return "skipped";
      }

      const id = replacement?.id ?? randomUUID();
      const revision = (replacement?.revision ?? 0) + 1;

      this.db.run(
        `INSERT INTO viber_memory_facts(profile_id,id,text) VALUES(?,?,?)
         ON CONFLICT(profile_id,id) DO UPDATE SET text=excluded.text`,
        scope.profileId,
        id,
        text,
      );

      this.db.run(
        `INSERT INTO viber_memory_details(profile_id,fact_id,repository_id,topic,revision,source_message_id,source_session_id,source_at,evidence,subject,needs_review)
         VALUES(?,?,?,?,?,?,?,?,?,?,0) ON CONFLICT(profile_id,fact_id) DO UPDATE SET revision=excluded.revision,
           source_message_id=excluded.source_message_id,source_session_id=excluded.source_session_id,source_at=excluded.source_at,
           evidence=excluded.evidence,topic=excluded.topic,subject=excluded.subject,needs_review=0,
           merged_sources=CASE WHEN ? AND source_message_id IS NOT NULL THEN
             json_insert(coalesce(merged_sources,'[]'),'$[#]',json_object(
               'source_message_id',source_message_id,'source_session_id',source_session_id,'created_at',source_at))
             WHEN ? THEN merged_sources END`,
        scope.profileId,
        id,
        repo,
        suggestion.topic,
        revision,
        scope.messageId,
        scope.sessionId,
        source.created_at,
        suggestion.evidence,
        suggestion.subject,
        Number(text !== suggestion.text),
        Number(text !== suggestion.text),
      );

      if (embedded && vector) {
        writeVector(this.db, scope.profileId, { id, revision }, embedded.digest, vector);
      } else if (replacement) {
        this.db.run(
          "DELETE FROM viber_memory_vectors WHERE profile_id=? AND fact_id=?",
          scope.profileId,
          id,
        );
      }

      return replacement ? "updated" : "saved";
    });
  };
}
