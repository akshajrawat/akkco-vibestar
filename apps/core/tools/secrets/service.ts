import { randomUUID } from "node:crypto";
import type { z } from "zod";

import { AdeError, now } from "../../domain";
import { registerSecretValue } from "../../execution/output/stream-redactor";
import type { NativeTool } from "../transport";
import { SecretRequestInputSchema, type SecretRequest } from "./contracts";

type SecretScope = { sessionId: string } | { teamId: string };

const scopeId = (scope: SecretScope) =>
  "teamId" in scope ? `team:${scope.teamId}` : `session:${scope.sessionId}`;

const changedId = (scope: SecretScope) => ("teamId" in scope ? scope.teamId : scope.sessionId);

/** Secrets provided during one turn. They live only in memory and are masked in all output. */
export class RunSecrets {
  private readonly values = new Map<string, { value: string; unregister: () => void }>();

  private cleared = false;

  set = (name: string, value: string) => {
    if (this.cleared) {
      throw new AdeError("cancelled", "The turn ended before the secret was provided.");
    }

    this.values.get(name)?.unregister();
    this.values.set(name, { value, unregister: registerSecretValue(value) });
  };

  env = () => Object.fromEntries([...this.values].map(([name, { value }]) => [name, value]));

  clear = () => {
    this.cleared = true;
    for (const { unregister } of this.values.values()) {
      unregister();
    }

    this.values.clear();
  };
}

export class SecretRequests {
  private readonly pending = new Map<
    string,
    { scope: string; request: SecretRequest; settle: (secret?: string) => void }
  >();

  constructor(private readonly changed: (id?: string) => void) {}

  list = (scope: SecretScope) =>
    [...this.pending.values()]
      .filter((entry) => entry.scope === scopeId(scope))
      .map(({ request }) => request);

  /** Settles a pending request; an omitted secret denies it. */
  respond = (scope: SecretScope, requestId: string, secret?: string) => {
    const entry = this.pending.get(requestId);
    if (!entry || entry.scope !== scopeId(scope)) {
      throw new AdeError("not_found", "This secret request is no longer pending.");
    }

    entry.settle(secret);
  };

  tool = (scope: SecretScope, secrets: RunSecrets): NativeTool => ({
    name: "request_secret",
    description:
      "Ask the user for an API key, token, or password that a command needs, instead of asking for it in chat. The user enters it in a secure card. The value is never shown to you; when provided it is set as env_var for run_shell and run_workspace_command for the rest of this turn. Reference it as $ENV_VAR and never print it.",
    input: SecretRequestInputSchema,
    run: async (raw, signal) => {
      const input = raw as z.output<typeof SecretRequestInputSchema>;
      signal.throwIfAborted();
      const id = randomUUID();

      const secret = await new Promise<string | undefined>((resolve) => {
        const abort = () => settle();

        const settle = (value?: string) => {
          if (!this.pending.delete(id)) {
            return;
          }

          signal.removeEventListener("abort", abort);
          resolve(value);
          this.changed(changedId(scope));
        };

        this.pending.set(id, {
          scope: scopeId(scope),
          request: { id, reason: input.reason, env_var: input.env_var, created_at: now() },
          settle,
        });

        signal.addEventListener("abort", abort, { once: true });
        this.changed(changedId(scope));
      });

      if (secret === undefined) {
        return { denied: true };
      }

      secrets.set(input.env_var, secret);
      return { provided: true, env_var: input.env_var };
    },
  });
}
