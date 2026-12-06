import { useEffect, useState, useRef } from "react";
import { Minus, Square, Copy, X, Monitor } from "lucide-react";

import type { AgentProfile } from "../../core/vibers/contracts";
import type { TeamSummary } from "../../core/teams/contracts";
import { TeamAvatar } from "../features/teams/TeamAvatar";
import { ViberProfileAvatar } from "../features/vibers/appearance/ViberAvatar";

export const TitleBar = ({
  profile,
  team,
  teamProfiles = [],
  activity,
  computerOpen = false,
  onToggleComputer,
  slotRef,
}: {
  profile?: AgentProfile;
  team?: Pick<TeamSummary, "name" | "logo" | "participants">;
  teamProfiles?: AgentProfile[];
  activity?: string;
  computerOpen?: boolean;
  onToggleComputer?: () => void;
  /** Receives the element chats render title bar controls into. */
  slotRef?: (element: HTMLDivElement | null) => void;
} = {}) => {
  const [maximized, setMaximized] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const fullscreenRef = useRef(fullscreen);
  fullscreenRef.current = fullscreen;
  const [error, setError] = useState("");
  const dragStart = useRef<{ x: number; y: number } | null>(null);
  const manualDragging = window.electronWindow.manualDragging;

  useEffect(() => {
    let mounted = true;

    void window.electronWindow
      .getState()
      .then((value) => {
        if (mounted) {
          setMaximized(value.maximized);
          setFullscreen(value.fullscreen);
        }
      })
      .catch((e) => setError(String(e)));

    const key = (event: KeyboardEvent) => {
      if (event.key === "F11" && !event.repeat) {
        event.preventDefault();
        void window.electronWindow.fullscreen();
      }

      if (event.key === "Escape" && fullscreenRef.current) {
        event.preventDefault();
        void window.electronWindow.fullscreen();
      }
    };

    window.addEventListener("keydown", key);

    const unsubscribe = window.electronWindow.onStateChanged((value) => {
      setMaximized(value.maximized);
      setFullscreen(value.fullscreen);
    });

    return () => {
      mounted = false;
      unsubscribe();
      window.removeEventListener("keydown", key);
    };
  }, []);

  const control = (action: () => Promise<void>) => void action().catch((e) => setError(String(e)));
  return (
    <header
      className={`titlebar flex items-center select-none ${team ? "titlebar-chat titlebar-team" : profile ? "titlebar-chat" : "border-b border-b-border"} ${manualDragging ? "titlebar-manual" : ""}`}
      onPointerDown={(event) => {
        if (
          !manualDragging ||
          event.button !== 0 ||
          (event.target as HTMLElement).closest("button")
        ) {
          return;
        }

        dragStart.current = { x: event.screenX, y: event.screenY };
        event.currentTarget.setPointerCapture(event.pointerId);
        control(() => window.electronWindow.beginDrag(dragStart.current!));
      }}
      onPointerMove={(event) => {
        const start = dragStart.current;
        if (!start || Math.abs(start.x - event.screenX) + Math.abs(start.y - event.screenY) < 4) {
          return;
        }

        control(() => window.electronWindow.drag({ x: event.screenX, y: event.screenY }));
      }}
      onPointerUp={() => {
        if (dragStart.current) {
          control(window.electronWindow.endDrag);
        }

        dragStart.current = null;
      }}
      onLostPointerCapture={() => {
        if (dragStart.current) {
          control(window.electronWindow.endDrag);
        }

        dragStart.current = null;
      }}
      onDoubleClick={(event) => {
        if (!(event.target as HTMLElement).closest("button")) {
          control(window.electronWindow.maximize);
        }
      }}
    >
      <div className="titlebar-identity flex flex-1 min-w-0 items-center gap-1.5 px-3">
        {team ? (
          <TeamAvatar team={team} profiles={teamProfiles} className="titlebar-team-avatar" />
        ) : (
          profile && <ViberProfileAvatar profile={profile} className="size-12 shrink-0" />
        )}
        <span className="grid min-w-0">
          <strong className="truncate text-[16px] font-bold">
            {team?.name || profile?.name || "Vibestar"}
          </strong>
          {team && (
            <span className="titlebar-activity truncate text-[12px] text-ink-secondary">
              {team.participants.length} {team.participants.length === 1 ? "Viber" : "Vibers"}
              {activity && (
                <>
                  {" · "}
                  <span role="status">{activity}</span>
                </>
              )}
            </span>
          )}
        </span>
      </div>

      {error && (
        <span role="alert" className="text-[11px] text-accent-red">
          {error}
        </span>
      )}

      <div ref={slotRef} className="titlebar-slot flex h-full shrink-0" />

      {onToggleComputer && (
        <button
          type="button"
          className={`titlebar-computer w-12 h-full grid place-items-center shrink-0 p-0 [border:0] [border-radius:0] cursor-pointer ${computerOpen ? "bg-surface-hover text-foreground" : "bg-transparent text-ink-secondary"}`}
          aria-label={team ? "Team members" : "Computer"}
          aria-expanded={computerOpen}
          aria-controls={
            computerOpen ? (team ? "team-members-panel" : "computer-panel") : undefined
          }
          title={team ? "Team members" : "Computer"}
          onClick={onToggleComputer}
        >
          <Monitor size={16} aria-hidden="true" />
        </button>
      )}

      <div className="window-controls shrink-0 flex" aria-label="Window controls">
        <button
          aria-label="Minimize window"
          onClick={() => control(window.electronWindow.minimize)}
        >
          <Minus size={17} />
        </button>

        <button
          aria-label={
            fullscreen ? "Exit fullscreen" : maximized ? "Restore window" : "Maximize window"
          }
          onClick={() => control(window.electronWindow.maximize)}
        >
          {maximized || fullscreen ? <Copy size={15} /> : <Square size={15} />}
        </button>

        <button
          className="window-close"
          aria-label="Close window"
          onClick={() => control(window.electronWindow.close)}
        >
          <X size={18} />
        </button>
      </div>
    </header>
  );
};
