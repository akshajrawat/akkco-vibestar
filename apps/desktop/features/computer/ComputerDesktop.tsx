import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Maximize2, Minimize2, Monitor, RotateCw } from "lucide-react";
import RFB from "@novnc/novnc";
import type { ComputerRpc } from "../../../core/computers/contracts";
import { Button } from "../../components/ui/button";
import { computerRpc, errorMessage } from "../../lib/api";

type Phase = "connecting" | "connected" | "disconnected";

type Scope = ComputerRpc["computer.desktop.connect"]["input"];

export const ComputerDesktop = () => {
  const [phase, setPhase] = useState<Phase>("connecting");
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const host = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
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
      target?.replaceChildren();

      released.current = released.current
        .then(() => computerRpc("computer.desktop.release", scope))
        .catch(() => undefined);
    };
  }, [attempt]);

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
      client.current?.blur();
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
        <Button
          size="icon"
          variant="ghost"
          className="absolute right-2 bottom-2 bg-black/60 text-white hover:bg-black/80"
          aria-label={expanded ? "Exit expanded desktop" : "Expand desktop"}
          title={expanded ? "Exit expanded desktop" : "Expand desktop"}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
        </Button>
      </div>
    </div>
  );
};
