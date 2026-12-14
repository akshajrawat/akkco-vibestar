import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Hand, Maximize2, Minimize2, Monitor, RotateCw } from "lucide-react";
import RFB from "@novnc/novnc";
import type { ComputerRpc } from "../../../core/computers/contracts";
import { Button } from "../../components/ui/button";
import { computerRpc, errorMessage } from "../../lib/api";

type Phase = "connecting" | "connected" | "disconnected";

type Scope = ComputerRpc["computer.desktop.connect"]["input"];

const desktopHandshakeMs = 12000;

const streamUnavailable = (message: string) =>
  /Windows/.test(navigator.userAgent)
    ? `${message} Check that WSL localhost forwarding is enabled (localhostForwarding=true in %UserProfile%\\.wslconfig), restart WSL, then reconnect.`
    : message;

export const ComputerDesktop = ({ expandable = true }: { expandable?: boolean }) => {
  const [phase, setPhase] = useState<Phase>("connecting");
  const [error, setError] = useState("");
  const [controlling, setControlling] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const host = useRef<HTMLDivElement>(null);
  const focusButton = useRef<HTMLButtonElement>(null);
  const client = useRef<RFB>(null);
  const controller = useRef<string>(undefined);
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
    let handshake: ReturnType<typeof setTimeout>;

    const schedule = (failedToAttach = false) => {
      if (!active || fatal) {
        return;
      }

      clearTimeout(retry);
      if (retries >= 6) {
        setPhase("disconnected");
        const message = "The desktop stream is unavailable. Reconnect to retry.";
        setError(failedToAttach ? streamUnavailable(message) : message);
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
        if (!active || !target) {
          return;
        }

        const session = await computerRpc("computer.desktop.connect", scope);
        if (!active) {
          return;
        }

        target.replaceChildren();
        setError("");

        const viewer = new RFB(target, session.url, {
          credentials: { password: session.password },
          shared: true,
        });

        viewer.scaleViewport = true;
        viewer.resizeSession = false;
        viewer.clipViewport = false;
        viewer.focusOnClick = false;
        viewer.viewOnly = true;
        setControlling(false);
        client.current = viewer;
        let attached = false;

        handshake = setTimeout(() => {
          if (!active || client.current !== viewer) {
            return;
          }

          client.current = null;
          viewer.disconnect();
          setPhase("disconnected");
          setError(streamUnavailable("The desktop connection timed out. Reconnect to retry."));
        }, desktopHandshakeMs);

        viewer.addEventListener("connect", () => {
          if (!active || client.current !== viewer || fatal) {
            return;
          }

          clearTimeout(handshake);
          attached = true;
          retries = 0;
          setPhase("connected");
          setError("");
        });

        viewer.addEventListener("disconnect", () => {
          if (!active || client.current !== viewer) {
            return;
          }

          clearTimeout(handshake);
          client.current = null;
          setPhase("disconnected");

          if (!fatal) {
            setError("The desktop stream disconnected. Reconnecting…");
            schedule(!attached);
          }
        });

        viewer.addEventListener("credentialsrequired", () => {
          if (active && client.current === viewer && !fatal) {
            viewer.sendCredentials({ password: session.password });
          }
        });

        viewer.addEventListener("securityfailure", () => {
          if (!active || client.current !== viewer) {
            return;
          }

          clearTimeout(handshake);
          fatal = true;
          setPhase("disconnected");
          setError("The desktop rejected the connection. Reconnect to retry.");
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
      clearTimeout(handshake);
      client.current?.disconnect();
      client.current = null;
      target?.replaceChildren();

      released.current = released.current
        .then(() => computerRpc("computer.desktop.release", scope))
        .catch(() => undefined);
    };
  }, [attempt]);

  const setControl = (active: boolean) => {
    const viewer = client.current;
    if (!viewer) {
      return;
    }

    viewer.viewOnly = !active;
    viewer.focusOnClick = active;
    setControlling(active);
    if (active) {
      viewer.focus();
    } else {
      viewer.blur();
      focusButton.current?.focus();
    }
  };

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
      setControl(false);
    }
  };

  const reconnect = () => {
    setError("");
    setPhase("connecting");
    setAttempt((value) => value + 1);
  };

  return (
    <div
      className={
        expanded
          ? "fixed inset-0 z-50 flex flex-col gap-2 bg-background p-3 outline-none"
          : "flex flex-col gap-3 outline-none"
      }
    >
      <div
        className={
          expanded
            ? "relative min-h-0 flex-1 overflow-hidden rounded-xl bg-black"
            : "relative aspect-[8/5] overflow-hidden rounded-xl bg-black"
        }
        onContextMenu={(event) => event.preventDefault()}
      >
        <div
          ref={host}
          className="absolute inset-0"
          aria-label="Live Shared Computer desktop"
          role="application"
          onKeyDownCapture={leave}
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
        <div
          role="status"
          className={
            phase === "connected" && controlling
              ? "pointer-events-none absolute top-2 right-2 flex items-center gap-1.5 rounded-full bg-black/80 px-2.5 py-1 text-xs text-white"
              : "sr-only"
          }
        >
          {phase === "connected" &&
            (controlling ? (
              <>
                <span className="size-1.5 rounded-full bg-accent-green" aria-hidden="true" />
                <span>You have control</span>
                <kbd className="text-white/75" aria-label="Press F6 to release control">
                  F6
                </kbd>
              </>
            ) : (
              "View only"
            ))}
        </div>
        <div className="absolute right-2 bottom-2 flex gap-1">
          {phase === "connected" && (
            <Button
              ref={focusButton}
              size="icon"
              variant="ghost"
              className={
                controlling
                  ? "bg-black/80 text-accent-green ring-1 ring-accent-green"
                  : "bg-black/60 text-white hover:bg-black/80"
              }
              aria-label="Take control"
              aria-pressed={controlling}
              title={controlling ? "Return control (F6)" : "Take control"}
              onClick={() => setControl(!controlling)}
            >
              <Hand size={14} />
            </Button>
          )}
          {expandable && (
            <Button
              size="icon"
              variant="ghost"
              className="bg-black/60 text-white hover:bg-black/80"
              aria-label={expanded ? "Exit expanded desktop" : "Expand desktop"}
              title={expanded ? "Exit expanded desktop" : "Expand desktop"}
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
};
