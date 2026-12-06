import { Hourglass } from "lucide-react";

import { Button } from "../../../components/ui/button";

const names = (vibers: string[]) =>
  vibers.length > 1 ? `${vibers.slice(0, -1).join(", ")} and ${vibers.at(-1)}` : vibers[0];

/** Sits on top of the composer while a suspended Viber waits for other Vibers' replies. */
export const WaitingBanner = ({
  vibers,
  stopping,
  stop,
}: {
  vibers: string[];
  stopping: boolean;
  stop: () => void;
}) => (
  <section className="viber-waiting-banner" role="status" aria-label="Waiting for other Vibers">
    <Hourglass size={16} aria-hidden className="viber-waiting-icon" />
    <div className="min-w-0 grow">
      <p className="text-[13px] font-medium text-ink-primary">
        Waiting for {names(vibers)} to return
      </p>
      <p className="text-[12px] text-ink-muted">
        Their reply continues this chat automatically. You can still send a message.
      </p>
    </div>
    <Button variant="ghost" size="sm" disabled={stopping} onClick={stop}>
      Stop waiting
    </Button>
  </section>
);
