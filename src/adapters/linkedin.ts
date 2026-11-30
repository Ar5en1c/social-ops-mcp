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
  "LinkedIn-Version": ctx.env.LINKEDIN_API_VERSION?.trim() || "202511",
  "X-Restli-Protocol-Version": "2.0.0",
});

export interface LinkedInStageArgs {
  text: string;
  first_comment?: string;
}

export function stageLinkedIn(ctx: Ctx, args: LinkedInStageArgs): StageResult {
  token(ctx);
  const text = args.text ?? "";
  const comment = args.first_comment?.trim() ? args.first_comment : undefined;
  const entries = [{ text, target: "linkedin" as const, label: "post" }];
  if (comment) {
    if (Array.from(comment).length > FIRST_COMMENT_LIMIT) {
      throw new SocialOpsError(`Not staged. first_comment is over the ${FIRST_COMMENT_LIMIT} character limit.`, "lint_failed");
    }
    entries.push({ text: comment, target: "linkedin", label: "first comment" });
  }
  const warnings = lintOrThrow(ctx, entries);
  const content = { text, first_comment: comment };
  const preview = [
    "LinkedIn post (public)",
    truncate(text, 600),
    comment ? `First comment: ${truncate(comment, 300)}` : "First comment: (none)",
  ].join("\n");
  return stageDraft(ctx, { platform: "linkedin", content, preview, warnings });
}

export const linkedinPublisher: Publisher = {
  platform: "linkedin",
  async publish(ctx, draft, progress) {
    const c = draft.content as unknown as LinkedInStageArgs;
    const author = await authorUrn(ctx);
    const created = await request(ctx, PLATFORM, {
      method: "POST",
      url: `${API}/rest/posts`,
      headers: restHeaders(ctx),
      json: {
        author,
        commentary: escapeLinkedInText(c.text),
        visibility: "PUBLIC",
        distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
        lifecycleState: "PUBLISHED",
        isReshareDisabledByAuthor: false,
      },
    });
    const postUrn = created.headers.get("x-restli-id") ?? (created.data?.id as string | undefined);
    if (!postUrn) throw new Error("LinkedIn created the post but returned no post id.");
    progress({ post_urn: postUrn });
    const result: Record<string, unknown> = { post_urn: postUrn, url: `https://www.linkedin.com/feed/update/${postUrn}/` };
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
        api_version: ctx.env.LINKEDIN_API_VERSION?.trim() || "202511",
      };
    },
  },
  {
    name: "linkedin_stage_post",
    title: "Stage a LinkedIn post",
    description:
      "Step 1 of 2, local only, nothing is posted. Validates a LinkedIn text post (3000 characters, hashtag count, dashes) and an optional first comment that is published right after the post. Saves a draft and returns draft_id, approval_hash and a preview. Publish later with publish_approved_draft after a human approves.",
    inputSchema: {
      text: z.string().describe("The post text, at most 3000 characters."),
      first_comment: z
        .string()
        .optional()
        .describe("Optional comment to publish under the post right after it goes live, at most 1250 characters. Handy for links."),
    },
    annotations: LOCAL_WRITE,
    async handler(args: LinkedInStageArgs, ctx) {
      return stageLinkedIn(ctx, args);
    },
  },
];
