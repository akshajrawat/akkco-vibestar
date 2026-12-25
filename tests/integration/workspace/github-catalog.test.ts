import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import type { GitHubCatalogRepository } from "../../../apps/core/github/contracts";
import { Rpc } from "../../../apps/core/rpc";
import { createFixtureEngine } from "../../helpers/fixtures";
import { defined } from "../../helpers/defined";

it("publishes a successful GitHub catalog and only preserves it for the same account on failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "vibestar-github-catalog-"));
  try {
    const engine = await createFixtureEngine(root);
    const rpc = new Rpc(engine);
    try {
      const repository: GitHubCatalogRepository = {
        id: 1,
        full_name: "fixture/private-project",
        description: null,
        default_branch: "main",
        private: true,
      };

      let username = "fixture";

      vi.spyOn(rpc.github.client, "detect").mockImplementation(async () => ({
        installed: true,
        connected: true,
        username,
        error: null,
        version: "fixture",
      }));

      const gh = vi
        .spyOn(rpc.github.client, "gh")
        .mockResolvedValueOnce(JSON.stringify([{ ...repository, watchers_count: 1 }]));

      await expect(rpc.call("github.sync", {})).resolves.toMatchObject({
        repositories: [repository],
        error: null,
      });

      expect(gh).toHaveBeenCalledOnce();
      expect(defined(gh.mock.calls[0], "gh call")[0].at(-1)).toMatch(/^user\/repos\?/);

      const snapshot = (await rpc.call("snapshot", {})) as { github: unknown };
      expect(snapshot.github).toMatchObject({ status: { username } });
      expect(snapshot.github).not.toHaveProperty("repositories");
      await expect(rpc.call("github.catalog", {})).resolves.toEqual([repository]);

      gh.mockResolvedValueOnce(JSON.stringify([{ full_name: 123 }]));

      await expect(rpc.call("github.sync", {})).resolves.toMatchObject({
        repositories: [repository],
        error: "GitHub returned an invalid repository catalog.",
      });

      username = "other-account";
      gh.mockRejectedValueOnce(new Error("Catalog unavailable"));

      await expect(rpc.call("github.sync", {})).resolves.toMatchObject({
        repositories: [],
        status: { username },
        error: "Catalog unavailable",
      });

      await expect(rpc.call("github.catalog", {})).resolves.toEqual([]);
    } finally {
      await rpc.close();
      await engine.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
