import { createReadStream, statSync } from "node:fs";
import { extname, isAbsolute, resolve } from "node:path";
import { Readable } from "node:stream";
import { z } from "zod";
import { stageDraft, type Publisher, type StageResult } from "../approval.js";
import { SocialOpsError } from "../errors.js";
import { request } from "../http.js";
import { LOCAL_WRITE, READ_ONLY, type Ctx, type ToolDef } from "../types.js";
import { clampInt, daysBefore, isoDate, truncate } from "../util.js";
import { googleAccessToken } from "./google-auth.js";
import { lintOrThrow } from "./shared.js";

const PLATFORM = "YouTube";
const DATA = "https://www.googleapis.com/youtube/v3";
const VIDEO_EXT = new Set([".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi", ".mpeg", ".mpg"]);

const token = (ctx: Ctx) =>
  googleAccessToken(ctx, { platform: PLATFORM, accessEnv: "YOUTUBE_ACCESS_TOKEN", refreshEnv: "YOUTUBE_REFRESH_TOKEN" });

async function yt(ctx: Ctx, path: string, query: Record<string, string | number | undefined>) {
  return request(ctx, PLATFORM, {
    url: `${DATA}${path}`,
    query,
    headers: { Authorization: `Bearer ${await token(ctx)}` },
  });
}

export interface YouTubeStageArgs {
  video_path: string;
  title: string;
  description?: string;
  tags?: string[];
  privacy_status?: "private" | "unlisted" | "public";
  allow_public?: boolean;
  category_id?: string;
  made_for_kids?: boolean;
}

export function stageYouTube(ctx: Ctx, args: YouTubeStageArgs): StageResult {
  if (!args.video_path || !args.title) {
    throw new SocialOpsError("YouTube needs video_path and title.", "missing_argument");
  }
  // Credentials are checked at stage time so nobody approves a draft that cannot be published.
  if (!ctx.env.YOUTUBE_ACCESS_TOKEN && !(ctx.env.YOUTUBE_REFRESH_TOKEN && ctx.env.GOOGLE_CLIENT_ID && ctx.env.GOOGLE_CLIENT_SECRET)) {
    throw new SocialOpsError(
      "YouTube is not configured. Missing: YOUTUBE_ACCESS_TOKEN, or GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET + YOUTUBE_REFRESH_TOKEN. See SETUP.md for the exact steps.",
      "missing_config",
    );
  }
  const privacy = args.privacy_status ?? "private";
  if (privacy === "public" && args.allow_public !== true) {
    throw new SocialOpsError(
      "Refusing a public upload. YouTube drafts are private by default. To go public, pass privacy_status \"public\" together with allow_public true, and only if the human asked for it.",
      "public_not_allowed",
    );
  }
  const path = isAbsolute(args.video_path) ? args.video_path : resolve(args.video_path);
  let stat;
  try {
    stat = statSync(path);
  } catch {
    throw new SocialOpsError(`Video file not found: ${path}`, "file_not_found");
  }
  if (!stat.isFile() || stat.size === 0) throw new SocialOpsError(`Not a non-empty file: ${path}`, "bad_file");
  if (!VIDEO_EXT.has(extname(path).toLowerCase())) {
    throw new SocialOpsError(`Unsupported video type ${extname(path) || "(none)"}. Use one of: ${[...VIDEO_EXT].join(", ")}.`, "bad_file");
  }
  const description = args.description ?? "";
  const tags = args.tags ?? [];
  if (/[<>]/.test(args.title) || /[<>]/.test(description)) {
    throw new SocialOpsError("YouTube rejects the characters < and > in titles and descriptions.", "bad_text");
  }
  if (tags.join(",").length > 500) throw new SocialOpsError("Tags total more than 500 characters.", "bad_text");

  const warnings = lintOrThrow(ctx, [
    { text: args.title, target: "youtube_title", label: "title" },
    { text: description, target: "youtube_description", label: "description", allowEmpty: true },
  ]);
  if (privacy === "public") warnings.push("This draft will be PUBLIC when published.");

  const content = {
    video_path: path,
    file_size: stat.size,
    file_mtime_ms: Math.trunc(stat.mtimeMs),
    title: args.title,
    description,
    tags,
    privacy_status: privacy,
    allow_public: args.allow_public === true,
    category_id: args.category_id ?? "22",
    made_for_kids: args.made_for_kids === true,
  };
  const preview = [
    `YouTube upload (${privacy.toUpperCase()})`,
    `Title: ${args.title}`,
    `File: ${path} (${(stat.size / 1_048_576).toFixed(1)} MB)`,
    description ? `Description: ${truncate(description, 200)}` : "Description: (none)",
    tags.length ? `Tags: ${tags.join(", ")}` : "Tags: (none)",
  ].join("\n");
  return stageDraft(ctx, { platform: "youtube", content, preview, warnings });
}

export const youtubePublisher: Publisher = {
  platform: "youtube",
  revalidate(content) {
    const c = content as Record<string, string | number | boolean>;
    if (c.privacy_status === "public" && c.allow_public !== true) {
      throw new Error("a public upload needs the explicit public override that was never given.");
    }
    let stat;
    try {
      stat = statSync(String(c.video_path));
    } catch {
      throw new Error(`the video file is gone: ${c.video_path}`);
    }
    if (stat.size !== c.file_size || Math.trunc(stat.mtimeMs) !== c.file_mtime_ms) {
      throw new Error("the video file changed after staging. Stage the draft again.");
    }
  },
  async publish(ctx, draft, progress) {
    const c = draft.content as Record<string, string | number | boolean | string[]>;
    const auth = { Authorization: `Bearer ${await token(ctx)}` };
    const init = await request(ctx, PLATFORM, {
      method: "POST",
      url: "https://www.googleapis.com/upload/youtube/v3/videos",
      query: { uploadType: "resumable", part: "snippet,status" },
      headers: { ...auth, "X-Upload-Content-Length": String(c.file_size), "X-Upload-Content-Type": "video/*" },
      json: {
        snippet: { title: c.title, description: c.description, tags: c.tags, categoryId: c.category_id },
        status: { privacyStatus: c.privacy_status, selfDeclaredMadeForKids: c.made_for_kids },
      },
    });
    const location = init.headers.get("location");
    if (!location) throw new Error("YouTube did not return a resumable upload URL.");
    progress({ upload_session_opened: true });
    const body = Readable.toWeb(createReadStream(String(c.video_path))) as unknown as BodyInit;
    const done = await request(ctx, PLATFORM, {
      method: "PUT",
      url: location,
      headers: { ...auth, "Content-Length": String(c.file_size), "Content-Type": "video/*" },
      body,
      timeoutMs: 60 * 60_000,
    });
    const id = done.data?.id as string | undefined;
    if (!id) throw new Error("Upload finished but YouTube returned no video id.");
    return {
      video_id: id,
      url: `https://youtu.be/${id}`,
      privacy_status: done.data?.status?.privacyStatus ?? c.privacy_status,
    };
  },
};

const stageShape = {
  video_path: z.string().describe("Path to the local video file to upload (mp4, mov, webm and similar)."),
  title: z.string().describe("Video title, at most 100 characters, no angle brackets."),
  description: z.string().optional().describe("Video description, at most 5000 bytes. Optional."),
  tags: z.array(z.string()).optional().describe("Search tags, 500 characters in total at most. Optional."),
  privacy_status: z
    .enum(["private", "unlisted", "public"])
    .optional()
    .describe("Visibility after upload. Defaults to private. public also needs allow_public true."),
  allow_public: z
    .boolean()
    .optional()
    .describe("Must be true to stage a public upload. Leave unset unless the human explicitly asked to publish publicly."),
  category_id: z.string().optional().describe("YouTube category id, default 22 (People and Blogs)."),
  made_for_kids: z.boolean().optional().describe("Whether the video is made for kids, default false."),
};

export const youtubeTools: ToolDef[] = [
  {
    name: "youtube_channel_stats",
    title: "YouTube channel stats",
    description:
      "Read-only. Your own YouTube channel: subscriber and view totals, your most recent uploads with views, likes, comments and privacy, and an optional YouTube Analytics summary (views, watch minutes, average view duration, subscribers gained and lost).",
    inputSchema: {
      max_videos: z.number().int().min(1).max(25).optional().describe("How many recent uploads to include, default 10."),
      analytics_days: z
        .number()
        .int()
        .min(0)
        .max(365)
        .optional()
        .describe("Days of YouTube Analytics to summarise, default 28. Use 0 to skip the Analytics call."),
    },
    annotations: READ_ONLY,
    async handler(args: { max_videos?: number; analytics_days?: number }, ctx) {
      const max = clampInt(args.max_videos, 1, 25, 10);
      const days = clampInt(args.analytics_days, 0, 365, 28);
      const ch = await yt(ctx, "/channels", { part: "snippet,statistics,contentDetails", mine: "true" });
      const channel = ch.data?.items?.[0];
      if (!channel) throw new SocialOpsError("The token has no YouTube channel attached.", "no_channel");
      const uploads = channel.contentDetails?.relatedPlaylists?.uploads as string | undefined;
      let videos: Record<string, unknown>[] = [];
      if (uploads) {
        const items = await yt(ctx, "/playlistItems", { part: "contentDetails", playlistId: uploads, maxResults: max });
        const ids = ((items.data?.items as { contentDetails?: { videoId?: string } }[] | undefined) ?? [])
          .map((i) => i.contentDetails?.videoId)
          .filter((x): x is string => Boolean(x));
        if (ids.length) {
          const vids = await yt(ctx, "/videos", { part: "snippet,statistics,status", id: ids.join(",") });
          videos = ((vids.data?.items as Record<string, any>[] | undefined) ?? []).map((v) => ({
            video_id: v.id,
            title: v.snippet?.title,
            published_at: v.snippet?.publishedAt,
            privacy: v.status?.privacyStatus,
            views: Number(v.statistics?.viewCount ?? 0),
            likes: Number(v.statistics?.likeCount ?? 0),
            comments: Number(v.statistics?.commentCount ?? 0),
          }));
        }
      }
      let analytics: Record<string, unknown> | undefined;
      let analytics_error: string | undefined;
      if (days > 0) {
        try {
          const end = daysBefore(ctx.now(), 1);
          const res = await request(ctx, PLATFORM, {
            url: "https://youtubeanalytics.googleapis.com/v2/reports",
            query: {
              ids: "channel==MINE",
              startDate: isoDate(daysBefore(end, days - 1)),
              endDate: isoDate(end),
              metrics: "views,estimatedMinutesWatched,averageViewDuration,subscribersGained,subscribersLost,likes,comments,shares",
            },
            headers: { Authorization: `Bearer ${await token(ctx)}` },
          });
          const names = ((res.data?.columnHeaders as { name: string }[] | undefined) ?? []).map((h) => h.name);
          const row = (res.data?.rows as number[][] | undefined)?.[0] ?? [];
          analytics = { days, ...Object.fromEntries(names.map((n, i) => [n, row[i] ?? 0])) };
        } catch (err) {
          analytics_error = `${err instanceof Error ? err.message : String(err)} (add the yt-analytics.readonly scope, or pass analytics_days 0)`;
        }
      }
      return {
        channel: {
          id: channel.id,
          title: channel.snippet?.title,
          subscribers: channel.statistics?.hiddenSubscriberCount ? null : Number(channel.statistics?.subscriberCount ?? 0),
          total_views: Number(channel.statistics?.viewCount ?? 0),
          video_count: Number(channel.statistics?.videoCount ?? 0),
        },
        recent_videos: videos,
        analytics,
        analytics_error,
      };
    },
  },
  {
    name: "youtube_stage_draft",
    title: "Stage a YouTube upload",
    description:
      "Step 1 of 2, local only, nothing is uploaded. Validates a video upload (file, title, description, tags), saves a draft and returns draft_id, approval_hash and a preview. Visibility defaults to private and never becomes public unless allow_public is set. Publish later with publish_approved_draft after a human approves.",
    inputSchema: stageShape,
    annotations: LOCAL_WRITE,
    async handler(args: YouTubeStageArgs, ctx) {
      return stageYouTube(ctx, args);
    },
  },
];
