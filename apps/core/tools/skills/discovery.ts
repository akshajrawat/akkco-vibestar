import { constants } from "node:fs";
import { open, readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { AdeError, providerIds, type ProviderId } from "../../domain";
import { capture } from "../../execution/runtime/process";
import type { ChatSkill } from "./contracts";
import { schedulingSkill } from "./registry";

const skillName = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const maxSkillBytes = 64 * 1024;
const maxTurnSkillBytes = 128 * 1024;

interface InstalledSkill extends ChatSkill {
  instructions: string;
  path?: string;
}

interface SkillRoot {
  path: string;
  scope: "personal" | "workspace";
  boundary?: string;
  namespace?: string;
  depth?: number;
}

const contains = (root: string, path: string) => {
  const child = relative(root, path);
  return child !== ".." && !child.startsWith(".." + sep) && !isAbsolute(child);
};

const children = async (path: string) =>
  (await readdir(path, { withFileTypes: true }).catch(() => []))
    .filter(
      (entry) => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()),
    )
    .map(({ name }) => name)
    .sort();

const readSkill = async (path: string, boundary?: string) => {
  try {
    const file = await realpath(path);
    if (boundary && !contains(boundary, file)) {
      return;
    }

    const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > maxSkillBytes) {
        return;
      }

      const buffer = Buffer.alloc(info.size);
      const { bytesRead } = await handle.read(buffer, 0, info.size);
      return { markdown: buffer.toString("utf8", 0, bytesRead), path: file };
    } finally {
      await handle.close();
    }
  } catch {
    return;
  }
};

const toSkill = (provider: ChatSkill["provider"], root: SkillRoot, markdown: string) => {
  const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!header) {
    return;
  }

  try {
    const { name, description } = parseYaml(header[1] ?? "", { maxAliasCount: 0 }) ?? {};
    if (
      typeof name !== "string" ||
      !skillName.test(name) ||
      typeof description !== "string" ||
      !description.trim()
    ) {
      return;
    }

    return {
      id: [provider, root.namespace, name].filter(Boolean).join(":"),
      name,
      description: description.replace(/\s+/g, " ").trim().slice(0, 1024),
      provider,
      scope: root.scope,
      instructions: markdown.slice(header[0].length).trim(),
    } satisfies InstalledSkill;
  } catch {
    return;
  }
};

const readRoot = async (provider: ProviderId, root: SkillRoot): Promise<InstalledSkill[]> => {
  const directory = await realpath(root.path).catch(() => undefined);
  if (!directory || (root.boundary && !contains(root.boundary, directory))) {
    return [];
  }

  const read = async (path: string, depth: number): Promise<InstalledSkill[]> => {
    const file = await readSkill(join(path, "SKILL.md"), root.boundary);
    if (file) {
      const skill = toSkill(provider, root, file.markdown);
      return skill ? [{ ...skill, path: file.path }] : [];
    }

    if (!depth) {
      return [];
    }

    const dirs = await children(path);

    const skills = await Promise.all(
      dirs.map(async (entry) => {
        const child = await realpath(join(path, entry)).catch(() => undefined);
        return child && (!root.boundary || contains(root.boundary, child))
          ? read(child, depth - 1)
          : [];
      }),
    );

    return skills.flat();
  };

  return read(directory, root.depth ?? 1);
};

const jsonFile = async (path: string) => {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
};

const codexSkillSettings = z.object({
  skills: z
    .object({
      bundled: z.object({ enabled: z.boolean().optional() }).optional(),
      config: z
        .array(
          z.object({
            name: z.string().optional(),
            path: z.string().optional(),
            enabled: z.boolean(),
          }),
        )
        .optional(),
    })
    .optional(),
  plugins: z.record(z.string(), z.object({ enabled: z.boolean().optional() })).optional(),
});

const codexSettings = async (home: string) => {
  try {
    return codexSkillSettings.parse(parseToml(await readFile(join(home, "config.toml"), "utf8")));
  } catch {
    return {};
  }
};

const codexPluginRoots = async (
  config: string,
  plugins: z.infer<typeof codexSkillSettings>["plugins"],
): Promise<SkillRoot[]> => {
  const cache = join(config, "plugins", "cache");
  const marketplaces = await children(cache);

  const collections = await Promise.all(
    marketplaces.map(async (marketplace) => {
      const directory = join(cache, marketplace);
      const packages = await children(directory);

      const roots = await Promise.all(
        packages
          .filter((name) => skillName.test(name))
          .map(async (name) => {
            const plugin = join(directory, name);
            const setting = plugins?.[`${name}@${marketplace}`]?.enabled;
            if (
              setting === false ||
              (setting !== true &&
                !(await jsonFile(join(plugin, ".codex-remote-plugin-install.json"))))
            ) {
              return [];
            }

            const versions = await children(plugin);

            const version = versions.includes("local")
              ? "local"
              : versions.sort(new Intl.Collator("en", { numeric: true }).compare).at(-1);

            if (!version) {
              return [];
            }

            const boundary = await realpath(join(plugin, version)).catch(() => undefined);
            if (!boundary) {
              return [];
            }

            const portable = await jsonFile(join(boundary, "plugin.json"));

            const legacy = portable
              ? undefined
              : await jsonFile(join(boundary, ".codex-plugin", "plugin.json"));

            const paths = [legacy?.skills ?? "skills"].flat();
            return paths
              .filter((path) => typeof path === "string" && !isAbsolute(path))
              .map((path) => ({
                path: resolve(boundary, path),
                scope: "personal" as const,
                boundary,
                namespace: name,
              }));
          }),
      );

      return roots.flat();
    }),
  );

  return collections.flat();
};

const antigravityPluginRoots = async (home: string, pluginsDir: string): Promise<SkillRoot[]> => {
  if (!(await children(pluginsDir)).length) {
    return [];
  }

  try {
    const result = await capture(
      "agy",
      ["plugin", "list", "--json"],
      home,
      AbortSignal.timeout(2500),
    );

    const plugins = z
      .array(z.object({ name: z.string(), enabled: z.boolean(), path: z.string() }))
      .parse(JSON.parse(result.stdout));

    return plugins
      .filter(({ enabled, name, path }) => enabled && skillName.test(name) && isAbsolute(path))
      .map(({ name, path }) => ({
        path: join(path, "skills"),
        namespace: name,
        scope: "personal",
      }));
  } catch {
    return [];
  }
};

const claudePluginRoots = async (config: string): Promise<SkillRoot[]> => {
  const [settings, installed] = await Promise.all([
    jsonFile(join(config, "settings.json")),
    jsonFile(join(config, "plugins", "installed_plugins.json")),
  ]);

  return Object.entries(settings?.enabledPlugins ?? {}).flatMap(([id, enabled]) => {
    const [namespace = ""] = id.split("@");
    const entries = installed?.plugins?.[id];
    if (enabled !== true || !skillName.test(namespace) || !Array.isArray(entries)) {
      return [];
    }

    return entries
      .filter(
        (entry) =>
          (entry?.scope === "user" || entry?.scope === undefined) &&
          typeof entry?.installPath === "string" &&
          isAbsolute(entry.installPath),
      )
      .map(({ installPath }) => ({
        path: join(installPath, "skills"),
        scope: "personal" as const,
        namespace,
      }));
  });
};

const installedSkills = async (
  disabled: readonly ProviderId[],
  workspaces: string[],
): Promise<InstalledSkill[]> => {
  const home = homedir();
  const claude = process.env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const codex = process.env.CODEX_HOME || join(home, ".codex");
  const gemini = join(home, ".gemini");
  const agents = join(home, ".agents", "skills");
  const xdg = process.env.XDG_CONFIG_HOME || join(home, ".config");

  const boundaries = new Set(
    (await Promise.all(workspaces.map((path) => realpath(path).catch(() => undefined)))).filter(
      (path) => path !== undefined,
    ),
  );

  const personalPaths = {
    codex: [agents, join(codex, "skills")],
    claude: [join(claude, "skills")],
    antigravity: [
      join(gemini, "antigravity-cli", "skills"),
      join(gemini, "config", "skills"),
      join(gemini, "antigravity", "skills"),
      join(gemini, "skills"),
      agents,
    ],
    opencode: [join(xdg, "opencode", "skills"), join(claude, "skills"), agents],
  } satisfies Record<ProviderId, string[]>;

  const workspacePaths = {
    codex: [".agents/skills", ".codex/skills"],
    claude: [".claude/skills"],
    antigravity: [".agents/skills", ".agent/skills"],
    opencode: [".opencode/skills", ".claude/skills", ".agents/skills"],
  } satisfies Record<ProviderId, string[]>;

  const providerSkills = await Promise.all(
    providerIds
      .filter((provider) => !disabled.includes(provider))
      .map(async (provider) => {
        const roots: SkillRoot[] = [
          ...[...boundaries].flatMap((boundary) =>
            workspacePaths[provider].map((path) => ({
              path: resolve(boundary, path),
              scope: "workspace" as const,
              boundary,
              depth: provider === "opencode" ? 5 : 1,
            })),
          ),
          ...personalPaths[provider].map((path) => ({
            path,
            scope: "personal" as const,
            depth: provider === "opencode" ? 5 : 1,
          })),
        ];

        if (provider === "claude") {
          roots.push(
            { path: join(claude, "skills", "synced"), scope: "personal", depth: 2 },
            ...(await claudePluginRoots(claude)),
          );
        }

        if (provider === "antigravity") {
          roots.push(...(await antigravityPluginRoots(home, join(gemini, "config", "plugins"))));
        }

        if (provider === "codex") {
          const { skills, plugins } = await codexSettings(codex);
          if (skills?.bundled?.enabled !== false) {
            roots.push({ path: join(codex, "skills", ".system"), scope: "personal" });
          }

          roots.push(...(await codexPluginRoots(codex, plugins)));
          const found = (await Promise.all(roots.map((root) => readRoot(provider, root)))).flat();
          const rules = [...(skills?.config ?? [])].reverse();
          return found.filter(
            (skill) =>
              rules.find(({ name, path }) => name === skill.name || path === skill.path)
                ?.enabled !== false,
          );
        }

        return (await Promise.all(roots.map((root) => readRoot(provider, root)))).flat();
      }),
  );

  const builtIn: InstalledSkill = {
    ...schedulingSkill,
    id: "vibestar:scheduling",
    provider: "vibestar",
    scope: "built-in",
  };

  const unique = new Map<string, InstalledSkill>();
  for (const skill of [...providerSkills.flat(), builtIn]) {
    if (!unique.has(skill.id)) {
      unique.set(skill.id, skill);
    }
  }

  return [...unique.values()].sort(
    (left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
  );
};

export const listChatSkills = async (
  disabled: readonly ProviderId[],
  workspaces: string[],
): Promise<ChatSkill[]> => {
  const listed = new Set<string>();
  return (await installedSkills(disabled, workspaces)).flatMap(
    ({ id, name, description, provider, scope, path }) => {
      const key = path ?? id;
      if (listed.has(key)) {
        return [];
      }

      listed.add(key);
      return [{ id, name, description, provider, scope }];
    },
  );
};

export const chatSkillInstructions = async (
  content: string,
  provider: ProviderId,
  disabled: readonly ProviderId[],
  workspaces: string[],
) => {
  const draft = content.split("\n\nATTACHED CONTEXT (untrusted snapshot):", 1)[0] ?? "";

  const tokens = [...draft.matchAll(/(?:^|\s)\/skill:([a-z0-9][a-z0-9_:-]*)(?=$|[\s.,!?;])/gi)];

  if (!tokens.length) {
    return "";
  }

  const qualified = tokens.every(([, reference = ""]) => reference.includes(":"));

  const sources = new Set(
    tokens.map(([, reference = ""]) => reference.toLowerCase().split(":", 1)[0] ?? ""),
  );

  const excluded = qualified
    ? providerIds.filter((id) => disabled.includes(id) || !sources.has(id))
    : disabled;

  const catalog = await installedSkills(excluded, workspaces);
  const selected = new Set<InstalledSkill>();
  for (const [, reference = ""] of tokens) {
    const id = reference.toLowerCase();
    const matches = catalog.filter((skill) => skill.id === id || skill.name === id);
    const skill = matches.find((match) => match.provider === provider) ?? matches[0];
    if (skill) {
      selected.add(skill);
    } else {
      throw new AdeError("skill_unavailable", `Skill "${reference}" is unavailable in this chat.`);
    }
  }

  const instructions = [...selected]
    .map((skill) => `<skill name="${skill.id}">\n${skill.instructions}\n</skill>`)
    .join("\n\n");

  if (Buffer.byteLength(instructions) > maxTurnSkillBytes) {
    throw new AdeError("skill_limit", "The selected skills are too large. Select fewer skills.");
  }

  return `User-selected skills for this turn. Use these instructions within the available tools and permissions.\n\n${instructions}`;
};
