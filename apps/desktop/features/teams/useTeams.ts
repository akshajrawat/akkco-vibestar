import { useCallback, useEffect, useRef, useState } from "react";

import type { TeamDetail, TeamSummary } from "../../../core/teams/contracts";
import { errorMessage, rpc, subscribe } from "../../lib/api";

export const useTeams = (revision: number) => {
  const [teams, setTeams] = useState<TeamSummary[]>([]);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [reload, setReload] = useState(0);
  const refresh = useCallback(() => setReload((value) => value + 1), []);

  useEffect(() => {
    let active = true;

    void rpc<TeamSummary[]>("viber.team.list")
      .then((summaries) => {
        if (active) {
          setTeams(Array.isArray(summaries) ? summaries : []);
          setError("");
          setLoaded(true);
        }
      })
      .catch((reason) => {
        if (active) {
          setError(errorMessage(reason));
          setLoaded(true);
        }
      });

    return () => {
      active = false;
    };
  }, [revision, reload]);

  return { teams, error, loaded, refresh };
};

export const useTeamDetail = (teamId: string | undefined, revision: number, limit: number) => {
  const [detail, setDetail] = useState<TeamDetail>();
  const [error, setError] = useState("");
  const loadDetail = useRef<() => Promise<void>>(null);
  const lastRevision = useRef(revision);
  const refresh = useCallback(() => loadDetail.current?.(), []);

  useEffect(() => {
    if (!teamId) {
      setDetail(undefined);
      setError("");
      return;
    }

    let active = true;
    let loading = false;
    let invalidated = false;
    setDetail((current) => (current?.team.id === teamId ? current : undefined));

    const load = async () => {
      if (loading) {
        invalidated = true;
        return;
      }

      loading = true;
      do {
        invalidated = false;
        try {
          const next = await rpc<TeamDetail>("viber.team.get", { team_id: teamId, limit });
          if (active) {
            setDetail(next);
            setError("");
          }
        } catch (reason) {
          if (active) {
            setError(errorMessage(reason));
          }
        }
      } while (active && invalidated);

      loading = false;
    };

    loadDetail.current = load;

    const subscription = subscribe((event) => {
      if (
        active &&
        event.session_id === teamId &&
        ["utility.event", "changed"].includes(event.event)
      ) {
        void load();
      }
    });

    void load();

    return () => {
      active = false;
      loadDetail.current = null;
      void subscription.then((unsubscribe) => unsubscribe());
    };
  }, [teamId, limit]);

  useEffect(() => {
    if (revision !== lastRevision.current) {
      lastRevision.current = revision;
      void refresh();
    }
  }, [revision, refresh]);

  return { detail, error, refresh };
};
