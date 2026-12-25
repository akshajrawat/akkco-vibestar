import { CircleAlert } from "lucide-react";

import type { Run } from "../../lib/types";
import {
  claudeFableCreditsMessage,
  claudeConsoleCreditsMessage,
  claudeConsoleBillingUrl,
  claudeUsageSettingsUrl,
  usageLimitHeadline,
} from "../../../core/execution/providers/contracts";
import { errorMessage } from "../../lib/api";

const conversationError = (error: string) => {
  if (error.includes(usageLimitHeadline)) {
    return error.split("\n")[0];
  }

  if (error.startsWith("Choose a model before sending")) {
    return "Choose a model before sending a message.";
  }

  if (/model '.*' is disabled\.|models are disabled\./.test(error)) {
    return "Choose an enabled model before sending.";
  }

  const effort =
    error.match(/does not support ['"]([^'"]+)['"] effort/i) ||
    error.match(/--effort.*?not supported/i);

  if (effort) {
    const level = effort[1] || error.match(/--effort\\?['"]?\s+\\?['"]?(\w+)/)?.[1];
    const first = level?.[0];
    return level && first
      ? `This model doesn't support ${first.toUpperCase()}${level.slice(1)} reasoning.`
      : "This model doesn't support that reasoning level.";
  }

  if (/model .*not available|invalid model/i.test(error)) {
    return "This model is unavailable. Choose another model.";
  }

  if (/authentication|sign in|connect .*providers/i.test(error)) {
    return "Connect your AI provider in Settings to continue.";
  }

  if (/thread.*(not found|changed|different)|native thread/i.test(error)) {
    return "AI context couldn't be resumed. Send /clear to start a new thread.";
  }

  return undefined;
};

export const RunError = ({ error, run }: { error: string; run?: Run }) => {
  const reason = errorMessage(error).trim();
  const consoleCredits = reason.includes(claudeConsoleCreditsMessage);

  const creditsUrl = consoleCredits
    ? claudeConsoleBillingUrl
    : reason.includes(claudeFableCreditsMessage)
      ? claudeUsageSettingsUrl
      : undefined;

  const guidance = creditsUrl
    ? consoleCredits
      ? "Fable needs Claude Console credits."
      : "Fable needs usage credits."
    : conversationError(reason);

  const cancelled =
    run?.status === "cancelled" ||
    run?.status === "interrupted" ||
    (!run && !guidance && /cancelled|stopped|interrupt/i.test(reason));

  const title = cancelled ? "Response stopped." : (guidance ?? "The response couldn't finish.");

  const detail =
    !cancelled && guidance && reason.startsWith(guidance)
      ? reason.slice(guidance.length).trim()
      : reason;

  return (
    <section
      className="flex flex-none items-start gap-2 text-[12px] wrap-anywhere"
      aria-label={cancelled ? "Cancelled run" : "Run failure"}
    >
      <CircleAlert
        className={`mt-1 ${cancelled ? "text-ink-secondary" : "text-accent-red"}`}
        size={15}
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1 space-y-1" aria-live="polite">
        <strong className={cancelled ? "text-foreground" : "text-accent-red"}>{title}</strong>
        {creditsUrl && (
          <p className="text-ink-secondary">
            Choose another model in the model picker or{" "}
            <a className="underline" href={creditsUrl} target="_blank" rel="noreferrer">
              {consoleCredits ? "manage Claude Console billing" : "manage usage credits"}
            </a>
            .
          </p>
        )}
        {!creditsUrl && detail && detail !== title && (
          <p className="whitespace-pre-wrap text-ink-secondary">{detail}</p>
        )}
      </div>
    </section>
  );
};
