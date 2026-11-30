import { ChevronRight } from "lucide-react";

import type { Run } from "../../lib/types";
import { duration } from "../../lib/format";

const WorkDuration = ({ run }: { run: Run }) => {
  const running = run.status === "running";
  if (running) {
    return <span role="status">Working…</span>;
  }

  if (!run.ended_at) {
    return <>Worked</>;
  }

  return <>Worked for {duration(run.started_at, run.ended_at)}</>;
};

export const WorkLog = ({
  run,
  children,
  hasActivity,
  pendingLabel = "Working…",
  autoExpand = true,
}: {
  run?: Run;
  children?: React.ReactNode;
  hasActivity?: boolean;
  pendingLabel?: string;
  autoExpand?: boolean;
}) => {
  return (
    <details
      className="work-log my-[24px_12px] text-ink-muted text-[14px]"
      open={(autoExpand && run?.status === "running" && hasActivity) || undefined}
    >
      <summary>
        {run ? <WorkDuration run={run} /> : <span role="status">{pendingLabel}</span>}
        <ChevronRight size={14} aria-hidden="true" />
      </summary>
      <div className="work-log-entries mt-3">
        {hasActivity ? (
          children
        ) : (
          <p>
            {!run || run.status === "running"
              ? "Waiting for agent activity…"
              : "No additional activity was reported for this response."}
          </p>
        )}
      </div>
    </details>
  );
};
