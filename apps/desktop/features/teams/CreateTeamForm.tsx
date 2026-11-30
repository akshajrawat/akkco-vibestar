import { useRef, useState } from "react";
import { ImagePlus, X } from "lucide-react";

import { teamLogoMimeTypes, type TeamSummary } from "../../../core/teams/contracts";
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
  saved,
  close,
}: {
  team?: TeamSummary;
  saved: (team: TeamSummary) => void;
  close: () => void;
}) => {
  const [name, setName] = useState(team?.name ?? "");
  const [description, setDescription] = useState(team?.description ?? "");
  const [logo, setLogo] = useState<string | null>(team?.logo ?? null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const logoInput = useRef<HTMLInputElement>(null);

  return (
    <form
      className="team-create-form flex min-h-0 flex-col"
      onSubmit={async (event) => {
        event.preventDefault();

        if (busy || !name.trim()) {
          return;
        }

        setBusy(true);
        setError("");
        try {
          const savedTeam = await rpc<TeamSummary>("viber.team.save", {
            id: team?.id ?? crypto.randomUUID(),
            name: name.trim(),
            description: description.trim(),
            logo,
          });

          saved(savedTeam);
          close();
        } catch (reason) {
          setError(errorMessage(reason));
        } finally {
          setBusy(false);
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
                onClick={() => logoInput.current?.click()}
              >
                Choose image
              </Button>
              {logo && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label="Remove team image"
                  onClick={() => setLogo(null)}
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
                setError("Choose an image smaller than 1 MB.");
                return;
              }

              void readLogo(file)
                .then((value) => {
                  if (!value.startsWith("data:image/")) {
                    throw new Error("Could not read this image.");
                  }

                  setLogo(value);
                  setError("");
                })
                .catch((reason) => setError(errorMessage(reason)));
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
            onChange={(event) => setDescription(event.currentTarget.value)}
          />
        </label>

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
        <Button type="submit" variant="default" busy={busy} disabled={!name.trim()}>
          {team ? "Save Team" : "Create Team"}
        </Button>
      </footer>
    </form>
  );
};
