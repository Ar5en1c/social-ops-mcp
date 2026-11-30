import { z } from "zod";
import { stageDraft, type Publisher, type StageResult } from "../approval.js";
import { SocialOpsError } from "../errors.js";
import { request } from "../http.js";
import { LOCAL_WRITE, READ_ONLY, type Ctx, type ToolDef } from "../types.js";
import { clampInt, truncate } from "../util.js";
import { lintOrThrow, requireEnv, requireHttps } from "./shared.js";

const PLATFORM = "Instagram";
const HINT = "Use an Instagram Creator or Business account with a Graph API access token.";

function config(ctx: Ctx) {
  const e = requireEnv(ctx.env, PLATFORM, ["INSTAGRAM_ACCESS_TOKEN", "INSTAGRAM_USER_ID"], HINT);
  const host = ctx.env.INSTAGRAM_GRAPH_HOST?.trim() || "graph.facebook.com";
  const version = ctx.env.META_GRAPH_VERSION?.trim() || "v23.0";
  return {
    base: `https://${host}/${version}`,
    uid: e.INSTAGRAM_USER_ID as string,
    headers: { Authorization: `Bearer ${e.INSTAGRAM_ACCESS_TOKEN}` },
  };
}

async function get(ctx: Ctx, path: string, query: Record<string, string | number>) {
  const c = config(ctx);
  return request(ctx, PLATFORM, { url: `${c.base}/${path}`, query, headers: c.headers });
}

async function post(ctx: Ctx, path: string, form: Record<string, string>) {
  const c = config(ctx);
  return request(ctx, PLATFORM, { method: "POST", url: `${c.base}/${path}`, form, headers: c.headers });
}

export interface InstagramStageArgs {
  caption?: string;
  media_type: "IMAGE" | "REELS";
  media_url: string;
  share_to_feed?: boolean;
}

export function stageInstagram(ctx: Ctx, args: InstagramStageArgs): StageResult {
  config(ctx);
  if (args.media_type !== "IMAGE" && args.media_type !== "REELS") {
    throw new SocialOpsError("media_type must be IMAGE or REELS.", "bad_argument");
  }
  const mediaUrl = requireHttps(args.media_url ?? "", "media_url");
  const caption = args.caption ?? "";
  const warnings = lintOrThrow(ctx, [{ text: caption, target: "instagram", label: "caption", allowEmpty: true }]);
  const content = {
    media_type: args.media_type,
    media_url: mediaUrl,
    caption,
    share_to_feed: args.media_type === "REELS" ? args.share_to_feed !== false : undefined,
  };
  const preview = [
    `Instagram ${args.media_type === "REELS" ? "Reel" : "image post"}`,
    `Media: ${mediaUrl}`,
    caption ? `Caption: ${truncate(caption, 300)}` : "Caption: (none)",
  ].join("\n");
  return stageDraft(ctx, { platform: "instagram", content, preview, warnings });
}

export const instagramPublisher: Publisher = {
  platform: "instagram",
  async publish(ctx, draft, progress) {
    const c = draft.content as unknown as Required<Pick<InstagramStageArgs, "media_type" | "media_url" | "caption">> & {
      share_to_feed?: boolean;
    };
    const { uid } = config(ctx);
    const form: Record<string, string> = { caption: c.caption };
    if (c.media_type === "REELS") {
      form.media_type = "REELS";
      form.video_url = c.media_url;
      form.share_to_feed = c.share_to_feed === false ? "false" : "true";
    } else {
      form.image_url = c.media_url;
    }
    const container = await post(ctx, `${uid}/media`, form);
    const containerId = container.data?.id as string | undefined;
    if (!containerId) throw new Error("Instagram returned no container id.");
    // Recorded before media_publish so a crash after publishing can never lead to a second post.
    progress({ container_id: containerId });

    const deadline = ctx.now().getTime() + 10 * 60_000;
    for (;;) {
      const s = await get(ctx, containerId, { fields: "status_code,status" });
      const code = s.data?.status_code as string | undefined;
      if (code === "FINISHED") break;
      if (code === "ERROR" || code === "EXPIRED") {
        throw new Error(`container ${containerId} ended as ${code}: ${s.data?.status ?? "no detail"}`);
      }
      if (ctx.now().getTime() > deadline) throw new Error(`container ${containerId} still ${code ?? "unknown"} after 10 minutes`);
      await ctx.sleep(5000);
    }
    const published = await post(ctx, `${uid}/media_publish`, { creation_id: containerId });
    const mediaId = published.data?.id as string | undefined;
    if (!mediaId) throw new Error("Instagram returned no media id after media_publish.");
    let permalink: string | undefined;
    try {
      permalink = (await get(ctx, mediaId, { fields: "permalink" })).data?.permalink;
    } catch {
      /* the post is live, the permalink is a nicety */
    }
    return { media_id: mediaId, container_id: containerId, permalink };
  },
};

export const instagramTools: ToolDef[] = [
  {
    name: "instagram_account_stats",
    title: "Instagram account stats",
    description:
      "Read-only. Instagram Graph API for your Creator or Business account: followers, media count, recent posts with likes, comments and reach, and the content publishing quota (how many API posts you have used in the rolling 24 hours).",
    inputSchema: {
      media_limit: z.number().int().min(1).max(25).optional().describe("How many recent posts to include, default 10."),
      include_reach: z
        .boolean()
        .optional()
        .describe("Fetch reach per post with one extra call each, default true. Set false to save API calls."),
    },
    annotations: READ_ONLY,
    async handler(args: { media_limit?: number; include_reach?: boolean }, ctx) {
      const { uid } = config(ctx);
      const limit = clampInt(args.media_limit, 1, 25, 10);
      const [profile, media, quota] = await Promise.all([
        get(ctx, uid, { fields: "username,name,followers_count,follows_count,media_count" }),
        get(ctx, `${uid}/media`, { fields: "id,caption,media_type,permalink,timestamp,like_count,comments_count", limit }),
        get(ctx, `${uid}/content_publishing_limit`, { fields: "quota_usage,config" }).catch((e: unknown) => ({
          data: { error: e instanceof Error ? e.message : String(e) },
        })),
      ]);
      const posts = ((media.data?.data as Record<string, any>[] | undefined) ?? []).map((m) => ({
        id: m.id,
        type: m.media_type,
        posted_at: m.timestamp,
        permalink: m.permalink,
        caption: truncate(String(m.caption ?? ""), 120),
        likes: m.like_count ?? null,
        comments: m.comments_count ?? null,
        reach: undefined as number | null | undefined,
      }));
      if (args.include_reach !== false) {
        await Promise.all(
          posts.map(async (p) => {
            try {
              const r = await get(ctx, `${p.id}/insights`, { metric: "reach" });
              p.reach = r.data?.data?.[0]?.values?.[0]?.value ?? null;
            } catch {
              p.reach = null;
            }
          }),
        );
      }
      const q = (quota.data?.data as Record<string, any>[] | undefined)?.[0];
      return {
        account: {
          username: profile.data?.username,
          name: profile.data?.name,
          followers: profile.data?.followers_count,
          following: profile.data?.follows_count,
          media_count: profile.data?.media_count,
        },
        recent_posts: posts,
        content_publishing_limit: q
          ? {
              used: q.quota_usage ?? 0,
              total: q.config?.quota_total ?? null,
              window_seconds: q.config?.quota_duration ?? null,
            }
          : { unavailable: (quota.data as { error?: string }).error ?? "no quota data returned" },
      };
    },
  },
  {
    name: "instagram_stage_post",
    title: "Stage an Instagram post",
    description:
      "Step 1 of 2, local only, nothing is posted. Validates an Instagram image or Reel (public https media URL, caption length, hashtag count), saves a draft and returns draft_id, approval_hash and a preview. Publish later with publish_approved_draft after a human approves.",
    inputSchema: {
      media_type: z.enum(["IMAGE", "REELS"]).describe("IMAGE for a photo post, REELS for a short video."),
      media_url: z
        .string()
        .describe("Public https URL of the image or video. Instagram downloads it from there, local file paths do not work."),
      caption: z.string().optional().describe("Caption, at most 2200 characters and 30 hashtags. Optional."),
      share_to_feed: z.boolean().optional().describe("Reels only: also show the Reel in the main feed, default true."),
    },
    annotations: LOCAL_WRITE,
    async handler(args: InstagramStageArgs, ctx) {
      return stageInstagram(ctx, args);
    },
  },
];
