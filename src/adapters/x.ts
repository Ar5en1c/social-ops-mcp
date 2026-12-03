import { existsSync } from "node:fs";
import { z } from "zod";
import { stageDraft, type Publisher, type StageResult } from "../approval.js";
import { redact } from "../config.js";
import { ApiError, SocialOpsError } from "../errors.js";
import { request, type ApiResponse, type RequestOptions } from "../http.js";
import { persistEnvUpdates } from "../init.js";
import { LOCAL_WRITE, READ_ONLY, type Ctx, type ToolDef } from "../types.js";
import { clampInt, truncate } from "../util.js";
import { lintOrThrow, requireEnv, round } from "./shared.js";

const PLATFORM = "X";
const API = "https://api.x.com/2";
const HINT = "Create an X developer app and generate an OAuth 2.0 user access token with tweet.read, tweet.write, users.read and bookmark.read.";
export const MAX_THREAD = 25;

interface XTokenState {
  accessToken?: string;
  refreshToken?: string;
  inFlight?: Promise<string>;
}

const tokenCache = new WeakMap<Ctx, XTokenState>();

function getTokenState(ctx: Ctx): XTokenState {
  let state = tokenCache.get(ctx);
  if (!state) {
    state = {};
    tokenCache.set(ctx, state);
  }
  return state;
}

function currentAccessToken(ctx: Ctx): string | undefined {
  return getTokenState(ctx).accessToken ?? (ctx.env.X_ACCESS_TOKEN?.trim() || undefined);
}

function currentRefreshToken(ctx: Ctx): string | undefined {
  return getTokenState(ctx).refreshToken ?? (ctx.env.X_REFRESH_TOKEN?.trim() || undefined);
}

function canRefresh(ctx: Ctx): boolean {
  return Boolean(ctx.env.X_CLIENT_ID?.trim() && currentRefreshToken(ctx));
}

function hasUserAuth(ctx: Ctx): boolean {
  return Boolean(currentAccessToken(ctx) || canRefresh(ctx));
}

async function refreshXToken(ctx: Ctx): Promise<string> {
  const state = getTokenState(ctx);
  if (state.inFlight) return state.inFlight;
  const clientId = ctx.env.X_CLIENT_ID?.trim();
  const refreshToken = currentRefreshToken(ctx);
  if (!clientId || !refreshToken) {
    requireEnv(ctx.env, PLATFORM, ["X_ACCESS_TOKEN"], HINT);
  }
  const run = (async () => {
    const clientSecret = ctx.env.X_CLIENT_SECRET?.trim();
    const headers: Record<string, string> = {};
    const form: Record<string, string> = {
      grant_type: "refresh_token",
      refresh_token: refreshToken as string,
    };
    if (clientSecret) {
      headers.Authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
    } else {
      form.client_id = clientId as string;
    }
    const res = await request(ctx, PLATFORM, {
      method: "POST",
      url: `${API}/oauth2/token`,
      headers,
      form,
    });
    const nextAccess = (res.data?.access_token as string | undefined)?.trim();
    if (!nextAccess) {
      throw new SocialOpsError("X did not return an access_token when refreshing.", "auth_failed");
    }
    const rotatedRefresh = (res.data?.refresh_token as string | undefined)?.trim();
    const nextRefresh = rotatedRefresh || (refreshToken as string);
    state.accessToken = nextAccess;
    state.refreshToken = nextRefresh;
    ctx.env.X_ACCESS_TOKEN = nextAccess;
    ctx.env.X_REFRESH_TOKEN = nextRefresh;
    const envFile = ctx.env.SOCIAL_OPS_ENV_FILE?.trim();
    if (envFile && existsSync(envFile)) {
      try {
        const updates: Record<string, string> = { X_ACCESS_TOKEN: nextAccess };
        if (rotatedRefresh) updates.X_REFRESH_TOKEN = rotatedRefresh;
        persistEnvUpdates(envFile, updates);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`social-ops-mcp warning: failed to persist refreshed X token: ${redact(msg, ctx.env)}`);
      }
    }
    return nextAccess;
  })();
  state.inFlight = run;
  try {
    return await run;
  } finally {
    if (state.inFlight === run) state.inFlight = undefined;
  }
}

async function xRequest(ctx: Ctx, opts: RequestOptions, mode: "user" | "read"): Promise<ApiResponse> {
  if (mode === "user" || hasUserAuth(ctx)) {
    let token = currentAccessToken(ctx);
    if (!token) {
      token = canRefresh(ctx)
        ? await refreshXToken(ctx)
        : (requireEnv(ctx.env, PLATFORM, ["X_ACCESS_TOKEN"], HINT).X_ACCESS_TOKEN as string);
    }
    try {
      return await request(ctx, PLATFORM, { ...opts, headers: { ...opts.headers, Authorization: `Bearer ${token}` } });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401 && canRefresh(ctx)) {
        const fresh = await refreshXToken(ctx);
        return request(ctx, PLATFORM, { ...opts, headers: { ...opts.headers, Authorization: `Bearer ${fresh}` } });
      }
      throw err;
    }
  }
  const bearer = ctx.env.X_BEARER_TOKEN?.trim();
  if (!bearer) {
    requireEnv(ctx.env, PLATFORM, ["X_ACCESS_TOKEN"], `${HINT} For read-only lookups X_BEARER_TOKEN also works.`);
  }
  return request(ctx, PLATFORM, { ...opts, headers: { ...opts.headers, Authorization: `Bearer ${bearer}` } });
}

export interface XStageArgs {
  text?: string;
  thread?: string[];
}

export function stageX(ctx: Ctx, args: XStageArgs): StageResult {
  if (!hasUserAuth(ctx)) {
    requireEnv(ctx.env, PLATFORM, ["X_ACCESS_TOKEN"], HINT);
  }
  const hasText = typeof args.text === "string" && args.text.length > 0;
  const hasThread = Array.isArray(args.thread) && args.thread.length > 0;
  if (hasText === hasThread) {
    throw new SocialOpsError("Give either text (one post) or thread (a list of posts), not both and not neither.", "bad_argument");
  }
  const tweets = hasThread ? (args.thread as string[]) : [args.text as string];
  if (hasThread && tweets.length < 2) throw new SocialOpsError("A thread needs at least 2 posts. Use text for a single post.", "bad_argument");
  if (tweets.length > MAX_THREAD) throw new SocialOpsError(`A thread is capped at ${MAX_THREAD} posts.`, "bad_argument");
  const warnings = lintOrThrow(
    ctx,
    tweets.map((text, i) => ({ text, target: "x" as const, label: tweets.length > 1 ? `post ${i + 1}/${tweets.length}` : "post" })),
  );
  const preview = [
    tweets.length > 1 ? `X thread, ${tweets.length} posts` : "X post",
    ...tweets.map((t, i) => (tweets.length > 1 ? `${i + 1}. ${truncate(t, 280)}` : truncate(t, 280))),
  ].join("\n");
  return stageDraft(ctx, { platform: "x", content: { tweets }, preview, warnings });
}

export const xPublisher: Publisher = {
  platform: "x",
  async publish(ctx, draft, progress) {
    const tweets = (draft.content as { tweets: string[] }).tweets;
    if (!hasUserAuth(ctx)) requireEnv(ctx.env, PLATFORM, ["X_ACCESS_TOKEN"], HINT);
    const ids: string[] = [];
    for (const text of tweets) {
      const body: Record<string, unknown> = { text };
      const parent = ids[ids.length - 1];
      if (parent) body.reply = { in_reply_to_tweet_id: parent };
      const res = await xRequest(ctx, { method: "POST", url: `${API}/tweets`, json: body }, "user");
      const id = res.data?.data?.id as string | undefined;
      if (!id) throw new Error(`X accepted post ${ids.length + 1} but returned no id.`);
      ids.push(id);
      progress({ tweet_ids: [...ids] });
    }
    return { tweet_ids: ids, url: `https://x.com/i/status/${ids[0]}` };
  },
};

export const xTools: ToolDef[] = [
  {
    name: "x_account_stats",
    title: "X account stats",
    description:
      "Read-only. X (Twitter) API v2: follower, following and post counts for your own account (or any public username when given), plus recent posts with likes, reposts, replies, quotes, impressions and an average engagement summary.",
    inputSchema: {
      username: z
        .string()
        .optional()
        .describe("X handle without the @. Omit to use the account that owns X_ACCESS_TOKEN."),
      post_count: z.number().int().min(5).max(100).optional().describe("How many recent posts to include, 5 to 100, default 10."),
    },
    annotations: READ_ONLY,
    async handler(args: { username?: string; post_count?: number }, ctx) {
      if (!hasUserAuth(ctx) && !ctx.env.X_BEARER_TOKEN?.trim()) {
        requireEnv(ctx.env, PLATFORM, ["X_ACCESS_TOKEN"], `${HINT} For read-only lookups X_BEARER_TOKEN also works.`);
      }
      const handle = args.username?.replace(/^@/, "").trim();
      if (handle && !/^[A-Za-z0-9_]{1,15}$/.test(handle)) throw new SocialOpsError("That is not a valid X handle.", "bad_argument");
      if (!handle && !hasUserAuth(ctx)) {
        throw new SocialOpsError("Pass username when using app-only X_BEARER_TOKEN, or set X_ACCESS_TOKEN for your own account.", "bad_argument");
      }
      const fields = "public_metrics,created_at,description,verified";
      const user = await xRequest(
        ctx,
        {
          url: handle ? `${API}/users/by/username/${handle}` : `${API}/users/me`,
          query: { "user.fields": fields },
        },
        "read",
      );
      const u = user.data?.data;
      if (!u?.id) throw new SocialOpsError("X returned no user for that request.", "not_found");
      const timeline = await xRequest(
        ctx,
        {
          url: `${API}/users/${u.id}/tweets`,
          query: {
            max_results: clampInt(args.post_count, 5, 100, 10),
            "tweet.fields": "public_metrics,created_at",
            exclude: "retweets,replies",
          },
        },
        "read",
      );
      const posts = ((timeline.data?.data as Record<string, any>[] | undefined) ?? []).map((t) => ({
        id: t.id,
        created_at: t.created_at,
        text: truncate(String(t.text ?? ""), 140),
        likes: t.public_metrics?.like_count ?? 0,
        reposts: t.public_metrics?.retweet_count ?? 0,
        replies: t.public_metrics?.reply_count ?? 0,
        quotes: t.public_metrics?.quote_count ?? 0,
        impressions: t.public_metrics?.impression_count ?? null,
      }));
      const n = posts.length || 1;
      const sum = (f: (p: (typeof posts)[number]) => number) => posts.reduce((a, p) => a + f(p), 0);
      return {
        account: {
          username: u.username,
          name: u.name,
          followers: u.public_metrics?.followers_count,
          following: u.public_metrics?.following_count,
          total_posts: u.public_metrics?.tweet_count,
        },
        recent_posts: posts,
        recent_summary: {
          posts: posts.length,
          avg_likes: round(sum((p) => p.likes) / n),
          avg_reposts: round(sum((p) => p.reposts) / n),
          avg_replies: round(sum((p) => p.replies) / n),
        },
      };
    },
  },
  {
    name: "x_bookmarks",
    title: "X bookmarks",
    description:
      "Read-only. X (Twitter) API v2: fetches the authenticated user's saved X bookmarks (requires OAuth 2.0 user context with bookmark.read, tweet.read, users.read), including expanded author handle/name, URLs, public metrics and pagination next_token.",
    inputSchema: {
      max_results: z.number().int().min(5).max(100).optional().describe("How many bookmarks to return per page, 5 to 100, default 20."),
      pagination_token: z
        .string()
        .optional()
        .describe("Pagination token (next_token) from a previous x_bookmarks response to fetch the next page."),
    },
    annotations: READ_ONLY,
    async handler(args: { max_results?: number; pagination_token?: string }, ctx) {
      const me = await xRequest(
        ctx,
        {
          url: `${API}/users/me`,
          query: { "user.fields": "username,name" },
        },
        "user",
      );
      const u = me.data?.data;
      if (!u?.id) throw new SocialOpsError("X returned no user for that request.", "not_found");
      const paginationToken = args.pagination_token?.trim() || undefined;
      const res = await xRequest(
        ctx,
        {
          url: `${API}/users/${u.id}/bookmarks`,
          query: {
            max_results: clampInt(args.max_results, 5, 100, 20),
            pagination_token: paginationToken,
            expansions: "author_id",
            "tweet.fields": "created_at,public_metrics,entities",
            "user.fields": "username,name",
          },
        },
        "user",
      );
      const users = new Map<string, { id: string; username?: string; name?: string }>();
      for (const user of (res.data?.includes?.users as Record<string, any>[] | undefined) ?? []) {
        if (user?.id) users.set(String(user.id), { id: String(user.id), username: user.username, name: user.name });
      }
      const bookmarks = ((res.data?.data as Record<string, any>[] | undefined) ?? []).map((t) => {
        const author = t.author_id ? users.get(String(t.author_id)) : undefined;
        const urls = ((t.entities?.urls as Record<string, any>[] | undefined) ?? [])
          .map((item) => item.expanded_url ?? item.url)
          .filter((item): item is string => typeof item === "string" && item.length > 0);
        return {
          id: t.id,
          url: author?.username ? `https://x.com/${author.username}/status/${t.id}` : `https://x.com/i/status/${t.id}`,
          created_at: t.created_at ?? null,
          author: author ?? (t.author_id ? { id: String(t.author_id) } : null),
          text: String(t.text ?? ""),
          urls,
          likes: t.public_metrics?.like_count ?? 0,
          reposts: t.public_metrics?.retweet_count ?? 0,
          replies: t.public_metrics?.reply_count ?? 0,
          quotes: t.public_metrics?.quote_count ?? 0,
          bookmarks: t.public_metrics?.bookmark_count ?? null,
          impressions: t.public_metrics?.impression_count ?? null,
        };
      });
      return {
        account: {
          id: u.id,
          username: u.username,
          name: u.name,
        },
        bookmarks,
        count: bookmarks.length,
        next_token: (res.data?.meta?.next_token as string | undefined) ?? null,
      };
    },
  },
  {
    name: "x_stage_post",
    title: "Stage an X post or thread",
    description:
      "Step 1 of 2, local only, nothing is posted. Validates one X post or a thread (280 weighted characters each, URLs count 23, hashtag count, dashes), saves a draft and returns draft_id, approval_hash and a preview. Publish later with publish_approved_draft after a human approves.",
    inputSchema: {
      text: z.string().optional().describe("A single post, at most 280 weighted characters. Use this or thread, not both."),
      thread: z
        .array(z.string())
        .optional()
        .describe("A thread: 2 to 25 posts in order, each at most 280 weighted characters. Each is posted as a reply to the one before."),
    },
    annotations: LOCAL_WRITE,
    async handler(args: XStageArgs, ctx) {
      return stageX(ctx, args);
    },
  },
];
