import { useState } from "react";
import type { UserAction } from "../../../core/computers/contracts";
import { Button } from "../../components/ui/button";
import { WorkspaceOverlay } from "../../components/ui/WorkspaceOverlay";
import { errorMessage } from "../../lib/api";
import { ComputerDesktop } from "./ComputerDesktop";

export const ComputerSignIn = ({
  action,
  activate,
  resolve,
  refresh,
  closeComputerPanel,
}: {
  action: UserAction;
  activate: () => Promise<unknown>;
  resolve: (dismiss: boolean) => Promise<unknown>;
  refresh: () => void;
  closeComputerPanel?: () => void;
}) => {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [resolved, setResolved] = useState(false);
  const [error, setError] = useState("");

  const run = async (operation: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await operation();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  const finish = async (dismiss: boolean) => {
    await resolve(dismiss);
    setOpen(false);
    setResolved(true);
    refresh();
  };

  const label = `Sign in to ${action.hostname}`;

  const close = () => {
    if (!busy) {
      setOpen(false);
      setError("");
    }
  };

  if (resolved) {
    return null;
  }

  return (
    <div className="my-3 rounded-lg bg-surface-hover p-3 text-sm">
      <p>{label} to continue.</p>
      {action.initiating_hostname && action.initiating_hostname !== action.hostname && (
        <p>Sign-in starts at {action.initiating_hostname}.</p>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              await activate();
              closeComputerPanel?.();
              setOpen(true);
            })
          }
        >
          Sign in
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => void run(() => finish(true))}
        >
          Dismiss
        </Button>
      </div>
      {!open && error && <p role="alert">{error}</p>}
      {open && (
        <WorkspaceOverlay label={label} className="workspace-sign-in" onClose={close}>
          <h2 className="mb-1 text-base font-semibold">{label}</h2>
          <p className="mb-3 text-sm text-ink-secondary">
            Enter your credentials on the site in Shared Computer. Then continue your chat.
          </p>
          <ComputerDesktop expandable={false} />
          {error && <p role="alert">{error}</p>}
          <div className="mt-3 flex flex-wrap justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={close} disabled={busy}>
              Close
            </Button>
            <Button size="sm" disabled={busy} onClick={() => void run(() => finish(false))}>
              Continue
            </Button>
          </div>
        </WorkspaceOverlay>
      )}
    </div>
  );
};
