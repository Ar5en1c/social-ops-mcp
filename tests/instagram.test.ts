import { describe, expect, it } from "vitest";
import { callTool, FAKE, makeCtx } from "./helpers.js";

const ENV = { INSTAGRAM_ACCESS_TOKEN: FAKE.instagram, INSTAGRAM_USER_ID: FAKE.ig_user };

describe("instagram adapter", () => {
  it("returns account stats, recent posts with reach and the publishing quota", async () => {
    const { ctx, mock } = makeCtx(ENV);
    mock.on("GET", `/${FAKE.ig_user}/content_publishing_limit`, { json: { data: [{ quota_usage: 3, config: { quota_total: 50, quota_duration: 86400 } }] } });
    mock.on("GET", `/${FAKE.ig_user}/media`, {
      json: { data: [{ id: "m1", media_type: "REELS", timestamp: "2026-06-10T10:00:00+0000", permalink: "https://instagram.com/p/1", caption: "hello", like_count: 25, comments_count: 4 }] },
    });
    mock.on("GET", "/m1/insights", { json: { data: [{ name: "reach", values: [{ value: 900 }] }] } });
    mock.on("GET", `/${FAKE.ig_user}?`, { json: { username: "creator", followers_count: 5000, media_count: 80 } });
    const r = await callTool(ctx, "instagram_account_stats", {});
    expect(r.account).toMatchObject({ username: "creator", followers: 5000, media_count: 80 });
    expect(r.recent_posts[0]).toMatchObject({ id: "m1", likes: 25, comments: 4, reach: 900 });
    expect(r.content_publishing_limit).toEqual({ used: 3, total: 50, window_seconds: 86400 });
    expect(mock.calls.every((c) => c.method === "GET")).toBe(true);
    // tokens travel in the header, never in the URL
    expect(mock.calls.every((c) => c.headers.authorization === `Bearer ${FAKE.instagram}` && !c.url.includes(FAKE.instagram))).toBe(true);
  });

  it("tolerates a failing quota call and per-post reach errors", async () => {
    const { ctx, mock } = makeCtx(ENV);
    mock.on("GET", "content_publishing_limit", { status: 400, json: { error: { message: "nope" } } });
    mock.on("GET", `/${FAKE.ig_user}/media`, { json: { data: [{ id: "m1", media_type: "IMAGE" }] } });
    mock.on("GET", "/insights", { status: 400, json: { error: { message: "unsupported" } } });
    mock.on("GET", `/${FAKE.ig_user}?`, { json: { username: "creator" } });
    const r = await callTool(ctx, "instagram_account_stats", {});
    expect(r.recent_posts[0].reach).toBeNull();
    expect(r.content_publishing_limit.unavailable).toContain("nope");
  });

  it("stages an image or reel and validates the media url and caption", async () => {
    const { ctx, mock } = makeCtx(ENV);
    const s = await callTool(ctx, "instagram_stage_post", { media_type: "REELS", media_url: "https://cdn.example.com/reel.mp4", caption: "New reel" });
    expect(s.preview).toContain("Reel");
    expect(mock.calls).toHaveLength(0);
    await expect(callTool(ctx, "instagram_stage_post", { media_type: "IMAGE", media_url: "http://cdn.example.com/a.jpg" })).rejects.toThrow(/https/);
    await expect(callTool(ctx, "instagram_stage_post", { media_type: "IMAGE", media_url: "/local/a.jpg" })).rejects.toThrow(/valid URL/);
    await expect(callTool(ctx, "instagram_stage_post", { media_type: "IMAGE", media_url: "https://x.example/a.jpg", caption: "a".repeat(2201) })).rejects.toThrow(/limit is 2200/);
  });

  it("publishes a reel: container, poll until FINISHED, then media_publish", async () => {
    const { ctx, mock, slept } = makeCtx(ENV);
    let polls = 0;
    mock.on("POST", `/${FAKE.ig_user}/media_publish`, { json: { id: "media9" } });
    mock.on("POST", `/${FAKE.ig_user}/media`, { json: { id: "cont1" } });
    mock.on("GET", "/cont1", () => ({ json: { status_code: ++polls < 3 ? "IN_PROGRESS" : "FINISHED" } }));
    mock.on("GET", "/media9", { json: { permalink: "https://instagram.com/reel/abc" } });
    const s = await callTool(ctx, "instagram_stage_post", { media_type: "REELS", media_url: "https://cdn.example.com/reel.mp4", caption: "New reel" });
    const r = await callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true });
    expect(r).toMatchObject({ published: true, media_id: "media9", container_id: "cont1", permalink: "https://instagram.com/reel/abc" });
    const create = mock.calls.find((c) => c.method === "POST" && c.path.endsWith("/media"))!;
    expect(create.body).toContain("media_type=REELS");
    expect(create.body).toContain("video_url=https%3A%2F%2Fcdn.example.com%2Freel.mp4");
    expect(polls).toBe(3);
    expect(slept).toEqual([5000, 5000]);
    // container id was recorded before media_publish
    expect(ctx.store.load(s.draft_id)?.progress?.container_id).toBe("cont1");
  });

  it("publishes an image with image_url", async () => {
    const { ctx, mock } = makeCtx(ENV);
    mock.on("POST", "/media_publish", { json: { id: "media1" } });
    mock.on("POST", `/${FAKE.ig_user}/media`, { json: { id: "c2" } });
    mock.on("GET", "/c2", { json: { status_code: "FINISHED" } });
    mock.on("GET", "/media1", { json: {} });
    const s = await callTool(ctx, "instagram_stage_post", { media_type: "IMAGE", media_url: "https://cdn.example.com/a.jpg" });
    await callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true });
    expect(mock.calls.find((c) => c.path.endsWith("/media") && c.method === "POST")?.body).toContain("image_url=");
  });

  it("does not call media_publish when the container ends in ERROR, and closes the draft", async () => {
    const { ctx, mock } = makeCtx(ENV);
    mock.on("POST", `/${FAKE.ig_user}/media`, { json: { id: "c3" } });
    mock.on("GET", "/c3", { json: { status_code: "ERROR", status: "Video format not supported" } });
    mock.on("POST", "/media_publish", { json: { id: "should-not-happen" } });
    const s = await callTool(ctx, "instagram_stage_post", { media_type: "REELS", media_url: "https://cdn.example.com/bad.mov" });
    await expect(callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true })).rejects.toThrow(/ERROR.*Video format/s);
    expect(mock.calls.some((c) => c.path.endsWith("/media_publish"))).toBe(false);
    expect(ctx.store.load(s.draft_id)?.status).toBe("failed");
  });

  it("explains missing credentials", async () => {
    const { ctx } = makeCtx({});
    await expect(callTool(ctx, "instagram_account_stats", {})).rejects.toThrow(/Missing: INSTAGRAM_ACCESS_TOKEN, INSTAGRAM_USER_ID/);
  });
});
