import type { ContextUsage } from "../../../core/vibers/contracts";

const tokens = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });

/** Displays the bound native session's provider-reported context occupancy. */
export const ContextMeter = ({ usage }: { usage: ContextUsage | null }) => {
  if (!usage) {
    return <span className="context-meter">Context usage unavailable</span>;
  }

  const percent = Math.min(100, Math.round((usage.used_tokens / usage.context_window) * 100));
  const text = `${percent}% · ${tokens.format(usage.used_tokens)} / ${tokens.format(usage.context_window)}`;

  return (
    <span
      className="context-meter"
      role="meter"
      aria-label="Context usage"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      aria-valuetext={`${text} tokens`}
      title={`${usage.used_tokens.toLocaleString()} of ${usage.context_window.toLocaleString()} context tokens used`}
    >
      {text}
    </span>
  );
};
