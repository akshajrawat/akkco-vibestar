import { useCallback, useEffect, useRef, useState } from "react";
import type { ComputerStatus } from "../../../core/computers/contracts";
import { computerRpc, errorMessage, subscribe } from "../../lib/api";

export const useComputer = (supported: boolean, canAutoStart = false, monitor = false) => {
  const [status, setStatus] = useState<ComputerStatus>();
  const [didStart, setDidStart] = useState(false);
  const mounted = useRef(false);
  const sequence = useRef(0);
  const statusEvents = useRef(0);
  const statusReads = useRef(0);
  const appliedStatusRead = useRef(0);
  const booted = useRef(false);
  const bootRead = useRef<number | undefined>(undefined);

  const control = useCallback(
    async (action: "start" | "restart" | "reset") => {
      if (!supported) {
        return;
      }

      const version = ++sequence.current;
      setDidStart(true);

      setStatus((current) => ({
        status: "starting",
        error: null,
        docker: null,
        has_data: current?.has_data ?? false,
        reset_pending: current?.reset_pending,
      }));

      try {
        const next = await computerRpc(
          "computer.control",
          action === "reset" ? { action, confirmed: true } : { action },
        );

        if (mounted.current && version === sequence.current) {
          setStatus(next);
        }
      } catch (error) {
        if (mounted.current && version === sequence.current) {
          if (action === "restart") {
            const events = statusEvents.current;
            const read = ++statusReads.current;
            const actual = await computerRpc("computer.status", {}).catch(() => undefined);
            if (
              mounted.current &&
              version === sequence.current &&
              events === statusEvents.current &&
              read > appliedStatusRead.current
            ) {
              if (actual) {
                appliedStatusRead.current = read;
              }

              setStatus((current) => {
                if (actual || current?.status !== "starting") {
                  return actual ?? current;
                }

                return { ...current, status: "error", error: null };
              });
            }
          } else if (action === "start" || action === "reset") {
            const message = errorMessage(error);

            setStatus((current) => ({
              ...current,
              status: "error",
              docker: current?.docker ?? null,
              has_data: current?.has_data ?? false,
              error: message,
            }));
          }
        }

        if (action === "restart") {
          throw error;
        }
      }
    },
    [supported],
  );

  const startComputer = useCallback(() => control("start"), [control]);
  const restartComputer = useCallback(() => control("restart"), [control]);
  const resetComputer = useCallback(() => control("reset"), [control]);

  const powerComputer = useCallback(
    async (action: "start" | "restart") => {
      await control(action);
    },
    [control],
  );

  const boot = useCallback(async () => {
    if (!supported || !canAutoStart || booted.current) {
      return;
    }

    booted.current = true;
    const version = ++sequence.current;
    const events = statusEvents.current;
    const read = ++statusReads.current;
    bootRead.current = read;
    try {
      const value = await computerRpc("computer.status", {});
      if (
        !mounted.current ||
        version !== sequence.current ||
        events !== statusEvents.current ||
        read <= appliedStatusRead.current
      ) {
        return;
      }

      appliedStatusRead.current = read;
      if (value.status === "stopped" || (value.docker?.ready === false && !value.reset_pending)) {
        await startComputer();
        return;
      }

      setStatus(value);
    } catch (error) {
      if (
        mounted.current &&
        version === sequence.current &&
        events === statusEvents.current &&
        read > appliedStatusRead.current
      ) {
        const message = errorMessage(error);
        setStatus({ status: "error", docker: null, has_data: false, error: message });
      }
    } finally {
      if (bootRead.current === read) {
        bootRead.current = undefined;
      }
    }
  }, [supported, canAutoStart, startComputer]);

  useEffect(() => {
    mounted.current = true;
    sequence.current++;
    if (!canAutoStart) {
      booted.current = false;
    }

    if (!supported) {
      booted.current = false;
      setDidStart(false);

      return () => {
        mounted.current = false;
      };
    }

    let active = true;

    const subscription = subscribe((event) => {
      if (!active) {
        return;
      }

      if (event.event === "computer.changed") {
        statusEvents.current++;
        const next = event.data as ComputerStatus;
        if (next.status !== "starting") {
          sequence.current++;
        }

        setStatus(next);
      } else if (event.event === "core.closed" || event.event === "core.error") {
        sequence.current++;
        booted.current = false;
        setDidStart(false);

        const message = "Reconnect the execution helper.";

        setStatus({
          status: "error",
          docker: null,
          has_data: false,
          error: message,
        });
      } else if (event.event === "runtime.status") {
        const phase = (event.data as { phase?: string })?.phase;
        if (phase === "ready") {
          if (!booted.current) {
            void boot();
          }
        } else if (phase) {
          booted.current = false;
        }
      }
    });

    void subscription
      .then(() => {
        if (active) {
          void boot();
        }
      })
      .catch(() => undefined);

    return () => {
      active = false;
      mounted.current = false;
      void subscription.then((unsubscribe) => unsubscribe()).catch(() => undefined);
    };
  }, [supported, canAutoStart, boot]);

  const refreshStatus = useCallback(async () => {
    const version = sequence.current;
    const events = statusEvents.current;
    const read = ++statusReads.current;
    const value = await computerRpc("computer.status", {});
    if (
      mounted.current &&
      version === sequence.current &&
      events === statusEvents.current &&
      read > appliedStatusRead.current
    ) {
      appliedStatusRead.current = read;
      setStatus(value);
    }
  }, []);

  useEffect(() => {
    if (!supported || !canAutoStart || !monitor) {
      return;
    }

    let active = true;
    let timer: ReturnType<typeof setTimeout>;

    // Docker and the shared mount can change outside Vibestar.
    const check = async () => {
      try {
        // A newer read could discard the initial status before it triggers startup.
        if (booted.current && bootRead.current === undefined) {
          await refreshStatus();
        }
      } catch {
        // The runtime subscription handles helper disconnections.
      } finally {
        if (active) {
          timer = setTimeout(() => void check(), 4000);
        }
      }
    };

    timer = setTimeout(() => void check(), 4000);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [supported, canAutoStart, monitor, refreshStatus]);

  return {
    status: supported ? status : undefined,
    didStart: supported ? didStart : false,
    refreshStatus,
    retry: startComputer,
    restart: restartComputer,
    power: powerComputer,
    reset: resetComputer,
  };
};
