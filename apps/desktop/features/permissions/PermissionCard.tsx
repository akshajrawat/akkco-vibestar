import { useState } from "react";
import { AlertTriangle, Shield, ShieldAlert } from "lucide-react";

import type {
  PermissionDecision,
  PermissionRequest,
} from "../../../core/execution/permissions/contracts";
import { Button } from "../../components/ui/button";
import { errorMessage } from "../../lib/api";

export const PermissionCard = ({
  request,
  respond,
}: {
  request: PermissionRequest;
  respond: (decision: PermissionDecision) => Promise<unknown>;
}) => {
  const [busy, setBusy] = useState(false);
  const [resolved, setResolved] = useState(false);
  const [error, setError] = useState("");

  const submit = async (decision: PermissionDecision) => {
    if (busy) {
      return;
    }

    setBusy(true);
    setError("");
    try {
      await respond(decision);
      setResolved(true);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  if (resolved) {
    return null;
  }

  const oneTimeOnly = Boolean(request.safety_floor || request.command_truncated);
  const canAlwaysAllow = !oneTimeOnly && Boolean(request.command);

  return (
    <section
      aria-label={`Permission request: ${request.tool}`}
      className="my-3 rounded-lg bg-surface-hover p-3 text-sm"
    >
      <div className="flex items-center gap-2">
        {request.safety_floor ? (
          <ShieldAlert size={16} className="shrink-0 text-accent-amber" aria-hidden="true" />
        ) : (
          <Shield size={16} className="shrink-0 text-ink-secondary" aria-hidden="true" />
        )}
        <span className="font-semibold text-ink-primary">{request.tool}</span>
      </div>

      {request.summary && <p className="mt-1.5 text-ink-primary">{request.summary}</p>}

      {request.command && (
        <pre className="mt-2 overflow-x-auto rounded-control bg-surface-input px-2.5 py-2 font-mono text-xs text-ink-primary whitespace-pre-wrap break-all">
          {request.command}
        </pre>
      )}

      {request.command_truncated && (
        <p className="mt-1 text-xs text-accent-amber">
          Command truncated for display. The full command will run if you allow it.
        </p>
      )}

      {request.paths.length > 0 && (
        <ul
          aria-label="Affected paths"
          className="mt-2 space-y-0.5 rounded-control bg-surface-input px-2.5 py-2 font-mono text-xs text-ink-secondary"
        >
          {request.paths.map((path) => (
            <li key={path} className="break-all">
              {path}
            </li>
          ))}
        </ul>
      )}

      {request.cwd && (
        <p className="mt-2 text-xs text-ink-muted">
          Folder: <code className="font-mono text-ink-secondary break-all">{request.cwd}</code>
        </p>
      )}

      {request.safety_floor && (
        <div
          role="note"
          className="mt-2 flex items-start gap-2 rounded-control bg-surface-warning px-2.5 py-2 text-xs text-accent-amber"
        >
          <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>{request.safety_floor}</span>
        </div>
      )}

      <div className="mt-3 flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="default"
          disabled={busy}
          onClick={() => void submit("allow_once")}
        >
          Allow once
        </Button>
        {!oneTimeOnly && (
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => void submit("allow_session")}
          >
            Allow for this session
          </Button>
        )}
        {canAlwaysAllow && (
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => void submit("allow_always")}
          >
            Always allow this command in this folder
          </Button>
        )}
        <Button size="sm" variant="destructive" disabled={busy} onClick={() => void submit("deny")}>
          Deny
        </Button>
      </div>

      {error && (
        <p role="alert" className="mt-2 text-xs text-accent-red">
          {error}
        </p>
      )}
    </section>
  );
};
