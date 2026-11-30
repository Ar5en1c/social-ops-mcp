import { z } from "zod";
import { SocialOpsError } from "../errors.js";
import { request } from "../http.js";
import { READ_ONLY, type Ctx, type ToolDef } from "../types.js";
import { clampInt } from "../util.js";

const PLATFORM = "GitHub";
const API = "https://api.github.com";

function headers(ctx: Ctx): Record<string, string> {
  const h: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "social-ops-mcp",
  };
  const t = ctx.env.GITHUB_TOKEN?.trim();
  if (t) h.Authorization = `Bearer ${t}`;
  return h;
}

async function gh(ctx: Ctx, path: string, query?: Record<string, string | number>) {
  return request(ctx, PLATFORM, { url: `${API}${path}`, query, headers: headers(ctx) });
}

export const githubTools: ToolDef[] = [
  {
    name: "github_repo_stats",
    title: "GitHub repo stats",
    description:
      "Read-only. GitHub REST API for one repository: stars, forks, watchers, open issues, open pull requests, recent commits, and (when GITHUB_TOKEN has push access to the repo) the last 14 days of traffic views and clones. Works without a token for public repos at a lower rate limit.",
    inputSchema: {
      repo: z.string().describe("Repository as owner/name, for example vitest-dev/vitest."),
      commit_count: z.number().int().min(0).max(30).optional().describe("How many recent commits to list, default 5."),
      include_traffic: z
        .boolean()
        .optional()
        .describe("Try the traffic views and clones endpoints, default true. They need a token with push access, otherwise they are reported as unavailable."),
    },
    annotations: READ_ONLY,
    async handler(args: { repo: string; commit_count?: number; include_traffic?: boolean }, ctx) {
      const repo = args.repo.trim().replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "").replace(/\/$/, "");
      const [owner, name] = repo.split("/");
      if (
        !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ||
        owner === "." || owner === ".." || name === "." || name === ".."
      ) {
        throw new SocialOpsError("repo must look like owner/name.", "bad_argument");
      }
      const commits = clampInt(args.commit_count, 0, 30, 5);
      const [info, prs, recent] = await Promise.all([
        gh(ctx, `/repos/${repo}`),
        gh(ctx, "/search/issues", { q: `repo:${repo} is:pr is:open`, per_page: 1 }),
        commits > 0 ? gh(ctx, `/repos/${repo}/commits`, { per_page: commits }) : Promise.resolve(undefined),
      ]);
      const d = info.data;
      let traffic: Record<string, unknown> | undefined;
      if (args.include_traffic !== false) {
        try {
          const [views, clones] = await Promise.all([gh(ctx, `/repos/${repo}/traffic/views`), gh(ctx, `/repos/${repo}/traffic/clones`)]);
          traffic = {
            window_days: 14,
            views: views.data?.count,
            unique_visitors: views.data?.uniques,
            clones: clones.data?.count,
            unique_cloners: clones.data?.uniques,
          };
        } catch {
          traffic = {
            available: false,
            reason: ctx.env.GITHUB_TOKEN
              ? "The token needs push access to this repository to read traffic."
              : "Traffic needs GITHUB_TOKEN with push access to the repository.",
          };
        }
      }
      const openPrs = Number(prs.data?.total_count ?? 0);
      return {
        repo: d.full_name,
        description: d.description,
        language: d.language,
        license: d.license?.spdx_id ?? null,
        stars: d.stargazers_count,
        forks: d.forks_count,
        watchers: d.subscribers_count ?? d.watchers_count,
        open_issues: Math.max(0, Number(d.open_issues_count ?? 0) - openPrs),
        open_pull_requests: openPrs,
        pushed_at: d.pushed_at,
        authenticated: Boolean(ctx.env.GITHUB_TOKEN),
        recent_commits: ((recent?.data as Record<string, any>[] | undefined) ?? []).map((c) => ({
          sha: String(c.sha).slice(0, 7),
          message: String(c.commit?.message ?? "").split("\n")[0],
          author: c.commit?.author?.name,
          date: c.commit?.author?.date,
        })),
        traffic,
      };
    },
  },
];
