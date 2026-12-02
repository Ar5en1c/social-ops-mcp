import { homedir } from "node:os";
import { join } from "node:path";
import type { Env } from "./types.js";

/** Env vars that hold secrets. Their values are scrubbed from every error message and log line. */
export const SECRET_ENV_NAMES = [
  "SOCIAL_OPS_APPROVAL_SECRET",
  "GOOGLE_CLIENT_SECRET",
  "GSC_REFRESH_TOKEN",
  "GSC_ACCESS_TOKEN",
  "YOUTUBE_REFRESH_TOKEN",
  "YOUTUBE_ACCESS_TOKEN",
  "INSTAGRAM_ACCESS_TOKEN",
  "INSTAGRAM_APP_SECRET",
  "LINKEDIN_ACCESS_TOKEN",
  "LINKEDIN_CLIENT_SECRET",
  "X_ACCESS_TOKEN",
  "X_REFRESH_TOKEN",
  "X_CLIENT_SECRET",
  "X_BEARER_TOKEN",
  "REDDIT_CLIENT_SECRET",
  "REDDIT_ACCESS_TOKEN",
  "GITHUB_TOKEN",
] as const;

export type LintMode = "warn" | "strict" | "off";

export interface Settings {
  stateDir: string;
  ttlMinutes: number;
  dryRun: boolean;
  lintMode: LintMode;
  approvalSecret: string | undefined;
}

export function loadSettings(env: Env): Settings {
  const rawDir = env.SOCIAL_OPS_STATE_DIR?.trim();
  const stateDir = rawDir
    ? rawDir === "~" || rawDir.startsWith("~/")
      ? join(homedir(), rawDir.slice(1))
      : rawDir
    : join(homedir(), ".social-ops-mcp");
  const ttl = Number(env.SOCIAL_OPS_DRAFT_TTL_MINUTES);
  const lint = env.SOCIAL_OPS_LINT?.trim().toLowerCase();
  return {
    stateDir,
    ttlMinutes: Number.isFinite(ttl) && ttl >= 1 ? Math.min(Math.trunc(ttl), 1440) : 60,
    dryRun: ["1", "true", "yes"].includes((env.SOCIAL_OPS_DRY_RUN ?? "").trim().toLowerCase()),
    lintMode: lint === "strict" || lint === "off" ? lint : "warn",
    approvalSecret: env.SOCIAL_OPS_APPROVAL_SECRET?.trim() || undefined,
  };
}

/** Replace any known secret value and any token-looking pattern with [redacted]. */
export function redact(text: string, env: Env): string {
  let out = text;
  for (const name of SECRET_ENV_NAMES) {
    const value = env[name];
    if (value && value.length >= 6) out = out.split(value).join("[redacted]");
  }
  return out
    .replace(/(access_token|refresh_token|client_secret|code)=([^&\s"']+)/gi, "$1=[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/g, "Bearer [redacted]");
}
