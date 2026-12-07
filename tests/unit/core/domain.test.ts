import { describe, it, expect } from "vitest";
import { mkdtemp, writeFile, mkdir, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  branchName,
  remoteIdentity,
  defaultSettings,
  SettingsSchema,
} from "../../../apps/core/domain";
import { safeFile, worktreePath } from "../../../apps/core/workspace/paths";
import { Database } from "../../../apps/core/storage/database";

describe("domain and persistence", () => {
  it("generates valid branches and deterministic collisions", () => {
    expect(branchName(26831, "check-improvements-tab.spec.ts")).toBe(
      "akkco/26831-check-improvements-tab",
    );

    expect(branchName(1, "../a ;$(x)~..lock", 2)).toBe("akkco/1-a-x-lock-2");
    expect(branchName(1, "💥")).toBe("akkco/1-scope");

    expect(worktreePath("/tmp", "repository", 1, "scope", 2)).toBe(
      "/tmp/worktrees/repository/1-scope-2",
    );

    expect(() => worktreePath("/tmp", "../bad", 1, "a")).toThrow();
  });

  it("validates remotes and provider-specific effort", () => {
    expect(remoteIdentity("git@github.com:vibestar/vibestar.git")).toEqual({
      owner: "vibestar",
      name: "vibestar",
    });

    expect(() => remoteIdentity("https://example.com/owner/repo")).toThrow();

    expect(() =>
      SettingsSchema.parse({
        ...defaultSettings,
        codex_plan: { ...defaultSettings.codex_plan, effort: "max" },
      }),
    ).not.toThrow();

    expect(
      SettingsSchema.parse({
        ...defaultSettings,
        antigravity: { ...defaultSettings.antigravity, effort: "max" },
      }).antigravity.effort,
    ).toBe("max");
  });

  it("rejects traversal and symlink escape", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vibestar-path-"));
    try {
      await mkdir(join(dir, "task"));
      await writeFile(join(dir, "secret"), "outside");
      await symlink(join(dir, "secret"), join(dir, "task", "link"));
      await expect(safeFile(join(dir, "task"), "../secret")).rejects.toThrow();
      await expect(safeFile(join(dir, "task"), "link")).rejects.toThrow();
      await expect(safeFile(join(dir, "task"), ".git/config")).rejects.toThrow();
      expect(await safeFile(join(dir, "task"), "new.ts")).toBe(join(dir, "task", "new.ts"));
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("initializes and persists SQLite settings across reopen", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vibestar-db-"));
    try {
      const path = join(dir, "test.sqlite");
      const db = await Database.open(path);

      expect(db.settings()).toMatchObject({
        allow_viber_communication: true,
        viber_workspace_permission: "full-permission",
        viber_memory: { enabled: true, model: null, interval: "1d" },
      });

      expect(
        SettingsSchema.parse({
          ...defaultSettings,
          allow_viber_communication: undefined,
          viber_workspace_permission: undefined,
          viber_memory: {},
        }),
      ).toMatchObject({
        allow_viber_communication: true,
        viber_workspace_permission: "full-permission",
        viber_memory: { enabled: true, model: null, interval: "1d" },
      });

      db.saveSettings({
        ...defaultSettings,
        concurrency: 3,
        viber_workspace_permission: "always-ask",
        allow_viber_communication: false,
        viber_memory: {
          enabled: false,
          model: { provider: "claude", model: "claude-haiku", effort: "low" },
          interval: "12h",
        },
      });

      expect(db.all("SELECT version FROM schema_migrations")).toEqual([{ version: 0 }]);

      expect(db.all("PRAGMA foreign_key_check")).toEqual([]);

      db.close();
      const reopened = await Database.open(path);
      expect(reopened.settings().concurrency).toBe(3);
      expect(reopened.settings().viber_workspace_permission).toBe("always-ask");
      expect(reopened.settings().allow_viber_communication).toBe(false);

      expect(reopened.settings().viber_memory).toEqual({
        enabled: false,
        model: { provider: "claude", model: "claude-haiku", effort: "low" },
        interval: "12h",
      });

      const legacy = {
        ...reopened.settings(),
        viber_memory: {
          automatic_saving: false,
          recall: true,
          share_with: { codex: true, antigravity: false },
          embedding_model: "nomic-embed-text",
          suggestion_model: "qwen2.5:1.5b",
        },
      };

      reopened.run("UPDATE settings SET value=? WHERE key='pipeline'", JSON.stringify(legacy));

      expect(reopened.settings().viber_memory).toEqual({
        enabled: false,
        model: null,
        interval: "1d",
      });

      expect(() =>
        reopened.saveSettings({
          ...defaultSettings,
          viber_memory: {
            enabled: true,
            // OpenCode cannot run isolated background turns.
            model: { provider: "opencode" as "codex", model: "any", effort: "low" },
            interval: "1d",
          },
        }),
      ).toThrow();

      expect(() => reopened.saveSettings({ ...defaultSettings, concurrency: 5 })).toThrow();
      reopened.close();
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
