import { describe, expect, it } from "vitest";
import { callTool, FAKE, makeCtx } from "./helpers.js";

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
});
