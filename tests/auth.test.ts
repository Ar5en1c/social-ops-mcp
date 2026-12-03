import { createHash } from "node:crypto";
import { get as httpGet } from "node:http";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createPkcePair,
  parseAuthArgs,
  parseGoogleClientJson,
  runAuth,
  startCallbackServer,
  type AuthDeps,
} from "../src/auth.js";
import { parseEnvText, type Prompter } from "../src/init.js";
import { mockFetch, tempDir } from "./helpers.js";

function scripted(answers: string[]): Prompter & { asked: string[]; secretAsked: string[] } {
  const queue = [...answers];
  const asked: string[] = [];
  const secretAsked: string[] = [];
  return {
    asked,
    secretAsked,
    async ask(q) {
      asked.push(q);
      return queue.length ? (queue.shift() as string) : null;
    },
    async askSecret(q) {
      secretAsked.push(q);
      return queue.length ? (queue.shift() as string) : null;
    },
    close() {},
  };
}

function makeAuthHarness(opts: {
  answers?: string[];
  home?: string;
  env?: Record<string, string>;
  ghToken?: string;
  callbackCode?: string;
} = {}) {
  const home = opts.home ?? tempDir("auth-home-");
  const out: string[] = [];
  const err: string[] = [];
  const opened: string[] = [];
  const mock = mockFetch();
  const prompter = scripted(opts.answers ?? []);
  const deps: AuthDeps = {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    home,
    env: opts.env ?? {},
    prompter,
    fetch: mock.fetch,
    random: (n) => Buffer.alloc(n, 0x22),
    openBrowser: (url) => opened.push(url),
    waitForCallback: async ({ expectedState }) => ({ code: opts.callbackCode ?? "auth-code-123", state: expectedState }),
    detectGhToken: () => opts.ghToken,
  };
  return { deps, home, out, err, opened, mock, prompter, allOutput: () => [...out, ...err, ...prompter.asked, ...prompter.secretAsked].join("\n") };
}

describe("auth arg parsing and pure helpers", () => {
  it("parses platform, --file, --port, --google-client-json and --no-browser", () => {
    expect(parseAuthArgs(["google", "--file", "/tmp/my.env", "--port", "9090", "--google-client-json", "/tmp/client.json", "--no-browser"])).toEqual({
      help: false,
      platform: "google",
      envFile: "/tmp/my.env",
      port: 9090,
      googleClientJson: "/tmp/client.json",
      noBrowser: true,
    });
    expect(parseAuthArgs([]).platform).toBe("all");
    expect(() => parseAuthArgs(["myspace"])).toThrow(/Unknown platform/);
    expect(() => parseAuthArgs(["x", "--port", "99999"])).toThrow(/Invalid --port/);
  });

  it("computes standard PKCE S256 verifier and challenge", () => {
    const { codeVerifier, codeChallenge } = createPkcePair(() => Buffer.alloc(32, 0x33));
    const expected = createHash("sha256").update(codeVerifier).digest("base64url");
    expect(codeChallenge).toBe(expected);
  });

  it("parses both web and installed Google client JSON formats", () => {
    expect(parseGoogleClientJson(JSON.stringify({ web: { client_id: "id1", client_secret: "sec1" } }))).toEqual({
      clientId: "id1",
      clientSecret: "sec1",
    });
    expect(parseGoogleClientJson(JSON.stringify({ installed: { client_id: "id2", client_secret: "sec2" } }))).toEqual({
      clientId: "id2",
      clientSecret: "sec2",
    });
    expect(() => parseGoogleClientJson("{}")).toThrow(/web\.client_id/);
  });

  it("runs a real loopback HTTP callback server, validates state and captures code", async () => {
    const srv = startCallbackServer({ port: 0, expectedState: "good-state", timeoutMs: 5000 });
    const port = await srv.listeningPort;

    const getStatus = (pathAndQuery: string) =>
      new Promise<number>((resolve, reject) => {
        httpGet(`http://127.0.0.1:${port}${pathAndQuery}`, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }).on("error", reject);
      });

    // Valid callback resolves code & state and shuts server down
    const [status, result] = await Promise.all([
      getStatus("/callback?code=cb-code-99&state=good-state"),
      srv.result,
    ]);
    expect(status).toBe(200);
    expect(result).toEqual({ code: "cb-code-99", state: "good-state" });

    // Mismatched state rejects with 400
    const badSrv = startCallbackServer({ port: 0, expectedState: "expected-state", timeoutMs: 5000 });
    const badPort = await badSrv.listeningPort;
    const [badStatus] = await Promise.all([
      new Promise<number>((resolve, reject) => {
        httpGet(`http://127.0.0.1:${badPort}/callback?code=c&state=wrong-state`, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }).on("error", reject);
      }),
      expect(badSrv.result).rejects.toThrow(/state mismatch/i),
    ]);
    expect(badStatus).toBe(400);
  });
});

describe("auth platform flows", () => {
  it("github: auto-imports `gh auth token` with 1 keystroke, saves mode 0600, auto-generates approval secret, never leaks token", async () => {
    const h = makeAuthHarness({ answers: ["y"], ghToken: "ghp_SUPER_SECRET_CLI_TOKEN_123" });
    mkdirSync(join(h.home, ".config", "social-ops-mcp"), { recursive: true });

    expect(await runAuth(["github"], h.deps)).toBe(0);

    const envPath = join(h.home, ".config", "social-ops-mcp", "env");
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
    const saved = parseEnvText(readFileSync(envPath, "utf8"));
    expect(saved.GITHUB_TOKEN).toBe("ghp_SUPER_SECRET_CLI_TOKEN_123");
    expect(saved.SOCIAL_OPS_APPROVAL_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(h.allOutput()).not.toContain("ghp_SUPER_SECRET_CLI_TOKEN_123");
    expect(h.allOutput()).not.toContain(saved.SOCIAL_OPS_APPROVAL_SECRET);
  });

  it("google: reads --google-client-json, authorizes GSC + YouTube in one flow, saves both refresh tokens and GSC_SITE_URL", async () => {
    const jsonPath = join(tempDir("g-json-"), "client.json");
    writeFileSync(jsonPath, JSON.stringify({ installed: { client_id: "g-cid", client_secret: "g-csec-SECRET" } }));

    const h = makeAuthHarness({ answers: ["sc-domain:youxai.app"], callbackCode: "g-code-77" });
    h.mock.on("POST", "oauth2.googleapis.com/token", (call) => {
      const form = new URLSearchParams(call.body);
      expect(form.get("code")).toBe("g-code-77");
      expect(form.get("client_id")).toBe("g-cid");
      expect(form.get("client_secret")).toBe("g-csec-SECRET");
      expect(form.get("redirect_uri")).toBe("http://127.0.0.1:8787/callback");
      return { json: { access_token: "g-acc", refresh_token: "1//shared-refresh-SECRET" } };
    });

    expect(await runAuth(["google", "--google-client-json", jsonPath], h.deps)).toBe(0);
    expect(h.opened).toHaveLength(1);
    const authUrl = new URL(h.opened[0]!);
    expect(authUrl.searchParams.get("access_type")).toBe("offline");
    expect(authUrl.searchParams.get("prompt")).toBe("consent");
    const scopes = authUrl.searchParams.get("scope")!.split(" ");
    expect(scopes).toEqual([
      "https://www.googleapis.com/auth/webmasters.readonly",
      "https://www.googleapis.com/auth/youtube.readonly",
      "https://www.googleapis.com/auth/yt-analytics.readonly",
      "https://www.googleapis.com/auth/youtube.upload",
    ]);

    const saved = parseEnvText(readFileSync(join(h.home, ".social-ops-mcp", ".env"), "utf8"));
    expect(saved).toMatchObject({
      GOOGLE_CLIENT_ID: "g-cid",
      GOOGLE_CLIENT_SECRET: "g-csec-SECRET",
      GSC_REFRESH_TOKEN: "1//shared-refresh-SECRET",
      YOUTUBE_REFRESH_TOKEN: "1//shared-refresh-SECRET",
      GSC_SITE_URL: "sc-domain:youxai.app",
    });
    expect(h.allOutput()).not.toContain("g-csec-SECRET");
    expect(h.allOutput()).not.toContain("1//shared-refresh-SECRET");
  });

  it("linkedin: exchanges code on 8787/callback and confirms user via /v2/userinfo", async () => {
    const h = makeAuthHarness({ answers: ["li-cid", "li-csec-SECRET"], callbackCode: "li-code-1" });
    h.mock.on("POST", "linkedin.com/oauth/v2/accessToken", { json: { access_token: "li-access-SECRET" } });
    h.mock.on("GET", "api.linkedin.com/v2/userinfo", { json: { sub: "member42", name: "Ada Founder" } });

    expect(await runAuth(["linkedin"], h.deps)).toBe(0);
    const authUrl = new URL(h.opened[0]!);
    expect(authUrl.searchParams.get("scope")).toBe("openid profile w_member_social");
    expect(h.out.join("\n")).toContain("Ada Founder (urn:li:person:member42)");

    const saved = parseEnvText(readFileSync(join(h.home, ".social-ops-mcp", ".env"), "utf8"));
    expect(saved.LINKEDIN_ACCESS_TOKEN).toBe("li-access-SECRET");
    expect(h.allOutput()).not.toContain("li-access-SECRET");
    expect(h.allOutput()).not.toContain("li-csec-SECRET");
  });

  it("x: performs OAuth 2.0 PKCE S256 and saves access + refresh tokens", async () => {
    const h = makeAuthHarness({ answers: ["x-cid-1", ""], callbackCode: "x-code-1" });
    h.mock.on("POST", "api.x.com/2/oauth2/token", (call) => {
      const form = new URLSearchParams(call.body);
      expect(form.get("client_id")).toBe("x-cid-1");
      expect(form.get("code_verifier")).toBeTruthy();
      return { json: { access_token: "x-acc-SECRET", refresh_token: "x-ref-SECRET" } };
    });

    expect(await runAuth(["x", "--port", "9001"], h.deps)).toBe(0);
    const authUrl = new URL(h.opened[0]!);
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:9001/callback");
    expect(authUrl.searchParams.get("scope")).toBe("tweet.read tweet.write users.read bookmark.read offline.access");

    const saved = parseEnvText(readFileSync(join(h.home, ".social-ops-mcp", ".env"), "utf8"));
    expect(saved).toMatchObject({
      X_CLIENT_ID: "x-cid-1",
      X_ACCESS_TOKEN: "x-acc-SECRET",
      X_REFRESH_TOKEN: "x-ref-SECRET",
    });
    expect(h.allOutput()).not.toContain("x-acc-SECRET");
    expect(h.allOutput()).not.toContain("x-ref-SECRET");
  });

  it("reddit: verifies credentials with client-credentials grant and accepts suggested user agent", async () => {
    const h = makeAuthHarness({ answers: ["rd-id", "rd-sec-SECRET", ""] });
    h.mock.on("POST", "reddit.com/api/v1/access_token", (call) => {
      expect(call.headers.authorization).toBe(`Basic ${Buffer.from("rd-id:rd-sec-SECRET").toString("base64")}`);
      expect(call.headers["user-agent"]).toContain("social-ops-mcp/0.1");
      return { json: { access_token: "rd-short-tok", expires_in: 3600 } };
    });

    expect(await runAuth(["reddit"], h.deps)).toBe(0);
    const saved = parseEnvText(readFileSync(join(h.home, ".social-ops-mcp", ".env"), "utf8"));
    expect(saved).toMatchObject({
      REDDIT_CLIENT_ID: "rd-id",
      REDDIT_CLIENT_SECRET: "rd-sec-SECRET",
      REDDIT_USER_AGENT: "social-ops-mcp/0.1 (read-only)",
    });
    expect(h.allOutput()).not.toContain("rd-sec-SECRET");
  });

  it("instagram: exchanges short-lived token for 60-day token and auto-fetches INSTAGRAM_USER_ID respecting host", async () => {
    const h = makeAuthHarness({
      answers: [
        "graph.instagram.com", // host
        "n", // paste token instead of OAuth
        "ig-short-SECRET",
        "ig-app-secret-SECRET",
      ],
    });
    h.mock.on("GET", "graph.instagram.com/access_token", (call) => {
      expect(call.url).toContain("grant_type=ig_exchange_token");
      return { json: { access_token: "ig-long-SECRET" } };
    });
    h.mock.on("GET", "graph.instagram.com/v23.0/me", (call) => {
      expect(call.headers.authorization).toBe("Bearer ig-long-SECRET");
      return { json: { user_id: "17841499999999999", username: "creator_ig" } };
    });

    expect(await runAuth(["instagram"], h.deps)).toBe(0);
    const saved = parseEnvText(readFileSync(join(h.home, ".social-ops-mcp", ".env"), "utf8"));
    expect(saved).toMatchObject({
      INSTAGRAM_GRAPH_HOST: "graph.instagram.com",
      INSTAGRAM_ACCESS_TOKEN: "ig-long-SECRET",
      INSTAGRAM_USER_ID: "17841499999999999",
    });
    expect(h.allOutput()).not.toContain("ig-short-SECRET");
    expect(h.allOutput()).not.toContain("ig-long-SECRET");
    expect(h.allOutput()).not.toContain("ig-app-secret-SECRET");
  });

  it("refuses any --file inside a git repository", async () => {
    const repo = tempDir("auth-git-");
    mkdirSync(join(repo, ".git"));
    const h = makeAuthHarness();
    expect(await runAuth(["github", "--file", join(repo, ".env")], h.deps)).toBe(2);
    expect(h.err.join("\n")).toMatch(/inside the git repository/);
  });
});
