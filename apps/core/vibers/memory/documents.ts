import { AdeError, now } from "../../domain";
import type { Database } from "../../storage/database";

export const memoryDocumentLimit = 16 * 1024;

export interface MemoryDocument {
  content: string;
  /** 0 until the document is first saved. */
  revision: number;
  updated_at: string | null;
  updated_by: "user" | "cycle" | null;
  scanned_through: number;
}

export const assertMemoryDocumentSize = (content: string) => {
  if (Buffer.byteLength(content) > memoryDocumentLimit) {
    throw new AdeError("invalid_input", "Memory is limited to 16 KB. Shorten it and save again.");
  }
};

/** Per-Viber memory documents with optimistic revisions, so no writer overwrites a newer edit. */
export class MemoryDocuments {
  constructor(private readonly db: Database) {}

  get = (profileId: string): MemoryDocument =>
    this.db.all<MemoryDocument>(
      "SELECT content,revision,updated_at,updated_by,scanned_through FROM viber_memory_documents WHERE profile_id=?",
      profileId,
    )[0] ?? { content: "", revision: 0, updated_at: null, updated_by: null, scanned_through: 0 };

  private retired = (profileId: string) =>
    this.db.all("SELECT 1 FROM retired_viber_profiles WHERE profile_id=?", profileId).length > 0;

  private write = (
    profileId: string,
    content: string,
    revision: number,
    updatedBy: "user" | "cycle",
    scannedThrough: number,
  ) => {
    this.db.run(
      `INSERT INTO viber_memory_documents(profile_id,content,revision,updated_at,updated_by,scanned_through)
       VALUES(?,?,?,?,?,?) ON CONFLICT(profile_id) DO UPDATE SET content=excluded.content,
         revision=excluded.revision,updated_at=excluded.updated_at,updated_by=excluded.updated_by,
         scanned_through=excluded.scanned_through`,
      profileId,
      content,
      revision,
      now(),
      updatedBy,
      scannedThrough,
    );
  };

  update = (profileId: string, content: string, expectedRevision: number) =>
    this.db.transaction(() => {
      if (
        this.retired(profileId) ||
        !this.db.all("SELECT 1 FROM agent_profiles WHERE id=?", profileId).length
      ) {
        throw new AdeError("not_found", "Select an active Viber profile.");
      }

      const text = content.trim();
      assertMemoryDocumentSize(text);
      const current = this.get(profileId);
      if (current.revision !== expectedRevision) {
        throw new AdeError("conflict", "Memory changed since you opened it. Reload to see it.");
      }

      this.write(profileId, text, current.revision + 1, "user", current.scanned_through);
      return this.get(profileId);
    });

  /**
   * Saves a memory cycle result and its scan cursor. Returns false without writing when the user
   * edited the document since `expectedRevision` or the Viber was deleted.
   */
  applyCycle = (
    profileId: string,
    content: string,
    expectedRevision: number,
    scannedThrough: number,
  ) =>
    this.db.transaction(() => {
      const current = this.get(profileId);
      if (this.retired(profileId) || current.revision !== expectedRevision) {
        return false;
      }

      const text = content.trim();
      assertMemoryDocumentSize(text);
      const cursor = Math.max(scannedThrough, current.scanned_through);
      if (text === current.content && current.updated_by) {
        this.db.run(
          "UPDATE viber_memory_documents SET scanned_through=? WHERE profile_id=?",
          cursor,
          profileId,
        );
      } else {
        const revision = text === current.content ? current.revision : current.revision + 1;
        this.write(profileId, text, revision, "cycle", cursor);
      }

      return true;
    });
}
