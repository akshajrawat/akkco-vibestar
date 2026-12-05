import { useState } from "react";

import type { AgentProfile } from "../../../core/vibers/contracts";
import type { TeamSummary } from "../../../core/teams/contracts";
import type { ProviderPreferences } from "../../../core/domain";
import { errorMessage, rpc } from "../../lib/api";
import { ViberModelPicker } from "../vibers/ViberModelPicker";

/**
 * A member answers with the model of its own chat. Picking one here pins it for this team only.
 */
export const TeamMemberModel = ({
  teamId,
  profile,
  model,
  providerPreferences,
}: {
  teamId: string;
  profile: AgentProfile;
  model?: TeamSummary["participants"][number]["model"];
  providerPreferences?: ProviderPreferences;
}) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const save = async ({ provider, model: picked, effort }: AgentProfile["execution"]) => {
    setBusy(true);
    setError("");
    try {
      await rpc("viber.team.model", {
        team_id: teamId,
        profile_id: profile.id,
        selection: { provider, model: picked, effort },
      });
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="team-member-model" role="group" aria-label={`${profile.name} model`}>
      <ViberModelPicker
        execution={{ ...profile.execution, ...model?.selection }}
        disabled={busy}
        providerPreferences={providerPreferences}
        change={(execution) => void save(execution)}
      />
      <small className="team-member-model-source">
        {model && !model.follows_chat ? "Chosen for this team" : `Follows ${profile.name}'s chat`}
      </small>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </div>
  );
};
