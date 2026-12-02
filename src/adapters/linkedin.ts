import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { extname, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { stageDraft, type Publisher, type StageResult } from "../approval.js";
import { SocialOpsError } from "../errors.js";
import { request } from "../http.js";
import { LOCAL_WRITE, READ_ONLY, type Ctx, type ToolDef } from "../types.js";
import { truncate } from "../util.js";
import { lintOrThrow, requireEnv } from "./shared.js";

const PLATFORM = "LinkedIn";
const API = "https://api.linkedin.com";
const HINT = "Create a LinkedIn app, add Sign In with LinkedIn using OpenID Connect and Share on LinkedIn, then generate a member access token.";
export const FIRST_COMMENT_LIMIT = 1250;
export const MAX_LINKEDIN_VIDEO_BYTES = 200 * 1024 * 1024;

function hashFileSha256(path: string): string {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

function readByteSlice(path: string, firstByte: number, lastByte: number): Uint8Array {
  const length = lastByte - firstByte + 1;
  const buf = Buffer.allocUnsafe(length);
  const fd = openSync(path, "r");
  try {
    let offset = 0;
    while (offset < length) {
      const n = readSync(fd, buf, offset, length - offset, firstByte + offset);
      if (n === 0) throw new Error(`Unexpected EOF reading video slice [${firstByte}, ${lastByte}] from ${path}.`);
      offset += n;
    }
  } finally {
    closeSync(fd);
  }
  return new Uint8Array(buf);
}

function token(ctx: Ctx): string {
  return requireEnv(ctx.env, PLATFORM, ["LINKEDIN_ACCESS_TOKEN"], HINT).LINKEDIN_ACCESS_TOKEN as string;
}

/**
 * LinkedIn's "little text" format treats these characters as markup, and silently truncates
 * the post at an unescaped one. Hashtags (#) are left alone so they render as hashtags.
 */
export function escapeLinkedInText(text: string): string {
  return text.replace(/[\\|{}@[\]()<>*_~]/g, (ch) => `\\${ch}`);
}

async function authorUrn(ctx: Ctx): Promise<string> {
  const explicit = ctx.env.LINKEDIN_AUTHOR_URN?.trim();
  if (explicit) return explicit;
  const me = await request(ctx, PLATFORM, {
    url: `${API}/v2/userinfo`,
    headers: { Authorization: `Bearer ${token(ctx)}` },
  });
  const sub = me.data?.sub as string | undefined;
  if (!sub) throw new SocialOpsError("LinkedIn userinfo returned no member id. Does the token have the openid and profile scopes?", "no_member");
  return `urn:li:person:${sub}`;
}

const restHeaders = (ctx: Ctx) => ({
  Authorization: `Bearer ${token(ctx)}`,
  "LinkedIn-Version": ctx.env.LINKEDIN_API_VERSION?.trim() || "202611",
  "X-Restli-Protocol-Version": "2.0.0",
});

export interface LinkedInStageArgs {
  text: string;
  first_comment?: string;
  video_path?: string;
  video_title?: string;
}

interface LinkedInDraftContent {
  text: string;
  first_comment?: string;
  video_path?: string;
  video_title?: string;
  video_file_size?: number;
  video_sha256?: string;
}

interface LinkedInUploadInstruction {
  uploadUrl: string;
  firstByte: number;
  lastByte: number;
}

export function stageLinkedIn(ctx: Ctx, args: LinkedInStageArgs): StageResult {
  token(ctx);
  const text = args.text ?? "";
  const comment = args.first_comment?.trim() ? args.first_comment : undefined;
  const rawVideoPath = args.video_path?.trim();
  const videoTitle = args.video_title?.trim() || undefined;
  if (videoTitle && !rawVideoPath) {
    throw new SocialOpsError("video_title requires video_path.", "bad_argument");
  }

  let videoMeta: { video_path: string; video_file_size: number; video_sha256: string; video_title?: string } | undefined;
  if (rawVideoPath) {
    const resolved = isAbsolute(rawVideoPath) ? rawVideoPath : resolve(rawVideoPath);
    let stat;
    try {
      stat = statSync(resolved);
    } catch {
      throw new SocialOpsError(`Video file not found: ${resolved}`, "file_not_found");
    }
    if (!stat.isFile() || stat.size <= 0) {
      throw new SocialOpsError(`Not a non-empty regular file: ${resolved}`, "bad_file");
    }
    if (extname(resolved).toLowerCase() !== ".mp4") {
      throw new SocialOpsError(`Unsupported LinkedIn video type ${extname(resolved) || "(none)"}. Expected a .mp4 file.`, "bad_file");
    }
    if (stat.size > MAX_LINKEDIN_VIDEO_BYTES) {
      throw new SocialOpsError(
        `Video file exceeds LinkedIn's 200 MB limit (${(stat.size / 1_048_576).toFixed(1)} MB).`,
        "bad_file",
      );
    }
    videoMeta = {
      video_path: resolved,
      video_file_size: stat.size,
      video_sha256: hashFileSha256(resolved),
      ...(videoTitle ? { video_title: videoTitle } : {}),
    };
  }

  const entries = [{ text, target: "linkedin" as const, label: "post" }];
  if (comment) {
    if (Array.from(comment).length > FIRST_COMMENT_LIMIT) {
      throw new SocialOpsError(`Not staged. first_comment is over the ${FIRST_COMMENT_LIMIT} character limit.`, "lint_failed");
    }
    entries.push({ text: comment, target: "linkedin", label: "first comment" });
  }
  const warnings = lintOrThrow(ctx, entries);
  const content: Record<string, unknown> = {
    text,
    first_comment: comment,
    ...videoMeta,
  };
  const preview = [
    videoMeta ? "LinkedIn video post (public)" : "LinkedIn post (public)",
    truncate(text, 600),
    ...(videoMeta
      ? [
          `Video: ${videoMeta.video_path} (${(videoMeta.video_file_size / 1_048_576).toFixed(2)} MB)`,
          ...(videoMeta.video_title ? [`Video title: ${videoMeta.video_title}`] : []),
        ]
      : []),
    comment ? `First comment: ${truncate(comment, 300)}` : "First comment: (none)",
  ].join("\n");
  return stageDraft(ctx, { platform: "linkedin", content, preview, warnings });
}

export const linkedinPublisher: Publisher = {
  platform: "linkedin",
  revalidate(content) {
    const c = content as unknown as LinkedInDraftContent;
    if (!c.video_path) return;
    let stat;
    try {
      stat = statSync(c.video_path);
    } catch {
      throw new Error(`the video file is gone: ${c.video_path}`);
    }
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_LINKEDIN_VIDEO_BYTES) {
      throw new Error(`the video file is invalid or over 200 MB: ${c.video_path}`);
    }
    if (stat.size !== c.video_file_size || hashFileSha256(c.video_path) !== c.video_sha256) {
      throw new Error("the video file changed after staging. Stage the draft again.");
    }
  },
  async publish(ctx, draft, progress) {
    const c = draft.content as unknown as LinkedInDraftContent;
    const author = await authorUrn(ctx);
    let videoUrn: string | undefined;

    if (c.video_path) {
      const fileSizeBytes = c.video_file_size as number;
      const init = await request(ctx, PLATFORM, {
        method: "POST",
        url: `${API}/rest/videos`,
        query: { action: "initializeUpload" },
        headers: restHeaders(ctx),
        json: {
          initializeUploadRequest: {
            owner: author,
            fileSizeBytes,
            uploadCaptions: false,
            uploadThumbnail: false,
          },
        },
      });
      videoUrn = init.data?.value?.video as string | undefined;
      const instructions = init.data?.value?.uploadInstructions as LinkedInUploadInstruction[] | undefined;
      const uploadToken = typeof init.data?.value?.uploadToken === "string" ? init.data.value.uploadToken : "";
      if (!videoUrn || !Array.isArray(instructions) || instructions.length === 0) {
        throw new Error("LinkedIn initializeUpload did not return a video URN and uploadInstructions.");
      }
      progress({ video_urn: videoUrn });

      const etags: string[] = [];
      for (const part of instructions) {
        if (
          typeof part.uploadUrl !== "string" ||
          !Number.isInteger(part.firstByte) ||
          !Number.isInteger(part.lastByte) ||
          part.firstByte < 0 ||
          part.lastByte < part.firstByte ||
          part.lastByte >= fileSizeBytes
        ) {
          throw new Error("LinkedIn returned invalid video uploadInstructions.");
        }
        const chunk = readByteSlice(c.video_path, part.firstByte, part.lastByte);
        const putRes = await request(ctx, PLATFORM, {
          method: "PUT",
          url: part.uploadUrl,
          headers: { "Content-Type": "application/octet-stream" },
          body: chunk as unknown as BodyInit,
          timeoutMs: 10 * 60_000,
        });
        const etag = putRes.headers.get("etag");
        if (!etag) {
          throw new Error("LinkedIn video part upload succeeded without an ETag header.");
        }
        etags.push(etag);
      }

      await request(ctx, PLATFORM, {
        method: "POST",
        url: `${API}/rest/videos`,
        query: { action: "finalizeUpload" },
        headers: restHeaders(ctx),
        json: {
          finalizeUploadRequest: {
            video: videoUrn,
            uploadToken,
            uploadedPartIds: etags,
          },
        },
      });
      progress({ video_urn: videoUrn, video_finalized: true });
    }

    const postBody: Record<string, unknown> = {
      author,
      commentary: escapeLinkedInText(c.text),
      visibility: "PUBLIC",
      distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
      lifecycleState: "PUBLISHED",
      isReshareDisabledByAuthor: false,
      ...(videoUrn
        ? {
            content: {
              media: {
                id: videoUrn,
                ...(c.video_title ? { title: c.video_title } : {}),
              },
            },
          }
        : {}),
    };

    const created = await request(ctx, PLATFORM, {
      method: "POST",
      url: `${API}/rest/posts`,
      headers: restHeaders(ctx),
      json: postBody,
    });
    const postUrn = created.headers.get("x-restli-id") ?? (created.data?.id as string | undefined);
    if (!postUrn) throw new Error("LinkedIn created the post but returned no post id.");
    progress({ post_urn: postUrn });
    const result: Record<string, unknown> = {
      post_urn: postUrn,
      url: `https://www.linkedin.com/feed/update/${postUrn}/`,
      ...(videoUrn ? { video_urn: videoUrn } : {}),
    };
    if (c.first_comment) {
      try {
        await request(ctx, PLATFORM, {
          method: "POST",
          url: `${API}/rest/socialActions/${encodeURIComponent(postUrn)}/comments`,
          headers: restHeaders(ctx),
          json: { actor: author, object: postUrn, message: { text: escapeLinkedInText(c.first_comment) } },
        });
        result.first_comment_posted = true;
      } catch (err) {
        // The post is already live. Report the comment problem instead of failing the whole publish.
        result.first_comment_posted = false;
        result.first_comment_error = err instanceof Error ? err.message : String(err);
      }
    }
    return result;
  },
};

export const linkedinTools: ToolDef[] = [
  {
    name: "linkedin_profile_info",
    title: "LinkedIn profile info",
    description:
      "Read-only. Shows which LinkedIn member the access token belongs to (name, member id, locale) and the author URN that posts will use. Useful to check the connection before staging a post.",
    inputSchema: {},
    annotations: READ_ONLY,
    async handler(_args: Record<string, never>, ctx) {
      const me = await request(ctx, PLATFORM, {
        url: `${API}/v2/userinfo`,
        headers: { Authorization: `Bearer ${token(ctx)}` },
      });
      const sub = me.data?.sub as string | undefined;
      return {
        name: me.data?.name,
        member_id: sub,
        locale: me.data?.locale,
        picture: me.data?.picture,
        author_urn: ctx.env.LINKEDIN_AUTHOR_URN?.trim() || (sub ? `urn:li:person:${sub}` : undefined),
        author_urn_source: ctx.env.LINKEDIN_AUTHOR_URN?.trim() ? "LINKEDIN_AUTHOR_URN" : "token owner",
        api_version: ctx.env.LINKEDIN_API_VERSION?.trim() || "202611",
      };
    },
  },
  {
    name: "linkedin_stage_post",
    title: "Stage a LinkedIn post",
    description:
      "Step 1 of 2, local only, nothing is posted. Validates a LinkedIn text or .mp4 video post (3000 characters, hashtag count, dashes, up to 200 MB video with SHA-256 tamper check) and an optional first comment that is published right after the post. Saves a draft and returns draft_id, approval_hash and a preview. Publish later with publish_approved_draft after a human approves.",
    inputSchema: {
      text: z.string().describe("The post text, at most 3000 characters."),
      first_comment: z
        .string()
        .optional()
        .describe("Optional comment to publish under the post right after it goes live, at most 1250 characters. Handy for links."),
      video_path: z
        .string()
        .optional()
        .describe("Optional local path to an .mp4 video file (max 200 MB) to upload via the LinkedIn Videos API."),
      video_title: z
        .string()
        .optional()
        .describe("Optional title for the attached LinkedIn video (requires video_path)."),
    },
    annotations: LOCAL_WRITE,
    async handler(args: LinkedInStageArgs, ctx) {
      return stageLinkedIn(ctx, args);
    },
  },
];
