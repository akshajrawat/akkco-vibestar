import type { DelegationStatus, ViberDelegation } from "../../../core/delegations/contracts";

const statusLabels: Record<DelegationStatus, string> = {
  queued: "Queued",
  running: "Working",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
  interrupted: "Interrupted",
};

/** Shows each delegated task's request, state and returned result, not the other Viber's activity. */
export const ViberDelegations = ({ delegations }: { delegations: ViberDelegation[] }) =>
  delegations.length > 0 && (
    <ul aria-label="Delegated tasks" className="my-3 space-y-2">
      {delegations.map((delegation) => (
        <li key={delegation.id} className="rounded-lg bg-surface-hover p-3 text-sm wrap-anywhere">
          <p className="font-medium">
            Delegated to {delegation.target_name} · {statusLabels[delegation.status]}
          </p>
          <p className="mt-1 whitespace-pre-wrap text-ink-secondary">{delegation.task}</p>
          {delegation.inputs.length > 0 && (
            <p className="mt-1 text-[12px] text-ink-muted">
              Shared files: {delegation.inputs.join(", ")}
            </p>
          )}
          {delegation.error && (
            <p className="mt-1 text-[12px] whitespace-pre-wrap text-accent-red">
              {delegation.error}
            </p>
          )}
          {delegation.result && (
            <details className="mt-1">
              <summary className="cursor-pointer text-[12px] text-ink-secondary">Result</summary>
              <p className="mt-1 whitespace-pre-wrap">{delegation.result}</p>
            </details>
          )}
        </li>
      ))}
    </ul>
  );
