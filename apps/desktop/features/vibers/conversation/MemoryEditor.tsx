import { useEffect, useState } from "react";

import { errorMessage, rpc } from "../../../lib/api";
import { Button } from "../../../components/ui/button";

interface MemoryDocument {
  content: string;
  revision: number;
  updated_at: string | null;
  updated_by: "user" | "cycle" | null;
}

const updatedLabel = (document: MemoryDocument) =>
  document.updated_at && document.content
    ? `Updated ${new Date(document.updated_at).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })} by ${document.updated_by === "user" ? "you" : "memory sync"}`
    : "No memory yet";

/** Edits one Viber's memory document. Unsaved edits survive background updates. */
export const MemoryEditor = ({
  profileId,
  enabled,
  revision,
}: {
  profileId: string;
  enabled: boolean;
  /** Changes whenever workspace data may have changed. */
  revision: number;
}) => {
  const [latest, setLatest] = useState<MemoryDocument>();
  /** The text being edited and the saved version it started from. */
  const [edit, setEdit] = useState<{ base: MemoryDocument; text: string } | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [reloads, setReloads] = useState(0);
  const saved = edit?.base ?? latest;
  const dirty = edit !== null && edit.text !== edit.base.content;
  const newer = dirty && latest && latest.revision !== edit.base.revision;

  useEffect(() => {
    let current = true;

    void rpc<MemoryDocument>("viber.memory.get", { profile_id: profileId }).then(
      (document) => current && setLatest(document),
      (reason: unknown) => current && setError(errorMessage(reason)),
    );

    return () => {
      current = false;
    };
  }, [profileId, revision, reloads]);

  const reload = () => {
    setEdit(null);
    setError("");
    setReloads((count) => count + 1);
  };

  const save = async () => {
    if (!edit) {
      return;
    }

    setSaving(true);
    setError("");
    try {
      const document = await rpc<MemoryDocument>("viber.memory.update", {
        profile_id: profileId,
        content: edit.text,
        // Saving after a newer version arrived keeps the user's text, as the notice says.
        revision: newer && latest ? latest.revision : edit.base.revision,
      });

      setLatest(document);
      setEdit(null);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  };

  if (!saved) {
    return error ? (
      <p className="context-meter-note" role="alert">
        {error}
      </p>
    ) : (
      <p className="context-meter-note">Loading memory…</p>
    );
  }

  return (
    <div className="context-memory">
      <textarea
        aria-label="Memory"
        value={edit?.text ?? saved.content}
        readOnly={!enabled || saving}
        placeholder={
          enabled
            ? "Nothing remembered yet. Memory sync adds lasting facts from your chats, or write them here."
            : "Nothing remembered."
        }
        onChange={(event) =>
          setEdit(
            event.target.value === saved.content ? null : { base: saved, text: event.target.value },
          )
        }
      />
      <p className="context-meter-note">
        {enabled
          ? updatedLabel(saved)
          : "Memory is off. Turn it on in Settings → General to update or use it."}
      </p>
      {newer && (
        <p className="context-meter-note" role="status">
          Memory was updated elsewhere. Reload to see it, or save to keep your version.
        </p>
      )}
      {error && (
        <p className="context-meter-note" role="alert">
          {error}
        </p>
      )}
      {enabled && (
        <div className="context-memory-actions">
          {(newer || error) && (
            <Button variant="secondary" disabled={saving} onClick={reload}>
              Reload
            </Button>
          )}
          <Button variant="secondary" disabled={!dirty || saving} onClick={() => setEdit(null)}>
            Revert
          </Button>
          <Button disabled={!dirty || saving} onClick={() => void save()}>
            {saving ? "Saving…" : "Save"}
          </Button>
        </div>
      )}
    </div>
  );
};
