import { validateMemorySuggestion } from "../../../apps/core/vibers/memory/evidence";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Database } from "../../../apps/core/storage/database";
import { localMemoryModels } from "../../../apps/core/vibers/memory/local";
import { ViberMemory, type MemoryTurnScope } from "../../../apps/core/vibers/memory/memory";
import { createTestProfiles, testProfileIds } from "../../helpers/viber-fixtures";

let db: Database;
let memory: ViberMemory;

beforeEach(async () => {
  db = await Database.open(":memory:");
  createTestProfiles(db);
  memory = new ViberMemory(db);
});

afterEach(async () => {
  await memory.close();
  vi.restoreAllMocks();
  db.close();
});

const insertRepo = (id: string) => {
  const now = new Date().toISOString();

  db.saveRepository({
    id,
    owner: "fixture",
    name: `repo-${id}`,
    path: `/tmp/repo-${id}`,
    upstream_url: `https://github.com/fixture/repo-${id}.git`,
    origin_url: null,
    base_branch: "main",
    last_fetched: null,
    created_at: now,
  });
};

const ensureSession = (profileId: string, repositoryId: string | null) => {
  const existing = db.all<{ id: string }>(
    "SELECT id FROM viber_sessions WHERE profile_id=?",
    profileId,
  )[0];

  if (existing) {
    return existing.id;
  }

  const sessionId = randomUUID();
  const now = new Date().toISOString();

  db.run(
    `INSERT INTO viber_sessions(id,profile_id,title,selection,configuration,created_at,updated_at,repository_id)
     VALUES(?,?,?,?,?,?,?,?)`,
    sessionId,
    profileId,
    "Session",
    JSON.stringify({ provider: "codex", model: "next-model", effort: "high" }),
    JSON.stringify({}),
    now,
    now,
    repositoryId,
  );

  return sessionId;
};

const insertSessionAndMessage = (
  profileId: string,
  repositoryId: string | null,
  content: string,
) => {
  const sessionId = ensureSession(profileId, repositoryId);
  const messageId = randomUUID();
  const now = new Date().toISOString();

  db.run(
    `INSERT INTO viber_messages(id,session_id,role,content,status,created_at)
     VALUES(?,?,'user',?,'completed',?)`,
    messageId,
    sessionId,
    content,
    now,
  );

  return {
    profileId,
    sessionId,
    messageId,
    repositoryId,
    provider: "codex",
  } satisfies MemoryTurnScope;
};

const learn = (
  scope: MemoryTurnScope,
  message: string,
  suggestions: unknown[],
  compare?: Parameters<ViberMemory["learn"]>[4],
) =>
  new Promise<string[]>((resolve) => {
    const signal = memory.suggestionSignal(message) ?? new AbortController().signal;
    memory.learn(scope, message, suggestions, signal, compare, resolve);
  });

const savedFacts = (profileId: string) =>
  db.all<{ id: string; text: string; repository_id: string | null; revision: number }>(
    `SELECT f.id, f.text, d.repository_id, d.revision
     FROM viber_memory_facts f JOIN viber_memory_details d ON d.profile_id=f.profile_id AND d.fact_id=f.id
     WHERE f.profile_id=? ORDER BY f.rowid`,
    profileId,
  );

it("enforces viber vs repository scope, rejects project facts in viber scope, and recalls scoped facts", async () => {
  const profileId = testProfileIds.implementer;
  const repoA = randomUUID();
  const repoB = randomUUID();
  insertRepo(repoA);
  insertRepo(repoB);

  vi.spyOn(localMemoryModels, "identify").mockResolvedValue("dig-1");

  vi.spyOn(localMemoryModels, "embed").mockImplementation(async (input) =>
    input.map((text) => (text.toLowerCase().includes("java") ? [1, 0] : [0, 1])),
  );

  // Project fact with viber scope is rejected
  const msg1 = "This project uses TypeScript.";
  const scope1 = insertSessionAndMessage(profileId, repoA, msg1);

  expect(
    await learn(scope1, msg1, [{ scope: "viber", text: msg1, evidence: msg1, topic: null }]),
  ).toEqual(["skipped"]);

  // Repository-scoped memory without a valid repository is skipped (use another profile without repo)
  const msgNoRepo = "For DSA examples, use Java from now on.";
  const scopeNoRepo = insertSessionAndMessage(testProfileIds.reviewer, null, msgNoRepo);

  expect(
    await learn(scopeNoRepo, msgNoRepo, [
      { scope: "repository", text: "Use Java for DSA.", evidence: msgNoRepo, topic: "DSA" },
    ]),
  ).toEqual(["skipped"]);

  // Save a viber-scoped fact and a repoA-scoped fact
  expect(
    await learn(scope1, msg1, [{ scope: "repository", text: msg1, evidence: msg1, topic: null }]),
  ).toEqual(["saved"]);

  const msgViber = "For DSA examples, use Java from now on.";
  const scopeViber = insertSessionAndMessage(profileId, repoA, msgViber);

  expect(
    await learn(scopeViber, msgViber, [
      { scope: "viber", text: "Use Java for DSA.", evidence: msgViber, topic: "DSA" },
    ]),
  ).toEqual(["saved"]);

  // Recall from repoA sees both viber and repoA facts; repoB sees only viber fact
  const recallA = await memory.recall(scope1, "java", 0, 10, new AbortController().signal);
  expect(recallA.available).toBe(true);

  expect(recallA.items.map(({ scope, text }) => ({ scope, text }))).toEqual([
    { scope: "viber", text: msgViber },
  ]);

  const recallTsA = await memory.recall(scope1, "typescript", 0, 10, new AbortController().signal);

  expect(recallTsA.items.map(({ scope, text }) => ({ scope, text }))).toEqual([
    { scope: "repository", text: msg1 },
  ]);

  const recallTsB = await memory.recall(
    { ...scope1, repositoryId: repoB },
    "typescript",
    0,
    10,
    new AbortController().signal,
  );

  expect(recallTsB.items).toEqual([]);
});

it("skips comparator on exact normalized match, handles compare decisions, and keeps new on failure", async () => {
  const profileId = testProfileIds.implementer;
  const repo = randomUUID();
  insertRepo(repo);

  vi.spyOn(localMemoryModels, "identify").mockResolvedValue("dig-1");
  vi.spyOn(localMemoryModels, "embed").mockImplementation(async (input) => input.map(() => [1, 0]));

  const compare = vi.fn();

  const initialMsg = "For DSA examples, use Java from now on.";
  const s1 = insertSessionAndMessage(profileId, repo, initialMsg);

  expect(
    await learn(
      s1,
      initialMsg,
      [{ scope: "viber", text: "Use Java for DSA", evidence: initialMsg, topic: "DSA" }],
      compare,
    ),
  ).toEqual(["saved"]);

  expect(compare).not.toHaveBeenCalled();

  // Exact normalized match (case/punctuation) skips comparator
  const exactMsg = "for dsa examples, use java from now on";
  const s2 = insertSessionAndMessage(profileId, repo, exactMsg);

  expect(
    await learn(
      s2,
      exactMsg,
      [{ scope: "viber", text: "use java for dsa!", evidence: exactMsg, topic: "DSA" }],
      compare,
    ),
  ).toEqual(["duplicate"]);

  expect(compare).not.toHaveBeenCalled();

  // Comparator returns duplicate -> not saved
  compare.mockResolvedValueOnce({ decision: "duplicate" });
  const dupMsg = "For DSA examples, prefer Java from now on.";
  const s3 = insertSessionAndMessage(profileId, repo, dupMsg);

  expect(
    await learn(
      s3,
      dupMsg,
      [{ scope: "viber", text: "Prefer Java for DSA", evidence: dupMsg, topic: "DSA" }],
      compare,
    ),
  ).toEqual(["duplicate"]);

  expect(compare).toHaveBeenCalledTimes(1);

  const existingId = savedFacts(profileId)[0].id;

  // Comparator returns update with explicit correction -> updates existing revision
  compare.mockResolvedValueOnce({ decision: "update", id: existingId });
  const corrMsg = "Correction: For DSA examples, use Python from now on.";
  const s4 = insertSessionAndMessage(profileId, repo, corrMsg);

  expect(
    await learn(
      s4,
      corrMsg,
      [{ scope: "viber", text: "Use Python for DSA", evidence: corrMsg, topic: "DSA" }],
      compare,
    ),
  ).toEqual(["updated"]);

  expect(savedFacts(profileId)).toEqual([
    expect.objectContaining({
      id: existingId,
      text: "For DSA examples, use Python from now on.",
      revision: 2,
    }),
  ]);

  // Comparator returns merge -> merges lines and bumps revision
  compare.mockResolvedValueOnce({ decision: "merge", id: existingId });
  const mergeMsg = "For DSA examples, always use type hints from now on.";
  const s5 = insertSessionAndMessage(profileId, repo, mergeMsg);

  expect(
    await learn(
      s5,
      mergeMsg,
      [{ scope: "viber", text: "Use type hints for DSA", evidence: mergeMsg, topic: "DSA" }],
      compare,
    ),
  ).toEqual(["updated"]);

  expect(savedFacts(profileId)[0]).toMatchObject({
    id: existingId,
    text: "For DSA examples, use Python from now on.\nFor DSA examples, always use type hints from now on.",
    revision: 3,
  });

  // Comparator failure -> keeps new memory
  compare.mockRejectedValueOnce(new Error("provider timeout"));
  const failMsg = "For DSA examples, use Kotlin from now on.";
  const s6 = insertSessionAndMessage(profileId, repo, failMsg);

  expect(
    await learn(
      s6,
      failMsg,
      [{ scope: "viber", text: "Use Kotlin for DSA", evidence: failMsg, topic: "DSA" }],
      compare,
    ),
  ).toEqual(["saved"]);

  expect(savedFacts(profileId)).toHaveLength(2);
});

it("recalls memory by keyword and compares a correction when local embeddings are unavailable", async () => {
  const profileId = testProfileIds.implementer;
  const msg = "For DSA examples, use Java from now on.";
  const scope = insertSessionAndMessage(profileId, null, msg);

  vi.spyOn(localMemoryModels, "identify").mockResolvedValue(null);

  expect(
    await learn(scope, msg, [
      { scope: "viber", text: "Use Java for DSA", evidence: msg, topic: "DSA" },
    ]),
  ).toEqual(["saved"]);

  const recalled = await memory.recall(scope, "java", 0, 5, new AbortController().signal);

  expect(recalled).toMatchObject({
    method: "keyword",
    available: true,
    items: [{ text: msg, scope: "viber" }],
  });

  const correction = "Correction: For DSA examples, use Python from now on.";
  const correctionScope = insertSessionAndMessage(profileId, null, correction);
  const compare = vi.fn(async () => ({ decision: "update", id: recalled.items[0].id }));

  expect(
    await learn(
      correctionScope,
      correction,
      [{ scope: "viber", text: "Use Python for DSA.", evidence: correction }],
      compare,
    ),
  ).toEqual(["updated"]);

  expect(compare).toHaveBeenCalledWith(
    { text: "For DSA examples, use Python from now on.", explicit_correction: true },
    [{ id: recalled.items[0].id, text: msg }],
    expect.any(AbortSignal),
    { keywordFallback: true },
  );

  const updated = await memory.recall(scope, "Python", 0, 5, new AbortController().signal);

  expect(updated.items.map(({ text }) => text)).toEqual([
    "For DSA examples, use Python from now on.",
  ]);

  expect(db.all("SELECT * FROM viber_memory_vectors")).toEqual([]);
});

it("extracts a single grounded preference or correction from a verbatim evidence span", () => {
  const preference = "I prefer sample code written in Rust by default.";
  const instruction = "Save this as a Viber-wide preference.";
  const message = `${preference} ${instruction}`;

  const raw = {
    scope: "viber",
    topic: "Code examples",
    text: "Use Rust for code examples.",
    evidence: message,
  };

  expect(validateMemorySuggestion(message, raw)).toMatchObject({
    evidence: message,
    text: preference,
    topic: null,
    correction: false,
  });

  const correction = `Correction: For code examples, always use Python from now on. ${instruction}`;

  expect(validateMemorySuggestion(correction, { ...raw, evidence: correction })).toMatchObject({
    text: "For code examples, always use Python from now on.",
    correction: true,
  });

  const strippedCorrection = "For code examples, always use Python from now on.";

  expect(
    validateMemorySuggestion(correction, { ...raw, evidence: strippedCorrection }),
  ).toMatchObject({
    text: strippedCorrection,
    correction: true,
  });

  expect(
    validateMemorySuggestion(correction, { ...raw, evidence: "always use Python from now on." }),
  ).toBeNull();

  expect(
    validateMemorySuggestion(`${preference} A separate sentence. ${instruction}`, raw),
  ).toBeNull();

  const conflicting = `${preference} I prefer sample code written in Python by default.`;

  expect(validateMemorySuggestion(conflicting, { ...raw, evidence: conflicting })).toBeNull();
});

it("replaces a single same-subject memory on explicit prefix-stripped correction when comparison is unavailable while keeping ambiguous changes", async () => {
  const profileId = testProfileIds.implementer;
  vi.spyOn(localMemoryModels, "identify").mockResolvedValue(null);

  const initialMsg = "For code examples, always use Java from now on.";
  const s1 = insertSessionAndMessage(profileId, null, initialMsg);

  expect(
    await learn(s1, initialMsg, [
      { scope: "viber", text: "Use Java for code examples.", evidence: initialMsg, topic: "Code" },
    ]),
  ).toEqual(["saved"]);

  const initialId = savedFacts(profileId)[0].id;

  const correctionMsg = "Correction: For code examples, use Python.";
  const strippedEvidence = "For code examples, use Python.";
  const s2 = insertSessionAndMessage(profileId, null, correctionMsg);

  expect(
    await learn(s2, correctionMsg, [
      {
        scope: "viber",
        text: "Use Python for code examples.",
        evidence: strippedEvidence,
        topic: "Code",
      },
    ]),
  ).toEqual(["updated"]);

  expect(savedFacts(profileId)).toEqual([
    expect.objectContaining({
      id: initialId,
      text: strippedEvidence,
      revision: 2,
    }),
  ]);

  // Without an explicit correction prefix, a same-subject preference is saved separately rather than replacing.
  const nonCorrectionMsg = "For code examples, use Go from now on.";
  const s3 = insertSessionAndMessage(profileId, null, nonCorrectionMsg);

  expect(
    await learn(s3, nonCorrectionMsg, [
      {
        scope: "viber",
        text: "Use Go for code examples.",
        evidence: nonCorrectionMsg,
        topic: "Code",
      },
    ]),
  ).toEqual(["saved"]);

  expect(savedFacts(profileId)).toHaveLength(2);

  // With multiple same-subject memories, an explicit correction without comparison is ambiguous and keeps existing memories.
  const ambiguousCorrectionMsg = "Actually: For code examples, use Rust from now on.";
  const ambiguousStripped = "For code examples, use Rust from now on.";
  const s4 = insertSessionAndMessage(profileId, null, ambiguousCorrectionMsg);

  expect(
    await learn(s4, ambiguousCorrectionMsg, [
      {
        scope: "viber",
        text: "Use Rust for code examples.",
        evidence: ambiguousStripped,
        topic: "Code",
      },
    ]),
  ).toEqual(["saved"]);

  expect(savedFacts(profileId).map(({ id, text, revision }) => ({ id, text, revision }))).toEqual([
    { id: initialId, text: strippedEvidence, revision: 2 },
    { id: expect.any(String), text: nonCorrectionMsg, revision: 1 },
    { id: expect.any(String), text: ambiguousStripped, revision: 1 },
  ]);

  const recalled = await memory.recall(s1, "Python", 0, 5, new AbortController().signal);
  expect(recalled.items.map(({ text }) => text)).toEqual([strippedEvidence]);
});

it("unblocks an explicit save on cancellation while an earlier automatic save is running", async () => {
  const profileId = testProfileIds.implementer;
  const earlier = "I prefer Java by default.";
  const requested = "I prefer Python by default.";
  const earlierScope = insertSessionAndMessage(profileId, null, earlier);
  const requestedScope = insertSessionAndMessage(profileId, null, requested);
  db.run("UPDATE viber_messages SET status='pending' WHERE id=?", requestedScope.messageId);

  let releaseEmbedding!: () => void;

  const embedding = new Promise<void>((resolve) => {
    releaseEmbedding = resolve;
  });

  let embeddingStarted!: () => void;

  const started = new Promise<void>((resolve) => {
    embeddingStarted = resolve;
  });

  vi.spyOn(localMemoryModels, "identify").mockImplementation(async () => {
    embeddingStarted();
    await embedding;
    return null;
  });

  const backgroundSave = learn(earlierScope, earlier, [
    { scope: "viber", text: earlier, evidence: earlier },
  ]);

  try {
    await started;
    const cancellation = new AbortController();

    const save = memory.learn(
      requestedScope,
      requested,
      [{ scope: "viber", text: requested, evidence: requested, wait_for_result: true }],
      cancellation.signal,
      undefined,
      undefined,
      "pending",
    );

    let result: unknown;

    void save.then((outcomes) => {
      result = outcomes;
    });

    cancellation.abort();
    await expect.poll(() => result, { timeout: 1000 }).toEqual([]);
    expect(savedFacts(profileId)).toEqual([]);
  } finally {
    releaseEmbedding();
    await backgroundSave;
  }

  expect(savedFacts(profileId).map(({ text }) => text)).toEqual([earlier]);
});
