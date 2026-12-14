import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { CodexProvider } from "../../../apps/core/execution/providers/codex/codex";
import type { AgentRunRequest } from "../../../apps/core/execution/providers/contracts";
import { Rpc } from "../../../apps/core/rpc";
import type { ChatSkill } from "../../../apps/core/tools/skills/contracts";
import type { ViberSession, ViberSessionDetail } from "../../../apps/core/vibers/contracts";
import {
  createFixtureEngine,
  detectFixtureProvider,
  fixtureRepository,
} from "../../helpers/fixtures";
import { testProfileIds } from "../../helpers/viber-fixtures";

class SkillRecordingProvider extends CodexProvider {
  detect = detectFixtureProvider;

  readonly requests: AgentRunRequest[] = [];

  invocation = (request: AgentRunRequest) => {
    this.requests.push(request);
    return {
      program: process.execPath,
      input: "",
      args: [
        "-e",
        `
        console.log(JSON.stringify({type:'thread.started',thread_id:${JSON.stringify(request.conversation?.threadId || request.runId)}}));
        console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'Applied skill.'}}));
        console.log(JSON.stringify({type:'turn.completed'}));
        `,
      ],
    };
  };
}

let dir: string;
let engine: Awaited<ReturnType<typeof createFixtureEngine>>;
let rpc: Rpc;
let provider: SkillRecordingProvider;
let previousClaudeDir: string | undefined;
let previousCodexHome: string | undefined;
let previousXdgConfig: string | undefined;

const profileId = testProfileIds.implementer;
const selection = { provider: "codex" as const, model: "next-model", effort: "high" as const };

const writeSkill = async (root: string, name: string, description: string, body: string) => {
  const skillDir = join(root, name);
  await mkdir(skillDir, { recursive: true });

  await writeFile(
    join(skillDir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`,
  );
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vibestar-skills-"));
  previousClaudeDir = process.env.CLAUDE_CONFIG_DIR;
  previousCodexHome = process.env.CODEX_HOME;
  previousXdgConfig = process.env.XDG_CONFIG_HOME;

  process.env.CLAUDE_CONFIG_DIR = join(dir, "claude-config");
  process.env.CODEX_HOME = join(dir, "codex-home");
  process.env.XDG_CONFIG_HOME = join(dir, "xdg-config");

  await writeSkill(
    join(process.env.CLAUDE_CONFIG_DIR, "skills"),
    "example",
    "Example Claude skill",
    "Follow the Claude example instructions.",
  );

  await writeSkill(
    join(process.env.CODEX_HOME, "skills"),
    "codex-only",
    "Codex helper skill",
    "Follow the Codex helper instructions.",
  );

  provider = new SkillRecordingProvider();
  engine = await createFixtureEngine(join(dir, "data"), () => provider);
  rpc = new Rpc(engine);
});

afterEach(async () => {
  if (previousClaudeDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR;
  } else {
    process.env.CLAUDE_CONFIG_DIR = previousClaudeDir;
  }

  if (previousCodexHome === undefined) {
    delete process.env.CODEX_HOME;
  } else {
    process.env.CODEX_HOME = previousCodexHome;
  }

  if (previousXdgConfig === undefined) {
    delete process.env.XDG_CONFIG_HOME;
  } else {
    process.env.XDG_CONFIG_HOME = previousXdgConfig;
  }

  await rpc.close();
  await engine.close();
  await rm(dir, { recursive: true, force: true });
});

it("lists installed skills across enabled providers and repository workspaces, omitting disabled providers", async () => {
  const { repo } = await fixtureRepository(engine, dir);

  await writeSkill(
    join(repo.path, ".claude", "skills"),
    "repo-review",
    "Repository review checklist",
    "Check repository invariants.",
  );

  const outside = join(dir, "outside");
  await writeSkill(outside, "outside", "A skill outside this workspace", "Outside instructions.");
  await symlink(join(outside, "outside"), join(repo.path, ".claude", "skills", "outside"), "dir");

  const allSkills = (await rpc.call("viber.skill.list", {
    repository_id: repo.id,
  })) as ChatSkill[];

  expect(allSkills).toEqual(
    expect.arrayContaining([
      {
        id: "claude:example",
        name: "example",
        description: "Example Claude skill",
        provider: "claude",
        scope: "personal",
      },
      {
        id: "codex:codex-only",
        name: "codex-only",
        description: "Codex helper skill",
        provider: "codex",
        scope: "personal",
      },
      {
        id: "claude:repo-review",
        name: "repo-review",
        description: "Repository review checklist",
        provider: "claude",
        scope: "workspace",
      },
    ]),
  );

  expect(allSkills.some((skill) => skill.name === "outside")).toBe(false);

  engine.db.saveSettings({ ...engine.db.settings(), disabled_providers: ["claude"] });

  const enabledOnly = (await rpc.call("viber.skill.list", {
    repository_id: repo.id,
  })) as ChatSkill[];

  expect(enabledOnly.some((skill) => skill.provider === "claude")).toBe(false);
  expect(enabledOnly.some((skill) => skill.id === "codex:codex-only")).toBe(true);
});

it("honors Codex skill and plugin settings when reading the installed catalog", async () => {
  const codexHome = join(dir, "codex-home");
  const pluginCache = join(codexHome, "plugins", "cache", "local-marketplace");

  await writeSkill(
    join(pluginCache, "enabled-pack", "local", "skills"),
    "workflow",
    "An enabled workflow",
    "Use this workflow.",
  );

  await writeSkill(
    join(pluginCache, "disabled-pack", "local", "skills"),
    "hidden",
    "A disabled plugin skill",
    "This skill is disabled.",
  );

  await writeFile(
    join(codexHome, "config.toml"),
    `[[skills.config]]
name = "codex-only"
enabled = false

[plugins."enabled-pack@local-marketplace"]
enabled = true

[plugins."disabled-pack@local-marketplace"]
enabled = false
`,
  );

  const skills = (await rpc.call("viber.skill.list", {})) as ChatSkill[];
  const ids = skills.map(({ id }) => id);
  expect(ids).toContain("codex:enabled-pack:workflow");
  expect(ids).not.toContain("codex:disabled-pack:hidden");
  expect(ids).not.toContain("codex:codex-only");
});

it("expands selected /skill: tokens into the real model request and rejects disabled provider skills", async () => {
  const session = (await rpc.call("viber.session.create", {
    request_id: randomUUID(),
    profile_id: profileId,
    selection,
  })) as ViberSession;

  const sessionSkills = (await rpc.call("viber.skill.list", {
    session_id: session.id,
    profile_id: profileId,
  })) as ChatSkill[];

  expect(sessionSkills.some((skill) => skill.id === "claude:example")).toBe(true);

  await rpc.call("viber.session.send", {
    session_id: session.id,
    profile_id: profileId,
    request_id: randomUUID(),
    content: "/skill:claude:example please inspect this",
    history_ids: [],
  });

  await expect
    .poll(
      async () => {
        const current = (await rpc.call("viber.session.detail", {
          session_id: session.id,
          profile_id: profileId,
        })) as ViberSessionDetail;

        return current.messages.find((message) => message.role === "user")?.status;
      },
      { timeout: 10000 },
    )
    .toBe("completed");

  await expect.poll(() => engine.isActive(`viber:${session.id}`)).toBe(false);

  expect(provider.requests).toHaveLength(1);
  expect(provider.requests[0]?.prompt).toContain('<skill name="claude:example">');
  expect(provider.requests[0]?.prompt).toContain("Follow the Claude example instructions.");
  expect(provider.requests[0]?.prompt).toContain("/skill:claude:example please inspect this");

  engine.db.saveSettings({ ...engine.db.settings(), disabled_providers: ["claude"] });

  const plannerProfileId = testProfileIds.planner;

  const session2 = (await rpc.call("viber.session.create", {
    request_id: randomUUID(),
    profile_id: plannerProfileId,
    selection,
  })) as ViberSession;

  const failedRequestId = randomUUID();

  await rpc.call("viber.session.send", {
    session_id: session2.id,
    profile_id: plannerProfileId,
    request_id: failedRequestId,
    content: "/skill:claude:example should fail when disabled",
    history_ids: [],
  });

  await expect
    .poll(
      async () => {
        const current = (await rpc.call("viber.session.detail", {
          session_id: session2.id,
          profile_id: plannerProfileId,
        })) as ViberSessionDetail;

        return current.messages.find((message) => message.id === failedRequestId);
      },
      { timeout: 10000 },
    )
    .toMatchObject({
      status: "failed",
      error: expect.stringContaining('Skill "claude:example" is unavailable in this chat.'),
    });

  expect(provider.requests).toHaveLength(1);
});
