import { z } from "zod";
import { stageDraft, type Publisher, type StageResult } from "../approval.js";
import { SocialOpsError } from "../errors.js";
import { request } from "../http.js";
import { LOCAL_WRITE, READ_ONLY, type Ctx, type ToolDef } from "../types.js";
import { clampInt, truncate } from "../util.js";
import { lintOrThrow, requireEnv, round } from "./shared.js";

const PLATFORM = "X";
const API = "https://api.x.com/2";
const HINT = "Create an X developer app and generate an OAuth 2.0 user access token with tweet.read, tweet.write and users.read.";
export const MAX_THREAD = 25;

const userToken = (ctx: Ctx): string => requireEnv(ctx.env, PLATFORM, ["X_ACCESS_TOKEN"], HINT).X_ACCESS_TOKEN as string;

function readToken(ctx: Ctx): string {
  const t = ctx.env.X_ACCESS_TOKEN?.trim() || ctx.env.X_BEARER_TOKEN?.trim();
  if (!t) requireEnv(ctx.env, PLATFORM, ["X_ACCESS_TOKEN"], `${HINT} For read-only lookups X_BEARER_TOKEN also works.`);
  return t as string;
}

export interface XStageArgs {
  text?: string;
  thread?: string[];
}

export function stageX(ctx: Ctx, args: XStageArgs): StageResult {
  userToken(ctx);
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
    const auth = { Authorization: `Bearer ${userToken(ctx)}` };
    const ids: string[] = [];
    for (const text of tweets) {
      const body: Record<string, unknown> = { text };
      const parent = ids[ids.length - 1];
      if (parent) body.reply = { in_reply_to_tweet_id: parent };
      const res = await request(ctx, PLATFORM, { method: "POST", url: `${API}/tweets`, headers: auth, json: body });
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
      const auth = { Authorization: `Bearer ${readToken(ctx)}` };
      const handle = args.username?.replace(/^@/, "").trim();
      if (handle && !/^[A-Za-z0-9_]{1,15}$/.test(handle)) throw new SocialOpsError("That is not a valid X handle.", "bad_argument");
      if (!handle && !ctx.env.X_ACCESS_TOKEN?.trim()) {
        throw new SocialOpsError("Pass username when using app-only X_BEARER_TOKEN, or set X_ACCESS_TOKEN for your own account.", "bad_argument");
      }
      const fields = "public_metrics,created_at,description,verified";
      const user = await request(ctx, PLATFORM, {
        url: handle ? `${API}/users/by/username/${handle}` : `${API}/users/me`,
        query: { "user.fields": fields },
        headers: auth,
      });
      const u = user.data?.data;
      if (!u?.id) throw new SocialOpsError("X returned no user for that request.", "not_found");
      const timeline = await request(ctx, PLATFORM, {
        url: `${API}/users/${u.id}/tweets`,
        query: {
          max_results: clampInt(args.post_count, 5, 100, 10),
          "tweet.fields": "public_metrics,created_at",
          exclude: "retweets,replies",
        },
        headers: auth,
      });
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
