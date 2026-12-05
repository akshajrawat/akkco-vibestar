import { Info } from "lucide-react";

/** Explains why a message was not sent with the current provider and model choice. */
export const SelectionNotice = ({ message }: { message: string }) => (
  <p
    className="flex flex-none items-start gap-2 text-[12px] text-ink-secondary wrap-anywhere"
    role="status"
  >
    <Info className="mt-0.5 shrink-0" size={15} aria-hidden="true" />
    <span>{message}</span>
  </p>
);
