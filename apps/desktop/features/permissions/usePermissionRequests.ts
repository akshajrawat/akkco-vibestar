import { useCallback, useEffect, useRef, useState } from "react";

import {
  permissionsChangedEvent,
  type PermissionDecision,
  type PermissionRequest,
} from "../../../core/execution/permissions/contracts";
import { errorMessage, rpc, subscribe } from "../../lib/api";

interface UsePermissionRequestsOptions {
  listMethod: "viber.permission.list" | "viber.team.permission.list";
  respondMethod: "viber.permission.respond" | "viber.team.permission.respond";
  scope: Record<string, string>;
  scopeId: string;
  enabled: boolean;
  revision: number;
  onResponded?: () => Promise<void> | void;
}

export const usePermissionRequests = ({
  listMethod,
  respondMethod,
  scope,
  scopeId,
  enabled,
  revision,
  onResponded,
}: UsePermissionRequestsOptions) => {
  const [requests, setRequests] = useState<PermissionRequest[]>([]);
  const [error, setError] = useState("");
  const sequence = useRef(0);
  const scopeKey = JSON.stringify(scope);

  const load = useCallback(async () => {
    if (!enabled) {
      return;
    }

    const request = ++sequence.current;
    try {
      const next = await rpc<PermissionRequest[]>(listMethod, JSON.parse(scopeKey));
      if (request === sequence.current) {
        setRequests(Array.isArray(next) ? next : []);
        setError("");
      }
    } catch (reason) {
      // Keep the prompts already shown; a pending request still blocks its run.
      if (request === sequence.current) {
        setError(`Couldn't load permission requests. ${errorMessage(reason)}`);
      }
    }
  }, [enabled, listMethod, scopeKey]);

  useEffect(() => {
    if (!enabled) {
      sequence.current++;
      setRequests([]);
      setError("");
      return;
    }

    void load();
  }, [enabled, load, revision]);

  useEffect(() => {
    if (
      !enabled ||
      typeof window === "undefined" ||
      typeof window.vibestar?.subscribe !== "function"
    ) {
      return;
    }

    let active = true;

    const subscription = subscribe((event) => {
      if (
        active &&
        (event.event === permissionsChangedEvent || event.event === "changed") &&
        (!event.session_id || event.session_id === scopeId)
      ) {
        void load();
      }
    });

    return () => {
      active = false;
      void subscription.then((unsubscribe) => unsubscribe()).catch(() => undefined);
    };
  }, [enabled, load, scopeId]);

  const respond = useCallback(
    async (requestId: string, decision: PermissionDecision) => {
      await rpc<{ ok: true }>(respondMethod, {
        ...JSON.parse(scopeKey),
        request_id: requestId,
        decision,
      });

      setRequests((current) => current.filter((item) => item.id !== requestId));
      void load();
      await onResponded?.();
    },
    [load, onResponded, respondMethod, scopeKey],
  );

  return { requests, error, respond, reload: load };
};
