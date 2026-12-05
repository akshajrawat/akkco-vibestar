import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ContextUsage } from "../../../core/vibers/contracts";
import { useTitleBarSlot } from "../../components/ui/TitleBarSlot";

const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const radius = 8;
const circumference = 2 * Math.PI * radius;

const level = (percent: number) => (percent >= 85 ? "high" : percent >= 60 ? "medium" : "low");

/** Shows the bound native session's provider-reported context occupancy in the title bar. */
export const ContextMeter = ({ usage, model }: { usage: ContextUsage | null; model: string }) => {
  const slot = useTitleBarSlot();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const detailsId = useId();

  useEffect(() => {
    if (!open) {
      return;
    }

    const dismiss = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };

    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };

    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  if (!slot || !usage) {
    return null;
  }

  const used = Math.min(usage.used_tokens, usage.context_window);
  const percent = Math.min(100, Math.round((used / usage.context_window) * 100));
  const left = usage.context_window - used;
  const summary = `${percent}% of context used · ${compact.format(left)} tokens left`;

  return createPortal(
    <div ref={root} className={`context-meter context-meter-${level(percent)}`}>
      <button
        type="button"
        className="context-meter-trigger"
        aria-label={`Context usage: ${summary}`}
        aria-expanded={open}
        aria-controls={open ? detailsId : undefined}
        title={summary}
        onClick={() => setOpen((value) => !value)}
      >
        <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
          <circle className="context-meter-track" cx="10" cy="10" r={radius} />
          <circle
            className="context-meter-fill"
            cx="10"
            cy="10"
            r={radius}
            strokeDasharray={circumference}
            strokeDashoffset={circumference * (1 - percent / 100)}
          />
        </svg>
      </button>

      {open && (
        <section id={detailsId} className="context-meter-details" aria-label="Context usage">
          <header>
            <strong>Context window</strong>
            <span>{model}</span>
          </header>
          <p className="context-meter-percent">
            <strong>{percent}%</strong> used
          </p>
          <div
            className="context-meter-bar"
            role="meter"
            aria-label="Context used"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
          >
            <span style={{ width: `${percent}%` }} />
          </div>
          <dl>
            <dt>Used</dt>
            <dd>{usage.used_tokens.toLocaleString()} tokens</dd>
            <dt>Left</dt>
            <dd>{left.toLocaleString()} tokens</dd>
            <dt>Window</dt>
            <dd>{usage.context_window.toLocaleString()} tokens</dd>
            <dt>Updated</dt>
            <dd>
              {new Date(usage.observed_at).toLocaleTimeString(undefined, {
                hour: "numeric",
                minute: "2-digit",
              })}
            </dd>
          </dl>
          <p className="context-meter-note">
            Reported by the provider after each turn. Compaction or /clear resets it.
          </p>
        </section>
      )}
    </div>,
    slot,
  );
};
