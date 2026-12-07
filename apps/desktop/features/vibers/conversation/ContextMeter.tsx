import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ContextUsage } from "../../../../core/vibers/contracts";
import {
  providerNames,
  type ProviderDetection,
} from "../../../../core/execution/providers/contracts";
import { useTitleBarSlot } from "../../../components/ui/TitleBarSlot";
import { modelName } from "../ViberModelPicker";
import { MemoryEditor } from "./MemoryEditor";

const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const radius = 8;
const circumference = 2 * Math.PI * radius;

const level = (percent: number) => (percent >= 85 ? "high" : percent >= 60 ? "medium" : "low");

/** Names the provider and model whose native session the meter describes. */
export const contextModelLabel = (
  catalog: Pick<ProviderDetection, "models"> | undefined,
  provider: string,
  model: string,
) =>
  [
    providerNames[provider as keyof typeof providerNames] ?? provider,
    model && (catalog?.models.find(({ id }) => id === model)?.label || modelName(model)),
  ]
    .filter(Boolean)
    .join(" · ");

/**
 * Shows the bound native session's provider-reported context occupancy in the title bar, and the
 * Viber's editable memory.
 */
export const ContextMeter = ({
  usage,
  model,
  memory,
}: {
  usage: ContextUsage | null;
  model: string;
  memory?: { profileId: string; enabled: boolean; revision: number };
}) => {
  const slot = useTitleBarSlot();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"context" | "memory">("context");
  const memoryTab = Boolean(memory) && tab === "memory";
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

  if (!slot) {
    return null;
  }

  const used = usage ? Math.min(usage.used_tokens, usage.context_window) : 0;
  const percent = usage ? Math.min(100, Math.round((used / usage.context_window) * 100)) : 0;
  const left = usage ? usage.context_window - used : 0;

  const summary = usage
    ? `${percent}% of context used · ${compact.format(left)} tokens left`
    : "No context reading yet";

  return createPortal(
    <div
      ref={root}
      className={`context-meter ${usage ? `context-meter-${level(percent)}` : "context-meter-empty"}`}
    >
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
        <section
          id={detailsId}
          className={`context-meter-details ${memoryTab ? "context-meter-details-wide" : ""}`}
          aria-label={memoryTab ? "Viber memory" : "Context usage"}
        >
          {memory && (
            <div className="context-meter-tabs" role="tablist" aria-label="Context details">
              <button
                type="button"
                role="tab"
                aria-selected={!memoryTab}
                onClick={() => setTab("context")}
              >
                Context
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={memoryTab}
                onClick={() => setTab("memory")}
              >
                Memory
              </button>
            </div>
          )}
          {memory && memoryTab ? (
            <MemoryEditor
              key={memory.profileId}
              profileId={memory.profileId}
              enabled={memory.enabled}
              revision={memory.revision}
            />
          ) : (
            <>
              <header>
                <strong>Context window</strong>
                <span>{model}</span>
              </header>
              {usage ? (
                <>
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
                </>
              ) : (
                <p className="context-meter-note">
                  No reading yet. It appears after the next reply from this model, if the provider
                  reports context usage.
                </p>
              )}
            </>
          )}
        </section>
      )}
    </div>,
    slot,
  );
};
