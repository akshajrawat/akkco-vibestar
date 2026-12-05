import { WorkspaceOverlay } from "../../components/ui/WorkspaceOverlay";
import { Button } from "../../components/ui/button";

export const SharedWorkspaceDialog = ({
  viberName,
  allow,
  keepIsolated,
  cancel,
}: {
  viberName: string;
  allow: () => void;
  keepIsolated: () => void;
  cancel: () => void;
}) => (
  <WorkspaceOverlay
    label="Shared workspace permission"
    className="workspace-confirmation"
    onClose={cancel}
  >
    <h2>Allow Shared Computer access?</h2>
    <p className="text-sm">
      {viberName} can use shared files for this turn. Writable turns can also run commands and use
      the desktop, including any accounts signed in to Chromium.
    </p>
    <div className="actions flex flex-wrap gap-2">
      <Button variant="ghost" onClick={cancel}>
        Cancel
      </Button>
      <Button variant="secondary" onClick={keepIsolated}>
        Keep isolated
      </Button>
      <Button onClick={allow}>Allow for this turn</Button>
    </div>
  </WorkspaceOverlay>
);
