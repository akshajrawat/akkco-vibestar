import { useState } from "react";

import type { AgentProfile } from "../../../core/vibers/contracts";
import type { ProviderPreferences } from "../../../core/domain";
import { errorMessage, rpc } from "../../lib/api";
import { ViberModelPicker } from "../vibers/ViberModelPicker";

/** Changes the Viber's saved model, which its next team reply uses. */
export const TeamMemberModel = ({
  profile,
  providerPreferences,
}: {
  profile: AgentProfile;
  providerPreferences?: ProviderPreferences;
}) => {
  const [saved, setSaved] = useState<AgentProfile>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The profile list refreshes after the save, so the saved revision leads until it catches up.
  const current = saved && saved.revision > profile.revision ? saved : profile;

  const save = async (execution: AgentProfile["execution"]) => {
    const next = { ...current, execution, revision: current.revision + 1 };
    setBusy(true);
    setError("");
    try {
      await rpc("profile.save", { profile: next, expected_revision: current.revision });
      setSaved(next);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="team-member-model" role="group" aria-label={`${profile.name} model`}>
      <ViberModelPicker
        execution={current.execution}
        disabled={busy}
        providerPreferences={providerPreferences}
        change={(execution) => void save(execution)}
      />
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </div>
  );
};
