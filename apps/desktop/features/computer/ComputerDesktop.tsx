import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  Clipboard,
  Maximize2,
  Minimize2,
  Monitor,
  MousePointerClick,
  RotateCw,
} from "lucide-react";
import RFB from "@novnc/novnc";
import type { ComputerRpc } from "../../../core/computers/contracts";
import { Button } from "../../components/ui/button";
import { computerRpc, errorMessage } from "../../lib/api";

type Phase = "connecting" | "connected" | "disconnected";

type Scope = ComputerRpc["computer.desktop.connect"]["input"];

export const ComputerDesktop = () => {
  const [phase, setPhase] = useState<Phase>("connecting");
  const [error, setError] = useState("");
  const [takeover, setTakeover] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [clipboardOpen, setClipboardOpen] = useState(false);
  const [clipboard, setClipboard] = useState("");
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const host = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const client = useRef<RFB>(null);
  const controller = useRef<string>(undefined);
  const controlled = useRef(false);
  const released = useRef<Promise<unknown>>(Promise.resolve());

  useEffect(() => {
    const target = host.current;
    const id = controller.current ?? crypto.randomUUID();
    controller.current = id;
    const scope: Scope = { controller_id: id };
    let active = true;
    let retries = 0;
    let fatal = false;
    let retry: ReturnType<typeof setTimeout>;

    const schedule = () => {
      if (!active || fatal) {
        return;
      }

      clearTimeout(retry);
      if (retries >= 6) {
        setPhase("disconnected");
        setError("The desktop stream is unavailable. Reconnect to retry.");
        return;
      }

      const delay = Math.min(5000, 500 * 2 ** retries++);
      retry = setTimeout(() => void connect(), delay);
    };

    const connect = async () => {
      if (!active) {
        return;
      }

      setPhase("connecting");

      try {
        await released.current;
        const session = await computerRpc("computer.desktop.connect", scope);
        if (!active || !target) {
          return;
        }

        client.current?.disconnect();
        target.replaceChildren();
        setError("");

        const viewer = new RFB(target, session.url, {
          credentials: { password: session.password },
          shared: true,
        });

        viewer.scaleViewport = true;
        viewer.resizeSession = false;
        viewer.clipViewport = false;
        viewer.focusOnClick = true;
        viewer.viewOnly = !controlled.current;
        client.current = viewer;

        viewer.addEventListener("connect", () => {
          if (!active) {
            return;
          }

          retries = 0;
          fatal = false;
          setPhase("connected");
          setError("");
        });

        viewer.addEventListener("disconnect", (event) => {
          if (!active || client.current !== viewer) {
            return;
          }

          client.current = null;
          controlled.current = false;
          setTakeover(false);
          setPhase("disconnected");

          const clean = (event as CustomEvent<{ clean?: boolean }>).detail?.clean;
          if (fatal) {
            setError("The desktop rejected the connection. Reconnect to retry.");
          } else if (!clean) {
            setError("The desktop stream disconnected. Reconnecting…");
            schedule();
          } else {
            setError("The desktop stream closed.");
          }
        });

        viewer.addEventListener("credentialsrequired", () => {
          viewer.sendCredentials({ password: session.password });
        });

        viewer.addEventListener("securityfailure", () => {
          fatal = true;
          setError("The desktop rejected the connection. Reconnect to retry.");
        });

        viewer.addEventListener("clipboard", (event) => {
          if (active) {
            setClipboard((event as CustomEvent<{ text?: string }>).detail?.text ?? "");
          }
        });
      } catch (reason) {
        if (!active) {
          return;
        }

        setPhase("disconnected");
        setError(errorMessage(reason));
        schedule();
      }
    };

    void connect();

    return () => {
      active = false;
      clearTimeout(retry);
      client.current?.disconnect();
      client.current = null;
      controlled.current = false;
      target?.replaceChildren();

      released.current = released.current
        .then(() => computerRpc("computer.desktop.release", scope))
        .catch(() => undefined);
    };
  }, [attempt]);

  useEffect(() => {
    const change = () => setFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", change);
    return () => document.removeEventListener("fullscreenchange", change);
  }, []);

  const control = async (active: boolean) => {
    const id = controller.current;
    const viewer = client.current;
    if (!id || !viewer) {
      setError("Reconnect the desktop before changing control.");
      return;
    }

    setBusy(true);
    try {
      await computerRpc("computer.desktop.takeover", { controller_id: id, active });
      controlled.current = active;
      setTakeover(active);
      setError("");

      const current = client.current;
      if (current) {
        current.viewOnly = !active;
        if (active) {
          current.focus();
        } else {
          current.blur();
        }
      }
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  const fullscreenFrame = useCallback(async () => {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await frame.current?.requestFullscreen();
    }
  }, []);

  const leave = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      event.key === "F6" &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.shiftKey
    ) {
      event.preventDefault();
      event.stopPropagation();
      void control(false);
      frame.current?.focus();
    }
  };

  const reconnect = () => {
    setError("");
    setPhase("connecting");
    setAttempt((value) => value + 1);
  };

  return (
    <div
      ref={frame}
      tabIndex={-1}
      className={
        expanded
          ? "fixed inset-0 z-50 flex flex-col gap-2 bg-background p-3 outline-none"
          : "flex flex-col gap-3 outline-none"
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        {phase === "connected" ? (
          <Button
            variant={takeover ? "default" : "secondary"}
            busy={busy}
            onClick={() => void control(!takeover)}
          >
            <MousePointerClick size={14} />
            {takeover ? "Release control" : "Take control"}
          </Button>
        ) : null}
        <Button
          size="icon"
          variant="ghost"
          aria-label={expanded ? "Exit expanded desktop" : "Expand desktop"}
          title={expanded ? "Exit expanded desktop" : "Expand desktop"}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
        </Button>
        <Button
          size="icon"
          variant="ghost"
          aria-label={fullscreen ? "Exit fullscreen desktop" : "Fullscreen desktop"}
          title={fullscreen ? "Exit fullscreen desktop" : "Fullscreen desktop"}
          onClick={() => void fullscreenFrame()}
        >
          <Monitor size={14} />
        </Button>
        <Button
          size="icon"
          variant={clipboardOpen ? "secondary" : "ghost"}
          aria-label="Desktop clipboard"
          title="Desktop clipboard"
          onClick={() => setClipboardOpen((value) => !value)}
        >
          <Clipboard size={14} />
        </Button>
        <p className="text-xs text-ink-muted">
          {takeover
            ? "You control the desktop. Press F6 to hand control back to Vibestar."
            : "Viewing only."}
        </p>
      </div>

      {clipboardOpen && (
        <div className="flex flex-col gap-2 rounded-xl border border-border-default p-2">
          <textarea
            className="min-h-16 w-full resize-y rounded-lg bg-surface-hover p-2 text-xs"
            aria-label="Shared Computer clipboard"
            value={clipboard}
            onChange={(event) => setClipboard(event.target.value)}
            spellCheck={false}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={!takeover}
              title={takeover ? undefined : "Take control to send clipboard text"}
              onClick={() => {
                if (clipboard) {
                  client.current?.clipboardPasteFrom(clipboard);
                }
              }}
            >
              Send to computer
            </Button>
            <Button
              size="sm"
              onClick={() => {
                if (clipboard) {
                  void navigator.clipboard.writeText(clipboard).catch(() => undefined);
                }
              }}
            >
              Copy to Vibestar
            </Button>
          </div>
          <p className="text-xs text-ink-muted">
            The clipboard is shared only when you send or copy it.
          </p>
        </div>
      )}

      {error && phase === "connected" ? (
        <p role="alert" className="text-xs text-accent-red">
          {error}
        </p>
      ) : null}

      <div
        className={
          expanded
            ? "relative min-h-0 flex-1 overflow-hidden rounded-xl bg-black"
            : "relative aspect-[8/5] overflow-hidden rounded-xl bg-black"
        }
        onKeyDownCapture={leave}
        onContextMenu={(event) => event.preventDefault()}
      >
        <div
          ref={host}
          className="absolute inset-0"
          aria-label="Live Shared Computer desktop"
          role="application"
        />
        {phase !== "connected" ? (
          <div className="absolute inset-0 grid place-content-center justify-items-center gap-2 bg-black/70 p-4 text-center text-ink-secondary">
            {phase === "connecting" ? (
              <>
                <Monitor size={22} />
                <p role="status">Connecting desktop…</p>
              </>
            ) : (
              <>
                <p role="alert">{error || "The desktop stream closed."}</p>
                <Button variant="secondary" onClick={reconnect}>
                  <RotateCw size={14} /> Reconnect desktop
                </Button>
              </>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
};
