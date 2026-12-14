import { useState, type FormEvent } from "react";
import { KeyRound } from "lucide-react";

import { SecretValueSchema, type SecretRequest } from "../../../core/tools/secrets/contracts";
import { Button } from "../../components/ui/button";
import { errorMessage } from "../../lib/api";

export const SecretCard = ({
  request,
  respond,
}: {
  request: SecretRequest;
  /** Provides the secret, or denies the request when it is omitted. */
  respond: (secret?: string) => Promise<unknown>;
}) => {
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [resolved, setResolved] = useState(false);
  const [error, setError] = useState("");

  const submit = async (value?: string) => {
    if (busy) {
      return;
    }

    setBusy(true);
    setError("");
    try {
      await respond(value);
      setSecret("");
      setResolved(true);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  const provide = (event: FormEvent) => {
    event.preventDefault();
    const parsed = SecretValueSchema.safeParse(secret);
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "Invalid secret.");
      return;
    }

    void submit(parsed.data);
  };

  if (resolved) {
    return null;
  }

  return (
    <section
      aria-label={`Secret request: ${request.env_var}`}
      className="my-3 rounded-lg bg-surface-hover p-3 text-sm"
    >
      <div className="flex items-center gap-2">
        <KeyRound size={16} className="shrink-0 text-ink-secondary" aria-hidden="true" />
        <span className="font-semibold text-ink-primary">Secret needed</span>
      </div>
      <p className="mt-1.5 text-ink-primary">{request.reason}</p>
      <p className="mt-1 text-xs text-ink-muted">
        Set as <code className="font-mono text-ink-secondary">{request.env_var}</code> for this
        turn's commands. The Viber never sees the value.
      </p>
      <form className="mt-2" onSubmit={provide}>
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          aria-label={`Value for ${request.env_var}`}
          className="w-full rounded-control bg-surface-input px-2.5 py-1.5 font-mono text-xs text-ink-primary outline-none"
          value={secret}
          disabled={busy}
          onChange={(event) => setSecret(event.target.value)}
        />
        <div className="mt-3 flex flex-wrap gap-2">
          <Button type="submit" size="sm" disabled={busy || !secret}>
            Provide
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={busy}
            onClick={() => void submit()}
          >
            Deny
          </Button>
        </div>
      </form>
      {error && (
        <p role="alert" className="mt-2 text-xs text-accent-red">
          {error}
        </p>
      )}
    </section>
  );
};
