import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { now, type Repository, type WorkspaceAssignment } from "../../../apps/core/domain";
import { checked } from "../../../apps/core/execution/runtime/process";
import { Rpc } from "../../../apps/core/rpc";
import { gitChecked } from "../../../apps/core/workspace/git/command";
import { createFixtureEngine } from "../../helpers/fixtures";
import { testProfileIds as builtInProfiles } from "../../helpers/viber-fixtures";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

const createLocalCheckout = async (
  engine: Awaited<ReturnType<typeof createFixtureEngine>>,
  dir: string,
) => {
  const upstream = join(dir, "upstream");
  await mkdir(upstream, { recursive: true });
  await checked("git", ["init", "-b", "main"], upstream);
  await checked("git", ["config", "user.email", "test@example.invalid"], upstream);
  await checked("git", ["config", "user.name", "Integration Test"], upstream);
  await writeFile(join(upstream, "source.txt"), "base\n");
  await checked("git", ["add", "."], upstream);
  await checked("git", ["commit", "-m", "base"], upstream);

  const checkoutPath = join(dir, "local-checkout");
  await checked("git", ["clone", upstream, checkoutPath], dir);

  const repo: Repository = {
    id: randomUUID(),
    owner: "fixture",
    name: "local-checkout",
    upstream_url: upstream,
    origin_url: null,
    base_branch: "main",
    source: "imported",
    connected: true,
    path: checkoutPath,
    last_fetched: null,
    created_at: now(),
  };

  engine.db.saveRepository(repo);
  return { repo, checkoutPath, upstream };
};

it("admits a direct local checkout while preserving dirty files and the active branch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibestar-local-admit-"));
  directories.push(directory);
  const engine = await createFixtureEngine(join(directory, "data"));
  const rpc = new Rpc(engine);

  try {
    const { repo, checkoutPath } = await createLocalCheckout(engine, directory);

    await gitChecked(["checkout", "-b", "feat/local-work"], checkoutPath);
    await writeFile(join(checkoutPath, "source.txt"), "dirty tracked edit\n");
    await writeFile(join(checkoutPath, "untracked.txt"), "dirty untracked file\n");

    const session = engine.viberSessions.store.create({
      request_id: randomUUID(),
      profile_id: builtInProfiles.implementer,
      repository_id: repo.id,
    });

    const preparedPath = await engine.viberSessions.prepareWorkspace(
      session.id,
      builtInProfiles.implementer,
    );

    expect(preparedPath).toBe(checkoutPath);

    const workspace = engine.viberSessions.store.workspace(session.id);
    expect(workspace.workspace_mode).toBe("local");
    expect(workspace.branch_owned).toBe(false);
    expect(workspace.branch_name).toBe("feat/local-work");
    expect(workspace.worktree_path).toBe(checkoutPath);

    expect(await gitChecked(["symbolic-ref", "--short", "HEAD"], checkoutPath)).toBe(
      "feat/local-work",
    );

    expect(await readFile(join(checkoutPath, "source.txt"), "utf8")).toBe("dirty tracked edit\n");

    expect(await readFile(join(checkoutPath, "untracked.txt"), "utf8")).toBe(
      "dirty untracked file\n",
    );

    const status = await rpc.call("viber.workspace.status", {
      profile_id: builtInProfiles.implementer,
      session_id: session.id,
    });

    expect(status).toMatchObject({
      sessionId: session.id,
      branch: "feat/local-work",
      path: checkoutPath,
      kind: "Local",
    });

    expect((status as { changes: string | null }).changes).toContain("source.txt");
    expect((status as { changes: string | null }).changes).toContain("untracked.txt");
  } finally {
    await rpc.close();
    await engine.close();
  }
});

it("refuses direct local checkout admission for detached HEAD or active Git operations", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibestar-local-guards-"));
  directories.push(directory);
  const engine = await createFixtureEngine(join(directory, "data"));

  try {
    const { repo, checkoutPath } = await createLocalCheckout(engine, directory);
    const gitdir = join(checkoutPath, ".git");

    // Detached HEAD must not be admitted directly.
    await gitChecked(["checkout", "--detach", "HEAD"], checkoutPath);

    const detachedTask: WorkspaceAssignment = {
      id: randomUUID(),
      repo_id: repo.id,
      branch_name: "",
      base_commit_sha: "",
      worktree_path: "",
      base_branch: repo.base_branch,
      kind: "general",
    };

    expect(await engine.git.prepareLocalCheckout(repo, detachedTask)).toBe(false);
    expect(detachedTask.worktree_path).toBe("");

    await expect(lstat(join(gitdir, "vibestar-task-owner"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    // Re-attach branch, then simulate an in-progress merge.
    await gitChecked(["checkout", "main"], checkoutPath);
    const mergeHead = join(gitdir, "MERGE_HEAD");
    await writeFile(mergeHead, `${await gitChecked(["rev-parse", "HEAD"], checkoutPath)}\n`);

    const mergeTask: WorkspaceAssignment = {
      id: randomUUID(),
      repo_id: repo.id,
      branch_name: "",
      base_commit_sha: "",
      worktree_path: "",
      base_branch: repo.base_branch,
      kind: "general",
    };

    expect(await engine.git.prepareLocalCheckout(repo, mergeTask)).toBe(false);
    expect(mergeTask.worktree_path).toBe("");

    await expect(lstat(join(gitdir, "vibestar-task-owner"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await engine.close();
  }
});

it("prevents another workspace from claiming an occupied local checkout and allows claim after release", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibestar-local-exclusive-"));
  directories.push(directory);
  const engine = await createFixtureEngine(join(directory, "data"));

  try {
    const { repo, checkoutPath } = await createLocalCheckout(engine, directory);
    await gitChecked(["checkout", "-b", "feat/owned-local"], checkoutPath);
    await writeFile(join(checkoutPath, "source.txt"), "owner dirty change\n");

    const ownerSession = engine.viberSessions.store.create({
      request_id: randomUUID(),
      profile_id: builtInProfiles.implementer,
      repository_id: repo.id,
    });

    const secondSession = engine.viberSessions.store.create({
      request_id: randomUUID(),
      profile_id: builtInProfiles.planner,
      repository_id: repo.id,
    });

    const ownerPath = await engine.viberSessions.prepareWorkspace(
      ownerSession.id,
      builtInProfiles.implementer,
    );

    expect(ownerPath).toBe(checkoutPath);

    const ownerWorkspace = engine.viberSessions.store.workspace(ownerSession.id);
    const gitdir = join(checkoutPath, ".git");

    expect((await readFile(join(gitdir, "vibestar-task-owner"), "utf8")).trim()).toBe(
      ownerWorkspace.id,
    );

    // Direct claim attempt by another task must fail without disturbing the owner marker.
    const competingTask: WorkspaceAssignment = {
      id: randomUUID(),
      repo_id: repo.id,
      branch_name: "",
      base_commit_sha: "",
      worktree_path: "",
      base_branch: repo.base_branch,
      kind: "general",
    };

    expect(await engine.git.prepareLocalCheckout(repo, competingTask)).toBe(false);
    expect(competingTask.worktree_path).toBe("");

    expect((await readFile(join(gitdir, "vibestar-task-owner"), "utf8")).trim()).toBe(
      ownerWorkspace.id,
    );

    // A second Viber session falls back to an isolated worktree instead of claiming the local checkout.
    const secondPath = await engine.viberSessions.prepareWorkspace(
      secondSession.id,
      builtInProfiles.planner,
    );

    expect(secondPath).not.toBe(checkoutPath);
    expect(secondPath.startsWith(join(engine.root, "worktrees", repo.id))).toBe(true);

    const secondWorkspace = engine.viberSessions.store.workspace(secondSession.id);
    expect(secondWorkspace.placement).toBe("docker");
    expect(secondWorkspace.branch_owned).toBe(true);

    // Original owner checkout, branch, dirty file, and ownership remain intact.
    expect(await engine.git.assertOwnedTask(ownerWorkspace)).toBe(checkoutPath);

    expect(await gitChecked(["symbolic-ref", "--short", "HEAD"], checkoutPath)).toBe(
      "feat/owned-local",
    );

    expect(await readFile(join(checkoutPath, "source.txt"), "utf8")).toBe("owner dirty change\n");

    // Releasing the local checkout revokes the previous owner and lets a new session claim it.
    await engine.git.releaseLocalCheckout(repo, ownerWorkspace);

    await expect(lstat(join(gitdir, "vibestar-task-owner"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    await expect(engine.git.assertOwnedTask(ownerWorkspace)).rejects.toThrow("ownership");

    const thirdSession = engine.viberSessions.store.create({
      request_id: randomUUID(),
      profile_id: builtInProfiles.reviewer,
      repository_id: repo.id,
    });

    const thirdPath = await engine.viberSessions.prepareWorkspace(
      thirdSession.id,
      builtInProfiles.reviewer,
    );

    expect(thirdPath).toBe(checkoutPath);
    expect(engine.viberSessions.store.workspace(thirdSession.id).workspace_mode).toBe("local");
  } finally {
    await engine.close();
  }
});

it("creates a local project with no remote and supports local and fallback workspaces without GitHub", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibestar-local-project-"));
  directories.push(directory);
  const engine = await createFixtureEngine(join(directory, "data"));
  const rpc = new Rpc(engine);

  try {
    await expect(
      rpc.call("repository.createProject", { name: "../invalid", github: false }),
    ).rejects.toThrow();

    const created = (await rpc.call("repository.createProject", {
      name: "local-only-app",
      github: false,
    })) as Repository;

    expect(created).toMatchObject({
      name: "local-only-app",
      owner: "",
      source: "managed",
      connected: true,
      clone_status: "ready",
      upstream_url: "",
      origin_url: null,
      base_branch: "main",
    });

    expect(await gitChecked(["remote"], created.path)).toBe("");
    expect(await gitChecked(["symbolic-ref", "--short", "HEAD"], created.path)).toBe("main");
    expect(await gitChecked(["log", "-1", "--pretty=%s"], created.path)).toBe("Initialize project");

    const firstSession = engine.viberSessions.store.create({
      request_id: randomUUID(),
      profile_id: builtInProfiles.implementer,
      repository_id: created.id,
    });

    const firstPath = await engine.viberSessions.prepareWorkspace(
      firstSession.id,
      builtInProfiles.implementer,
    );

    expect(firstPath).toBe(created.path);
    expect(engine.viberSessions.store.workspace(firstSession.id).workspace_mode).toBe("local");

    await expect(
      rpc.call("viber.workspace.links", {
        profile_id: builtInProfiles.implementer,
        session_id: firstSession.id,
      }),
    ).resolves.toBeNull();

    // A second session on the no-remote project falls back to an isolated worktree without fetching.
    const secondSession = engine.viberSessions.store.create({
      request_id: randomUUID(),
      profile_id: builtInProfiles.planner,
      repository_id: created.id,
    });

    const secondPath = await engine.viberSessions.prepareWorkspace(
      secondSession.id,
      builtInProfiles.planner,
    );

    expect(secondPath).not.toBe(created.path);
    expect(secondPath.startsWith(join(engine.root, "worktrees", created.id))).toBe(true);
    expect(engine.viberSessions.store.workspace(secondSession.id).placement).toBe("docker");
  } finally {
    await rpc.close();
    await engine.close();
  }
});

it("attaches a previously repository-free conversation and persists its checkout across a restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibestar-attach-checkout-"));
  directories.push(directory);
  let engine = await createFixtureEngine(join(directory, "data"));
  const profile_id = builtInProfiles.implementer;

  try {
    const { repo, checkoutPath } = await createLocalCheckout(engine, directory);
    const session = engine.viberSessions.store.create({ request_id: randomUUID(), profile_id });
    const original = engine.viberSessions.store.workspace(session.id);

    engine.viberSessions.store.attachRepository(session.id, repo);
    expect(await engine.viberSessions.prepareWorkspace(session.id, profile_id)).toBe(checkoutPath);
    await engine.close();
    engine = await createFixtureEngine(join(directory, "data"));

    expect(engine.viberSessions.store.workspace(session.id)).toMatchObject({
      id: original.id,
      repo_id: repo.id,
      workspace_mode: "local",
      worktree_path: checkoutPath,
    });

    expect(() =>
      engine.viberSessions.store.attachRepository(session.id, { ...repo, id: randomUUID() }),
    ).toThrow("connected repository");
  } finally {
    await engine.close();
  }
});

it("copies Docker changes without staging and preserves files when a transfer conflicts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibestar-worktree-transfer-"));
  directories.push(directory);
  const engine = await createFixtureEngine(join(directory, "data"));
  const rpc = new Rpc(engine);
  const profile_id = builtInProfiles.implementer;

  try {
    const { repo, checkoutPath } = await createLocalCheckout(engine, directory);

    const session = engine.viberSessions.store.create({
      request_id: randomUUID(),
      profile_id,
      repository_id: repo.id,
    });

    engine.viberSessions.store.saveWorkspace(session.id, {
      ...engine.viberSessions.store.workspace(session.id),
      placement: "docker",
    });

    const worktree = await engine.viberSessions.prepareWorkspace(session.id, profile_id);
    await writeFile(join(worktree, "source.txt"), "worktree tracked change\n");
    await writeFile(join(worktree, "untracked.txt"), "new worktree file\n");
    const scope = { session_id: session.id, profile_id };

    await expect(
      rpc.call("viber.workspace.action", { ...scope, action: "toLocal" }),
    ).resolves.toEqual({ transferred: true });

    expect(await gitChecked(["diff", "--cached", "--name-only"], checkoutPath)).toBe("");

    expect(await readFile(join(checkoutPath, "source.txt"), "utf8")).toBe(
      "worktree tracked change\n",
    );

    expect(await readFile(join(checkoutPath, "untracked.txt"), "utf8")).toBe("new worktree file\n");

    await writeFile(join(checkoutPath, "source.txt"), "local changes to preserve\n");

    await expect(
      rpc.call("viber.workspace.action", { ...scope, action: "toLocal" }),
    ).rejects.toThrow("Changes conflict");

    expect(await readFile(join(checkoutPath, "source.txt"), "utf8")).toBe(
      "local changes to preserve\n",
    );
  } finally {
    await rpc.close();
    await engine.close();
  }
});

it("allows exact coderabbit.defaultbranch in a real local checkout while rejecting other coderabbit keys", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibestar-git-coderabbit-"));
  directories.push(directory);
  const engine = await createFixtureEngine(join(directory, "data"));

  try {
    const { checkoutPath } = await createLocalCheckout(engine, directory);

    await checked("git", ["config", "--local", "coderabbit.defaultbranch", "main"], checkoutPath);
    await expect(gitChecked(["status", "--short"], checkoutPath)).resolves.toBe("");

    await checked("git", ["config", "--local", "coderabbit.other", "value"], checkoutPath);

    await expect(gitChecked(["status", "--short"], checkoutPath)).rejects.toThrow(
      "Unsupported Git configuration key coderabbit.other",
    );
  } finally {
    await engine.close();
  }
});
