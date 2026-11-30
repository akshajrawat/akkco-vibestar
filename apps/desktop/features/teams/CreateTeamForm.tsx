import { useRef, useState } from "react";
import { ImagePlus, X } from "lucide-react";

import type { AgentProfile } from "../../../core/vibers/contracts";
import {
  teamLogoMaxLength,
  teamLogoMimeTypes,
  type TeamSummary,
} from "../../../core/teams/contracts";
import { Button } from "../../components/ui/button";
import { errorMessage, rpc } from "../../lib/api";

const readLogo = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("Could not read this image."));
    reader.readAsDataURL(file);
  });

export const CreateTeamForm = ({
  team,
  profiles,
  saved,
  close,
  onPendingChange,
}: {
  team?: TeamSummary;
  profiles: AgentProfile[];
  saved: (team: TeamSummary) => void;
  close: () => void;
  onPendingChange?: (pending: boolean) => void;
}) => {
  const [name, setName] = useState(team?.name ?? "");
  const [description, setDescription] = useState(team?.description ?? "");
  const [logo, setLogo] = useState<string | null>(team?.logo ?? null);

  const [selected, setSelected] = useState<string[]>(
    team?.participants
      .map(({ profile_id }) => profile_id)
      .filter((id) => profiles.some((profile) => profile.id === id)) ?? [],
  );

  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [readingLogo, setReadingLogo] = useState(false);
  const logoInput = useRef<HTMLInputElement>(null);
  const logoGeneration = useRef(0);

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
          });

          saved(savedTeam);
          close();
        } catch (reason) {
          setError(errorMessage(reason));
        } finally {
          setBusy(false);
          onPendingChange?.(false);
        }
      }}
    >
      <div className="team-create-content flex min-h-0 flex-col gap-4 overflow-y-auto px-6 py-2">
        <div className="team-logo-field flex items-center gap-3">
          <span className="team-logo-preview grid size-16 shrink-0 place-items-center overflow-hidden rounded-2xl bg-surface-sidebar">
            {logo ? <img src={logo} alt="" /> : <ImagePlus size={22} aria-hidden="true" />}
          </span>
          <div className="grid gap-1">
            <span className="text-[12px] font-medium text-ink-secondary">Team image</span>
            <div className="flex gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={busy || readingLogo}
                onClick={() => logoInput.current?.click()}
              >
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
            <small className="text-[11px] text-ink-muted">
              Optional. Saved locally with the team.
            </small>
          </div>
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

        <label>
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

        <label>
          Description
          <textarea
            value={description}
            maxLength={2000}
            rows={4}
            placeholder="What this team works on"
            disabled={busy}
            onChange={(event) => setDescription(event.currentTarget.value)}
          />
        </label>

        <fieldset className="grid gap-2" disabled={busy}>
          <legend className="text-[12px] font-medium text-ink-secondary">Team members</legend>
          <small className="text-[11px] text-ink-muted">
            Select 2 to 8 Vibers. Members can be mentioned in team chat.
          </small>
          {profiles.length < 2 ? (
            <p role="alert" className="error">
              Create at least two Vibers before forming a team.
            </p>
          ) : (
            <div className="grid gap-1.5">
              {profiles.map((profile) => {
                const checked = selected.includes(profile.id);

                return (
                  <label
                    key={profile.id}
                    className="flex min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-surface-hover"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy || (!checked && selected.length >= 8)}
                      onChange={(event) =>
                        setSelected((current) =>
                          event.currentTarget.checked
                            ? [...current, profile.id]
                            : current.filter((id) => id !== profile.id),
                        )
                      }
                    />
                    <span className="truncate text-[13px]">{profile.name}</span>
                  </label>
                );
              })}
            </div>
          )}
        </fieldset>

        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
      </div>

      <footer className="flex shrink-0 justify-end gap-2.5 px-6 pb-5 pt-3">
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
