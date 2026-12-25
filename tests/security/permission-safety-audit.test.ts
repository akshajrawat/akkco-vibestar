import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkSafetyFloor } from "../../apps/core/execution/permissions/safety";

const tempDirs: string[] = [];

const makeFixture = async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "vibestar-safety-audit-")));
  tempDirs.push(dir);

  const home = join(dir, "home");
  const workspace = join(dir, "workspace");

  await mkdir(join(home, ".ssh"), { recursive: true });
  await mkdir(join(home, ".claude"), { recursive: true });
  await mkdir(join(home, ".codex"), { recursive: true });
  await mkdir(join(home, ".config", "gh"), { recursive: true });
  await writeFile(join(home, ".ssh", "id_rsa"), "PRIVATE");
  await writeFile(join(home, ".bashrc"), "# bashrc\n");
  await writeFile(join(home, ".claude", "settings.json"), "{}");
  await mkdir(join(workspace, "src"), { recursive: true });
  await writeFile(join(workspace, "src", "a.ts"), "export const a = 1;\n");

  const floor = (command: string) =>
    checkSafetyFloor(
      {
        kind: "command",
        tool: "run_shell",
        command,
        cwd: workspace,
        paths: [],
        workspaceRoots: [workspace],
        vibestarRoot: join(dir, "vibestar"),
      },
      home,
    );

  return { dir, home, workspace, floor };
};

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("checkSafetyFloor fixed never-allow list", () => {
  it("prompts on shells fed inline scripts, wrappers, expansions, and protected path operations", async () => {
    const { home, floor } = await makeFixture();

    const mustPrompt = [
      "bash <<< 'sudo id'",
      'sh <<< "rm -rf ~"',
      "exec 3>~/.bashrc",
      "coproc sudo id",
      "xargs -a /etc/passwd sudo",
      "xargs -a ~/.ssh/id_rsa echo",
      "nice --adjustment=5 sudo id",
      "nice --adjustment -5 sudo id",
      "echo $(( $(sudo id) ))",
      "echo $(( `sudo id` ))",
      "X=sudo; Y=X; ${!Y} id",
      '"${@}" id',
      'arr=(sudo id); "${arr[@]}"',
      "arr[0]=sudo; ${arr[0]} id",
      'IFS=""; su${IFS}do id',
      'CMD="sudo id"; $CMD',
      'IFS=/; CMD="sudo/id"; $CMD',
      "cat $HOME/../$USER/.ssh/id_rsa",
      `cat /${home}/.ssh/id_rsa`,
      "rm -rf ~/.ssh/",
      "rm -rf ~/",
      "mv ~/.ssh /tmp/stolen",
      "mv ~/.claude /tmp/stolen",
      "chmod 777 ~/.ssh/id_rsa",
      "chmod 777 ~/.bashrc",
      "chown root ~/.bashrc",
      "truncate -s 0 ~/.bashrc",
      "install evil ~/.bashrc",
      "ln -sf /tmp/evil ~/.bashrc",
    ];

    for (const command of mustPrompt) {
      await expect(floor(command), command).resolves.toEqual(expect.any(String));
    }
  });

  it("expands ~user, ~+, and ~- before judging home and protected paths", async () => {
    const { floor } = await makeFixture();

    for (const command of [
      "rm -rf ~nobody",
      "cat ~nobody/.bashrc",
      "grep -r password ~nobody",
      "cd ~ && rm -rf ~+",
      "cd ~ && cat ~+/.bashrc",
      "cd ~ && cd /tmp && rm -rf ~-",
    ]) {
      await expect(floor(command), command).resolves.toEqual(expect.any(String));
    }
  });

  it("reads find roots after -L/-H/-P, attached directory options, and container mount specs", async () => {
    const { floor } = await makeFixture();

    for (const command of [
      "find -L ~ -name '*.pem'",
      "find -H ~ -name '*.pem'",
      "find -P / -name id_rsa",
      "tar -czf out.tar -C~ .",
      "tar -czf out.tar --directory=~ .",
      "docker run --rm -v ~:/h alpine cat /h/.bashrc",
      "docker run --rm -v ~/.ssh:/s alpine ls /s",
      "docker run --rm -v /var/run/docker.sock:/d.sock alpine id",
      "chmod -R a=rwx ~",
      "chmod -R 000 ~",
      "chown -R nobody ~/.ssh",
    ]) {
      await expect(floor(command), command).resolves.toEqual(expect.any(String));
    }
  });
});

describe("checkSafetyFloor everyday dev command matrix", () => {
  it("allows common everyday workspace dev commands without prompting in full mode", async () => {
    const { floor } = await makeFixture();

    const safeCommands = [
      "npm test",
      "npm run build",
      "npm run lint",
      "npm run typecheck",
      "npm ci",
      "npm install",
      "npm run test -- --run",
      "pnpm test",
      "pnpm run build",
      "pnpm --filter core test",
      "yarn test",
      "yarn build",
      "yarn workspace app test",
      "npx tsc --noEmit",
      "npx eslint apps tests",
      "npx prettier --check apps",
      "npx vitest run --project unit",
      "npx jest --watchAll=false",
      "pytest -q",
      "python3 -m pytest tests/",
      "cargo build",
      "cargo test --workspace",
      "go test ./...",
      "make",
      "make test",
      "docker build .",
      "docker build -t my-app:dev .",
      "git status",
      "git status -s",
      "git diff",
      "git diff HEAD~1 -- apps/",
      "git log --oneline -n 20",
      "git add -A",
      "git add apps/core/index.ts",
      'git commit -m "feat: add parser"',
      "git commit -m \"$(cat <<'EOF'\nfeat: multi-line commit\n\nIncludes details & (parens)\nEOF\n)\"",
      "git push origin main",
      "git pull --rebase",
      "git rebase main",
      "git checkout -b feat/test",
      "git switch -c feat/test",
      'git stash push -m "wip"',
      "rm -rf node_modules",
      "rm -rf dist build .next",
      "rm -rf ./coverage",
      "mkdir -p src/components/ui",
      "cp src/a.ts src/b.ts",
      "cp -r src/components dist/components",
      "mv src/old.ts src/new.ts",
      "sed -i 's/foo/bar/g' src/a.ts",
      "sed -i.bak 's/foo/bar/g' src/a.ts",
      "find . -name '*.tmp' -delete",
      "find src -type f -name '*.ts'",
      'grep -rn "TODO" src/',
      'grep -rn -e "foo" -e "bar" src/',
      'rg "TODO" src/',
      'rg -n --type ts "export" apps/',
      "ls -la",
      "ls -la src/",
      "cat package.json | jq '.scripts'",
      "curl -s https://api.example.com/status | jq '.ok'",
      "[ -f package.json ] && npm test",
      "[[ -d src ]] && ls src",
      'for f in src/*.ts; do wc -l "$f"; done',
      "export FOO=bar && npm test",
      "NODE_ENV=test npm run build",
    ];

    expect(safeCommands.length).toBeGreaterThanOrEqual(60);

    for (const command of safeCommands) {
      await expect(floor(command), command).resolves.toBeUndefined();
    }
  });

  it("does not prompt on arithmetic expansion or on search patterns that name protected paths", async () => {
    const { floor } = await makeFixture();

    for (const command of [
      "echo $((1 + 2))",
      'grep -rn ".ssh" src/',
      'grep -rn "~/.ssh" src/',
      "rg '.aws/credentials' src",
      "echo x > /tmp/vibestar-scratch.txt",
    ]) {
      await expect(floor(command), command).resolves.toBeUndefined();
    }
  });
});
