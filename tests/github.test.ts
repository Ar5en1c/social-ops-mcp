import { describe, expect, it } from "vitest";
import { callTool, FAKE, makeCtx } from "./helpers.js";

function routes(mock: ReturnType<typeof makeCtx>["mock"], traffic: "ok" | "forbidden") {
  mock.on("GET", "/repos/octo/hello/traffic/views", traffic === "ok" ? { json: { count: 120, uniques: 40 } } : { status: 403, json: { message: "Must have push access to view repository traffic." } });
  mock.on("GET", "/repos/octo/hello/traffic/clones", { json: { count: 30, uniques: 9 } });
  mock.on("GET", "/repos/octo/hello/commits", { json: [{ sha: "abcdef1234567", commit: { message: "Fix bug\n\nlong body", author: { name: "Octo", date: "2026-06-14T00:00:00Z" } } }] });
  mock.on("GET", "/search/issues", { json: { total_count: 3 } });
  mock.on("GET", "/repos/octo/hello", { json: { full_name: "octo/hello", description: "d", language: "TypeScript", license: { spdx_id: "MIT" }, stargazers_count: 42, forks_count: 7, subscribers_count: 5, open_issues_count: 10, pushed_at: "2026-06-14T00:00:00Z" } });
}

describe("github adapter", () => {
  it("returns repo stats, open PRs, commits and traffic with a push-scope token", async () => {
    const { ctx, mock } = makeCtx({ GITHUB_TOKEN: FAKE.github });
    routes(mock, "ok");
    const r = await callTool(ctx, "github_repo_stats", { repo: "octo/hello" });
    expect(r).toMatchObject({ repo: "octo/hello", stars: 42, forks: 7, watchers: 5, open_pull_requests: 3, open_issues: 7, license: "MIT", authenticated: true });
    expect(r.recent_commits).toEqual([{ sha: "abcdef1", message: "Fix bug", author: "Octo", date: "2026-06-14T00:00:00Z" }]);
    expect(r.traffic).toMatchObject({ views: 120, unique_visitors: 40, clones: 30, unique_cloners: 9 });
    expect(mock.calls.every((c) => c.method === "GET" && c.headers.authorization === `Bearer ${FAKE.github}`)).toBe(true);
  });

  it("degrades to 'traffic unavailable' when the token cannot see traffic", async () => {
    const { ctx, mock } = makeCtx({ GITHUB_TOKEN: FAKE.github });
    routes(mock, "forbidden");
    const r = await callTool(ctx, "github_repo_stats", { repo: "https://github.com/octo/hello.git" });
    expect(r.stars).toBe(42);
    expect(r.traffic).toMatchObject({ available: false });
    expect(r.traffic.reason).toContain("push access");
  });

  it("works without a token for public repos", async () => {
    const { ctx, mock } = makeCtx({});
    routes(mock, "forbidden");
    const r = await callTool(ctx, "github_repo_stats", { repo: "octo/hello", include_traffic: false, commit_count: 0 });
    expect(r.authenticated).toBe(false);
    expect(r.traffic).toBeUndefined();
    expect(mock.calls.every((c) => !c.headers.authorization)).toBe(true);
    expect(mock.calls.some((c) => c.path.includes("traffic") || c.path.endsWith("/commits"))).toBe(false);
  });

  it("validates the repo argument and reports API errors", async () => {
    const { ctx, mock } = makeCtx({});
    await expect(callTool(ctx, "github_repo_stats", { repo: "nonsense" })).rejects.toThrow(/owner\/name/);
    mock.on("GET", "/repos/octo/missing", { status: 404, json: { message: "Not Found" } });
    mock.on("GET", "/search/issues", { json: { total_count: 0 } });
    await expect(callTool(ctx, "github_repo_stats", { repo: "octo/missing" })).rejects.toThrow(/HTTP 404: Not Found/);
  });
});
