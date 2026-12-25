import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import {
  _electron,
  expect,
  test as base,
  type ElectronApplication,
  type Page,
} from "@playwright/test";

type Vibestar = {
  /** Starts the built app against this test's private home, closing any running instance first. */
  launch: () => Promise<Page>;
};

// Failing stubs shadow host tools so a run never reaches the host's Docker engine, system
// services, GitHub account or AI provider CLIs, whatever is installed on the machine.
const hostStubs = ["docker", "systemctl", "gh", "codex", "claude", "agy", "opencode"];

// Drop the real user's directories (e.g. ~/.local/bin) so their provider CLIs stay unreachable.
const isolatedPath = (bin: string) =>
  [
    bin,
    dirname(process.execPath),
    ...(process.env.PATH ?? "").split(delimiter).filter((entry) => !entry.startsWith(homedir())),
  ].join(delimiter);

const createHome = async () => {
  const home = await mkdtemp(join(tmpdir(), "vibestar-e2e-"));
  const bin = join(home, ".local", "bin");
  await mkdir(bin, { recursive: true });
  for (const name of hostStubs) {
    const stub = join(bin, name);
    await writeFile(stub, `#!/bin/sh\necho "${name} is disabled in e2e tests" >&2\nexit 1\n`);
    await chmod(stub, 0o755);
  }

  return { home, bin };
};

export const test = base.extend<{ vibestar: Vibestar }>({
  // Playwright requires an object pattern for the fixture dependencies, even when empty.
  // eslint-disable-next-line no-empty-pattern
  vibestar: async ({}, use) => {
    const { home, bin } = await createHome();
    let app: ElectronApplication | undefined;

    const close = async () => {
      await app?.close();
      app = undefined;
    };

    const launch = async () => {
      await close();

      app = await _electron.launch({
        args: ["."],
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          XDG_CONFIG_HOME: join(home, ".config"),
          XDG_CACHE_HOME: join(home, ".cache"),
          XDG_DATA_HOME: join(home, ".local", "share"),
          VIBESTAR_HOME: join(home, ".akkco-vibestar"),
          PATH: isolatedPath(bin),
        },
      });

      const page = await app.firstWindow();

      // With Docker stubbed out, Shared Computer start-up errors keep raising toasts that can
      // cover the composer; dismiss them whenever they block an interaction.
      await page.addLocatorHandler(
        page
          .getByRole("alert")
          .filter({ has: page.getByRole("button", { name: "Dismiss notification" }) }),
        async (toast) => {
          await toast.getByRole("button", { name: "Dismiss notification" }).click();
        },
      );

      await expect(page.getByRole("complementary", { name: "Workspace navigation" })).toBeVisible();
      return page;
    };

    await use({ launch });
    await close();
    await rm(home, { recursive: true, force: true });
  },
});

export { expect };
