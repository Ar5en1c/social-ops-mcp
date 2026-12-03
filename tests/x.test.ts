import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseEnvText } from "../src/init.js";
import { callTool, FAKE, makeCtx, tempDir } from "./helpers.js";

const ENV = { X_ACCESS_TOKEN: FAKE.x };

describe("x adapter", () => {
  it("returns account stats and a recent-post summary for the token owner", async () => {
    const { ctx, mock } = makeCtx(ENV);
    mock.on("GET", "/2/users/me", { json: { data: { id: "9", username: "creator", name: "Creator", public_metrics: { followers_count: 1000, following_count: 50, tweet_count: 300 } } } });
    mock.on("GET", "/2/users/9/tweets", {
      json: { data: [
        { id: "1", text: "a", created_at: "2026-06-10T00:00:00Z", public_metrics: { like_count: 10, retweet_count: 2, reply_count: 1, quote_count: 0, impression_count: 500 } },
        { id: "2", text: "b", created_at: "2026-06-11T00:00:00Z", public_metrics: { like_count: 20, retweet_count: 4, reply_count: 3, quote_count: 1, impression_count: 900 } },
      ] },
    });
    const r = await callTool(ctx, "x_account_stats", {});
    expect(r.account).toMatchObject({ username: "creator", followers: 1000, total_posts: 300 });
    expect(r.recent_summary).toEqual({ posts: 2, avg_likes: 15, avg_reposts: 3, avg_replies: 2 });
    expect(mock.calls.every((c) => c.method === "GET" && c.headers.authorization === `Bearer ${FAKE.x}`)).toBe(true);
  });

  it("looks up another handle with only an app bearer token", async () => {
    const { ctx, mock } = makeCtx({ X_BEARER_TOKEN: "app-bearer-token-1" });
    mock.on("GET", "/2/users/by/username/someone", { json: { data: { id: "5", username: "someone", public_metrics: { followers_count: 7 } } } });
    mock.on("GET", "/2/users/5/tweets", { json: {} });
    const r = await callTool(ctx, "x_account_stats", { username: "@someone" });
    expect(r.account.followers).toBe(7);
    expect(r.recent_posts).toEqual([]);
    await expect(callTool(ctx, "x_account_stats", { username: "bad handle!" })).rejects.toThrow(/valid X handle/);
  });

  it("validates 280 weighted characters for a single post", async () => {
    const { ctx } = makeCtx(ENV);
    await expect(callTool(ctx, "x_stage_post", { text: "a".repeat(281) })).rejects.toThrow(/280/);
    expect((await callTool(ctx, "x_stage_post", { text: "a".repeat(280) })).draft_id).toMatch(/^drf_/);
  });

  it("validates every post of a thread and names the failing one", async () => {
    const { ctx } = makeCtx(ENV);
    await expect(callTool(ctx, "x_stage_post", { thread: ["ok one", "b".repeat(300), "ok three"] })).rejects.toThrow(/post 2\/3/);
    await expect(callTool(ctx, "x_stage_post", { thread: ["only one"] })).rejects.toThrow(/at least 2/);
    await expect(callTool(ctx, "x_stage_post", { text: "a", thread: ["a", "b"] })).rejects.toThrow(/either text/);
    await expect(callTool(ctx, "x_stage_post", {})).rejects.toThrow(/either text/);
  });

  it("publishes a thread as a reply chain and records progress", async () => {
    const { ctx, mock } = makeCtx(ENV);
    let n = 0;
    mock.on("POST", "/2/tweets", () => ({ status: 201, json: { data: { id: `t${++n}` } } }));
    const s = await callTool(ctx, "x_stage_post", { thread: ["one", "two", "three"] });
    const r = await callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true });
    expect(r.tweet_ids).toEqual(["t1", "t2", "t3"]);
    expect(r.url).toBe("https://x.com/i/status/t1");
    expect(mock.calls.map((c) => c.json.reply?.in_reply_to_tweet_id)).toEqual([undefined, "t1", "t2"]);
  });

  it("a thread that breaks halfway closes the draft and reports what already went out", async () => {
    const { ctx, mock } = makeCtx(ENV);
    let n = 0;
    mock.on("POST", "/2/tweets", () => (++n < 2 ? { status: 201, json: { data: { id: "t1" } } } : { status: 429, json: { title: "Too Many Requests" } }));
    const s = await callTool(ctx, "x_stage_post", { thread: ["one", "two"] });
    const args = { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true };
    await expect(callTool(ctx, "publish_approved_draft", args)).rejects.toThrow(/Partial progress.*t1/s);
    await expect(callTool(ctx, "publish_approved_draft", args)).rejects.toThrow(/failed earlier/);
    expect(mock.calls).toHaveLength(2);
  });

  it("explains missing credentials", async () => {
    const { ctx } = makeCtx({});
    await expect(callTool(ctx, "x_account_stats", {})).rejects.toThrow(/X is not configured\. Missing: X_ACCESS_TOKEN/);
    await expect(callTool(ctx, "x_stage_post", { text: "hi" })).rejects.toThrow(/X is not configured/);
  });

  it("a read-only bearer token can read but not stage", async () => {
    const { ctx } = makeCtx({ X_BEARER_TOKEN: "app-bearer-token-1" });
    await expect(callTool(ctx, "x_stage_post", { text: "hi" })).rejects.toThrow(/X_ACCESS_TOKEN/);
  });

  it("auto-refreshes on HTTP 401, retries once, caches in memory and persists rotated tokens to SOCIAL_OPS_ENV_FILE (mode 0600)", async () => {
    const envDir = tempDir("x-env-");
    const envFile = join(envDir, "env");
    writeFileSync(
      envFile,
      [
        "SOCIAL_OPS_APPROVAL_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        "X_CLIENT_ID=x-client-123",
        "X_ACCESS_TOKEN=expired-x-access-token",
        "X_REFRESH_TOKEN=old-x-refresh-token",
        "KEEP_OTHER_KEY=untouched-value",
      ].join("\n") + "\n",
      { mode: 0o600 },
    );
    chmodSync(envFile, 0o600);

    const { ctx, mock } = makeCtx({
      SOCIAL_OPS_ENV_FILE: envFile,
      X_CLIENT_ID: "x-client-123",
      X_ACCESS_TOKEN: "expired-x-access-token",
      X_REFRESH_TOKEN: "old-x-refresh-token",
    });

    mock.on("POST", "/2/oauth2/token", (call) => {
      const form = new URLSearchParams(call.body);
      expect(form.get("grant_type")).toBe("refresh_token");
      expect(form.get("refresh_token")).toBe("old-x-refresh-token");
      expect(form.get("client_id")).toBe("x-client-123");
      return {
        json: { access_token: "fresh-x-access-token", refresh_token: "rotated-x-refresh-token", expires_in: 7200 },
      };
    });
    mock.on("POST", "/2/tweets", (call) => {
      if (call.headers.authorization === "Bearer expired-x-access-token") {
        return { status: 401, json: { title: "Unauthorized" } };
      }
      if (call.headers.authorization === "Bearer fresh-x-access-token") {
        return { status: 201, json: { data: { id: "tweet-99" } } };
      }
      return { status: 500, json: {} };
    });

    const staged = await callTool(ctx, "x_stage_post", { text: "Auto refresh works!" });
    expect(mock.calls).toHaveLength(0); // staging stays offline

    const published = await callTool(ctx, "publish_approved_draft", {
      draft_id: staged.draft_id,
      approval_hash: staged.approval_hash,
      confirm_human_approved: true,
    });
    expect(published).toMatchObject({ published: true, tweet_ids: ["tweet-99"] });
    expect(mock.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /2/tweets",
      "POST /2/oauth2/token",
      "POST /2/tweets",
    ]);

    // Subsequent call uses in-memory cached token without refreshing again
    mock.on("GET", "/2/users/me", (call) => {
      expect(call.headers.authorization).toBe("Bearer fresh-x-access-token");
      return { json: { data: { id: "u1", username: "me", public_metrics: {} } } };
    });
    mock.on("GET", "/2/users/u1/tweets", { json: { data: [] } });
    await callTool(ctx, "x_account_stats", {});
    expect(mock.calls.filter((c) => c.path === "/2/oauth2/token")).toHaveLength(1);

    // Persisted file keeps mode 0600, other keys, and rotated tokens
    expect(statSync(envFile).mode & 0o777).toBe(0o600);
    const saved = parseEnvText(readFileSync(envFile, "utf8"));
    expect(saved).toMatchObject({
      X_ACCESS_TOKEN: "fresh-x-access-token",
      X_REFRESH_TOKEN: "rotated-x-refresh-token",
      X_CLIENT_ID: "x-client-123",
      KEEP_OTHER_KEY: "untouched-value",
    });
  });

  it("refreshes proactively when X_ACCESS_TOKEN is unset and uses Basic auth when X_CLIENT_SECRET is set", async () => {
    const { ctx, mock } = makeCtx({
      X_CLIENT_ID: "cid-1",
      X_CLIENT_SECRET: "csec-1",
      X_REFRESH_TOKEN: "rtok-1",
    });
    mock.on("POST", "/2/oauth2/token", (call) => {
      expect(call.headers.authorization).toBe(`Basic ${Buffer.from("cid-1:csec-1").toString("base64")}`);
      const form = new URLSearchParams(call.body);
      expect(form.get("grant_type")).toBe("refresh_token");
      expect(form.get("refresh_token")).toBe("rtok-1");
      return { json: { access_token: "new-tok-1" } };
    });
    mock.on("GET", "/2/users/me", (call) => {
      expect(call.headers.authorization).toBe("Bearer new-tok-1");
      return { json: { data: { id: "u2", username: "creator", public_metrics: { followers_count: 42 } } } };
    });
    mock.on("GET", "/2/users/u2/tweets", { json: { data: [] } });

    const r = await callTool(ctx, "x_account_stats", {});
    expect(r.account.followers).toBe(42);
  });

  it("fetches authenticated user bookmarks with author expansion, URLs, metrics, pagination and OAuth auto-refresh", async () => {
    const { ctx, mock } = makeCtx({
      X_CLIENT_ID: "cid-bm",
      X_ACCESS_TOKEN: "expired-bm-token",
      X_REFRESH_TOKEN: "rtok-bm",
    });
    mock.on("GET", "/2/users/me", (call) => {
      expect(new URL(call.url).searchParams.get("user.fields")).toBe("username,name");
      return { json: { data: { id: "u99", username: "reader", name: "Reader" } } };
    });
    mock.on("POST", "/2/oauth2/token", () => ({
      json: { access_token: "fresh-bm-token", refresh_token: "rtok-bm-2" },
    }));
    mock.on("GET", "/2/users/u99/bookmarks", (call) => {
      if (call.headers.authorization === "Bearer expired-bm-token") {
        return { status: 401, json: { title: "Unauthorized" } };
      }
      const u = new URL(call.url);
      expect(call.headers.authorization).toBe("Bearer fresh-bm-token");
      expect(u.searchParams.get("max_results")).toBe("25");
      expect(u.searchParams.get("pagination_token")).toBe("page-1");
      expect(u.searchParams.get("expansions")).toBe("author_id");
      expect(u.searchParams.get("tweet.fields")).toBe("created_at,public_metrics,entities");
      expect(u.searchParams.get("user.fields")).toBe("username,name");
      return {
        json: {
          data: [
            {
              id: "bm-1",
              author_id: "auth-7",
              created_at: "2026-12-01T12:00:00Z",
              text: "Great paper on calibration https://t.co/abc",
              entities: { urls: [{ url: "https://t.co/abc", expanded_url: "https://arxiv.org/abs/2601.00001" }] },
              public_metrics: { like_count: 120, retweet_count: 15, reply_count: 4, quote_count: 2, bookmark_count: 50, impression_count: 4200 },
            },
          ],
          includes: {
            users: [{ id: "auth-7", username: "researcher", name: "Dr. Research" }],
          },
          meta: { result_count: 1, next_token: "page-2" },
        },
      };
    });

    const r = await callTool(ctx, "x_bookmarks", { max_results: 25, pagination_token: "page-1" });
    expect(r.account).toEqual({ id: "u99", username: "reader", name: "Reader" });
    expect(r.count).toBe(1);
    expect(r.next_token).toBe("page-2");
    expect(r.bookmarks).toEqual([
      {
        id: "bm-1",
        url: "https://x.com/researcher/status/bm-1",
        created_at: "2026-12-01T12:00:00Z",
        author: { id: "auth-7", username: "researcher", name: "Dr. Research" },
        text: "Great paper on calibration https://t.co/abc",
        urls: ["https://arxiv.org/abs/2601.00001"],
        likes: 120,
        reposts: 15,
        replies: 4,
        quotes: 2,
        bookmarks: 50,
        impressions: 4200,
      },
    ]);
  });

  it("x_bookmarks requires OAuth 2.0 user auth and ignores app-only X_BEARER_TOKEN", async () => {
    const { ctx } = makeCtx({ X_BEARER_TOKEN: "app-bearer-only" });
    await expect(callTool(ctx, "x_bookmarks", {})).rejects.toThrow(/X_ACCESS_TOKEN/);
  });
});
