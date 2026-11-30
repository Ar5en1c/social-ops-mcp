import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { callTool, makeCtx, tempDir } from "./helpers.js";

const ENV = { YOUTUBE_ACCESS_TOKEN: "yt-access-token-1" };

function video(size = 2048): string {
  const p = join(tempDir("yt-video-"), "clip.mp4");
  writeFileSync(p, Buffer.alloc(size, 1));
  return p;
}

describe("youtube adapter", () => {
  it("summarises channel stats, recent videos and analytics", async () => {
    const { ctx, mock } = makeCtx(ENV);
    mock.on("GET", "/youtube/v3/channels", {
      json: { items: [{ id: "UC1", snippet: { title: "My Channel" }, statistics: { subscriberCount: "1200", viewCount: "99000", videoCount: "14" }, contentDetails: { relatedPlaylists: { uploads: "UU1" } } }] },
    });
    mock.on("GET", "/youtube/v3/playlistItems", { json: { items: [{ contentDetails: { videoId: "v1" } }, { contentDetails: { videoId: "v2" } }] } });
    mock.on("GET", "/youtube/v3/videos", {
      json: { items: [
        { id: "v1", snippet: { title: "One", publishedAt: "2026-06-01T00:00:00Z" }, statistics: { viewCount: "500", likeCount: "40", commentCount: "3" }, status: { privacyStatus: "public" } },
        { id: "v2", snippet: { title: "Two", publishedAt: "2026-06-05T00:00:00Z" }, statistics: { viewCount: "70", likeCount: "5", commentCount: "0" }, status: { privacyStatus: "private" } },
      ] },
    });
    mock.on("GET", "youtubeanalytics.googleapis.com/v2/reports", {
      json: { columnHeaders: [{ name: "views" }, { name: "estimatedMinutesWatched" }, { name: "subscribersGained" }], rows: [[570, 1800, 12]] },
    });
    const r = await callTool(ctx, "youtube_channel_stats", { max_videos: 2 });
    expect(r.channel).toMatchObject({ id: "UC1", subscribers: 1200, total_views: 99000 });
    expect(r.recent_videos).toHaveLength(2);
    expect(r.recent_videos[0]).toMatchObject({ video_id: "v1", views: 500, likes: 40, comments: 3, privacy: "public" });
    expect(r.analytics).toMatchObject({ days: 28, views: 570, estimatedMinutesWatched: 1800, subscribersGained: 12 });
    expect(mock.calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("keeps stats when only the Analytics scope is missing", async () => {
    const { ctx, mock } = makeCtx(ENV);
    mock.on("GET", "/youtube/v3/channels", { json: { items: [{ id: "UC1", snippet: {}, statistics: {}, contentDetails: {} }] } });
    mock.on("GET", "youtubeanalytics.googleapis.com", { status: 403, json: { error: { message: "Insufficient Permission" } } });
    const r = await callTool(ctx, "youtube_channel_stats", {});
    expect(r.analytics).toBeUndefined();
    expect(r.analytics_error).toContain("yt-analytics.readonly");
  });

  it("stages uploads as private by default", async () => {
    const { ctx, mock } = makeCtx(ENV);
    const s = await callTool(ctx, "youtube_stage_draft", { video_path: video(), title: "My first upload" });
    expect(s.preview).toContain("PRIVATE");
    expect(ctx.store.load(s.draft_id)?.content.privacy_status).toBe("private");
    expect(mock.calls).toHaveLength(0);
  });

  it("never stages a public upload without the explicit override", async () => {
    const { ctx } = makeCtx(ENV);
    await expect(callTool(ctx, "youtube_stage_draft", { video_path: video(), title: "t", privacy_status: "public" })).rejects.toThrow(/Refusing a public upload/);
    const ok = await callTool(ctx, "youtube_stage_draft", { video_path: video(), title: "t", privacy_status: "public", allow_public: true });
    expect(ok.warnings.join(" ")).toContain("PUBLIC");
    // the generic tool honours the same rule
    await expect(callTool(ctx, "stage_post", { platform: "youtube", title: "t", video_path: video(), privacy_status: "public" })).rejects.toThrow(/Refusing a public upload/);
  });

  it("validates file, title length and characters", async () => {
    const { ctx } = makeCtx(ENV);
    await expect(callTool(ctx, "youtube_stage_draft", { video_path: "/nonexistent/video.mp4", title: "t" })).rejects.toThrow(/not found/);
    await expect(callTool(ctx, "youtube_stage_draft", { video_path: video(), title: "x".repeat(101) })).rejects.toThrow(/limit is 100/);
    await expect(callTool(ctx, "youtube_stage_draft", { video_path: video(), title: "a <b>" })).rejects.toThrow(/angle|< and >/);
    const txt = join(tempDir(), "notes.txt");
    writeFileSync(txt, "hi");
    await expect(callTool(ctx, "youtube_stage_draft", { video_path: txt, title: "t" })).rejects.toThrow(/Unsupported video type/);
  });

  it("uploads through the resumable flow after approval, as private", async () => {
    const { ctx, mock } = makeCtx(ENV);
    mock.on("POST", "upload/youtube/v3/videos", { headers: { location: "https://upload.example/session/abc" }, json: {} });
    mock.on("PUT", "upload.example/session/abc", { json: { id: "vid123", status: { privacyStatus: "private" } } });
    const path = video(4096);
    const s = await callTool(ctx, "youtube_stage_draft", { video_path: path, title: "Launch day", description: "Notes", tags: ["mcp"] });
    const r = await callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true });
    expect(r).toMatchObject({ published: true, video_id: "vid123", url: "https://youtu.be/vid123", privacy_status: "private" });
    const init = mock.calls.find((c) => c.method === "POST")!;
    expect(init.url).toContain("uploadType=resumable");
    expect(init.headers["x-upload-content-length"]).toBe("4096");
    expect(init.json.status.privacyStatus).toBe("private");
    expect(init.json.snippet).toMatchObject({ title: "Launch day", description: "Notes", tags: ["mcp"] });
    expect(mock.calls.find((c) => c.method === "PUT")?.headers["content-length"]).toBe("4096");
  });

  it("refuses to publish if the video file changed after staging", async () => {
    const { ctx, mock } = makeCtx(ENV);
    const path = video(1000);
    const s = await callTool(ctx, "youtube_stage_draft", { video_path: path, title: "t" });
    writeFileSync(path, Buffer.alloc(1500, 2));
    await expect(callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true })).rejects.toThrow(/changed after staging/);
    expect(mock.calls).toHaveLength(0);
  });

  it("reports missing credentials at stage time", async () => {
    const { ctx } = makeCtx({});
    await expect(callTool(ctx, "youtube_stage_draft", { video_path: video(), title: "t" })).rejects.toThrow(/YouTube is not configured/);
  });
});
