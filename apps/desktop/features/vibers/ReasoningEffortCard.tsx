import { useRef, type KeyboardEvent, type PointerEvent, type Ref } from "react";
import { ChevronLeft, Zap } from "lucide-react";

export const effortNames: Record<string, string> = {
  default: "Automatic",
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
};

const effortCaptions: Record<string, string> = {
  default: "Automatic reasoning",
  none: "No extra reasoning",
  minimal: "Fastest responses with minimal reasoning",
  low: "Light reasoning for quick tasks",
  medium: "Balanced reasoning and speed",
  high: "Consumes usage limits faster",
  xhigh: "Consumes usage limits faster",
  max: "Consumes usage limits faster",
  ultra: "Consumes usage limits faster",
};

interface ReasoningEffortCardProps {
  modelLabel: string;
  effort: string;
  efforts: readonly string[];
  nameIncludesEffort?: boolean;
  sliderRef?: Ref<HTMLDivElement>;
  onSelectEffort: (effort: string) => void;
  onBack: () => void;
}

/** Thumb diameter in px; the thumb travels inside the track edges. */
const thumbSize = 36;

/** Decorative dots as [left %, top %, size px], revealed as the track fills. */
const sparkles = [
  [18, 38, 3],
  [24, 62, 2],
  [33, 30, 2],
  [42, 58, 3],
  [55, 36, 2],
  [63, 64, 2],
  [71, 28, 3],
  [82, 52, 2],
] as const;

/** Reasoning effort screen: a thick gradient slider card and the selected model pill. */
export const ReasoningEffortCard = ({
  modelLabel,
  effort,
  efforts,
  nameIncludesEffort = false,
  sliderRef,
  onSelectEffort,
  onBack,
}: ReasoningEffortCardProps) => {
  const trackRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const rawIndex = efforts.indexOf(effort);
  const currentIndex = rawIndex >= 0 ? rawIndex : 0;
  const currentEffort = efforts[currentIndex] ?? effort;
  const effortLabel = effortNames[currentEffort] || currentEffort;
  const caption = effortCaptions[currentEffort] || `${effortLabel} reasoning`;
  const maxIndex = Math.max(0, efforts.length - 1);
  const ratio = maxIndex > 0 ? currentIndex / maxIndex : 0.5;

  const pillModel = nameIncludesEffort
    ? modelLabel.slice(0, modelLabel.length - effortLabel.length).trimEnd()
    : modelLabel;

  const assignSliderRef = (element: HTMLDivElement | null) => {
    trackRef.current = element;
    if (typeof sliderRef === "function") {
      sliderRef(element);
    } else if (sliderRef && typeof sliderRef === "object") {
      sliderRef.current = element;
    }
  };

  const pickEffortAt = (clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= thumbSize || maxIndex <= 0) {
      return;
    }

    const position = (clientX - rect.left - thumbSize / 2) / (rect.width - thumbSize);
    const nextIndex = Math.round(Math.min(1, Math.max(0, position)) * maxIndex);
    const nextEffort = efforts[nextIndex];
    if (nextEffort && nextEffort !== currentEffort) {
      onSelectEffort(nextEffort);
    }
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    trackRef.current?.focus();
    draggingRef.current = true;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    pickEffortAt(event.clientX);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) {
      return;
    }

    pickEffortAt(event.clientX);
  };

  const handlePointerEnd = () => {
    draggingRef.current = false;
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      nextIndex = Math.min(maxIndex, currentIndex + 1);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      nextIndex = Math.max(0, currentIndex - 1);
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = maxIndex;
    }

    if (nextIndex === undefined) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    const nextEffort = efforts[nextIndex];
    if (nextEffort && nextEffort !== currentEffort) {
      onSelectEffort(nextEffort);
    }
  };

  return (
    <section
      aria-label="Reasoning effort"
      className="flex shrink-0 flex-col gap-3 p-3"
      onMouseDown={(event) => event.preventDefault()}
    >
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          aria-label="Back to models"
          title="Back to models"
          className="grid size-8 shrink-0 place-items-center rounded-full border-0 bg-transparent p-0 text-ink-secondary transition-colors hover:bg-surface-hover hover:text-foreground"
          onClick={onBack}
        >
          <ChevronLeft size={18} aria-hidden="true" />
        </button>
        <span className="text-[13px] font-medium text-ink-secondary">Reasoning effort</span>
      </div>
      <div className="flex flex-col items-center gap-4 rounded-[18px] bg-surface-sidebar px-4 pb-4 pt-3.5 ring-1 ring-inset ring-border-default [box-shadow:0_10px_30px_var(--shadow)]">
        <span className="text-center text-[14px] font-medium leading-tight text-accent-purple">
          {caption}
        </span>
        <div
          ref={assignSliderRef}
          role="slider"
          tabIndex={0}
          aria-label="Reasoning effort"
          aria-valuemin={0}
          aria-valuemax={maxIndex}
          aria-valuenow={currentIndex}
          aria-valuetext={effortLabel}
          className="relative h-8 w-full cursor-pointer touch-none select-none rounded-full bg-surface-selected focus-visible:[outline:2px_solid_var(--focus-ring)] focus-visible:outline-offset-2"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerEnd}
          onKeyDown={handleKeyDown}
        >
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 overflow-hidden rounded-full transition-[clip-path] duration-150"
            style={{
              background:
                "linear-gradient(90deg, var(--accent-blue), var(--accent-purple)) no-repeat",
              backgroundSize: `calc((100% - ${thumbSize}px) * ${ratio} + ${thumbSize}px) 100%`,
              clipPath: `inset(0 calc((100% - ${thumbSize}px) * ${1 - ratio}) 0 0 round 9999px)`,
            }}
          >
            {sparkles.map(([left, top, size]) => (
              <span
                key={`${left}-${top}`}
                className="absolute rounded-full bg-white/60"
                style={{ left: `${left}%`, top: `${top}%`, width: size, height: size }}
              />
            ))}
          </div>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 size-9 -translate-y-1/2 rounded-full bg-white shadow-[0_2px_8px_rgba(0,0,0,0.45)] transition-[left] duration-150"
            style={{ left: `calc((100% - ${thumbSize}px) * ${ratio})` }}
          />
        </div>
      </div>
      <div className="flex h-10 min-w-0 items-center justify-center gap-1.5 rounded-full bg-surface-selected px-4 text-[14px] font-medium text-foreground">
        <Zap size={15} aria-hidden="true" className="shrink-0 fill-current" />
        <span className="min-w-0 truncate">
          {pillModel} <span className="text-accent-purple">{effortLabel}</span>
        </span>
      </div>
    </section>
  );
};
