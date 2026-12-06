import { useImperativeHandle, useRef, useState, type Ref } from "react";
import { Check, Crown, ImagePlus, X } from "lucide-react";

import type { AgentProfile } from "../../../core/vibers/contracts";
import {
  teamLogoMaxLength,
  teamLogoMimeTypes,
  type TeamSummary,
} from "../../../core/teams/contracts";
import { Button } from "../../components/ui/button";
import { Select } from "../../components/ui/Select";
import { errorMessage, rpc } from "../../lib/api";
import { ViberProfileAvatar } from "../vibers/appearance/ViberAvatar";
import { TeamAvatar } from "./TeamAvatar";

const readLogo = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("Could not read this image."));
    reader.readAsDataURL(file);
  });

export interface TeamFormHandle {
  hasChanges: () => boolean;
}

export const CreateTeamForm = ({
  ref,
  team,
  profiles,
  saved,
  close,
  onPendingChange,
}: {
  ref?: Ref<TeamFormHandle>;
  team?: TeamSummary;
  profiles: AgentProfile[];
  saved: (team: TeamSummary) => void;
  close: () => void;
  onPendingChange?: (pending: boolean) => void;
}) => {
  const [name, setName] = useState(team?.name ?? "");
  const [description, setDescription] = useState(team?.description ?? "");
  const [logo, setLogo] = useState<string | null>(team?.logo ?? null);

  const [initialMembers] = useState<string[]>(
    team?.participants
      .map(({ profile_id }) => profile_id)
      .filter((id) => profiles.some((profile) => profile.id === id)) ?? [],
  );

  const [selected, setSelected] = useState(initialMembers);
  const [chosenChief, setChosenChief] = useState(team?.chief_id ?? "");
  const chief = selected.includes(chosenChief) ? chosenChief : "";
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [readingLogo, setReadingLogo] = useState(false);
  const logoInput = useRef<HTMLInputElement>(null);
  const logoGeneration = useRef(0);

  useImperativeHandle(ref, () => ({
    hasChanges: () =>
      readingLogo ||
      name !== (team?.name ?? "") ||
      description !== (team?.description ?? "") ||
      logo !== (team?.logo ?? null) ||
      chief !== (team?.chief_id ?? "") ||
      selected.length !== initialMembers.length ||
      selected.some((id) => !initialMembers.includes(id)),
  }));

  const invalidMembers = selected.length < 2 || selected.length > 8;

  return (
    <form
      className="team-create-form flex min-h-0 flex-col"
      onSubmit={async (event) => {
        event.preventDefault();

        if (busy || readingLogo || !name.trim()) {
          return;
        }

        if (invalidMembers) {
          setError("Select 2 to 8 Vibers for this team.");
          return;
        }

        setBusy(true);
        onPendingChange?.(true);
        setError("");
        try {
          const savedTeam = await rpc<TeamSummary>("viber.team.save", {
            id: team?.id ?? crypto.randomUUID(),
            name: name.trim(),
            description: description.trim(),
            participant_ids: selected,
            logo,
            chief_id: chief || null,
          });

          saved(savedTeam);
        } catch (reason) {
          setError(errorMessage(reason));
        } finally {
          setBusy(false);
          onPendingChange?.(false);
        }
      }}
    >
      <div className="viber-editor-content min-h-0">
        <div className="viber-editor-main">
          <div className="viber-profile-fields">
            <section className="viber-live-preview" aria-label="Team image preview">
              <TeamAvatar
                className="team-create-avatar"
                profiles={profiles}
                team={{
                  name,
                  logo,
                  participants: selected.map((profile_id) => ({ profile_id, name: "" })),
                }}
              />
            </section>
            <div className="flex flex-wrap justify-center gap-1">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={busy || readingLogo}
                onClick={() => logoInput.current?.click()}
              >
                <ImagePlus size={14} aria-hidden="true" />
                Choose image
              </Button>
              {(logo || readingLogo) && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label="Remove team image"
                  disabled={busy}
                  onClick={() => {
                    logoGeneration.current += 1;
                    setReadingLogo(false);
                    setLogo(null);
                    setError("");
                  }}
                >
                  <X size={14} />
                  Remove
                </Button>
              )}
            </div>
            <small className="text-center text-[11px] text-ink-muted">
              Optional. Members’ faces are used by default.
            </small>
            <input
              ref={logoInput}
              className="sr-only"
              type="file"
              accept={teamLogoMimeTypes.join(",")}
              aria-label="Team image"
              disabled={busy}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";

                if (!file) {
                  return;
                }

                if (!teamLogoMimeTypes.includes(file.type)) {
                  setError("Choose a PNG, JPEG, WebP, or GIF image.");
                  return;
                }

                if (file.size > 1_000_000) {
                  setError("Choose an image that is 1 MB or smaller.");
                  return;
                }

                const generation = ++logoGeneration.current;
                setReadingLogo(true);

                void readLogo(file)
                  .then((value) => {
                    if (generation !== logoGeneration.current) {
                      return;
                    }

                    if (!value.startsWith("data:image/")) {
                      throw new Error("Could not read this image.");
                    }

                    if (value.length > teamLogoMaxLength) {
                      setError("The encoded team image is too large. Choose a smaller image.");
                      return;
                    }

                    setLogo(value);
                    setError("");
                  })
                  .catch((reason) => {
                    if (generation === logoGeneration.current) {
                      setError(errorMessage(reason));
                    }
                  })
                  .finally(() => {
                    if (generation === logoGeneration.current) {
                      setReadingLogo(false);
                    }
                  });
              }}
            />
          </div>

          <div className="grid min-w-0 gap-4">
            <label className="team-create-field">
              Name
              <input
                autoFocus
                value={name}
                maxLength={100}
                required
                placeholder="Team name"
                disabled={busy}
                onChange={(event) => setName(event.currentTarget.value)}
              />
            </label>

            <label className="team-create-field">
              Description
              <textarea
                className="resize-none"
                value={description}
                maxLength={2000}
                rows={2}
                placeholder="What this team works on"
                disabled={busy}
                onChange={(event) => setDescription(event.currentTarget.value)}
              />
            </label>

            <fieldset className="m-0 min-w-0 border-0 p-0" disabled={busy}>
              <legend className="mb-2 flex w-full items-baseline justify-between gap-2 p-0 text-[12px] font-medium text-ink-secondary">
                Team members
                <small className="text-[11px] font-normal text-ink-muted">
                  {selected.length ? `${selected.length} of 8 selected` : "Select 2 to 8"}
                </small>
              </legend>
              {profiles.length < 2 ? (
                <p role="alert" className="error">
                  Create at least two Vibers before forming a team.
                </p>
              ) : (
                <div className="team-create-members">
                  {profiles.map((profile) => {
                    const checked = selected.includes(profile.id);

                    return (
                      <label key={profile.id} className="team-create-member">
                        <input
                          className="sr-only"
                          type="checkbox"
                          checked={checked}
                          disabled={busy || (!checked && selected.length >= 8)}
                          onChange={(event) => {
                            const nextChecked = event.currentTarget.checked;

                            setSelected((current) =>
                              nextChecked
                                ? [...current, profile.id]
                                : current.filter((id) => id !== profile.id),
                            );
                          }}
                        />
                        <ViberProfileAvatar profile={profile} />
                        <span className="min-w-0 flex-1 truncate">{profile.name}</span>
                        <span className="team-create-check" aria-hidden="true">
                          {checked && <Check size={12} strokeWidth={3} />}
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}
            </fieldset>

            <div className="team-create-field grid gap-1.5">
              <span className="text-[12px] text-ink-secondary">Chief of Staff</span>
              <Select
                label="Chief of Staff"
                value={chief}
                disabled={busy || selected.length === 0}
                options={[
                  { value: "", label: "None" },
                  ...selected.flatMap((id) => {
                    const profile = profiles.find((candidate) => candidate.id === id);

                    return profile
                      ? [
                          {
                            value: id,
                            label: profile.name,
                            description: profile.description,
                            icon: <ViberProfileAvatar profile={profile} className="size-5" />,
                          },
                        ]
                      : [];
                  }),
                ]}
                onChange={setChosenChief}
              />
              <small className="flex items-center gap-1.5 text-[11px] font-normal text-ink-muted">
                <Crown size={12} aria-hidden="true" />
                Answers when nobody is mentioned and assigns Vibers by their descriptions.
              </small>
            </div>
          </div>
        </div>

        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
      </div>

      <footer className="viber-editor-actions flex shrink-0 gap-2.5 px-6">
        <Button type="button" disabled={busy} onClick={close}>
          Cancel
        </Button>
        <Button
          type="submit"
          variant="default"
          busy={busy}
          disabled={busy || readingLogo || !name.trim() || invalidMembers}
        >
          {team ? "Save Team" : "Create Team"}
        </Button>
      </footer>
    </form>
  );
};
