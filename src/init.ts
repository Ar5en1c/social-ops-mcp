import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { loadSettings } from "./config.js";
import { connectorReport, PLATFORMS } from "./status.js";
import type { Env } from "./types.js";

/**
 * Logic behind `social-ops-mcp init`. Zero dependencies, no side effects at import time.
 * Everything that touches the terminal or the filesystem goes through the `InitDeps` object so tests can
 * drive it with a scripted prompter and a temp directory.
 *
 * Rule that holds across this file: secret VALUES are never printed. Output only ever names variables.
 */

// ---------------------------------------------------------------------------------------------
// Wizard content
// ---------------------------------------------------------------------------------------------

export interface VarSpec {
  name: string;
  label: string;
  secret?: boolean;
  /** Returns an error message for a bad value, or undefined when it is fine. */
  validate?: (value: string) => string | undefined;
}

export interface StepSpec {
  id: string;
  name: string;
  /** Plain lines shown before the prompts. */
  guide: string[];
  vars: VarSpec[];
  /** Additional non-prompted variables rendered in this section (for example OAuth client/refresh credentials written by `auth`). */
  extraVars?: string[];
  /** Matches an entry of PLATFORMS in status.ts. Steps without one use `doneVars`. */
  platform?: string;
  doneVars?: string[];
}

const GOOGLE_SCOPES_NOTE = "Authorize the scopes in the OAuth Playground (https://developers.google.com/oauthplayground/) with 'Use your own OAuth credentials' ticked and Access type set to Offline.";

export const siteUrl = (v: string) =>
  /^(sc-domain:[^\s/]+|https?:\/\/\S+)$/.test(v) ? undefined : "Use sc-domain:example.com or a full URL such as https://example.com/";
const digits = (v: string) => (/^\d{5,30}$/.test(v) ? undefined : "Expected the numeric account id.");
const urn = (v: string) => (/^urn:li:(person|organization):[A-Za-z0-9_-]+$/.test(v) ? undefined : "Expected urn:li:person:<id> or urn:li:organization:<id>.");
const igHost = (v: string) => (v === "graph.facebook.com" || v === "graph.instagram.com" ? undefined : "Use graph.facebook.com or graph.instagram.com.");
const yyyymm = (v: string) => (/^\d{6}$/.test(v) ? undefined : "Expected YYYYMM, for example 202611.");

export const STEPS: StepSpec[] = [
  {
    id: "github",
    name: "GitHub (read-only, token optional)",
    platform: "github",
    guide: [
      "Public repos work without a token at a low rate limit. A fine-grained token adds private repos and traffic stats.",
      "Create one at https://github.com/settings/personal-access-tokens/new (Metadata, Contents and Administration set to read).",
    ],
    vars: [{ name: "GITHUB_TOKEN", label: "GitHub token", secret: true }],
  },
  {
    id: "google",
    name: "Google Cloud OAuth client (shared by Search Console and YouTube)",
    doneVars: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"],
    guide: [
      "In https://console.cloud.google.com/apis/credentials create an OAuth client of type Web application.",
      "Add https://developers.google.com/oauthplayground as an authorized redirect URI.",
      "Enable the Search Console API, YouTube Data API v3 and YouTube Analytics API in the same project.",
    ],
    vars: [
      { name: "GOOGLE_CLIENT_ID", label: "Google client id" },
      { name: "GOOGLE_CLIENT_SECRET", label: "Google client secret", secret: true },
    ],
  },
  {
    id: "gsc",
    name: "Google Search Console (read-only)",
    platform: "gsc",
    guide: [
      "Scope: https://www.googleapis.com/auth/webmasters.readonly",
      GOOGLE_SCOPES_NOTE,
      "While the consent screen is in Testing status Google expires refresh tokens after 7 days.",
    ],
    vars: [
      { name: "GSC_REFRESH_TOKEN", label: "Search Console refresh token", secret: true },
      { name: "GSC_SITE_URL", label: "Search Console property", validate: siteUrl },
    ],
  },
  {
    id: "youtube",
    name: "YouTube (stats plus private or unlisted drafts)",
    platform: "youtube",
    guide: [
      "Scopes: youtube.readonly, yt-analytics.readonly, youtube.upload (all three on one refresh token).",
      GOOGLE_SCOPES_NOTE,
    ],
    vars: [{ name: "YOUTUBE_REFRESH_TOKEN", label: "YouTube refresh token", secret: true }],
  },
  {
    id: "linkedin",
    name: "LinkedIn (profile check and text posts)",
    platform: "linkedin",
    guide: [
      "Create an app at https://www.linkedin.com/developers/apps and add 'Sign In with LinkedIn using OpenID Connect' and 'Share on LinkedIn'.",
      "Generate a token with the scopes openid, profile, w_member_social. Member tokens last about 60 days.",
    ],
    vars: [
      { name: "LINKEDIN_ACCESS_TOKEN", label: "LinkedIn access token", secret: true },
      { name: "LINKEDIN_AUTHOR_URN", label: "Post as (optional, blank means the token owner)", validate: urn },
      { name: "LINKEDIN_API_VERSION", label: "LinkedIn-Version header (optional)", validate: yyyymm },
    ],
  },
  {
    id: "instagram",
    name: "Instagram (Creator or Business account)",
    platform: "instagram",
    guide: [
      "Create an app at https://developers.facebook.com/apps/ and add the Instagram product.",
      "Generate a long-lived token (about 60 days) with the publish and insights permissions listed in SETUP.md.",
    ],
    vars: [
      { name: "INSTAGRAM_ACCESS_TOKEN", label: "Instagram access token", secret: true },
      { name: "INSTAGRAM_USER_ID", label: "Instagram account id", validate: digits },
      { name: "INSTAGRAM_GRAPH_HOST", label: "Graph host (optional: graph.facebook.com or graph.instagram.com)", validate: igHost },
    ],
  },
  {
    id: "reddit",
    name: "Reddit (read-only, the server never posts)",
    platform: "reddit",
    guide: [
      "Create a script app at https://www.reddit.com/prefs/apps. The redirect URI can be http://localhost:8080, it is not used.",
      "The client id is the short string under the app name. Use a descriptive user agent, for example social-ops-mcp/0.1 by u/yourname.",
    ],
    vars: [
      { name: "REDDIT_CLIENT_ID", label: "Reddit client id" },
      { name: "REDDIT_CLIENT_SECRET", label: "Reddit client secret", secret: true },
      { name: "REDDIT_USER_AGENT", label: "Reddit user agent" },
    ],
  },
  {
    id: "x",
    name: "X (account stats, single posts and threads)",
    platform: "x",
    guide: [
      "Create a project and app at https://developer.x.com/en/portal/dashboard, enable OAuth 2.0 with read and write.",
      "Scopes: tweet.read tweet.write users.read bookmark.read offline.access. Or run `social-ops-mcp auth x` for automatic OAuth + refresh.",
      "An app-only bearer token is enough for read-only lookups of public handles.",
    ],
    vars: [
      { name: "X_ACCESS_TOKEN", label: "X OAuth 2.0 user access token", secret: true },
      { name: "X_BEARER_TOKEN", label: "X app-only bearer token (optional)", secret: true },
    ],
    extraVars: ["X_CLIENT_ID", "X_CLIENT_SECRET", "X_REFRESH_TOKEN"],
  },
];

/** Server settings kept in the file's first section. Only the approval secret and dry run are prompted for. */
export const SERVER_VARS = [
  "SOCIAL_OPS_APPROVAL_SECRET",
  "SOCIAL_OPS_DRY_RUN",
  "SOCIAL_OPS_STATE_DIR",
  "SOCIAL_OPS_DRAFT_TTL_MINUTES",
  "SOCIAL_OPS_LINT",
] as const;

const PLATFORM_IDS = PLATFORMS.map((p) => p.id);

// ---------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------

/** 32 random bytes as 64 hex characters. */
export function generateApprovalSecret(random: (n: number) => Buffer = randomBytes): string {
  return random(32).toString("hex");
}

export type SecretStrength = "missing" | "weak" | "ok" | "strong";

/** strong = exactly the 64 hex characters this wizard generates. weak = shorter than 32 characters. */
export function secretStrength(value: string | undefined): SecretStrength {
  const v = value?.trim() ?? "";
  if (!v) return "missing";
  if (/^[0-9a-f]{64}$/i.test(v)) return "strong";
  return v.length >= 32 ? "ok" : "weak";
}

/** Quote a value so Node's own dotenv parser (used by the server at startup) reads it back unchanged. */
export function quoteEnvValue(value: string): string {
  if (/[\r\n\0]/.test(value)) throw new Error("Values cannot contain line breaks.");
  if (value === "") return "";
  if (/^[A-Za-z0-9_@%+=:,./~-]+$/.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`; // single quotes are literal, no escapes processed
  if (!/["\\$`]/.test(value)) return `"${value}"`;
  throw new Error("Values containing a single quote plus a double quote, backslash, dollar sign or backtick are not supported.");
}

/** Why a typed value can't be stored, or undefined when it can. */
export function envValueProblem(value: string): string | undefined {
  try {
    quoteEnvValue(value);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return undefined;
}

export function parseEnvText(text: string): Record<string, string> {
  const parsed = parseEnv(text) as Record<string, string | undefined>;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) if (v !== undefined) out[k] = v;
  return out;
}

/** Build the file body. Empty values are dropped. Variables the wizard doesn't know are kept at the end. */
export function renderEnvFile(values: Record<string, string>): string {
  const lines: string[] = [
    "# social-ops-mcp environment, written by `social-ops-mcp init`.",
    "# Keep this file outside every git repository and keep its permissions at 600.",
    "# Verify it any time with: social-ops-mcp init --check",
    "",
  ];
  const used = new Set<string>();
  const section = (title: string, names: readonly string[]) => {
    const present = names.filter((n) => (values[n] ?? "").trim() !== "");
    if (present.length === 0) return;
    lines.push(`# ---- ${title} ----`);
    for (const n of present) {
      lines.push(`${n}=${quoteEnvValue((values[n] as string).trim())}`);
      used.add(n);
    }
    lines.push("");
  };
  section("Server behaviour", SERVER_VARS);
  for (const step of STEPS) {
    section(step.name, [...step.vars.map((v) => v.name), ...(step.extraVars ?? [])]);
  }
  const rest = Object.keys(values).filter((k) => !used.has(k) && (values[k] ?? "").trim() !== "");
  section("Other variables (kept as found)", rest);
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return `${lines.join("\n")}\n`;
}

function realpathNearest(target: string): string {
  let cur = resolve(target);
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(cur), ...tail);
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return resolve(target);
      tail.unshift(cur.slice(parent.length).replace(/^[/\\]+/, ""));
      cur = parent;
    }
  }
}

function findGitRootFromDir(startDir: string): string | undefined {
  let dir = startDir;
  for (;;) {
    try {
      lstatSync(join(dir, ".git"));
      return dir;
    } catch {
      // not here, keep climbing
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** Nearest ancestor (or self) holding a `.git` entry, or undefined. Checks both lexical path and resolved realpath (following symlinks). */
export function findGitRoot(path: string): string | undefined {
  const lexical = findGitRootFromDir(dirname(resolve(path)));
  if (lexical) return lexical;
  const realTarget = realpathNearest(path);
  return findGitRootFromDir(dirname(realTarget));
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Create the parent directory (0700) and write the file through a 0600 temp file plus rename. Refuses to replace a symlink. */
export function writeEnvFileSecure(path: string, content: string): void {
  if (isSymlink(path)) {
    throw new Error(`Refusing to overwrite symlink ${path}. Pass the real file path with --file instead.`);
  }
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.env.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    writeFileSync(tmp, content, { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // temp file may not exist
    }
    throw err;
  }
  chmodSync(path, 0o600);
}

export function filePermissions(path: string): { mode: number; tooOpen: boolean } {
  const mode = statSync(path).mode & 0o777;
  return { mode, tooOpen: process.platform !== "win32" && (mode & 0o077) !== 0 };
}

// ---------------------------------------------------------------------------------------------
// MCP client snippets
// ---------------------------------------------------------------------------------------------

export const SERVER_NAME = "social-ops-mcp";

export function mcpServerEntry(serverEntry: string, envFile: string) {
  return { command: "node", args: [serverEntry], env: { SOCIAL_OPS_ENV_FILE: envFile } };
}

export function mcpJsonSnippet(serverEntry: string, envFile: string): string {
  return JSON.stringify({ mcpServers: { [SERVER_NAME]: mcpServerEntry(serverEntry, envFile) } }, null, 2);
}

/** Text block with the exact registration for each client. Contains the env file PATH, never a secret. */
export function renderSnippets(serverEntry: string, envFile: string): string {
  const json = mcpJsonSnippet(serverEntry, envFile);
  const single = JSON.stringify(mcpServerEntry(serverEntry, envFile));
  return [
    "MCP config (every client reads secrets from the env file, none go into client config):",
    "",
    "Claude Code (and T3 Code, which runs on Claude Code or Codex), one command:",
    `  claude mcp add-json ${SERVER_NAME} '${single}' --scope user`,
    "",
    "Claude Code project file (.mcp.json), Claude Desktop (claude_desktop_config.json) and",
    "Antigravity (~/.gemini/antigravity/mcp_config.json) all take this block. Merge it into the",
    "existing \"mcpServers\" object if the file already has one:",
    "",
    json,
    "",
    "Restart the client, then ask it to run connector_status.",
  ].join("\n");
}

// ---------------------------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------------------------

export interface InitOptions {
  help: boolean;
  check: boolean;
  nonInteractive: boolean;
  printConfig: boolean;
  json: boolean;
  envFile: string | undefined;
  require: string[];
}

export class UsageError extends Error {}

export const USAGE = `Usage: social-ops-mcp init [options]

Interactive setup for your social-ops-mcp env file (mode 600, never inside a git repo).

Options:
  --file <path>         Use another env file (must be outside any git repo).
                        Default: $SOCIAL_OPS_ENV_FILE if set, else ~/.config/social-ops-mcp/env
                        if it or its directory exists, else ~/.social-ops-mcp/.env
  --non-interactive     No prompts. Creates the file with a generated approval secret and
                        dry run on when it is missing. Never changes a value that exists.
  --check               Read-only health check, safe for CI. Combine with --non-interactive.
                        Exit 0 healthy, 1 problems found, 2 usage error.
  --require <ids>       With --check: comma-separated platforms that must be configured
                        (${PLATFORM_IDS.join(", ")}).
  --json                With --check: machine-readable report.
  --print-config        Only print the MCP client snippets for the env file path.
  -h, --help            Show this help.

Secret values are never printed. Only variable names are.`;

export function parseInitArgs(argv: string[]): InitOptions {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      strict: true,
      options: {
        help: { type: "boolean", short: "h" },
        check: { type: "boolean" },
        "non-interactive": { type: "boolean" },
        "print-config": { type: "boolean" },
        json: { type: "boolean" },
        "file": { type: "string" },
        require: { type: "string" },
      },
    });
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  const v = parsed.values;
  const require = (v.require ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const unknown = require.filter((id) => !PLATFORM_IDS.includes(id));
  if (unknown.length) throw new UsageError(`Unknown platform in --require: ${unknown.join(", ")}. Known: ${PLATFORM_IDS.join(", ")}.`);
  if (require.length && !v.check) throw new UsageError("--require only makes sense with --check.");
  if (v.json && !v.check) throw new UsageError("--json only makes sense with --check.");
  return {
    help: Boolean(v.help),
    check: Boolean(v.check),
    nonInteractive: Boolean(v["non-interactive"]),
    printConfig: Boolean(v["print-config"]),
    json: Boolean(v.json),
    envFile: v["file"]?.trim() || undefined,
    require,
  };
}

// ---------------------------------------------------------------------------------------------
// Runtime dependencies
// ---------------------------------------------------------------------------------------------

export interface Prompter {
  /** Resolves null when input has ended. */
  ask(question: string): Promise<string | null>;
  /** Same as ask, but the typed characters are not echoed. */
  askSecret(question: string): Promise<string | null>;
  close(): void;
}

export interface InitDeps {
  out: (line: string) => void;
  err: (line: string) => void;
  home: string;
  env: Env;
  /** Absolute path to the server entry point (dist/index.js) for the printed snippets. */
  serverEntry: string;
  prompter?: Prompter;
  random?: (n: number) => Buffer;
}

export function resolveEnvFile(opts: { envFile?: string }, deps: Pick<InitDeps, "home" | "env">): string {
  const xdgDir = join(deps.home, ".config", "social-ops-mcp");
  const xdgEnv = join(xdgDir, "env");
  const raw =
    opts.envFile?.trim() ||
    deps.env.SOCIAL_OPS_ENV_FILE?.trim() ||
    (existsSync(xdgEnv) || existsSync(xdgDir) ? xdgEnv : join(deps.home, ".social-ops-mcp", ".env"));
  const expanded = raw === "~" ? deps.home : raw.startsWith("~/") ? join(deps.home, raw.slice(2)) : raw;
  return isAbsolute(expanded) ? resolve(expanded) : resolve(process.cwd(), expanded);
}

export function readExisting(path: string): { exists: boolean; values: Record<string, string>; error?: string } {
  let text: string;
  try {
    const st = statSync(path);
    if (!st.isFile()) return { exists: true, values: {}, error: `${path} exists but is not a regular file.` };
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, values: {} };
    return { exists: true, values: {}, error: `Could not read ${path}: ${(err as NodeJS.ErrnoException).code ?? "error"}.` };
  }
  return { exists: true, values: parseEnvText(text) };
}

/** Merge updates into an env file outside any git repo, preserving mode 0600 and all unrelated keys. */
export function persistEnvUpdates(envFile: string, updates: Record<string, string | undefined>): void {
  const gitRoot = findGitRoot(envFile);
  if (gitRoot) {
    throw new Error(`Refusing to update ${envFile}: sits inside git repository ${gitRoot}.`);
  }
  const existing = readExisting(envFile);
  if (existing.error) throw new Error(existing.error);
  const merged: Record<string, string> = { ...existing.values };
  for (const [k, v] of Object.entries(updates)) {
    if (v === undefined || v.trim() === "") delete merged[k];
    else merged[k] = v.trim();
  }
  writeEnvFileSecure(envFile, renderEnvFile(merged));
}

const isSet = (values: Record<string, string>, name: string) => (values[name] ?? "").trim() !== "";

// ---------------------------------------------------------------------------------------------
// --check
// ---------------------------------------------------------------------------------------------

export interface CheckReport {
  env_file: string;
  ok: boolean;
  problems: string[];
  warnings: string[];
  file_exists: boolean;
  permissions: string | null;
  inside_git_repo: string | null;
  approval_secret: SecretStrength;
  dry_run: boolean;
  platforms: { platform: string; status: string; missing: string[] }[];
}

export function buildCheckReport(path: string, require: string[]): CheckReport {
  const problems: string[] = [];
  const warnings: string[] = [];
  const existing = readExisting(path);
  const gitRoot = findGitRoot(path) ?? null;
  if (gitRoot) problems.push(`The env file is inside a git repository (${gitRoot}). Move it out so it can't be committed.`);
  if (isSymlink(path)) warnings.push(`${path} is a symlink. Point --file at the real file before running init so the link is not broken.`);
  if (existing.error) problems.push(existing.error);
  else if (!existing.exists) problems.push("The env file does not exist. Run `social-ops-mcp init`.");

  let permissions: string | null = null;
  if (existing.exists && !existing.error) {
    const p = filePermissions(path);
    permissions = p.mode.toString(8).padStart(3, "0");
    if (p.tooOpen) problems.push(`Permissions are ${permissions}, expected 600. Run: chmod 600 ${path}`);
  }

  const strength = secretStrength(existing.values.SOCIAL_OPS_APPROVAL_SECRET);
  if (strength === "missing") problems.push("SOCIAL_OPS_APPROVAL_SECRET is not set. Approval hashes can be forged from the draft file alone.");
  if (strength === "weak") warnings.push("SOCIAL_OPS_APPROVAL_SECRET is shorter than 32 characters. Rotate it with `social-ops-mcp init`.");

  const env: Env = existing.values;
  const settings = loadSettings(env);
  const report = connectorReport(env, settings, []);
  const platforms = report.platforms.map((p) => ({ platform: p.platform, status: p.status, missing: p.missing }));
  for (const id of require) {
    const p = platforms.find((x) => x.platform === id);
    if (!p || p.status !== "configured") problems.push(`Required platform ${id} is not configured${p?.missing.length ? ` (missing ${p.missing.join(", ")})` : ""}.`);
  }
  if (!settings.dryRun) warnings.push("SOCIAL_OPS_DRY_RUN is off. Publishing will reach the real platforms.");

  return {
    env_file: path,
    ok: problems.length === 0,
    problems,
    warnings,
    file_exists: existing.exists && !existing.error,
    permissions,
    inside_git_repo: gitRoot,
    approval_secret: strength,
    dry_run: settings.dryRun,
    platforms,
  };
}

function printCheck(report: CheckReport, deps: InitDeps, json: boolean): void {
  if (json) {
    deps.out(JSON.stringify(report, null, 2));
    return;
  }
  deps.out(`Env file: ${report.env_file}`);
  deps.out(`  exists: ${report.file_exists ? "yes" : "no"}`);
  deps.out(`  permissions: ${report.permissions ?? "n/a"}`);
  deps.out(`  inside a git repo: ${report.inside_git_repo ? `yes (${report.inside_git_repo})` : "no"}`);
  deps.out(`  approval secret: ${report.approval_secret}`);
  deps.out(`  dry run: ${report.dry_run ? "on" : "off"}`);
  deps.out("Platforms:");
  for (const p of report.platforms) deps.out(`  ${p.platform.padEnd(10)} ${p.status}${p.missing.length ? ` (missing ${p.missing.join(", ")})` : ""}`);
  for (const w of report.warnings) deps.out(`warning: ${w}`);
  for (const p of report.problems) deps.out(`problem: ${p}`);
  deps.out(report.ok ? "OK" : "FAILED");
}

// ---------------------------------------------------------------------------------------------
// Interactive flow
// ---------------------------------------------------------------------------------------------

class InputEnded extends Error {}

async function ask(p: Prompter, q: string, secret = false): Promise<string> {
  const answer = await (secret ? p.askSecret(q) : p.ask(q));
  if (answer === null) throw new InputEnded();
  return answer.trim();
}

async function yesNo(p: Prompter, q: string, def: boolean): Promise<boolean> {
  for (let i = 0; i < 3; i++) {
    const a = (await ask(p, `${q} ${def ? "[Y/n]" : "[y/N]"} `)).toLowerCase();
    if (a === "") return def;
    if (a === "y" || a === "yes") return true;
    if (a === "n" || a === "no") return false;
  }
  return def;
}

type Change = "added" | "changed" | "cleared" | "kept" | "unchanged";

interface Session {
  values: Record<string, string>;
  changes: Map<string, Change>;
}

function setVar(s: Session, name: string, value: string | undefined, existed: boolean): void {
  const prev = s.values[name];
  if (value === undefined || value === "") {
    if (existed && prev !== undefined) {
      delete s.values[name];
      s.changes.set(name, "cleared");
    }
    return;
  }
  s.values[name] = value;
  s.changes.set(name, !existed ? "added" : prev === value ? "unchanged" : "changed");
}

async function promptVar(p: Prompter, deps: InitDeps, s: Session, v: VarSpec): Promise<void> {
  const current = s.values[v.name];
  const has = (current ?? "").trim() !== "";
  const shown = has ? (v.secret ? "set, hidden" : `current: ${current}`) : "not set";
  const hint = has ? "Enter keeps it, '-' clears it" : "Enter skips";
  for (let attempt = 0; attempt < 3; attempt++) {
    const typed = await ask(p, `  ${v.name} (${v.label}; ${shown}; ${hint}): `, Boolean(v.secret));
    if (typed === "") {
      if (has) s.changes.set(v.name, "kept");
      return;
    }
    if (typed === "-") {
      setVar(s, v.name, undefined, has);
      return;
    }
    const problem = envValueProblem(typed) ?? v.validate?.(typed);
    if (problem) {
      deps.out(`  ${problem}`);
      continue;
    }
    setVar(s, v.name, typed, has);
    return;
  }
  deps.out(`  Skipping ${v.name} after three tries.`);
}

function stepConfigured(step: StepSpec, values: Record<string, string>): boolean {
  if (step.doneVars) return step.doneVars.every((n) => isSet(values, n));
  const spec = PLATFORMS.find((p) => p.id === step.platform);
  if (!spec) return false;
  if (spec.tokenOptional) return step.vars.some((v) => isSet(values, v.name));
  return spec.read.some((g) => g.every((n) => isSet(values, n)));
}

async function interactive(path: string, deps: InitDeps, prompter: Prompter): Promise<number> {
  const out = deps.out;
  const existing = readExisting(path);
  if (existing.error) {
    deps.err(existing.error);
    return 1;
  }

  const session: Session = { values: { ...existing.values }, changes: new Map() };
  const existed = (n: string) => isSet(existing.values, n);

  out(`social-ops-mcp setup. Env file: ${path}`);
  out("Secret values are never printed. Press Enter to skip anything you don't use.\n");

  if (existing.exists) {
    const names = Object.keys(existing.values).filter((k) => isSet(existing.values, k));
    out(`Found an existing env file with ${names.length} variable${names.length === 1 ? "" : "s"} set (values hidden).`);
    const perms = filePermissions(path);
    if (perms.tooOpen) out(`Its permissions are ${perms.mode.toString(8)}. They will be set to 600 when you save.`);
    let choice = "";
    for (let i = 0; i < 3 && !["u", "r", "a"].includes(choice); i++) {
      choice = (await ask(prompter, "  [u]pdate and keep what's there, [r]ewrite from scratch, or [a]bort? [U/r/a] ")).toLowerCase() || "u";
    }
    if (choice === "a" || !["u", "r"].includes(choice)) {
      out("Aborted. Nothing was changed.");
      return 1;
    }
    if (choice === "r") {
      const confirm = await ask(prompter, "  This discards every existing value. Type 'discard' to confirm: ");
      if (confirm !== "discard") {
        out("Not confirmed. Nothing was changed.");
        return 1;
      }
      for (const name of Object.keys(session.values)) session.changes.set(name, "cleared");
      session.values = {};
    }
    out("");
  }

  // Approval secret.
  const hadSecret = isSet(session.values, "SOCIAL_OPS_APPROVAL_SECRET");
  if (!hadSecret) {
    setVar(session, "SOCIAL_OPS_APPROVAL_SECRET", generateApprovalSecret(deps.random), false);
    out("SOCIAL_OPS_APPROVAL_SECRET: generated a new 32-byte secret (hidden). It turns approval hashes into an HMAC.");
  } else {
    const strength = secretStrength(session.values.SOCIAL_OPS_APPROVAL_SECRET);
    out(`SOCIAL_OPS_APPROVAL_SECRET: already set (${strength}, hidden).`);
    const rotate = await yesNo(prompter, strength === "weak" ? "  It is short. Rotate it? Staged drafts become unpublishable." : "  Rotate it? Staged drafts become unpublishable.", strength === "weak");
    if (rotate) setVar(session, "SOCIAL_OPS_APPROVAL_SECRET", generateApprovalSecret(deps.random), existed("SOCIAL_OPS_APPROVAL_SECRET"));
  }

  // Dry run, only asked when it isn't set yet.
  if (!isSet(session.values, "SOCIAL_OPS_DRY_RUN")) {
    out("");
    if (await yesNo(prompter, "Start in dry-run mode (every publish check runs, nothing is posted)? Recommended for a first run.", true)) {
      setVar(session, "SOCIAL_OPS_DRY_RUN", "1", false);
    }
  }

  // Platforms.
  for (const step of STEPS) {
    out(`\n== ${step.name} ==`);
    const configured = stepConfigured(step, session.values);
    const question = configured ? "Already configured. Review or change it?" : "Set this up now?";
    if (!(await yesNo(prompter, question, !configured && step.id === "github"))) continue;
    for (const line of step.guide) out(`  ${line}`);
    out("  Full walkthrough: SETUP.md");
    for (const v of step.vars) await promptVar(prompter, deps, session, v);
  }

  // Summary and write.
  out("\nSummary (names only):");
  const summary = [...session.changes.entries()].filter(([, c]) => c !== "unchanged");
  if (summary.length === 0) out("  no changes");
  for (const [name, change] of summary) out(`  ${change.padEnd(8)} ${name}`);
  const dirty = summary.some(([, c]) => c !== "kept") || !existing.exists || filePermissions0(path);
  if (!dirty) {
    out("Nothing to write.");
  } else {
    if (!(await yesNo(prompter, `Write ${path} with mode 600?`, true))) {
      out("Not written.");
      return 1;
    }
    writeEnvFileSecure(path, renderEnvFile(session.values));
    const perms = filePermissions(path);
    if (perms.tooOpen) {
      deps.err(`Written, but permissions are ${perms.mode.toString(8)}. Run: chmod 600 ${path}`);
      return 1;
    }
    out(`Wrote ${path} (mode ${perms.mode.toString(8)}).`);
  }
  out("");
  out(renderSnippets(deps.serverEntry, path));
  out("");
  out("Verify any time with: node dist/cli-init.js --check --non-interactive (or: npm run init -- --check --non-interactive)");
  return 0;
}

/** True when an existing env file is readable by group or others, so a rewrite fixes something. */
function filePermissions0(path: string): boolean {
  try {
    return filePermissions(path).tooOpen;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// --non-interactive bootstrap
// ---------------------------------------------------------------------------------------------

function bootstrap(path: string, deps: InitDeps): number {
  const existing = readExisting(path);
  if (existing.error) {
    deps.err(existing.error);
    return 1;
  }
  const values = { ...existing.values };
  const added: string[] = [];
  if (!isSet(values, "SOCIAL_OPS_APPROVAL_SECRET")) {
    values.SOCIAL_OPS_APPROVAL_SECRET = generateApprovalSecret(deps.random);
    added.push("SOCIAL_OPS_APPROVAL_SECRET");
  }
  if (!existing.exists && !isSet(values, "SOCIAL_OPS_DRY_RUN")) {
    values.SOCIAL_OPS_DRY_RUN = "1";
    added.push("SOCIAL_OPS_DRY_RUN");
  }
  const loose = existing.exists && filePermissions0(path);
  if (added.length || loose) {
    writeEnvFileSecure(path, renderEnvFile(values));
    deps.out(`Wrote ${path} (mode 600).`);
    for (const n of added) deps.out(`  added ${n}`);
    if (loose) deps.out("  tightened permissions to 600");
  } else {
    deps.out(`No changes needed for ${path}.`);
  }
  deps.out("");
  deps.out(renderSnippets(deps.serverEntry, path));
  return 0;
}

// ---------------------------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------------------------

export async function runInit(argv: string[], deps: InitDeps): Promise<number> {
  let opts: InitOptions;
  try {
    opts = parseInitArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      deps.err(`${err.message}\n\n${USAGE}`);
      return 2;
    }
    throw err;
  }
  if (opts.help) {
    deps.out(USAGE);
    return 0;
  }

  const path = resolveEnvFile(opts, deps);

  if (opts.printConfig) {
    deps.out(renderSnippets(deps.serverEntry, path));
    return 0;
  }

  if (opts.check) {
    const report = buildCheckReport(path, opts.require);
    printCheck(report, deps, opts.json);
    return report.ok ? 0 : 1;
  }

  const gitRoot = findGitRoot(path);
  if (gitRoot) {
    deps.err(`Refusing to use ${path}: it sits inside the git repository at ${gitRoot}. Secrets must live outside any repo. Pick another path with --file.`);
    return 2;
  }

  if (opts.nonInteractive) return bootstrap(path, deps);

  if (!deps.prompter) {
    deps.err("No terminal available for prompts. Use --non-interactive.");
    return 2;
  }
  try {
    return await interactive(path, deps, deps.prompter);
  } catch (err) {
    if (err instanceof InputEnded) {
      deps.err("Input ended before the wizard finished. Nothing was written.");
      return 1;
    }
    throw err;
  } finally {
    deps.prompter.close();
  }
}
