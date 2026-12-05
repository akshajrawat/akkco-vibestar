import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";

import { rpc, subscribe, errorMessage } from "../../lib/api";
import { Button } from "../../components/ui/button";
import { terminalTheme } from "../../lib/theme";

export const AuthDialog = ({
  provider,
  done,
  initiallyConnected = false,
}: {
  provider: string;
  done: () => void;
  initiallyConnected?: boolean;
}) => {
  const container = useRef<HTMLDivElement>(null);
  const [error, setError] = useState("");
  const [ended, setEnded] = useState(false);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    let alive = true;
    let session = "";
    const pending = new Map<string, string[]>();
    const closed = new Set<string>();
    let checking = false;
    let checkAfterClose = false;

    const checkSuccess = (finished = false) => {
      if (finished) {
        setEnded(true);
      }

      if (checking) {
        checkAfterClose ||= finished;
        return;
      }

      checking = true;

      void rpc<import("../../lib/types").Detection[]>("providers.detect")
        .then((providers) => {
          const entry = providers.find((p) => p.provider === provider);

          const ready =
            provider === "claude"
              ? Boolean(entry?.claudeAuth?.subscription?.loggedIn)
              : Boolean(entry?.connected);

          if (alive && ready && (finished || !initiallyConnected)) {
            setConnected(true);
          }
        })
        .catch((e) => {
          if (alive) {
            setError(errorMessage(e));
          }
        })
        .finally(() => {
          checking = false;
          if (checkAfterClose && alive) {
            checkAfterClose = false;
            checkSuccess(true);
          }
        });
    };

    const term = new Terminal({
      fontSize: 12,
      fontFamily: terminalTheme().fontFamily,
      convertEol: true,
      theme: terminalTheme(),
    });

    const fit = new FitAddon();
    term.loadAddon(fit);
    if (container.current) {
      term.open(container.current);
      fit.fit();
    }

    const sub = subscribe((e) => {
      if (!alive || !e.session_id) {
        return;
      }

      if (e.event === "auth.output") {
        if (e.session_id === session) {
          term.write(e.text || "");
        } else {
          pending.set(e.session_id, [...(pending.get(e.session_id) || []), e.text || ""]);
        }
      }

      if (e.event === "auth.closed") {
        closed.add(e.session_id);
        if (e.session_id === session) {
          checkSuccess(true);
        }
      }
    });

    void sub
      .then(() => rpc<{ session_id: string }>("auth.connect", { provider }))
      .then((value) => {
        session = value.session_id;
        if (!alive) {
          void rpc("auth.close", { session_id: session });
          return;
        }

        for (const text of pending.get(session) || []) {
          term.write(text);
        }

        pending.clear();
        setEnded(closed.has(session));
        if (closed.has(session)) {
          checkSuccess(true);
        }

        term.focus();
      })
      .catch((e) => {
        if (alive) {
          setError(errorMessage(e));
        }
      });

    const input = term.onData((text) => {
      if (session && !closed.has(session)) {
        void rpc("auth.input", { session_id: session, text }).catch((e) => {
          if (alive) {
            setError(errorMessage(e));
          }
        });
      }
    });

    const observer = new ResizeObserver(() => {
      if (container.current?.clientHeight) {
        fit.fit();
      }
    });

    const poll = setInterval(() => {
      if (session && !closed.has(session) && !initiallyConnected) {
        checkSuccess();
      }
    }, 8000);

    if (container.current) {
      observer.observe(container.current);
    }

    return () => {
      alive = false;
      clearInterval(poll);
      void sub.then((fn) => fn());
      if (session) {
        void rpc("auth.close", { session_id: session });
      }

      observer.disconnect();
      input.dispose();
      term.dispose();
    };
  }, [provider, initiallyConnected]);

  return (
    <div className="modal-backdrop fixed inset-[var(--titlebar-height)_0_0] flex items-center justify-center z-[50]">
      <section
        className="modal border border-border-strong p-6 max-w-[94vw] max-h-[90%] overflow-auto [box-shadow:0_12px_45px_var(--overlay)] animate-[surface-enter_var(--motion-enter)_ease-out] auth-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`Connect ${provider}`}
      >
        <div className="modal-heading flex items-center justify-between gap-2 mb-[9px]">
          <h2>
            Connect{" "}
            {provider === "github"
              ? "GitHub"
              : provider === "codex"
                ? "Codex"
                : provider === "opencode"
                  ? "OpenCode"
                  : provider === "claude"
                    ? "Claude Code"
                    : "Antigravity"}
          </h2>

          <Button variant="ghost" onClick={done}>
            Done
          </Button>
        </div>

        <p className="subtle">
          {provider === "claude"
            ? "Complete the unmodified Claude Code CLI sign-in. Tokens stay with the CLI; subscription discovery and Vibestar turns remain gated."
            : "Complete the official CLI login. Credentials stay with the provider."}
        </p>
        <div ref={container} className="auth-terminal overflow-hidden px-0 py-2.5" />
        {error && (
          <p
            role="alert"
            className="error-box px-3 py-2 mx-0 my-2 text-[12px] whitespace-pre-wrap wrap-anywhere"
          >
            {error}
          </p>
        )}
        {connected && (
          <p className="success">
            {provider === "claude"
              ? "✓ Native CLI login completed. Select Done to continue."
              : "✓ Connected successfully. Select Done to continue."}
          </p>
        )}
        {ended && !connected && (
          <p className="subtle">Login process ended. Select Done to refresh your connection.</p>
        )}
      </section>
    </div>
  );
};
