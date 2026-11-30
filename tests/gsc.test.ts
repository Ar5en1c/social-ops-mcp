import { describe, expect, it } from "vitest";
import { callTool, FAKE, makeCtx } from "./helpers.js";

const row = (keys: string[] | undefined, clicks: number, impressions: number, ctr: number, position: number) => ({ keys, clicks, impressions, ctr, position });

describe("gsc adapter", () => {
  it("returns totals, top queries and top pages from the Search Analytics API", async () => {
    const { ctx, mock } = makeCtx({ GSC_ACCESS_TOKEN: "gsc-access-token-1", GSC_SITE_URL: "sc-domain:example.com" });
    mock.on("POST", "searchAnalytics/query", (c) => {
      const dims = c.json.dimensions as string[] | undefined;
      if (!dims) return { json: { rows: [row(undefined, 120, 4000, 0.03, 12.3456)] } };
      if (dims[0] === "query") return { json: { rows: [row(["mcp server"], 40, 800, 0.05, 4.2)] } };
      return { json: { rows: [row(["https://example.com/a"], 30, 600, 0.05, 6.1)] } };
    });
    const r = await callTool(ctx, "gsc_performance", { days: 7, row_limit: 5 });
    expect(r.totals).toEqual({ clicks: 120, impressions: 4000, ctr_percent: 3, avg_position: 12.35 });
    expect(r.top_queries[0]).toMatchObject({ query: "mcp server", clicks: 40, ctr_percent: 5 });
    expect(r.top_pages[0].page).toBe("https://example.com/a");
    // window ends 2 days ago (data lag), 7 days long
    expect(r.window).toEqual({ start: "2026-06-07", end: "2026-06-13", days: 7 });
    expect(mock.calls).toHaveLength(3); // no token exchange needed with a direct access token
    const first = mock.calls[0]!;
    expect(first.url).toContain("sites/sc-domain%3Aexample.com/searchAnalytics/query");
    expect(first.headers.authorization).toBe("Bearer gsc-access-token-1");
    expect(mock.calls.every((c) => c.method === "POST" && c.path.endsWith("/searchAnalytics/query"))).toBe(true);
  });

  it("refreshes an OAuth refresh token once and reuses the access token", async () => {
    const { ctx, mock } = makeCtx({
      GOOGLE_CLIENT_ID: "cid",
      GOOGLE_CLIENT_SECRET: FAKE.google_secret,
      GSC_REFRESH_TOKEN: FAKE.refresh,
    });
    mock.on("POST", "oauth2.googleapis.com/token", { json: { access_token: "fresh-access-token", expires_in: 3600 } });
    mock.on("GET", "/sitemaps", { json: { sitemap: [{ path: "https://example.com/sitemap.xml", lastSubmitted: "2026-06-01", isPending: false, warnings: "2", errors: "0" }] } });
    const a = await callTool(ctx, "gsc_sitemaps", { site_url: "https://example.com/" });
    await callTool(ctx, "gsc_sitemaps", { site_url: "https://example.com/" });
    expect(a.sitemaps[0]).toMatchObject({ path: "https://example.com/sitemap.xml", warnings: 2, errors: 0, is_pending: false });
    const tokenCalls = mock.calls.filter((c) => c.url.includes("oauth2.googleapis.com"));
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0]?.body).toContain("grant_type=refresh_token");
    expect(mock.calls.filter((c) => c.path.endsWith("/sitemaps"))[0]?.headers.authorization).toBe("Bearer fresh-access-token");
  });

  it("explains what is missing when not configured", async () => {
    const { ctx } = makeCtx({});
    await expect(callTool(ctx, "gsc_sitemaps", { site_url: "https://example.com/" })).rejects.toThrow(
      /Google Search Console is not configured\. Missing: GSC_REFRESH_TOKEN, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET/,
    );
  });

  it("asks for a property when none is given", async () => {
    const { ctx } = makeCtx({ GSC_ACCESS_TOKEN: "t-123456" });
    await expect(callTool(ctx, "gsc_performance", {})).rejects.toThrow(/GSC_SITE_URL/);
  });

  it("turns API errors into readable messages that never include the token", async () => {
    const { ctx, mock } = makeCtx({ GSC_ACCESS_TOKEN: "super-secret-token-xyz", GSC_SITE_URL: "https://example.com/" });
    mock.on("GET", "/sitemaps", { status: 403, json: { error: { message: "User does not have sufficient permission for site super-secret-token-xyz" } } });
    const err = await callTool(ctx, "gsc_sitemaps", {}).catch((e: Error) => e);
    expect(err.message).toContain("HTTP 403");
    expect(err.message).toContain("scope");
    expect(err.message).not.toContain("super-secret-token-xyz");
  });
});

describe("gsc parallel token exchange", () => {
  it("three parallel Search Analytics calls share a single OAuth refresh", async () => {
    const { ctx, mock } = makeCtx({ GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: FAKE.google_secret, GSC_REFRESH_TOKEN: FAKE.refresh, GSC_SITE_URL: "https://example.com/" });
    mock.on("POST", "oauth2.googleapis.com/token", { json: { access_token: "shared-token", expires_in: 3600 } });
    mock.on("POST", "searchAnalytics/query", { json: { rows: [] } });
    await callTool(ctx, "gsc_performance", {});
    expect(mock.calls.filter((c) => c.url.includes("oauth2.googleapis.com"))).toHaveLength(1);
  });
});
