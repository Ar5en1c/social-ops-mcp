import { z } from "zod";
import { SocialOpsError } from "../errors.js";
import { request } from "../http.js";
import { READ_ONLY, type ToolDef } from "../types.js";
import { clampInt, daysBefore, isoDate } from "../util.js";
import { googleAccessToken } from "./google-auth.js";
import { round } from "./shared.js";

const API = "https://www.googleapis.com/webmasters/v3";

async function gscRequest(ctx: Parameters<ToolDef["handler"]>[1], method: "GET" | "POST", path: string, json?: unknown) {
  const token = await googleAccessToken(ctx, {
    platform: "Google Search Console",
    accessEnv: "GSC_ACCESS_TOKEN",
    refreshEnv: "GSC_REFRESH_TOKEN",
  });
  return request(ctx, "Google Search Console", {
    method,
    url: `${API}${path}`,
    headers: { Authorization: `Bearer ${token}` },
    json,
  });
}

function siteFrom(ctx: Parameters<ToolDef["handler"]>[1], arg?: string): string {
  const site = (arg ?? ctx.env.GSC_SITE_URL ?? "").trim();
  if (!site) {
    throw new SocialOpsError(
      "No Search Console property given. Pass site_url (for example https://example.com/ or sc-domain:example.com) or set GSC_SITE_URL.",
      "missing_argument",
    );
  }
  return encodeURIComponent(site);
}

interface Row {
  keys?: string[];
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

const shape = (r: Row) => ({
  clicks: r.clicks,
  impressions: r.impressions,
  ctr_percent: round(r.ctr * 100),
  avg_position: round(r.position),
});

export const gscTools: ToolDef[] = [
  {
    name: "gsc_performance",
    title: "Search Console performance",
    description:
      "Read-only. Google Search Console Search Analytics for a property: total clicks, impressions, CTR and average position, plus the top queries and top pages. Data lags about 2 days, so the window ends 2 days ago.",
    inputSchema: {
      site_url: z
        .string()
        .optional()
        .describe("Search Console property, for example https://example.com/ or sc-domain:example.com. Defaults to GSC_SITE_URL."),
      days: z.number().int().min(1).max(480).optional().describe("Window length in days, default 28."),
      row_limit: z.number().int().min(1).max(25).optional().describe("How many top queries and top pages to return, default 10."),
      search_type: z
        .enum(["web", "image", "video", "news", "discover", "googleNews"])
        .optional()
        .describe("Which Google surface to report on, default web."),
    },
    annotations: READ_ONLY,
    async handler(args: { site_url?: string; days?: number; row_limit?: number; search_type?: string }, ctx) {
      const site = siteFrom(ctx, args.site_url);
      const days = clampInt(args.days, 1, 480, 28);
      const limit = clampInt(args.row_limit, 1, 25, 10);
      const end = daysBefore(ctx.now(), 2);
      const start = daysBefore(end, days - 1);
      const base = { startDate: isoDate(start), endDate: isoDate(end), searchType: args.search_type ?? "web" };
      const path = `/sites/${site}/searchAnalytics/query`;
      const [totals, queries, pages] = await Promise.all([
        gscRequest(ctx, "POST", path, base),
        gscRequest(ctx, "POST", path, { ...base, dimensions: ["query"], rowLimit: limit }),
        gscRequest(ctx, "POST", path, { ...base, dimensions: ["page"], rowLimit: limit }),
      ]);
      const total = (totals.data?.rows as Row[] | undefined)?.[0];
      return {
        property: decodeURIComponent(site),
        window: { start: base.startDate, end: base.endDate, days },
        search_type: base.searchType,
        totals: total ? shape(total) : { clicks: 0, impressions: 0, ctr_percent: 0, avg_position: 0 },
        top_queries: ((queries.data?.rows as Row[] | undefined) ?? []).map((r) => ({ query: r.keys?.[0], ...shape(r) })),
        top_pages: ((pages.data?.rows as Row[] | undefined) ?? []).map((r) => ({ page: r.keys?.[0], ...shape(r) })),
      };
    },
  },
  {
    name: "gsc_sitemaps",
    title: "Search Console sitemaps",
    description:
      "Read-only. Lists the sitemaps submitted for a Search Console property with their last download time, pending state, warnings and errors.",
    inputSchema: {
      site_url: z
        .string()
        .optional()
        .describe("Search Console property, for example https://example.com/ or sc-domain:example.com. Defaults to GSC_SITE_URL."),
    },
    annotations: READ_ONLY,
    async handler(args: { site_url?: string }, ctx) {
      const site = siteFrom(ctx, args.site_url);
      const res = await gscRequest(ctx, "GET", `/sites/${site}/sitemaps`);
      const list = (res.data?.sitemap as Record<string, unknown>[] | undefined) ?? [];
      return {
        property: decodeURIComponent(site),
        count: list.length,
        sitemaps: list.map((s) => ({
          path: s.path,
          type: s.type,
          is_index: s.isSitemapsIndex,
          is_pending: s.isPending,
          last_submitted: s.lastSubmitted,
          last_downloaded: s.lastDownloaded,
          warnings: Number(s.warnings ?? 0),
          errors: Number(s.errors ?? 0),
          contents: s.contents,
        })),
      };
    },
  },
];
