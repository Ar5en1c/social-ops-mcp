import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import { redact } from "./config.js";
import {
  UsageError,
  envValueProblem,
  filePermissions,
  findGitRoot,
  generateApprovalSecret,
  readExisting,
  renderEnvFile,
  resolveEnvFile,
  siteUrl,
  writeEnvFileSecure,
  type Prompter,
} from "./init.js";
import type { Env } from "./types.js";

/**
 * Logic behind `social-ops-mcp auth`. Zero external dependencies, injectable deps for offline testing.
 * Rule that holds across this file: secret VALUES (tokens, client secrets, auth codes) are never printed.
 */

export const AUTH_PLATFORMS = ["google", "linkedin", "x", "github", "reddit", "instagram"] as const;
export type AuthPlatform = (typeof AUTH_PLATFORMS)[number];

const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/webmasters.readonly",
  "https://www.googleapis.com/auth/youtube.readonly",
  "https://www.googleapis.com/auth/yt-analytics.readonly",
  "https://www.googleapis.com/auth/youtube.upload",
].join(" ");

export const AUTH_USAGE = `Usage: social-ops-mcp auth [platform] [options]

Interactive OAuth and token setup for your social-ops-mcp env file (mode 600).

Platforms:
  ${AUTH_PLATFORMS.join(", ")}, or all (default when omitted)

Options:
  --file <path>                 Env file path (must be outside any git repo).
                                Default: $SOCIAL_OPS_ENV_FILE, else ~/.config/social-ops-mcp/env
                                if present, else ~/.social-ops-mcp/.env
  --port <number>               Localhost OAuth callback port (default: 8787).
  --google-client-json <path>   Google OAuth client JSON file (web or installed).
  --no-browser                  Print the authorize URL without opening a browser.
  -h, --help                    Show this help.

Secret values are never printed. Only variable names and account labels are shown.`;

export interface AuthOptions {
  help: boolean;
  platform: AuthPlatform | "all";
  envFile: string | undefined;
  port: number;
  googleClientJson: string | undefined;
  noBrowser: boolean;
}

export function parseAuthArgs(argv: string[]): AuthOptions {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: "boolean", short: "h" },
        file: { type: "string" },
        port: { type: "string" },
        "google-client-json": { type: "string" },
        "no-browser": { type: "boolean" },
      },
    });
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  if (parsed.positionals.length > 1) {
    throw new UsageError(`Unexpected extra argument: ${parsed.positionals[1]}`);
  }
  const rawPlatform = parsed.positionals[0]?.trim().toLowerCase() || "all";
  if (rawPlatform !== "all" && !(AUTH_PLATFORMS as readonly string[]).includes(rawPlatform)) {
    throw new UsageError(`Unknown platform "${rawPlatform}". Choose one of: ${AUTH_PLATFORMS.join(", ")}, all.`);
  }
  let port = 8787;
  if (parsed.values.port !== undefined) {
    const n = Number(parsed.values.port);
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      throw new UsageError(`Invalid --port "${parsed.values.port}". Expected an integer between 1 and 65535.`);
    }
    port = n;
  }
  return {
    help: Boolean(parsed.values.help),
    platform: rawPlatform as AuthPlatform | "all",
    envFile: parsed.values.file?.trim() || undefined,
    port,
    googleClientJson: parsed.values["google-client-json"]?.trim() || undefined,
    noBrowser: Boolean(parsed.values["no-browser"]),
  };
}

export interface CallbackResult {
  code: string;
  state: string;
}

export interface CallbackWaitOptions {
  port: number;
  expectedState: string;
  timeoutMs?: number;
  host?: string;
}

export interface AuthDeps {
  out: (line: string) => void;
  err: (line: string) => void;
  home: string;
  env: Env;
  prompter?: Prompter;
  fetch: typeof fetch;
  random?: (n: number) => Buffer;
  openBrowser?: (url: string) => void;
  waitForCallback?: (opts: CallbackWaitOptions) => Promise<CallbackResult>;
  detectGhToken?: () => string | undefined;
  readFile?: (path: string) => string;
}

export function createPkcePair(random: (n: number) => Buffer = randomBytes): {
  codeVerifier: string;
  codeChallenge: string;
} {
  const codeVerifier = random(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge };
}

export function parseGoogleClientJson(text: string): { clientId: string; clientSecret: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("Google client JSON is not valid JSON.");
  }
  const obj = raw as Record<string, unknown> | null;
  const creds = (obj?.web ?? obj?.installed) as Record<string, unknown> | undefined;
  const clientId = typeof creds?.client_id === "string" ? creds.client_id.trim() : "";
  const clientSecret = typeof creds?.client_secret === "string" ? creds.client_secret.trim() : "";
  if (!clientId || !clientSecret) {
    throw new Error("Google client JSON must contain web.client_id + web.client_secret or installed.client_id + installed.client_secret.");
  }
  return { clientId, clientSecret };
}

export function defaultOpenBrowser(url: string, platform: NodeJS.Platform = process.platform): void {
  try {
    const cmd = platform === "darwin" ? "open" : platform === "win32" ? "cmd" : "xdg-open";
    const args = platform === "win32" ? ["/c", "start", "", url] : [url];
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // Fallback URL is always printed to stdout.
  }
}

export function defaultDetectGhToken(): string | undefined {
  try {
    const out = execFileSync("gh", ["auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

const htmlPage = (title: string, message: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="font-family:system-ui,sans-serif;max-width:520px;margin:48px auto;padding:0 16px"><h2>${title}</h2><p>${message}</p></body></html>`;

/** Start a temporary HTTP server on 127.0.0.1 and resolve once /callback delivers a valid state & code. */
export function startCallbackServer(opts: CallbackWaitOptions): {
  listeningPort: Promise<number>;
  result: Promise<CallbackResult>;
  close: () => void;
} {
  const host = opts.host ?? "127.0.0.1";
  const timeoutMs = opts.timeoutMs ?? 5 * 60_000;
  let server: Server;
  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  let resolveResult!: (r: CallbackResult) => void;
  let rejectResult!: (err: Error) => void;

  const result = new Promise<CallbackResult>((resolvePromise, rejectPromise) => {
    resolveResult = resolvePromise;
    rejectResult = rejectPromise;
  });

  const finish = (fn: () => void) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    fn();
    server.close();
    server.closeAllConnections?.();
  };

  server = createHttpServer((req, res) => {
    const u = new URL(req.url ?? "/", `http://${host}:${opts.port}`);
    if (u.pathname !== "/callback") {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
      return;
    }
    const errParam = u.searchParams.get("error");
    const errDesc = u.searchParams.get("error_description");
    const state = u.searchParams.get("state") ?? "";
    const code = u.searchParams.get("code") ?? "";

    if (errParam) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(htmlPage("Authorization failed", "The provider returned an error. Return to your terminal."));
      finish(() => rejectResult(new Error(`OAuth authorization failed: ${errParam}${errDesc ? ` (${errDesc})` : ""}`)));
      return;
    }
    if (state !== opts.expectedState) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(htmlPage("Invalid state", "State verification failed. Please restart the auth command."));
      finish(() => rejectResult(new Error("OAuth state mismatch on callback.")));
      return;
    }
    if (!code) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(htmlPage("Missing code", "No authorization code was returned. Please retry."));
      finish(() => rejectResult(new Error("OAuth callback did not include an authorization code.")));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(htmlPage("Connected", "Authorization complete. You can close this tab and return to your terminal."));
    finish(() => resolveResult({ code, state }));
  });

  const listeningPort = new Promise<number>((resolvePort, rejectPort) => {
    server.once("error", (err: NodeJS.ErrnoException) => {
      const msg =
        err.code === "EADDRINUSE"
          ? `Port ${opts.port} is already in use. Re-run with --port <other> (and update your app's callback URL).`
          : `Could not start callback server on ${host}:${opts.port}: ${err.message}`;
      rejectPort(new Error(msg));
      finish(() => rejectResult(new Error(msg)));
    });
    server.listen(opts.port, host, () => {
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : opts.port;
      resolvePort(boundPort);
    });
  });

  timer = setTimeout(() => {
    finish(() => rejectResult(new Error(`Timed out waiting for OAuth callback on http://${host}:${opts.port}/callback.`)));
  }, timeoutMs);
  timer.unref?.();

  return {
    listeningPort,
    result,
    close: () => finish(() => rejectResult(new Error("Callback server closed."))),
  };
}

export async function defaultWaitForCallback(opts: CallbackWaitOptions): Promise<CallbackResult> {
  const srv = startCallbackServer(opts);
  await srv.listeningPort;
  return srv.result;
}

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

async function promptText(
  p: Prompter,
  deps: AuthDeps,
  label: string,
  opts: { current?: string; defaultValue?: string; secret?: boolean; validate?: (v: string) => string | undefined; required?: boolean } = {},
): Promise<string | undefined> {
  const hasCurrent = Boolean(opts.current?.trim());
  const hint = hasCurrent
    ? opts.secret
      ? "set, hidden; Enter keeps"
      : `current: ${opts.current}; Enter keeps`
    : opts.defaultValue
      ? `default: ${opts.defaultValue}; Enter accepts`
      : opts.required
        ? "required"
        : "Enter skips";
  for (let i = 0; i < 3; i++) {
    const raw = await ask(p, `  ${label} (${hint}): `, Boolean(opts.secret));
    if (raw === "") {
      if (hasCurrent) return opts.current!.trim();
      if (opts.defaultValue) return opts.defaultValue;
      if (!opts.required) return undefined;
      deps.out(`  ${label} is required.`);
      continue;
    }
    const problem = envValueProblem(raw) ?? opts.validate?.(raw);
    if (problem) {
      deps.out(`  ${problem}`);
      continue;
    }
    return raw;
  }
  throw new Error(`Aborted after 3 invalid attempts for ${label}.`);
}

async function postForm(
  deps: AuthDeps,
  url: string,
  form: Record<string, string>,
  headers: Record<string, string> = {},
  envForRedact: Record<string, string> = {},
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const res = await deps.fetch(url, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(form).toString(),
  });
  const raw = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    data = {};
  }
  if (!res.ok) {
    const desc = String(data.error_description ?? data.message ?? data.error ?? raw.slice(0, 200));
    throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}: ${redact(desc, envForRedact)}`);
  }
  return data;
}

async function getJson(
  deps: AuthDeps,
  url: string,
  headers: Record<string, string> = {},
  envForRedact: Record<string, string> = {},
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const res = await deps.fetch(url, { method: "GET", headers: { Accept: "application/json", ...headers } });
  const raw = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    data = {};
  }
  if (!res.ok) {
    const msg =
      typeof data.error === "object" && data.error
        ? (data.error as Record<string, unknown>).message
        : data.message ?? raw.slice(0, 200);
    throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}: ${redact(String(msg ?? "error"), envForRedact)}`);
  }
  return data;
}

async function runBrowserOAuth(
  deps: AuthDeps,
  opts: AuthOptions,
  authorizeUrl: string,
  expectedState: string,
): Promise<CallbackResult> {
  const wait = deps.waitForCallback ?? defaultWaitForCallback;
  const waiter = wait({ port: opts.port, expectedState });
  deps.out(`  Opening browser for authorization...`);
  deps.out(`  If it does not open, visit:\n  ${authorizeUrl}`);
  if (!opts.noBrowser) {
    (deps.openBrowser ?? defaultOpenBrowser)(authorizeUrl);
  }
  return waiter;
}

// ---------------------------------------------------------------------------------------------
// Per-platform auth flows
// ---------------------------------------------------------------------------------------------

async function authGitHub(deps: AuthDeps, p: Prompter, values: Record<string, string>): Promise<string[]> {
  const ghToken = (deps.detectGhToken ?? defaultDetectGhToken)();
  if (ghToken) {
    const problem = envValueProblem(ghToken);
    if (!problem && (await yesNo(p, "  Detected active `gh auth token`. Import it into GITHUB_TOKEN?", true))) {
      values.GITHUB_TOKEN = ghToken;
      deps.out("  Imported GITHUB_TOKEN from `gh` CLI (hidden).");
      return ["GITHUB_TOKEN"];
    }
  } else {
    deps.out("  `gh` CLI token not found. Create a fine-grained PAT at https://github.com/settings/personal-access-tokens/new");
  }
  const token = await promptText(p, deps, "GITHUB_TOKEN", { current: values.GITHUB_TOKEN, secret: true });
  if (token) {
    values.GITHUB_TOKEN = token;
    return ["GITHUB_TOKEN"];
  }
  return [];
}

async function authGoogle(
  deps: AuthDeps,
  p: Prompter,
  values: Record<string, string>,
  opts: AuthOptions,
): Promise<string[]> {
  let clientId = values.GOOGLE_CLIENT_ID?.trim() || "";
  let clientSecret = values.GOOGLE_CLIENT_SECRET?.trim() || "";

  if (opts.googleClientJson) {
    const jsonPath = isAbsolute(opts.googleClientJson) ? opts.googleClientJson : resolve(process.cwd(), opts.googleClientJson);
    const reader = deps.readFile ?? ((f: string) => readFileSync(f, "utf8"));
    const parsed = parseGoogleClientJson(reader(jsonPath));
    clientId = parsed.clientId;
    clientSecret = parsed.clientSecret;
  } else if (clientId && clientSecret && (await yesNo(p, "  Reuse existing GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET?", true))) {
    // keep existing
  } else {
    const maybeJson = await ask(p, "  Path to Google OAuth client JSON (or press Enter to paste ID & secret): ");
    if (maybeJson) {
      const jsonPath = isAbsolute(maybeJson) ? maybeJson : resolve(process.cwd(), maybeJson);
      const reader = deps.readFile ?? ((f: string) => readFileSync(f, "utf8"));
      const parsed = parseGoogleClientJson(reader(jsonPath));
      clientId = parsed.clientId;
      clientSecret = parsed.clientSecret;
    } else {
      clientId = (await promptText(p, deps, "GOOGLE_CLIENT_ID", { current: clientId, required: true })) as string;
      clientSecret = (await promptText(p, deps, "GOOGLE_CLIENT_SECRET", { current: clientSecret, secret: true, required: true })) as string;
    }
  }

  const redirectUri = `http://127.0.0.1:${opts.port}/callback`;
  const state = (deps.random ?? randomBytes)(16).toString("hex");
  const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", GOOGLE_SCOPES);
  authUrl.searchParams.set("access_type", "offline");
  authUrl.searchParams.set("prompt", "consent");
  authUrl.searchParams.set("state", state);

  deps.out(`  Make sure ${redirectUri} is listed as an Authorized redirect URI on your Google OAuth client.`);
  const { code } = await runBrowserOAuth(deps, opts, authUrl.toString(), state);
  const tokenData = await postForm(
    deps,
    "https://oauth2.googleapis.com/token",
    {
      client_id: clientId,
      client_secret: clientSecret,
      code,
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
    },
    {},
    { ...values, GOOGLE_CLIENT_SECRET: clientSecret },
  );
  const refreshToken = typeof tokenData.refresh_token === "string" ? tokenData.refresh_token.trim() : "";
  if (!refreshToken) {
    throw new Error("Google did not return a refresh_token. Revoke prior access at myaccount.google.com/permissions and retry.");
  }

  values.GOOGLE_CLIENT_ID = clientId;
  values.GOOGLE_CLIENT_SECRET = clientSecret;
  values.GSC_REFRESH_TOKEN = refreshToken;
  values.YOUTUBE_REFRESH_TOKEN = refreshToken;
  const saved = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GSC_REFRESH_TOKEN", "YOUTUBE_REFRESH_TOKEN"];

  const site = await promptText(p, deps, "GSC_SITE_URL (e.g. sc-domain:youxai.app)", {
    current: values.GSC_SITE_URL,
    validate: siteUrl,
  });
  if (site) {
    values.GSC_SITE_URL = site;
    saved.push("GSC_SITE_URL");
  }
  deps.out("  Google connected: saved shared refresh token to GSC_REFRESH_TOKEN and YOUTUBE_REFRESH_TOKEN.");
  return saved;
}

async function authLinkedIn(
  deps: AuthDeps,
  p: Prompter,
  values: Record<string, string>,
  opts: AuthOptions,
): Promise<string[]> {
  const clientId = (await promptText(p, deps, "LINKEDIN_CLIENT_ID", { current: values.LINKEDIN_CLIENT_ID, required: true })) as string;
  const clientSecret = (await promptText(p, deps, "LINKEDIN_CLIENT_SECRET", {
    current: values.LINKEDIN_CLIENT_SECRET,
    secret: true,
    required: true,
  })) as string;

  const redirectUri = `http://127.0.0.1:${opts.port}/callback`;
  const state = (deps.random ?? randomBytes)(16).toString("hex");
  const authUrl = new URL("https://www.linkedin.com/oauth/v2/authorization");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("scope", "openid profile w_member_social");

  deps.out(`  Make sure ${redirectUri} is in your LinkedIn app's Authorized redirect URLs.`);
  const { code } = await runBrowserOAuth(deps, opts, authUrl.toString(), state);
  const tokenData = await postForm(
    deps,
    "https://www.linkedin.com/oauth/v2/accessToken",
    {
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
    },
    {},
    { ...values, LINKEDIN_CLIENT_SECRET: clientSecret },
  );
  const accessToken = typeof tokenData.access_token === "string" ? tokenData.access_token.trim() : "";
  if (!accessToken) throw new Error("LinkedIn did not return an access_token.");

  const userinfo = await getJson(
    deps,
    "https://api.linkedin.com/v2/userinfo",
    { Authorization: `Bearer ${accessToken}` },
    { ...values, LINKEDIN_ACCESS_TOKEN: accessToken },
  );
  const sub = typeof userinfo.sub === "string" ? userinfo.sub : "";
  const name = typeof userinfo.name === "string" ? userinfo.name : "member";
  deps.out(`  LinkedIn connected: ${name}${sub ? ` (urn:li:person:${sub})` : ""}.`);

  values.LINKEDIN_CLIENT_ID = clientId;
  values.LINKEDIN_CLIENT_SECRET = clientSecret;
  values.LINKEDIN_ACCESS_TOKEN = accessToken;
  return ["LINKEDIN_CLIENT_ID", "LINKEDIN_CLIENT_SECRET", "LINKEDIN_ACCESS_TOKEN"];
}

async function authX(
  deps: AuthDeps,
  p: Prompter,
  values: Record<string, string>,
  opts: AuthOptions,
): Promise<string[]> {
  const clientId = (await promptText(p, deps, "X_CLIENT_ID", { current: values.X_CLIENT_ID, required: true })) as string;
  const clientSecret = await promptText(p, deps, "X_CLIENT_SECRET (optional for public PKCE apps)", {
    current: values.X_CLIENT_SECRET,
    secret: true,
  });

  const redirectUri = `http://127.0.0.1:${opts.port}/callback`;
  const rand = deps.random ?? randomBytes;
  const state = rand(16).toString("hex");
  const { codeVerifier, codeChallenge } = createPkcePair(rand);

  const authUrl = new URL("https://x.com/i/oauth2/authorize");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", "tweet.read tweet.write users.read bookmark.read offline.access");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");

  deps.out(`  Make sure ${redirectUri} is set as your X app's Callback URI (OAuth 2.0).`);
  const { code } = await runBrowserOAuth(deps, opts, authUrl.toString(), state);
  const headers: Record<string, string> = {};
  const form: Record<string, string> = {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  };
  if (clientSecret) {
    headers.Authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
  } else {
    form.client_id = clientId;
  }
  const tokenData = await postForm(
    deps,
    "https://api.x.com/2/oauth2/token",
    form,
    headers,
    { ...values, X_CLIENT_SECRET: clientSecret ?? "" },
  );
  const accessToken = typeof tokenData.access_token === "string" ? tokenData.access_token.trim() : "";
  if (!accessToken) throw new Error("X did not return an access_token.");
  const refreshToken = typeof tokenData.refresh_token === "string" ? tokenData.refresh_token.trim() : "";

  values.X_CLIENT_ID = clientId;
  values.X_ACCESS_TOKEN = accessToken;
  const saved = ["X_CLIENT_ID", "X_ACCESS_TOKEN"];
  if (clientSecret) {
    values.X_CLIENT_SECRET = clientSecret;
    saved.push("X_CLIENT_SECRET");
  }
  if (refreshToken) {
    values.X_REFRESH_TOKEN = refreshToken;
    saved.push("X_REFRESH_TOKEN");
    deps.out("  X connected with offline.access (auto-refresh enabled).");
  } else {
    deps.out("  X connected (no refresh_token returned; ensure offline.access scope is enabled for auto-refresh).");
  }
  return saved;
}

async function authReddit(deps: AuthDeps, p: Prompter, values: Record<string, string>): Promise<string[]> {
  const clientId = (await promptText(p, deps, "REDDIT_CLIENT_ID", { current: values.REDDIT_CLIENT_ID, required: true })) as string;
  const clientSecret = (await promptText(p, deps, "REDDIT_CLIENT_SECRET", {
    current: values.REDDIT_CLIENT_SECRET,
    secret: true,
    required: true,
  })) as string;
  const suggestedUa = values.REDDIT_USER_AGENT?.trim() || "social-ops-mcp/0.1 (read-only)";
  const userAgent = (await promptText(p, deps, "REDDIT_USER_AGENT", {
    defaultValue: suggestedUa,
    required: true,
  })) as string;

  const tokenData = await postForm(
    deps,
    "https://www.reddit.com/api/v1/access_token",
    { grant_type: "client_credentials" },
    {
      Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
      "User-Agent": userAgent,
    },
    { ...values, REDDIT_CLIENT_SECRET: clientSecret },
  );
  if (typeof tokenData.access_token !== "string" || !tokenData.access_token.trim()) {
    throw new Error("Reddit client-credentials check did not return an access_token.");
  }

  values.REDDIT_CLIENT_ID = clientId;
  values.REDDIT_CLIENT_SECRET = clientSecret;
  values.REDDIT_USER_AGENT = userAgent;
  deps.out("  Reddit verified (read-only client-credentials flow).");
  return ["REDDIT_CLIENT_ID", "REDDIT_CLIENT_SECRET", "REDDIT_USER_AGENT"];
}

async function authInstagram(
  deps: AuthDeps,
  p: Prompter,
  values: Record<string, string>,
  opts: AuthOptions,
): Promise<string[]> {
  const defaultHost = values.INSTAGRAM_GRAPH_HOST?.trim() || "graph.facebook.com";
  const host = (await promptText(p, deps, "INSTAGRAM_GRAPH_HOST (graph.facebook.com or graph.instagram.com)", {
    defaultValue: defaultHost,
    validate: (v) => (v === "graph.facebook.com" || v === "graph.instagram.com" ? undefined : "Use graph.facebook.com or graph.instagram.com."),
    required: true,
  })) as string;
  const version = values.META_GRAPH_VERSION?.trim() || "v23.0";

  const useOAuth = await yesNo(p, "  Run browser OAuth callback flow? (No = paste an existing token)", false);
  let shortOrCurrentToken: string;
  let appId = values.INSTAGRAM_APP_ID?.trim();
  let appSecret = values.INSTAGRAM_APP_SECRET?.trim();

  if (useOAuth) {
    appId = (await promptText(p, deps, "Instagram/Meta App ID", { current: appId, required: true })) as string;
    appSecret = (await promptText(p, deps, "Instagram/Meta App Secret", { current: appSecret, secret: true, required: true })) as string;
    const redirectUri = `http://127.0.0.1:${opts.port}/callback`;
    const state = (deps.random ?? randomBytes)(16).toString("hex");
    const authUrl =
      host === "graph.instagram.com"
        ? new URL("https://www.instagram.com/oauth/authorize")
        : new URL(`https://www.facebook.com/${version}/dialog/oauth`);
    authUrl.searchParams.set("client_id", appId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set(
      "scope",
      host === "graph.instagram.com"
        ? "instagram_business_basic,instagram_business_content_publish,instagram_business_manage_insights"
        : "instagram_basic,instagram_content_publish,instagram_manage_insights,pages_show_list,pages_read_engagement",
    );

    const { code } = await runBrowserOAuth(deps, opts, authUrl.toString(), state);
    const exchangeUrl =
      host === "graph.instagram.com"
        ? "https://api.instagram.com/oauth/access_token"
        : `https://graph.facebook.com/${version}/oauth/access_token`;
    const tokenData =
      host === "graph.instagram.com"
        ? await postForm(
            deps,
            exchangeUrl,
            { client_id: appId, client_secret: appSecret, grant_type: "authorization_code", redirect_uri: redirectUri, code },
            {},
            { ...values, INSTAGRAM_APP_SECRET: appSecret },
          )
        : await getJson(
            deps,
            `${exchangeUrl}?${new URLSearchParams({ client_id: appId, client_secret: appSecret, redirect_uri: redirectUri, code }).toString()}`,
            {},
            { ...values, INSTAGRAM_APP_SECRET: appSecret },
          );
    shortOrCurrentToken = typeof tokenData.access_token === "string" ? tokenData.access_token.trim() : "";
    if (!shortOrCurrentToken) throw new Error("Instagram OAuth exchange did not return an access_token.");
  } else {
    shortOrCurrentToken = (await promptText(p, deps, "INSTAGRAM_ACCESS_TOKEN", {
      current: values.INSTAGRAM_ACCESS_TOKEN,
      secret: true,
      required: true,
    })) as string;
    appSecret = await promptText(p, deps, "App Secret (optional, to exchange for 60-day long-lived token)", {
      current: appSecret,
      secret: true,
    });
    if (appSecret && host === "graph.facebook.com") {
      appId = await promptText(p, deps, "Meta App ID (needed for graph.facebook.com long-lived token exchange)", {
        current: appId,
      });
    }
  }

  let finalToken = shortOrCurrentToken;
  if (appSecret && (host === "graph.instagram.com" || appId)) {
    const longUrl =
      host === "graph.instagram.com"
        ? `https://graph.instagram.com/access_token?${new URLSearchParams({
            grant_type: "ig_exchange_token",
            client_secret: appSecret,
            access_token: shortOrCurrentToken,
          }).toString()}`
        : `https://graph.facebook.com/${version}/oauth/access_token?${new URLSearchParams({
            grant_type: "fb_exchange_token",
            client_id: appId as string,
            client_secret: appSecret,
            fb_exchange_token: shortOrCurrentToken,
          }).toString()}`;
    const exchanged = await getJson(deps, longUrl, {}, { ...values, INSTAGRAM_APP_SECRET: appSecret, INSTAGRAM_ACCESS_TOKEN: shortOrCurrentToken });
    if (typeof exchanged.access_token === "string" && exchanged.access_token.trim()) {
      finalToken = exchanged.access_token.trim();
      deps.out("  Exchanged for a 60-day long-lived Instagram token.");
    }
  }

  let userId = values.INSTAGRAM_USER_ID?.trim();
  let username: string | undefined;
  try {
    const me = await getJson(
      deps,
      `https://${host}/${version}/me?fields=user_id,username`,
      { Authorization: `Bearer ${finalToken}` },
      { ...values, INSTAGRAM_ACCESS_TOKEN: finalToken },
    );
    const foundId = me.user_id ?? me.id;
    if (foundId) userId = String(foundId);
    if (typeof me.username === "string") username = me.username;
  } catch (err) {
    if (host === "graph.facebook.com") {
      const accounts = await getJson(
        deps,
        `https://${host}/${version}/me/accounts?fields=instagram_business_account{id,username}`,
        { Authorization: `Bearer ${finalToken}` },
        { ...values, INSTAGRAM_ACCESS_TOKEN: finalToken },
      ).catch(() => undefined);
      const igBiz = (accounts?.data as Array<{ instagram_business_account?: { id?: string; username?: string } }> | undefined)?.find(
        (a) => a.instagram_business_account?.id,
      )?.instagram_business_account;
      if (igBiz?.id) {
        userId = String(igBiz.id);
        username = igBiz.username;
      } else {
        throw err;
      }
    } else {
      throw err;
    }
  }
  if (!userId) {
    userId = (await promptText(p, deps, "INSTAGRAM_USER_ID", {
      current: values.INSTAGRAM_USER_ID,
      validate: (v) => (/^\d{5,30}$/.test(v) ? undefined : "Expected numeric account id."),
      required: true,
    })) as string;
  }

  values.INSTAGRAM_ACCESS_TOKEN = finalToken;
  values.INSTAGRAM_USER_ID = userId;
  values.INSTAGRAM_GRAPH_HOST = host;
  const saved = ["INSTAGRAM_ACCESS_TOKEN", "INSTAGRAM_USER_ID", "INSTAGRAM_GRAPH_HOST"];
  if (appId) {
    values.INSTAGRAM_APP_ID = appId;
    saved.push("INSTAGRAM_APP_ID");
  }
  if (appSecret) {
    values.INSTAGRAM_APP_SECRET = appSecret;
    saved.push("INSTAGRAM_APP_SECRET");
  }
  deps.out(`  Instagram connected${username ? ` (@${username})` : ""} (id stored).`);
  return saved;
}

// ---------------------------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------------------------

export async function runAuth(argv: string[], deps: AuthDeps): Promise<number> {
  let opts: AuthOptions;
  try {
    opts = parseAuthArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      deps.err(`${err.message}\n\n${AUTH_USAGE}`);
      return 2;
    }
    throw err;
  }
  if (opts.help) {
    deps.out(AUTH_USAGE);
    return 0;
  }

  const envFile = resolveEnvFile(opts, deps);
  const gitRoot = findGitRoot(envFile);
  if (gitRoot) {
    deps.err(`Refusing to use ${envFile}: it sits inside the git repository at ${gitRoot}. Secrets must live outside any repo. Pick another path with --file.`);
    return 2;
  }
  if (!deps.prompter) {
    deps.err("No terminal available for prompts.");
    return 2;
  }

  const existing = readExisting(envFile);
  if (existing.error) {
    deps.err(existing.error);
    return 1;
  }

  const values: Record<string, string> = { ...existing.values };
  const changed = new Set<string>();
  if (!values.SOCIAL_OPS_APPROVAL_SECRET?.trim()) {
    values.SOCIAL_OPS_APPROVAL_SECRET = generateApprovalSecret(deps.random);
    changed.add("SOCIAL_OPS_APPROVAL_SECRET");
    deps.out("SOCIAL_OPS_APPROVAL_SECRET: generated a new 32-byte secret (hidden).");
  }

  deps.out(`social-ops-mcp auth. Env file: ${envFile}`);
  const targets: AuthPlatform[] = opts.platform === "all" ? [...AUTH_PLATFORMS] : [opts.platform];
  const p = deps.prompter;

  let wroteAny = false;
  const persistProgress = (label: string, keys: string[]): void => {
    if (keys.length === 0 && !changed.size) return;
    writeEnvFileSecure(envFile, renderEnvFile(values));
    wroteAny = true;
    const perms = filePermissions(envFile);
    deps.out(`Saved ${label} to ${envFile} (mode ${perms.mode.toString(8)}): ${keys.join(", ")}.`);
  };

  try {
    for (const platform of targets) {
      if (opts.platform === "all") {
        const proceed = await yesNo(p, `\nAuthenticate ${platform}?`, false);
        if (!proceed) continue;
      } else {
        deps.out(`\n== ${platform} ==`);
      }
      const updated = await (async (): Promise<string[]> => {
        switch (platform) {
          case "github":
            return authGitHub(deps, p, values);
          case "google":
            return authGoogle(deps, p, values, opts);
          case "linkedin":
            return authLinkedIn(deps, p, values, opts);
          case "x":
            return authX(deps, p, values, opts);
          case "reddit":
            return authReddit(deps, p, values);
          case "instagram":
            return authInstagram(deps, p, values, opts);
        }
      })();
      if (updated.length > 0) {
        const batchKeys = [...updated];
        if (!wroteAny && changed.has("SOCIAL_OPS_APPROVAL_SECRET") && !batchKeys.includes("SOCIAL_OPS_APPROVAL_SECRET")) {
          batchKeys.unshift("SOCIAL_OPS_APPROVAL_SECRET");
        }
        for (const k of updated) changed.add(k);
        persistProgress(platform, batchKeys);
      }
    }

    if (changed.size === 0 && existing.exists) {
      deps.out("\nNo changes made.");
      return 0;
    }

    if (!wroteAny) {
      writeEnvFileSecure(envFile, renderEnvFile(values));
    }
    const perms = filePermissions(envFile);
    deps.out(`\nWrote ${envFile} (mode ${perms.mode.toString(8)}). Updated: ${[...changed].join(", ") || "none"}.`);
    return 0;
  } catch (err) {
    if (err instanceof InputEnded) {
      deps.err(
        wroteAny
          ? `Input ended early. Previously completed platforms were already saved to ${envFile}.`
          : "Input ended before auth finished. Nothing was written.",
      );
      return 1;
    }
    const msg = err instanceof Error ? err.message : String(err);
    deps.err(`Auth failed: ${redact(msg, values)}`);
    return 1;
  } finally {
    p.close();
  }
}
