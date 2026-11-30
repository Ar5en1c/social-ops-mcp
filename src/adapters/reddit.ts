import { z } from "zod";
import { SocialOpsError } from "../errors.js";
import { request, type ApiResponse, type RequestOptions } from "../http.js";
import { READ_ONLY, type Ctx, type ToolDef } from "../types.js";
import { clampInt, truncate } from "../util.js";

/**
 * REDDIT IS READ-ONLY BY DESIGN.
 * This module can only issue GET requests to Reddit's API. The single exception is the OAuth
 * token endpoint, which hands out a read-only app token and cannot post, vote or comment.
 * There is no submit, comment, vote or message code anywhere in this server, and Reddit can
 * never be staged or published (see PUBLISH_PLATFORMS in approval.ts). Auto-posting to Reddit
 * gets accounts shadow-banned, so the human posts by hand and uses these tools to prepare.
 */
const PLATFORM = "Reddit";
const API = "https://oauth.reddit.com";
export const TOKEN_URL = "https://www.reddit.com/api/v1/access_token";

/** Every Reddit call goes through this guard. A non-GET request throws before it reaches the network. */
export async function redditRequest(ctx: Ctx, opts: RequestOptions): Promise<ApiResponse> {
  const method = opts.method ?? "GET";
  if (method !== "GET" && opts.url !== TOKEN_URL) {
    throw new SocialOpsError(
      `Reddit is read-only in social-ops-mcp. Blocked ${method} ${new URL(opts.url).pathname}.`,
      "reddit_read_only",
    );
  }
  return request(ctx, PLATFORM, opts);
}

/** Caches the in-flight promise too, so parallel tool calls share one token exchange. */
const tokens = new WeakMap<Ctx, { token: Promise<string>; expiresAt: number }>();

async function accessToken(ctx: Ctx): Promise<string> {
  const direct = ctx.env.REDDIT_ACCESS_TOKEN?.trim();
  if (direct) return direct;
  const id = ctx.env.REDDIT_CLIENT_ID?.trim();
  const secret = ctx.env.REDDIT_CLIENT_SECRET?.trim();
  if (!id || !secret) {
    const missing = [!id && "REDDIT_CLIENT_ID", !secret && "REDDIT_CLIENT_SECRET"].filter(Boolean).join(", ");
    throw new SocialOpsError(
      `Reddit is not configured. Missing: ${missing}, or provide REDDIT_ACCESS_TOKEN. Create a "script" or "web" app at reddit.com/prefs/apps. See SETUP.md for the exact steps.`,
      "missing_config",
    );
  }
  const hit = tokens.get(ctx);
  if (hit && hit.expiresAt > ctx.now().getTime() + 60_000) return hit.token;
  const token = (async () => {
    const res = await redditRequest(ctx, {
      method: "POST",
      url: TOKEN_URL,
      headers: { Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`, "User-Agent": userAgent(ctx) },
      form: { grant_type: "client_credentials" },
    });
    const access = res.data?.access_token as string | undefined;
    if (!access) throw new SocialOpsError("Reddit did not return an access token. Check the client id and secret.", "auth_failed");
    tokens.set(ctx, {
      token: Promise.resolve(access),
      expiresAt: ctx.now().getTime() + (Number(res.data.expires_in) || 3600) * 1000,
    });
    return access;
  })();
  tokens.set(ctx, { token, expiresAt: ctx.now().getTime() + 3600_000 });
  token.catch(() => tokens.delete(ctx));
  return token;
}

const userAgent = (ctx: Ctx) => ctx.env.REDDIT_USER_AGENT?.trim() || "nodejs:social-ops-mcp:v0.1.0 (read-only)";

async function get(ctx: Ctx, path: string, query: Record<string, string | number> = {}) {
  return redditRequest(ctx, {
    url: `${API}${path}`,
    query: { raw_json: 1, ...query },
    headers: { Authorization: `Bearer ${await accessToken(ctx)}`, "User-Agent": userAgent(ctx) },
  });
}

export function parsePostId(input: string): string {
  const s = input.trim();
  const fromUrl = s.match(/\/comments\/([a-z0-9]{5,10})(?:\/|$|\?)/i);
  if (fromUrl?.[1]) return fromUrl[1].toLowerCase();
  const bare = s.replace(/^t3_/i, "");
  if (/^[a-z0-9]{5,10}$/i.test(bare)) return bare.toLowerCase();
  throw new SocialOpsError("Could not find a Reddit post id. Pass a post URL, a t3_ id or the base36 id.", "bad_argument");
}

export const redditTools: ToolDef[] = [
  {
    name: "reddit_subreddit_rules",
    title: "Subreddit rules",
    description:
      "Read-only. Fetches the live rules and basic settings of a subreddit so you can check them before posting by hand. This server never posts to Reddit: write nothing, comply with the rules, post manually.",
    inputSchema: {
      subreddit: z.string().describe("Subreddit name without r/, for example typescript."),
    },
    annotations: READ_ONLY,
    async handler(args: { subreddit: string }, ctx) {
      const name = args.subreddit.replace(/^\/?r\//i, "").trim();
      if (!/^[A-Za-z0-9_]{2,21}$/.test(name)) throw new SocialOpsError("That is not a valid subreddit name.", "bad_argument");
      const [rules, about] = await Promise.all([
        get(ctx, `/r/${name}/about/rules`),
        get(ctx, `/r/${name}/about`).catch(() => undefined),
      ]);
      const d = about?.data?.data as Record<string, any> | undefined;
      return {
        subreddit: name,
        read_only_notice: "Post manually. This server never writes to Reddit.",
        info: d
          ? {
              title: d.title,
              subscribers: d.subscribers,
              over_18: d.over18,
              submission_type: d.submission_type,
              description: truncate(String(d.public_description ?? ""), 300),
              submit_text: truncate(String(d.submit_text ?? ""), 600),
            }
          : undefined,
        rules: ((rules.data?.rules as Record<string, any>[] | undefined) ?? []).map((r) => ({
          priority: r.priority,
          name: r.short_name,
          applies_to: r.kind,
          description: truncate(String(r.description ?? ""), 600),
          violation_reason: r.violation_reason,
        })),
      };
    },
  },
  {
    name: "reddit_post_metrics",
    title: "Reddit post metrics",
    description:
      "Read-only. Metrics for one Reddit post: score, upvote ratio, comment count, age, and the top comments. Give a post URL, a t3_ id or the base36 id.",
    inputSchema: {
      post: z.string().describe("Reddit post URL, t3_ fullname or base36 id."),
      comment_limit: z.number().int().min(0).max(25).optional().describe("How many top-level comments to include, default 5."),
    },
    annotations: READ_ONLY,
    async handler(args: { post: string; comment_limit?: number }, ctx) {
      const id = parsePostId(args.post);
      const limit = clampInt(args.comment_limit, 0, 25, 5);
      const res = await get(ctx, `/comments/${id}`, { limit: Math.max(limit, 1), sort: "top", depth: 1 });
      const listing = res.data as Record<string, any>[] | undefined;
      const p = listing?.[0]?.data?.children?.[0]?.data as Record<string, any> | undefined;
      if (!p) throw new SocialOpsError(`Reddit returned no post for ${id}.`, "not_found");
      const comments = ((listing?.[1]?.data?.children as Record<string, any>[] | undefined) ?? [])
        .filter((c) => c.kind === "t1")
        .slice(0, limit)
        .map((c) => ({
          author: c.data?.author,
          score: c.data?.score,
          posted_at: c.data?.created_utc ? new Date(c.data.created_utc * 1000).toISOString() : undefined,
          body: truncate(String(c.data?.body ?? ""), 300),
        }));
      return {
        id: p.id,
        subreddit: p.subreddit,
        title: p.title,
        author: p.author,
        score: p.score,
        upvote_ratio: p.upvote_ratio,
        comments: p.num_comments,
        posted_at: p.created_utc ? new Date(p.created_utc * 1000).toISOString() : undefined,
        permalink: p.permalink ? `https://www.reddit.com${p.permalink}` : undefined,
        removed: Boolean(p.removed_by_category),
        top_comments: comments,
      };
    },
  },
];
