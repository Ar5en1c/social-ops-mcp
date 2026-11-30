import type { LintMode } from "./config.js";

export type LintTarget = "x" | "linkedin" | "instagram" | "youtube_title" | "youtube_description";

export interface LintIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
}

export interface LintResult {
  ok: boolean;
  errors: LintIssue[];
  warnings: LintIssue[];
  stats: { length: number; limit_units: number; limit: number; hashtags: number };
}

interface Limits {
  label: string;
  limit: number;
  unit: string;
  /** Warn above this many hashtags. */
  softHashtags: number;
  /** Error above this many hashtags (the platform rejects or ignores them). */
  hardHashtags: number;
}

export const LIMITS: Record<LintTarget, Limits> = {
  x: { label: "X post", limit: 280, unit: "weighted characters", softHashtags: 2, hardHashtags: Infinity },
  linkedin: { label: "LinkedIn post", limit: 3000, unit: "characters", softHashtags: 5, hardHashtags: Infinity },
  instagram: { label: "Instagram caption", limit: 2200, unit: "characters", softHashtags: 10, hardHashtags: 30 },
  youtube_title: { label: "YouTube title", limit: 100, unit: "characters", softHashtags: 2, hardHashtags: Infinity },
  youtube_description: {
    label: "YouTube description",
    limit: 5000,
    unit: "bytes",
    softHashtags: 5,
    hardHashtags: 15,
  },
};

const URL_RE = /https?:\/\/[^\s]+/g;
const X_URL_WEIGHT = 23;

/**
 * Approximation of X's weighted length: URLs count 23, most Latin text counts 1,
 * emoji and CJK count 2. Close to the official twitter-text rules, kept dependency free.
 */
export function xWeightedLength(text: string): number {
  let units = 0;
  const withoutUrls = text.replace(URL_RE, () => {
    units += X_URL_WEIGHT;
    return "";
  });
  for (const ch of withoutUrls) {
    const cp = ch.codePointAt(0) ?? 0;
    const light =
      cp <= 4351 || (cp >= 8192 && cp <= 8205) || (cp >= 8208 && cp <= 8223) || (cp >= 8242 && cp <= 8247);
    units += light ? 1 : 2;
  }
  return units;
}

function measure(text: string, target: LintTarget): number {
  if (target === "x") return xWeightedLength(text);
  if (target === "youtube_description") return Buffer.byteLength(text, "utf8");
  return Array.from(text).length;
}

export function countHashtags(text: string): number {
  const matches = text.match(/(?:^|[^\p{L}\p{N}_&#])#([\p{L}\p{N}_]+)/gu) ?? [];
  return matches.filter((m) => /\p{L}|_/u.test(m.replace(/^[^#]*#/, ""))).length;
}

export interface LintOptions {
  mode?: LintMode;
  /** Empty copy is an error unless this is true (for optional fields). */
  allowEmpty?: boolean;
}

/**
 * Checks outbound copy before it can be staged. Hard platform limits are always errors.
 * Style checks (dashes, hashtag habits) are warnings, errors in strict mode, hidden when off.
 */
export function lintCopy(text: string, target: LintTarget, opts: LintOptions = {}): LintResult {
  const mode = opts.mode ?? "warn";
  const spec = LIMITS[target];
  const errors: LintIssue[] = [];
  const warnings: LintIssue[] = [];
  const length = Array.from(text).length;
  const units = measure(text, target);
  const hashtags = countHashtags(text);

  if (!opts.allowEmpty && text.trim().length === 0) {
    errors.push({ severity: "error", code: "empty", message: `${spec.label} is empty.` });
  }
  if (units > spec.limit) {
    errors.push({
      severity: "error",
      code: "too_long",
      message: `${spec.label} is ${units} ${spec.unit}, the limit is ${spec.limit}. Cut ${units - spec.limit}.`,
    });
  }
  if (hashtags > spec.hardHashtags) {
    errors.push({
      severity: "error",
      code: "too_many_hashtags",
      message: `${spec.label} has ${hashtags} hashtags, the platform allows at most ${spec.hardHashtags}.`,
    });
  }

  const style: LintIssue[] = [];
  const em = (text.match(/—/g) ?? []).length;
  const en = (text.match(/–/g) ?? []).length;
  if (em + en > 0) {
    const parts = [em ? `${em} em dash${em > 1 ? "es" : ""}` : "", en ? `${en} en dash${en > 1 ? "es" : ""}` : ""];
    style.push({
      severity: "warning",
      code: "dash",
      message: `Contains ${parts.filter(Boolean).join(" and ")}. Dashes are a common tell of machine-written copy, use a comma or a period.`,
    });
  }
  if (hashtags > spec.softHashtags && hashtags <= spec.hardHashtags) {
    style.push({
      severity: "warning",
      code: "hashtag_cap",
      message: `${spec.label} has ${hashtags} hashtags, more than ${spec.softHashtags} reads as spam. Trim the list.`,
    });
  }

  if (mode === "strict") {
    for (const s of style) errors.push({ ...s, severity: "error" });
  } else if (mode === "warn") {
    warnings.push(...style);
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats: { length, limit_units: units, limit: spec.limit, hashtags },
  };
}
