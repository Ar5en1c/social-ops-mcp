import { z } from "zod";
import { discardDraft, PUBLISH_PLATFORMS, publishApprovedDraft } from "./approval.js";
import { stageInstagram } from "./adapters/instagram.js";
import { stageLinkedIn } from "./adapters/linkedin.js";
import { stageX } from "./adapters/x.js";
import { stageYouTube } from "./adapters/youtube.js";
import { SocialOpsError } from "./errors.js";
import { lintCopy } from "./lint.js";
import { LOCAL_WRITE, READ_ONLY, REMOTE_WRITE, type ToolDef } from "./types.js";

interface GenericStageArgs {
  platform: (typeof PUBLISH_PLATFORMS)[number];
  text?: string;
  thread?: string[];
  first_comment?: string;
  media_type?: "IMAGE" | "REELS";
  media_url?: string;
  share_to_feed?: boolean;
  title?: string;
  video_path?: string;
  video_title?: string;
  tags?: string[];
  privacy_status?: "private" | "unlisted" | "public";
  allow_public?: boolean;
}

export const approvalTools: ToolDef[] = [
  {
    name: "stage_post",
    title: "Stage a post (step 1 of 2)",
    description:
      "Step 1 of 2 for publishing, local only, nothing is posted. Validates platform limits, lints the copy (dashes, length, hashtags), saves a draft in the local state directory and returns a short preview, a one-time draft_id and a SHA-256 approval_hash. Works for x, linkedin, instagram and youtube. Reddit is read-only and cannot be staged. Show the preview to the human, then call publish_approved_draft only after they approve.",
    inputSchema: {
      platform: z.enum(PUBLISH_PLATFORMS).describe("Where the post will go. reddit is not allowed, it is read-only."),
      text: z
        .string()
        .optional()
        .describe("Main copy: the X post, the LinkedIn post, the Instagram caption or the YouTube description."),
      thread: z.array(z.string()).optional().describe("X only: a thread of 2 to 25 posts instead of a single text."),
      first_comment: z.string().optional().describe("LinkedIn only: a comment published under the post right after it goes live."),
      media_type: z.enum(["IMAGE", "REELS"]).optional().describe("Instagram only: IMAGE or REELS."),
      media_url: z.string().optional().describe("Instagram only: public https URL of the image or video."),
      share_to_feed: z.boolean().optional().describe("Instagram Reels only: also show in the main feed, default true."),
      title: z.string().optional().describe("YouTube only: the video title, at most 100 characters."),
      video_path: z.string().optional().describe("YouTube or LinkedIn: path to the local video file (.mp4 for LinkedIn, max 200 MB)."),
      video_title: z.string().optional().describe("LinkedIn only: optional title for the attached video (requires video_path)."),
      tags: z.array(z.string()).optional().describe("YouTube only: search tags."),
      privacy_status: z
        .enum(["private", "unlisted", "public"])
        .optional()
        .describe("YouTube only: defaults to private. public also needs allow_public true."),
      allow_public: z.boolean().optional().describe("YouTube only: must be true to stage a public upload."),
    },
    annotations: LOCAL_WRITE,
    async handler(a: GenericStageArgs, ctx) {
      switch (a.platform) {
        case "x":
          return stageX(ctx, { text: a.text, thread: a.thread });
        case "linkedin":
          return stageLinkedIn(ctx, {
            text: a.text ?? "",
            first_comment: a.first_comment,
            video_path: a.video_path,
            video_title: a.video_title,
          });
        case "instagram":
          return stageInstagram(ctx, {
            caption: a.text,
            media_type: a.media_type as "IMAGE" | "REELS",
            media_url: a.media_url ?? "",
            share_to_feed: a.share_to_feed,
          });
        case "youtube":
          return stageYouTube(ctx, {
            video_path: a.video_path ?? "",
            title: a.title ?? "",
            description: a.text,
            tags: a.tags,
            privacy_status: a.privacy_status,
            allow_public: a.allow_public,
          });
        default:
          throw new SocialOpsError(`${String(a.platform)} cannot be staged. Reddit, Search Console and GitHub are read-only.`, "platform_not_writable");
      }
    },
  },
  {
    name: "publish_approved_draft",
    title: "Publish an approved draft (step 2 of 2)",
    description:
      "Step 2 of 2 and the only tool that can post anything. Publishes a staged draft after every gate passes: matching draft_id and exact approval_hash, confirm_human_approved true, not expired, not modified, not already published. Every attempt is written to a local audit log. Call it only after a human has seen the preview and said yes.",
    inputSchema: {
      draft_id: z.string().describe("The draft_id returned by a stage tool."),
      approval_hash: z.string().describe("The exact 64 character approval_hash returned when the draft was staged."),
      confirm_human_approved: z
        .boolean()
        .describe("Must be true, and only after a human has read the preview and explicitly approved this exact draft."),
    },
    annotations: REMOTE_WRITE,
    async handler(a: { draft_id: string; approval_hash: string; confirm_human_approved: boolean }, ctx) {
      return publishApprovedDraft(ctx, a);
    },
  },
  {
    name: "list_drafts",
    title: "List drafts",
    description:
      "Read-only, local. Lists staged, published, failed and discarded drafts from the local state directory with their preview and status. Approval hashes are never shown here, they are only handed out once when a draft is staged.",
    inputSchema: {
      status: z
        .enum(["staged", "publishing", "published", "failed", "discarded", "locked"])
        .optional()
        .describe("Only drafts in this state. Omit for all."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum number of drafts, newest first, default 20."),
    },
    annotations: { ...READ_ONLY, openWorldHint: false },
    async handler(a: { status?: string; limit?: number }, ctx) {
      const drafts = ctx.store
        .list()
        .filter((d) => !a.status || d.status === a.status)
        .slice(0, a.limit ?? 20);
      return {
        count: drafts.length,
        drafts: drafts.map((d) => ({
          draft_id: d.draft_id,
          platform: d.platform,
          status: d.status,
          created_at: d.created_at,
          expires_at: d.expires_at,
          published_at: d.published_at,
          preview: d.preview,
          result: d.result,
          error: d.error,
        })),
      };
    },
  },
  {
    name: "discard_draft",
    title: "Discard a draft",
    description:
      "Local only. Marks a staged draft as discarded so it can never be published. Drafts that already started publishing cannot be discarded.",
    inputSchema: {
      draft_id: z.string().describe("The draft_id to discard."),
    },
    annotations: LOCAL_WRITE,
    async handler(a: { draft_id: string }, ctx) {
      return discardDraft(ctx, a.draft_id);
    },
  },
  {
    name: "lint_copy",
    title: "Lint outbound copy",
    description:
      "Read-only, local, no network. Checks a piece of copy against a platform's length limit, hashtag cap and the dash rule (em and en dashes) and returns errors and warnings. The same checks run automatically when staging.",
    inputSchema: {
      text: z.string().describe("The copy to check."),
      target: z
        .enum(["x", "linkedin", "instagram", "youtube_title", "youtube_description"])
        .describe("Which limit set to apply."),
    },
    annotations: { ...READ_ONLY, openWorldHint: false },
    async handler(a: { text: string; target: "x" | "linkedin" | "instagram" | "youtube_title" | "youtube_description" }, ctx) {
      return lintCopy(a.text, a.target, { mode: ctx.settings.lintMode, allowEmpty: true });
    },
  },
];
