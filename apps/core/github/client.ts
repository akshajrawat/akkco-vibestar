import { execute, capture } from "../execution/runtime/process";
import { AdeError } from "../domain";
import {
  GitHubCatalogRepositorySchema,
  type GitHubCatalogRepository,
  type GitHubRepository,
  type GitHubStatus,
} from "./contracts";

export class GitHubClient {
  constructor(private readonly cwd: string) {}

  gh = async (args: string[], signal?: AbortSignal) => {
    const result = await execute({
      program: "gh",
      args,
      cwd: this.cwd,
      signal,
      timeoutMs: 60000,
    });

    if (result.code !== 0) {
      throw new AdeError(
        "github",
        `GitHub CLI: ${result.stderr.slice(-3000) || result.stdout.slice(-3000)}`,
      );
    }

    return result.stdout;
  };

  private api = async <T>(endpoint: string, signal?: AbortSignal): Promise<T> =>
    JSON.parse(
      await this.gh(["api", "--hostname", "github.com", "--method", "GET", endpoint], signal),
    );

  repositoryCatalog = async (signal?: AbortSignal) => {
    const rows: GitHubCatalogRepository[] = [];
    for (let page = 1; page <= 1000; page++) {
      const response = await this.api<unknown>(
        `user/repos?affiliation=owner,collaborator,organization_member&sort=pushed&per_page=100&page=${page}`,
        signal,
      );

      const part = GitHubCatalogRepositorySchema.array().safeParse(response);
      if (!part.success) {
        throw new AdeError("github", "GitHub returned an invalid repository catalog.");
      }

      rows.push(...part.data);
      if (part.data.length < 100) {
        return rows;
      }
    }

    throw new AdeError("github", "GitHub pagination limit reached; catalog was not advanced");
  };

  detect = async (signal?: AbortSignal): Promise<GitHubStatus> => {
    const status: GitHubStatus = {
      installed: false,
      connected: false,
      username: null,
      version: "",
      error: null,
    };

    try {
      const version = await capture("gh", ["--version"], this.cwd, signal);
      status.installed = version.code === 0;
      status.version = version.stdout.split("\n")[0];
      if (!status.installed) {
        return status;
      }

      // auth status output is never returned or stored: it can contain token metadata.
      const auth = await capture(
        "gh",
        ["auth", "status", "--hostname", "github.com"],
        this.cwd,
        signal,
      );

      if (auth.code !== 0) {
        return status;
      }

      status.username = (await this.api<{ login: string }>("user", signal)).login;
      status.connected = true;
    } catch (e) {
      status.error = String(e);
    }

    return status;
  };

  repository = async (name: string, signal?: AbortSignal): Promise<GitHubRepository> => {
    if (!/^[\w.-]+\/[\w.-]+$/.test(name) || name.split("/").some((p) => p === "." || p === "..")) {
      throw new AdeError("invalid_input", "Use owner/repository");
    }

    try {
      return await this.api<GitHubRepository>(`repos/${name}`, signal);
    } catch {
      const response = await fetch(`https://api.github.com/repos/${name}`, {
        headers: {
          "User-Agent": "akkco-vibestar",
          Accept: "application/vnd.github+json",
        },
        signal: signal || AbortSignal.timeout(30000),
      });

      if (!response.ok) {
        throw new AdeError(
          "github",
          `Cannot resolve ${name} (${response.status}); connect GitHub for private repositories`,
        );
      }

      return response.json() as Promise<GitHubRepository>;
    }
  };
}
