import { useState } from "react";
import { Check, Circle, LoaderCircle, Play, RotateCw } from "lucide-react";
import { Button } from "../../components/ui/button";
import { computerSetupSteps, type ComputerStatus } from "../../../core/computers/contracts";
import { errorMessage } from "../../lib/api";
import { ComputerDesktop } from "./ComputerDesktop";
import { WorkspaceSummary } from "./WorkspaceSummary";
import { ViberSchedules } from "./ViberSchedules";

const labels: Record<ComputerStatus["status"], string> = {
  starting: "Starting",
  ready: "Ready",
  stopped: "Stopped",
  error: "Unavailable",
};

const statusColors: Record<ComputerStatus["status"], string> = {
  ready: "bg-accent-green",
  starting: "bg-accent-amber",
  stopped: "bg-ink-muted",
  error: "bg-accent-red",
};

const setupLabels = {
  docker: "Connect to Docker",
  image: "Prepare the desktop image",
  desktop: "Start the Linux desktop",
  verify: "Verify the desktop and shared files",
};

export const ComputerPanel = ({
  supported,
  status,
  control,
  reset,
  profileId,
  teamId,
  revision = 0,
}: {
  supported: boolean;
  status?: ComputerStatus;
  control?: (action: "start" | "restart") => Promise<void>;
  reset?: () => Promise<void>;
  profileId?: string;
  teamId?: string;
  revision?: number;
}) => {
  const [confirming, setConfirming] = useState(false);
  const [changing, setChanging] = useState<"start" | "restart">();
  const [actionError, setActionError] = useState("");
  const state = supported ? (status?.status ?? "starting") : "error";
  const label = labels[state];
  const setupStep = status?.setup_step ? computerSetupSteps.indexOf(status.setup_step) : -1;

  const change = async (action: "start" | "restart") => {
    if (!control || changing) {
      return;
    }

    setChanging(action);
    setActionError("");
    try {
      await control(action);
    } catch (reason) {
      setActionError(errorMessage(reason));
    } finally {
      setChanging(undefined);
    }
  };

  return (
    <aside
      id="computer-panel"
      className="h-full min-h-0 overflow-auto bg-background p-3"
      aria-label="Computer"
    >
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <h2 className="m-0 text-sm font-semibold">Shared Computer</h2>
        <div className="flex items-center gap-1.5">
          {supported && control && (state === "stopped" || state === "error") && (
            <Button
              size="sm"
              variant="ghost"
              aria-label="Start Shared Computer"
              title="Start Shared Computer"
              busy={changing === "start"}
              disabled={Boolean(changing) || Boolean(status?.reset_pending)}
              onClick={() => void change("start")}
            >
              {changing !== "start" && <Play size={14} />} Start
            </Button>
          )}
          {supported && control && (state === "ready" || state === "error") && (
            <Button
              size="icon"
              variant="ghost"
              aria-label="Restart Shared Computer"
              title="Restart Shared Computer"
              busy={changing === "restart"}
              disabled={Boolean(changing) || Boolean(status?.reset_pending)}
              onClick={() => void change("restart")}
            >
              {changing !== "restart" && <RotateCw size={14} />}
            </Button>
          )}
          <div
            className="flex items-center gap-1.5 rounded-full bg-surface-hover px-2 py-1 text-xs text-ink-secondary"
            role="status"
            aria-label={`Computer: ${label}`}
          >
            <span aria-hidden="true" className={`size-1.5 rounded-full ${statusColors[state]}`} />
            {label}
          </div>
        </div>
      </div>

      {actionError ? (
        <p role="alert" className="mb-2.5 text-xs text-accent-red">
          {actionError}
        </p>
      ) : null}

      {state === "ready" && changing !== "restart" ? (
        <ComputerDesktop />
      ) : state === "error" && status?.reset_pending && reset ? (
        <div className="rounded-xl border border-border-default p-4 text-sm">
          <p role="alert" className="mb-3">
            {status.error}
          </p>
          {confirming ? (
            <div className="flex flex-wrap items-center gap-2">
              <p className="basis-full">
                Delete the remaining Shared Computer files and Linux home?
              </p>
              <Button onClick={() => setConfirming(false)}>Cancel</Button>
              <Button
                variant="destructive"
                onClick={() => {
                  setConfirming(false);
                  void reset();
                }}
              >
                Confirm Reset
              </Button>
            </div>
          ) : (
            <Button onClick={() => setConfirming(true)}>Retry Reset</Button>
          )}
        </div>
      ) : state === "starting" && setupStep >= 0 ? (
        <div className="rounded-xl border border-border-default bg-surface-hover p-4 text-sm">
          <div className="flex items-center justify-between gap-2">
            <h3 className="m-0 font-medium">Setting up your desktop</h3>
            <span className="shrink-0 text-xs text-ink-secondary">
              Step {setupStep + 1} of {computerSetupSteps.length}
            </span>
          </div>
          <progress
            aria-label="Completed desktop setup steps"
            className="mt-2 block h-1 w-full overflow-hidden rounded-full"
            max={computerSetupSteps.length}
            value={setupStep}
          />
          <ol className="mt-3 grid gap-2">
            {computerSetupSteps.map((step, index) => {
              const complete = index < setupStep;
              const current = index === setupStep;
              const Icon = complete ? Check : current ? LoaderCircle : Circle;

              return (
                <li
                  key={step}
                  aria-current={current ? "step" : undefined}
                  className={`flex items-center gap-2 ${current ? "font-medium" : "text-ink-secondary"}`}
                >
                  <Icon
                    aria-hidden="true"
                    size={14}
                    className={`shrink-0 ${complete ? "text-accent-green" : current ? "motion-safe:animate-spin" : ""}`}
                  />
                  {complete && <span className="sr-only">Completed: </span>}
                  {setupLabels[step]}
                </li>
              );
            })}
          </ol>
          <p role="status" className="mt-3 text-xs leading-relaxed text-ink-secondary">
            {status?.progress}
          </p>
          {status?.setup_step === "image" && (
            <p className="mt-1 text-xs text-ink-secondary">
              Building the image can take several minutes.
            </p>
          )}
        </div>
      ) : status?.progress || status?.error ? (
        <p
          role={state === "error" ? "alert" : "status"}
          className="rounded-xl border border-border-default p-4 text-sm text-ink-secondary"
        >
          {status.error || status.progress}
        </p>
      ) : (
        <div className="aspect-[8/5] rounded-xl border border-border-default bg-surface-hover" />
      )}
      {profileId && !teamId && (
        <WorkspaceSummary key={profileId} profileId={profileId} revision={revision} />
      )}
      {profileId && (
        <ViberSchedules
          key={profileId}
          profileIds={[profileId]}
          teamId={teamId}
          revision={revision}
        />
      )}
    </aside>
  );
};
