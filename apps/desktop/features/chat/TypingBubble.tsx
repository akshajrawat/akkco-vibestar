import { useEffect, useId, useRef, useState } from "react";

/** A live turn shows bouncing dots. Opening them reveals the activity reported so far. */
export const TypingBubble = ({
  label,
  children,
  hasActivity = false,
}: {
  label: string;
  children?: React.ReactNode;
  hasActivity?: boolean;
}) => {
  const [open, setOpen] = useState(false);
  const bubble = useRef<HTMLDivElement>(null);
  const activityId = useId();

  useEffect(() => {
    if (!open) {
      return;
    }

    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !bubble.current?.contains(event.target)) {
        setOpen(false);
      }
    };

    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [open]);

  return (
    <div ref={bubble} className="typing-bubble" data-open={open}>
      <button
        type="button"
        className="typing-bubble-toggle"
        aria-label={open ? "Hide activity" : "Show activity"}
        aria-expanded={open}
        aria-controls={activityId}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="typing-dots" aria-hidden="true">
          <span />
          <span />
          <span />
        </span>
      </button>
      <span className="typing-bubble-label" role="status">
        {label}
      </span>
      <div id={activityId} className="typing-bubble-activity" inert={!open}>
        <div>
          <div className="typing-bubble-entries">
            {hasActivity ? children : <p>Waiting for agent activity…</p>}
          </div>
        </div>
      </div>
    </div>
  );
};
