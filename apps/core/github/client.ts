import { execute, capture } from "../execution/runtime/process";
import { AdeError, remoteIdentity, type Repository } from "../domain";
import {
  GitHubCatalogRepositorySchema,
  type GitHubBranchLinks,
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

  createPrivateRepository = async (name: string) => {
    const repository = JSON.parse(
      await this.gh([
        "api",
        "--hostname",
        "github.com",
        "--method",
        "POST",
        "user/repos",
        "-f",
        `name=${name}`,
        "-F",
        "private=true",
      ]),
    ) as GitHubRepository;

    remoteIdentity(repository.clone_url);
    return repository;
  };

  branchLinks = async (
    repository: Repository,
    branch: string,
    signal?: AbortSignal,
    issueNumber?: number | null,
  ): Promise<GitHubBranchLinks> => {
    const upstream = remoteIdentity(repository.upstream_url || repository.origin_url || "");
    const destination = repository.origin_url ? remoteIdentity(repository.origin_url) : upstream;
    const slug = `${upstream.owner}/${upstream.name}`;
    const head = encodeURIComponent(`${destination.owner}:${branch}`);

    const pulls = await this.api<
      { number: number; head: { repo: { full_name: string } | null } }[]
    >(`repos/${slug}/pulls?state=all&head=${head}&sort=updated&per_page=20`, signal);

    const pull = pulls.find(
      (item) =>
        item.head.repo?.full_name.toLowerCase() ===
        `${destination.owner}/${destination.name}`.toLowerCase(),
    );

    if (pull) {
      const detail = JSON.parse(
        await this.gh(
          [
            "pr",
            "view",
            String(pull.number),
            "--repo",
            slug,
            "--json",
            "number,title,state,isDraft,url,closingIssuesReferences,statusCheckRollup,reviewDecision,mergeStateStatus,headRefOid,latestReviews",
          ],
          signal,
        ),
      ) as {
        number: number;
        title: string;
        state: string;
        isDraft: boolean;
        reviewDecision: string;
        latestReviews: { submittedAt?: string }[];
        mergeStateStatus: string;
        headRefOid: string;
        url: string;
        closingIssuesReferences: GitHubBranchLinks["issues"];
        statusCheckRollup: { state?: string; status?: string; conclusion?: string }[];
      };

      const states = detail.statusCheckRollup.map(
        (check) => check.conclusion || check.state || check.status,
      );

      const failure = states.some((state) =>
        [
          "FAILURE",
          "ERROR",
          "CANCELLED",
          "TIMED_OUT",
          "ACTION_REQUIRED",
          "STARTUP_FAILURE",
        ].includes(state || ""),
      );

      const checks = !states.length
        ? null
        : failure
          ? "Failing"
          : states.every((state) => ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(state || ""))
            ? "Passing"
            : "Pending";

      return {
        pull_request: {
          number: detail.number,
          title: detail.title,
          url: detail.url,
          state: detail.isDraft && detail.state === "OPEN" ? "Draft" : detail.state.toLowerCase(),
          checks,
          review: detail.reviewDecision,
          reviewedAt:
            detail.latestReviews
              .map((review) => review.submittedAt ?? "")
              .sort()
              .at(-1) || null,
          merge: detail.mergeStateStatus,
          sha: detail.headRefOid,
        },
        issues: detail.closingIssuesReferences.length
          ? detail.closingIssuesReferences
          : await this.branchIssues(slug, branch, signal, issueNumber).catch((error: unknown) => {
              signal?.throwIfAborted();
              if (error instanceof AdeError && error.kind === "github") {
                return [];
              }

              throw error;
            }),
      };
    }

    return { issues: await this.branchIssues(slug, branch, signal, issueNumber) };
  };

  private branchIssues = async (
    repository: string,
    branch: string,
    signal?: AbortSignal,
    issueNumber?: number | null,
  ) => {
    const number = issueNumber ?? /(?:^|[/_.-])issue[/-](\d+)(?:$|[/_.-])/i.exec(branch)?.[1];
    if (!number) {
      return [];
    }

    const issue = JSON.parse(
      await this.gh(
        [
          "issue",
          "view",
          String(number),
          "--repo",
          repository,
          "--json",
          "number,title,url,state,updatedAt",
        ],
        signal,
      ),
    ) as GitHubBranchLinks["issues"][number];

    return [issue];
  };

  issueStatus = async (url: string, signal?: AbortSignal) => {
    const matched = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)$/.exec(url);
    if (!matched) {
      return null;
    }

    const issue = await this.api<{ state: string; updated_at: string }>(
      `repos/${matched[1]}/issues/${matched[2]}`,
      signal,
    );

    return { state: issue.state, updatedAt: issue.updated_at };
  };

  createPullRequest = async (
    repository: Repository,
    branch: string,
    title: string,
    body: string,
    signal?: AbortSignal,
  ) => {
    const upstream = remoteIdentity(repository.upstream_url || repository.origin_url || "");
    const origin = remoteIdentity(repository.origin_url || repository.upstream_url);
    if (branch === repository.base_branch) {
      throw new AdeError("github", "Switch to a feature branch before creating a pull request.");
    }

    return JSON.parse(
      await this.gh(
        [
          "api",
          "--hostname",
          "github.com",
          "--method",
          "POST",
          `repos/${upstream.owner}/${upstream.name}/pulls`,
          "-f",
          `title=${title}`,
          "-f",
          `body=${body}`,
          "-f",
          `head=${origin.owner}:${branch}`,
          "-f",
          `base=${repository.base_branch}`,
        ],
        signal,
      ),
    ) as { number: number; html_url: string };
  };

  forkRepository = async (name: string, signal?: AbortSignal) => {
    const repository = await this.repository(name, signal);
    return JSON.parse(
      await this.gh(
        [
          "api",
          "--hostname",
          "github.com",
          "--method",
          "POST",
          `repos/${repository.full_name}/forks`,
        ],
        signal,
      ),
    ) as GitHubRepository;
  };

  reviewComments = async (repository: Repository, pull: number, signal?: AbortSignal) => {
    const upstream = remoteIdentity(repository.upstream_url || repository.origin_url || "");
    return this.api<{ id: number; body: string; path: string; html_url: string }[]>(
      `repos/${upstream.owner}/${upstream.name}/pulls/${pull}/comments?per_page=30`,
      signal,
    );
  };

  updatePullRequest = async (
    repository: Repository,
    branch: string,
    number: number,
    action: "comment" | "approve" | "requestChanges" | "merge",
    message: string,
    expectedHead: string,
    signal?: AbortSignal,
  ) => {
    const { pull_request: pull } = await this.branchLinks(repository, branch, signal);
    if (!pull || pull.number !== number || pull.sha !== expectedHead) {
      throw new AdeError(
        "github",
        "The pull request or its head changed. Refresh before taking action.",
      );
    }

    const upstream = remoteIdentity(repository.upstream_url || repository.origin_url || "");
    const path = `repos/${upstream.owner}/${upstream.name}`;

    const post = (method: "POST" | "PUT", endpoint: string, ...fields: string[]) =>
      this.gh(["api", "--hostname", "github.com", "--method", method, endpoint, ...fields], signal);

    if (action === "merge") {
      await post("PUT", `${path}/pulls/${number}/merge`, "-f", `sha=${expectedHead}`);
    } else if (action === "comment") {
      await post("POST", `${path}/issues/${number}/comments`, "-f", `body=${message}`);
    } else {
      await post(
        "POST",
        `${path}/pulls/${number}/reviews`,
        "-f",
        `commit_id=${expectedHead}`,
        "-f",
        `event=${action === "approve" ? "APPROVE" : "REQUEST_CHANGES"}`,
        "-f",
        `body=${message}`,
      );
    }
  };

  searchIssues = async (repository: Repository, query: string, signal?: AbortSignal) => {
    const upstream = remoteIdentity(repository.upstream_url || repository.origin_url || "");
    const q = encodeURIComponent(`repo:${upstream.owner}/${upstream.name} is:issue ${query}`);

    const result = await this.api<{
      items: { number: number; title: string; html_url: string; state: string }[];
    }>(`search/issues?q=${q}&per_page=15`, signal);

    return result.items.filter((issue) =>
      issue.html_url
        .toLowerCase()
        .startsWith(`https://github.com/${upstream.owner}/${upstream.name}/issues/`.toLowerCase()),
    );
  };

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
      status.version = version.stdout.split("\n")[0] ?? "";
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
