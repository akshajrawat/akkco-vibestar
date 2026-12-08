import { realpath } from "node:fs/promises";
import { z } from "zod";

import { AdeError, SettingsSchema } from "../domain";
import { capture, checked, redact } from "../execution/runtime/process";
import {
  claudeSubscriptionLogout,
  clearClaudeApiKey,
  saveClaudeApiKey,
  saveClaudeAuthMode,
} from "../execution/providers/claude/claude";
import { Usage } from "../execution/output/usage";
import { Editors } from "../workspace/editors";
import type { RpcServices } from "./services";
import { idInput } from "./validation";

export const systemMethods = [
  "editors.list",
  "editors.open",
  "snapshot",
  "persistence.diagnostics",
  "usage.list",
  "settings.save",
  "providers.detect",
  "claude.auth.setMode",
  "claude.apiKey.set",
  "claude.apiKey.clear",
  "claude.subscription.logout",
  "auth.connect",
  "auth.input",
  "auth.close",
  "open.directory",
] as const;

/** Validates and dispatches system requests through their existing domain services. */
export const callSystem = async (
  services: Pick<RpcServices, "engine" | "auth" | "github">,
  method: string,
  input: unknown,
) => {
  const e = services.engine;
  switch (method) {
    case "editors.list":
      return new Editors(e).list();

    case "editors.open": {
      const p = idInput
        .extend({
          kind: z.enum(["repository", "session"]),
          editor: z.enum(["code", "cursor", "windsurf", "codium"]),
        })
        .strict()
        .parse(input);

      return new Editors(e).open(p.id, p.kind, p.editor);
    }

    case "snapshot": {
      const snapshot = {
        repositories: e.db.repositories(),
        docker_workspaces: e.db.all<{
          id: string;
          repository_id: string;
          branch: string;
          viber: string;
        }>(
          `SELECT s.id, s.repository_id, json_extract(s.workspace, '$.branch_name') AS branch,
            json_extract(revision.data, '$.name') AS viber
            FROM viber_sessions s JOIN agent_profiles p ON p.id=s.profile_id
            JOIN agent_profile_revisions revision ON revision.profile_id=p.id AND revision.revision=p.current_revision
            WHERE json_extract(s.workspace, '$.placement')='docker'
            AND NOT EXISTS (SELECT 1 FROM retired_viber_profiles retired WHERE retired.profile_id=p.id)
            ORDER BY s.updated_at DESC`,
        ),
        settings: e.db.displaySettings(),
        root: e.root,
        capabilities: {
          viber_conversations: 1,
          viber_sessions: 3,
          viber_teams: 2,
          shared_computer: 1,
        },
        execution_environment: {
          distro: process.env.WSL_DISTRO_NAME || "Linux",
        },
        github: services.github.snapshot(),
        repository_index: e.repositoryIndex.snapshot(),
      };

      const persistence = e.db.records.diagnostics();
      return {
        ...snapshot,
        persistence,
        ...(persistence.length
          ? {
              warning: `${persistence.length} saved record(s) need recovery. Original data is preserved; open Settings for persistence diagnostics.`,
            }
          : {}),
      };
    }

    case "persistence.diagnostics":
      return e.db.records.diagnostics();

    case "usage.list": {
      const p = z
        .object({
          session_id: z.string().uuid().optional(),
          days: z.number().int().min(1).max(3650).optional(),
        })
        .parse(input);

      return new Usage(e.db)
        .list(undefined, p.days)
        .filter((r) => !p.session_id || r.viber_session_id === p.session_id);
    }

    case "settings.save": {
      const before = e.db.displaySettings();
      const after = SettingsSchema.parse(input);
      e.db.saveSettings(after);
      e.viberSessions.userActions.reconcile();
      e.startWaiting();
      e.memory.reconfigure(before.viber_memory, after.viber_memory);
      e.changed();
      return after;
    }

    case "providers.detect": {
      const [providers, github] = await Promise.all([
        e.providers(),
        services.github.client.detect(),
      ]);

      return [
        ...providers,
        {
          provider: "github",
          installed: github.installed,
          connected: github.connected,
          accountLabel: github.username ?? undefined,
          version: github.version,
          error: github.error ? redact(github.error) : null,
          models: [],
          efforts: [],
          capabilities: ["Repository access"],
        },
      ];
    }

    case "claude.auth.setMode": {
      const p = z.object({ mode: z.enum(["api_key", "subscription"]) }).parse(input);
      await saveClaudeAuthMode(p.mode);
      e.clearProviderDetection();
      e.changed();
      return { mode: p.mode };
    }

    case "claude.apiKey.set": {
      const p = z.object({ apiKey: z.string().min(1).max(512) }).parse(input);
      await saveClaudeApiKey(p.apiKey);
      e.clearProviderDetection();
      e.changed();
      return { configured: true };
    }

    case "claude.apiKey.clear": {
      await clearClaudeApiKey();
      e.clearProviderDetection();
      e.changed();
      return { configured: false };
    }

    case "claude.subscription.logout": {
      await claudeSubscriptionLogout(e.root);
      e.clearProviderDetection();
      e.changed();
      return null;
    }

    case "auth.connect":
      return services.auth.connect(
        z
          .object({ provider: z.enum(["codex", "antigravity", "opencode", "claude", "github"]) })
          .parse(input).provider,
      );

    case "auth.input": {
      const p = z.object({ session_id: z.string().uuid(), text: z.string() }).parse(input);
      services.auth.input(p.session_id, p.text);
      return null;
    }

    case "auth.close":
      services.auth.close(z.object({ session_id: z.string().uuid() }).parse(input).session_id);
      return null;

    case "open.directory": {
      const p = idInput.extend({ kind: z.enum(["repository", "session"]) }).parse(input);

      const path =
        p.kind === "session"
          ? await e.git.assertOwnedTask(e.viberSessions.store.workspace(p.id))
          : await realpath(e.db.repository(p.id).path);

      if (process.env.WSL_DISTRO_NAME) {
        const windows = await checked("wslpath", ["-w", path], e.root);
        await capture("explorer.exe", [windows], e.root);
      } else {
        await capture("xdg-open", [path], e.root);
      }

      return null;
    }

    default:
      throw new AdeError("invalid_method", `Unknown method: ${method}`);
  }
};
