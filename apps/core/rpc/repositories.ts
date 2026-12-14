import { open } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { AdeError, remoteIdentity } from "../domain";
import { capture } from "../execution/runtime/process";
import { ConnectLocalInput, LocalRepositoryInput } from "../workspace/discovery";
import { gitChecked } from "../workspace/git/command";
import type { RpcServices } from "./services";
import { idInput } from "./validation";

export const repositoriesMethods = [
  "github.status",
  "github.catalog",
  "github.sync",
  "github.resolve",
  "github.fork",
  "github.use",
  "github.clone",
  "github.clone.cancel",
  "github.clone.logs",
  "repository.verifyLocal",
  "repository.browse",
  "repository.createProject",
  "repository.cloneUrl",
  "repository.locateLocal",
  "repository.connectLocal",
  "repository.disconnect",
  "repository.reconnectManaged",
  "repository.verify",
  "repositories.scan",
  "repositories.index",
  "repositories.candidates",
  "repository.add",
  "repository.fetch",
  "repository.info",
  "repository.remove",
] as const;

/** Validates and dispatches repositories requests through their existing domain services. */
export const callRepositories = async (
  services: Pick<RpcServices, "engine" | "github" | "storage">,
  method: string,
  input: unknown,
) => {
  const e = services.engine;
  switch (method) {
    case "github.status":
      return services.github.client.detect();

    case "github.catalog":
      return services.github.catalog();

    case "github.sync":
      return services.github.sync();

    case "github.fork":
      return services.github.client.forkRepository(
        z.strictObject({ repository: z.string().min(1).max(200) }).parse(input).repository,
      );

    case "github.resolve":
      return services.github.resolve(
        z.object({ repository: z.string().max(200) }).parse(input).repository,
      );

    case "github.use": {
      const p = z
        .object({
          repository: z.string().max(200),
          local_path: z.string().max(2000).optional(),
        })
        .parse(input);

      return services.github.useLocally(p.repository, false, p.local_path);
    }

    case "github.clone": {
      const p = z
        .object({ repository: z.string().min(1).max(200) })
        .strict()
        .parse(input);

      return services.github.startClone(p.repository);
    }

    case "github.clone.cancel":
      return services.github.cancelClone(idInput.strict().parse(input).id);

    case "github.clone.logs": {
      const p = idInput.strict().parse(input);
      if (!services.github.cloneActivities().some((c) => c.id === p.id)) {
        throw new AdeError("not_found", "Clone activity not found");
      }

      const log = await open(join(e.root, "logs", `clone-${p.id}.log`), "r");
      try {
        const size = (await log.stat()).size;
        const buffer = Buffer.alloc(Math.min(size, 1048576));
        await log.read(buffer, 0, buffer.length, Math.max(0, size - buffer.length));
        return {
          text: buffer.toString("utf8"),
          truncated: size > buffer.length,
        };
      } finally {
        await log.close();
      }
    }

    case "repository.browse":
      return e.repositoryIndex.browseDirectories(LocalRepositoryInput.parse(input));

    case "repository.createProject": {
      const p = z
        .strictObject({
          name: z
            .string()
            .trim()
            .regex(/^[a-zA-Z0-9][\w.-]{0,99}$/),
          github: z.boolean().default(false),
        })
        .parse(input);

      const repo = await e.createProject(p.name);
      if (p.github) {
        try {
          const remote = await services.github.client.createPrivateRepository(p.name);
          await gitChecked(["remote", "add", "origin", remote.clone_url], repo.path);
          const identity = remoteIdentity(remote.clone_url);
          if (!identity.owner || !identity.name) {
            throw new AdeError("github", "GitHub returned an invalid repository identity.");
          }

          e.db.saveRepository({
            ...repo,
            owner: identity.owner,
            name: identity.name,
            origin_url: remote.clone_url,
            origin_remote: "origin",
          });

          e.changed();
        } catch (error) {
          throw new AdeError(
            "github",
            `Project saved locally. GitHub setup failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      return e.db.repository(repo.id);
    }

    case "repository.cloneUrl": {
      const { url } = z.strictObject({ url: z.string().trim().min(1).max(2000) }).parse(input);
      if (URL.parse(url)?.hostname !== "github.com" && !url.startsWith("git@github.com:")) {
        return e.cloneHttps(url);
      }

      const identity = remoteIdentity(url);
      return services.github.startClone(`${identity.owner}/${identity.name}`);
    }

    case "repository.verifyLocal":
      return e.verifyLocalRepository(LocalRepositoryInput.parse(input));

    case "repository.locateLocal":
      return e.repositoryIndex.locateLocal(LocalRepositoryInput.parse(input));

    case "repository.connectLocal":
      return e.connectLocalRepository(ConnectLocalInput.parse(input));

    case "repository.disconnect": {
      const p = idInput
        .extend({ confirmed: z.literal(true) })
        .strict()
        .parse(input);

      return e.disconnectRepository(p.id);
    }

    case "repository.reconnectManaged":
      return e.reconnectRepository(idInput.strict().parse(input).id);

    case "repository.verify":
      return e.verifyRepository(idInput.strict().parse(input).id);

    case "repositories.scan": {
      e.assertAvailable();
      const result = await e.repositoryIndex.scan();
      e.changed();
      return result;
    }

    case "repositories.index":
      return e.repositoryIndex.snapshot();

    case "repositories.candidates": {
      e.assertAvailable();
      const p = z.object({ repository: z.string().max(200) }).parse(input);
      const metadata = await services.github.client.repository(p.repository);
      await e.repositoryIndex.scan();
      e.changed();

      const matches = [metadata.full_name, metadata.parent?.full_name]
        .filter((name) => !!name)
        .flatMap((name) => e.repositoryIndex.matches(name!));

      return {
        candidates: [...new Map(matches.map((r) => [r.path, r])).values()].filter(
          (candidate) =>
            !e.db.repositories().some((r) => r.connected !== false && r.path === candidate.path),
        ),
      };
    }

    case "repository.add": {
      const p = z
        .object({
          upstream_url: z.string().max(2000),
          origin_url: z.string().max(2000).nullable(),
          base_branch: z.string().max(200),
        })
        .parse(input);

      return e.register(p.upstream_url, p.origin_url, p.base_branch);
    }

    case "repository.fetch":
      return e.fetchRepository(idInput.parse(input).id);

    case "repository.info": {
      const r = e.db.repository(idInput.parse(input).id);
      const o = await capture("du", ["-sh", r.path], e.root);
      return {
        disk_usage: o.stdout.split("\t")[0],
        active_worktrees:
          e.db.all<{ count: number }>(
            "SELECT count(*) as count FROM viber_sessions WHERE repository_id=? AND workspace IS NOT NULL AND json_extract(workspace, '$.worktree_path') IS NOT NULL",
            r.id,
          )[0]?.count ?? 0,
      };
    }

    case "repository.remove": {
      const p = idInput.extend({ confirmed: z.literal(true) }).parse(input);
      return services.storage.removeRepository(p.id);
    }

    default:
      throw new AdeError("invalid_method", `Unknown method: ${method}`);
  }
};
