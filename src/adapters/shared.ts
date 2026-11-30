import { z } from "zod";
import { lintCopy, type LintTarget } from "../lint.js";
import { MissingConfigError, SocialOpsError } from "../errors.js";
import type { Ctx, Env } from "../types.js";

/** Return the values of required env vars, or throw a clear error naming the missing ones. */
export function requireEnv(
  env: Env,
  platform: string,
  names: string[],
  hint: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  const missing: string[] = [];
  for (const name of names) {
    const v = env[name]?.trim();
    if (v) out[name] = v;
    else missing.push(name);
  }
  if (missing.length) throw new MissingConfigError(platform, missing, hint);
  return out;
}

export interface LintEntry {
  text: string;
  target: LintTarget;
  /** Human label for error messages, for example "tweet 3". */
  label: string;
  allowEmpty?: boolean;
}

/** Lint every entry. Throw one error listing all blockers, otherwise return the warnings. */
export function lintOrThrow(ctx: Ctx, entries: LintEntry[]): string[] {
  const blockers: string[] = [];
  const warnings: string[] = [];
  for (const e of entries) {
    const r = lintCopy(e.text, e.target, { mode: ctx.settings.lintMode, allowEmpty: e.allowEmpty });
    for (const i of r.errors) blockers.push(`${e.label}: ${i.message}`);
    for (const i of r.warnings) warnings.push(`${e.label}: ${i.message}`);
  }
  if (blockers.length) {
    throw new SocialOpsError(`Not staged. Fix these first:\n- ${blockers.join("\n- ")}`, "lint_failed");
  }
  return warnings;
}

export const round = (n: number, digits = 2): number => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

export const bool = (description: string) => z.boolean().describe(description);

export function requireHttps(value: string, label: string): string {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new SocialOpsError(`${label} is not a valid URL.`, "bad_url");
  }
  if (u.protocol !== "https:") throw new SocialOpsError(`${label} must be a public https URL.`, "bad_url");
  return u.toString();
}
