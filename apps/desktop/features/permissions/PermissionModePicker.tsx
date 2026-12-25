import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Shield, ShieldAlert, ShieldCheck } from "lucide-react";

import {
  permissionModeLabels,
  permissionModes,
  type PermissionMode,
} from "../../../core/execution/permissions/contracts";
import { useOverlayPortal } from "../../components/ui/WorkspaceOverlay";

const modeIcon = (mode: PermissionMode, size = 14) => {
  if (mode === "full") {
    return <ShieldAlert size={size} className="shrink-0 text-accent-amber" aria-hidden="true" />;
  }

  if (mode === "edits") {
    return <ShieldCheck size={size} className="shrink-0 text-ink-secondary" aria-hidden="true" />;
  }

  return <Shield size={size} className="shrink-0 text-ink-secondary" aria-hidden="true" />;
};

export const PermissionModePicker = ({
  value,
  onChange,
  disabled = false,
  disabledReason,
}: {
  value: PermissionMode;
  onChange: (mode: PermissionMode) => void;
  disabled?: boolean;
  disabledReason?: string;
}) => {
  const overlay = useOverlayPortal();
  const menuId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(() => permissionModes.indexOf(value));
  const [position, setPosition] = useState({ left: 0, top: 0, width: 320, maxHeight: 360 });
  const opened = useRef(false);

  // A picker disabled mid-turn closes without restoring focus, and stays closed once re-enabled.
  if (disabled && open) {
    setOpen(false);
  }

  const close = useCallback((restore = true) => {
    if (!opened.current) {
      return;
    }

    opened.current = false;
    setOpen(false);
    if (restore) {
      trigger.current?.focus();
    }
  }, []);

  const show = () => {
    if (disabled) {
      return;
    }

    opened.current = true;
    const index = permissionModes.indexOf(value);
    setActiveIndex(index >= 0 ? index : 0);
    setOpen(true);
  };

  useLayoutEffect(() => {
    if (!open) {
      return;
    }

    const place = () => {
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect) {
        return;
      }

      const width = Math.min(340, window.innerWidth - 24);
      const below = window.innerHeight - rect.bottom - 18;
      const above = rect.top - 18;
      const desiredHeight = Math.min(360, menu.current?.scrollHeight || 300);
      const useBelow = below >= Math.min(desiredHeight, above);
      const maxHeight = Math.min(desiredHeight, useBelow ? below : above);
      const top = useBelow ? rect.bottom + 6 : Math.max(12, rect.top - maxHeight - 6);

      setPosition({
        left: Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12)),
        top,
        width,
        maxHeight,
      });
    };

    place();
    const index = permissionModes.indexOf(value);
    itemRefs.current[index >= 0 ? index : 0]?.focus();

    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, value]);

  useEffect(() => {
    if (!open) {
      return;
    }

    const dismiss = (event: PointerEvent) => {
      if (
        !menu.current?.contains(event.target as Node) &&
        !trigger.current?.contains(event.target as Node)
      ) {
        close(false);
      }
    };

    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open, close]);

  const choose = (mode: PermissionMode) => {
    if (disabled) {
      return;
    }

    onChange(mode);
    close();
  };

  const current = permissionModeLabels[value];
  const fullSelected = value === "full";

  const tooltip = disabled
    ? disabledReason || "Permissions unavailable"
    : `Permissions: ${current.label}`;

  return (
    <>
      <span className="inline-flex shrink-0" title={tooltip}>
        <button
          ref={trigger}
          type="button"
          className={`select-trigger-chip inline-flex items-center gap-1.5 rounded-input border-0 text-left [transition:background_var(--motion-fast)] ${
            fullSelected ? "bg-surface-warning text-accent-amber" : "text-foreground"
          }`}
          aria-label="Permissions"
          aria-haspopup="menu"
          aria-controls={open ? menuId : undefined}
          aria-expanded={open}
          disabled={disabled}
          onClick={() => (open ? close() : show())}
          onKeyDown={(event) => {
            if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
              event.preventDefault();
              show();
            }
          }}
        >
          {modeIcon(value, 14)}
          <span className="truncate">{current.label}</span>
          <ChevronDown size={13} className="shrink-0 opacity-70" aria-hidden="true" />
        </button>
      </span>

      {open &&
        createPortal(
          <div
            ref={menu}
            id={menuId}
            role="menu"
            aria-label="Permissions"
            className="select-popover fixed z-[1500] flex flex-col overflow-y-auto rounded-panel border-0 bg-surface-elevated p-1.5 ring-1 ring-inset ring-border-strong [box-shadow:0_12px_40px_var(--shadow)] animate-[surface-enter_var(--motion-enter)_ease-out]"
            style={position}
            onMouseDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                close();
              } else if (event.key === "Tab") {
                close(false);
              } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
                event.preventDefault();
                const count = permissionModes.length;

                const next =
                  event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? count - 1
                      : (activeIndex + (event.key === "ArrowDown" ? 1 : -1) + count) % count;

                setActiveIndex(next);
                itemRefs.current[next]?.focus();
              }
            }}
          >
            <p className="px-2.5 py-1 text-[11px] font-semibold tracking-wide text-ink-muted">
              Permissions
            </p>
            {permissionModes.map((mode, index) => {
              const info = permissionModeLabels[mode];
              const selected = mode === value;
              const isFull = mode === "full";

              return (
                <button
                  key={mode}
                  ref={(element) => {
                    itemRefs.current[index] = element;
                  }}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  tabIndex={index === activeIndex ? 0 : -1}
                  className={`flex w-full items-start gap-2.5 rounded-control border-0 p-2 text-left transition-colors ${
                    isFull
                      ? "hover:bg-surface-warning focus-visible:bg-surface-warning"
                      : "hover:bg-surface-hover focus-visible:bg-surface-hover"
                  } ${selected ? "bg-surface-hover" : "bg-transparent"}`}
                  onPointerMove={() => setActiveIndex(index)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(mode)}
                >
                  <span className="mt-0.5 shrink-0">{modeIcon(mode, 15)}</span>
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="flex items-center gap-1.5">
                      <span
                        className={`text-[13px] ${selected ? "font-semibold" : "font-medium"} ${
                          isFull ? "text-accent-amber" : "text-ink-primary"
                        }`}
                      >
                        {info.label}
                      </span>
                      {isFull && (
                        <span className="rounded bg-surface-warning px-1.5 py-0.5 text-[10px] font-medium text-accent-amber">
                          Unrestricted
                        </span>
                      )}
                    </span>
                    <small className="whitespace-normal text-[11px] leading-snug text-ink-secondary">
                      {info.description}
                    </small>
                  </span>
                  {selected && (
                    <Check
                      size={14}
                      className="mt-0.5 shrink-0 text-ink-secondary"
                      aria-hidden="true"
                    />
                  )}
                </button>
              );
            })}
          </div>,
          overlay?.current || document.body,
        )}
    </>
  );
};
