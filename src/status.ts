import { z } from "zod";
import { PUBLISH_PLATFORMS } from "./approval.js";
import { READ_ONLY, type Env, type ToolDef } from "./types.js";

interface PlatformSpec {
  id: string;
  name: string;
  /** Any one group with every var set unlocks reading. */
  read: string[][];
  /** Any one group with every var set unlocks staging and publishing. null means never. */
  write: string[][] | null;
  /** Other env vars of this platform worth listing. */
  other?: string[];
  tokenOptional?: boolean;
  note: string;
}

const GOOGLE = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"];

export const PLATFORMS: PlatformSpec[] = [
  {
    id: "gsc",
    name: "Google Search Console",
    read: [["GSC_ACCESS_TOKEN"], [...GOOGLE, "GSC_REFRESH_TOKEN"]],
    write: null,
    other: ["GSC_SITE_URL"],
    note: "Read-only. Scope: webmasters.readonly.",
  },
  {
    id: "youtube",
    name: "YouTube",
    read: [["YOUTUBE_ACCESS_TOKEN"], [...GOOGLE, "YOUTUBE_REFRESH_TOKEN"]],
    write: [["YOUTUBE_ACCESS_TOKEN"], [...GOOGLE, "YOUTUBE_REFRESH_TOKEN"]],
    note: "Stats plus private or unlisted upload drafts. Upload needs the youtube.upload scope.",
  },
  {
    id: "instagram",
    name: "Instagram",
    read: [["INSTAGRAM_ACCESS_TOKEN", "INSTAGRAM_USER_ID"]],
    write: [["INSTAGRAM_ACCESS_TOKEN", "INSTAGRAM_USER_ID"]],
    other: ["INSTAGRAM_GRAPH_HOST", "META_GRAPH_VERSION"],
    note: "Creator or Business account. Image and Reel publishing through the Graph API.",
  },
  {
    id: "linkedin",
    name: "LinkedIn",
    read: [["LINKEDIN_ACCESS_TOKEN"]],
    write: [["LINKEDIN_ACCESS_TOKEN"]],
    other: ["LINKEDIN_AUTHOR_URN", "LINKEDIN_API_VERSION"],
    note: "Profile check and text posts with an optional first comment. Needs w_member_social to post.",
  },
  {
    id: "x",
    name: "X",
    read: [["X_ACCESS_TOKEN"], ["X_BEARER_TOKEN"]],
    write: [["X_ACCESS_TOKEN"]],
    note: "Posting needs an OAuth 2.0 user token. An app-only bearer token is enough for reads.",
  },
  {
    id: "reddit",
    name: "Reddit",
    read: [["REDDIT_ACCESS_TOKEN"], ["REDDIT_CLIENT_ID", "REDDIT_CLIENT_SECRET"]],
    write: null,
    other: ["REDDIT_USER_AGENT"],
    note: "Read-only by design, never posts.",
  },
  {
    id: "github",
    name: "GitHub",
    read: [["GITHUB_TOKEN"]],
    write: null,
    tokenOptional: true,
    note: "Read-only. Public repos work without a token at a lower rate limit. Traffic needs push access.",
  },
];

const isSet = (env: Env, name: string) => Boolean(env[name]?.trim());
const groupDone = (env: Env, g: string[]) => g.every((n) => isSet(env, n));

export function connectorReport(env: Env, settings: { stateDir: string; dryRun: boolean; lintMode: string; ttlMinutes: number }, publishers: string[]) {
  return {
    note: "Only environment variable NAMES are reported, never values.",
    server: {
      state_dir: settings.stateDir,
      dry_run: settings.dryRun,
      lint_mode: settings.lintMode,
      draft_ttl_minutes: settings.ttlMinutes,
      approval_secret_set: isSet(env, "SOCIAL_OPS_APPROVAL_SECRET"),
      publishable_platforms: [...PUBLISH_PLATFORMS].filter((p) => publishers.includes(p)),
    },
    platforms: PLATFORMS.map((p) => {
      const readOk = p.read.some((g) => groupDone(env, g));
      const writeOk = p.write ? p.write.some((g) => groupDone(env, g)) : false;
      // The group closest to complete, ties broken by how many of its vars are already set.
      const miss = (g: string[]) => g.filter((n) => !isSet(env, n)).length;
      const best = [...p.read].sort((a, b) => miss(a) - miss(b) || b.length - miss(b) - (a.length - miss(a)))[0] ?? [];
      const everyName = [...new Set([...p.read.flat(), ...(p.write?.flat() ?? []), ...(p.other ?? [])])];
      const any = everyName.some((n) => isSet(env, n));
      const status = readOk
        ? "configured"
        : p.tokenOptional
          ? "public_access_only"
          : any
            ? "partial"
            : "not_configured";
      return {
        platform: p.id,
        name: p.name,
        status,
        can_read: readOk || Boolean(p.tokenOptional),
        can_stage_and_publish: writeOk,
        writes: p.write ? "approval_gated" : "never",
        missing: readOk ? [] : best.filter((n) => !isSet(env, n)),
        env_vars_set: everyName.filter((n) => isSet(env, n)),
        note: p.note,
      };
    }),
  };
}

export const statusTools: ToolDef[] = [
  {
    name: "connector_status",
    title: "Connector status",
    description:
      "Read-only, makes no network calls. Reports which platforms have credentials configured right now, which env var names are missing, whether staging and publishing is possible for each, and the server's safety settings. Secret values are never printed.",
    inputSchema: {
      platform: z
        .enum(["gsc", "youtube", "instagram", "linkedin", "x", "reddit", "github"])
        .optional()
        .describe("Only report this platform. Omit for all seven."),
    },
    annotations: { ...READ_ONLY, openWorldHint: false },
    async handler(args: { platform?: string }, ctx) {
      const report = connectorReport(ctx.env, ctx.settings, ctx.publishers.platforms());
      if (args.platform) report.platforms = report.platforms.filter((p) => p.platform === args.platform);
      return report;
    },
  },
];
