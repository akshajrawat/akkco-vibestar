import { Brain, ChevronRight, FileSearch } from "lucide-react";

const memoryOutcome = (status: unknown, results: unknown[], waiting: boolean) => {
  if (status === "pending") {
    return waiting ? "Saving memory…" : "Memory queued";
  }

  if (results.includes("updated")) {
    return "Memory updated";
  }

  if (results.includes("saved")) {
    return "Memory saved";
  }

  if (results.includes("duplicate")) {
    return "Already remembered";
  }

  return status === "interrupted" ? "Memory save interrupted" : "No memory saved";
};

export const ContextActivity = ({ data }: { data: Record<string, unknown> }) => {
  const outcomes = Array.isArray(data.outcomes) ? data.outcomes : [];

  const labels = [
    ["saved", "saved"],
    ["updated", "updated"],
    ["duplicate", "already remembered"],
  ];

  const counts = labels.flatMap(([outcome, label]) => {
    const count = outcomes.filter((entry) => entry === outcome).length;
    return count ? [`${count} ${label}`] : [];
  });

  const reasons = Array.isArray(data.reasons)
    ? [...new Set(data.reasons.filter((reason): reason is string => typeof reason === "string"))]
    : [];

  return (
    <details className="tool-event my-1 text-ink-muted text-[13px]">
      <summary>
        <span className="tool-icon inline-flex items-center justify-center shrink-0">
          <Brain size={15} aria-hidden="true" />
        </span>
        <span role="status">{memoryOutcome(data.status, outcomes, data.waiting === true)}</span>
        <ChevronRight size={13} aria-hidden="true" />
      </summary>
      <div className="tool-details mt-1 ml-5 border-l border-l-border-default px-3 py-1.5 text-[12px]">
        {counts.length > 0 && <p>{counts.join(" · ")}</p>}
        {reasons.map((reason) => (
          <p key={reason}>{reason}</p>
        ))}
        {data.status === "pending" && (
          <p>
            {data.waiting === true
              ? "Waiting for the save result."
              : "Vibestar checks what can be saved after the reply."}
          </p>
        )}
        {data.status === "interrupted" && (
          <p>
            {counts.length
              ? "Remaining memory saves were interrupted."
              : "The turn stopped before the memory could be saved."}
          </p>
        )}
        {data.status === "completed" && !counts.length && !reasons.length && (
          <p>The host couldn’t verify or save the request.</p>
        )}
      </div>
    </details>
  );
};

export const ContextLookups = ({
  lookups,
}: {
  lookups: { key: string | number; data: Record<string, unknown> }[];
}) => (
  <details className="tool-event my-1 text-ink-muted text-[13px]">
    <summary>
      <span className="tool-icon inline-flex items-center justify-center shrink-0">
        <FileSearch size={15} aria-hidden="true" />
      </span>
      <span>Context fetched{lookups.length > 1 ? ` · ${lookups.length} lookups` : ""}</span>
      <ChevronRight size={13} aria-hidden="true" />
    </summary>
    <ul className="tool-details mt-1 ml-5 space-y-2 border-l border-l-border-default px-3 py-1.5 text-[12px]">
      {lookups.map(({ key, data }) => {
        const source =
          data.source === "both"
            ? "Memory and chat history"
            : data.source === "memory"
              ? "Memory"
              : "Chat history";

        const count = typeof data.count === "number" ? data.count : 0;

        return (
          <li key={key}>
            <p>
              {source} · {count} {count === 1 ? "result" : "results"}
            </p>
            {typeof data.query === "string" && <p className="wrap-anywhere">{data.query}</p>}
            {typeof data.offset === "number" && data.offset > 0 && (
              <p>Continued from result {data.offset + 1}</p>
            )}
            {typeof data.item_id === "string" && (
              <p>
                Message <code>{data.item_id}</code>
              </p>
            )}
            {data.memory_method === "keyword" && <p>Memory matched by keywords.</p>}
            {data.memory_available === false && <p>Local memory search unavailable.</p>}
          </li>
        );
      })}
    </ul>
  </details>
);
