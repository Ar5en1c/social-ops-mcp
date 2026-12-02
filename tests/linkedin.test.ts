import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { escapeLinkedInText, MAX_LINKEDIN_VIDEO_BYTES } from "../src/adapters/linkedin.js";
import { callTool, FAKE, makeCtx, tempDir } from "./helpers.js";

const ENV = { LINKEDIN_ACCESS_TOKEN: FAKE.linkedin };

describe("linkedin adapter", () => {
  it("shows the member behind the token without leaking the email", async () => {
    const { ctx, mock } = makeCtx(ENV);
    mock.on("GET", "/v2/userinfo", { json: { sub: "abc123", name: "Pat Example", locale: { country: "US", language: "en" }, email: "pat@example.com" } });
    const r = await callTool(ctx, "linkedin_profile_info", {});
    expect(r).toMatchObject({ name: "Pat Example", member_id: "abc123", author_urn: "urn:li:person:abc123" });
    expect(JSON.stringify(r)).not.toContain("pat@example.com");
  });

  it("stages with a first comment and publishes the post, then the comment", async () => {
    const { ctx, mock } = makeCtx({ ...ENV, LINKEDIN_API_VERSION: "202601" });
    mock.on("GET", "/v2/userinfo", { json: { sub: "abc123" } });
    mock.on("POST", "/rest/posts", { status: 201, json: {}, headers: { "x-restli-id": "urn:li:share:777" } });
    mock.on("POST", "/comments", { status: 201, json: {} });
    const s = await callTool(ctx, "linkedin_stage_post", { text: "Launch day for my open source tool.", first_comment: "Repo: https://example.com/repo" });
    expect(s.preview).toContain("First comment");
    const r = await callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true });
    expect(r).toMatchObject({ published: true, post_urn: "urn:li:share:777", first_comment_posted: true });
    const post = mock.calls.find((c) => c.path === "/rest/posts")!;
    expect(post.json).toMatchObject({ author: "urn:li:person:abc123", visibility: "PUBLIC", lifecycleState: "PUBLISHED" });
    expect(post.headers["linkedin-version"]).toBe("202601");
    expect(post.headers["x-restli-protocol-version"]).toBe("2.0.0");
    const comment = mock.calls.find((c) => c.path.includes("/socialActions/"))!;
    expect(comment.url).toContain(encodeURIComponent("urn:li:share:777"));
    expect(comment.json).toMatchObject({ actor: "urn:li:person:abc123", object: "urn:li:share:777" });
    // the comment comes after the post
    expect(mock.calls.indexOf(comment)).toBeGreaterThan(mock.calls.indexOf(post));
  });

  it("uses LINKEDIN_AUTHOR_URN for company pages and skips the userinfo call", async () => {
    const { ctx, mock } = makeCtx({ ...ENV, LINKEDIN_AUTHOR_URN: "urn:li:organization:42" });
    mock.on("POST", "/rest/posts", { status: 201, json: {}, headers: { "x-restli-id": "urn:li:share:1" } });
    const s = await callTool(ctx, "linkedin_stage_post", { text: "Company update" });
    await callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true });
    expect(mock.calls.some((c) => c.path === "/v2/userinfo")).toBe(false);
    expect(mock.calls[0]?.json.author).toBe("urn:li:organization:42");
  });

  it("keeps the post as published when only the first comment fails", async () => {
    const { ctx, mock } = makeCtx({ ...ENV, LINKEDIN_AUTHOR_URN: "urn:li:person:p" });
    mock.on("POST", "/rest/posts", { status: 201, json: {}, headers: { "x-restli-id": "urn:li:share:5" } });
    mock.on("POST", "/comments", { status: 403, json: { message: "Not enough permissions" } });
    const s = await callTool(ctx, "linkedin_stage_post", { text: "Post", first_comment: "link" });
    const r = await callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true });
    expect(r.published).toBe(true);
    expect(r.first_comment_posted).toBe(false);
    expect(r.first_comment_error).toContain("403");
    expect(ctx.store.load(s.draft_id)?.status).toBe("published");
  });

  it("escapes LinkedIn little-text markup but leaves hashtags alone", () => {
    expect(escapeLinkedInText("a (b) [c] {d} <e> @f | g ~ h * i _ j \\ #tag")).toBe(
      "a \\(b\\) \\[c\\] \\{d\\} \\<e\\> \\@f \\| g \\~ h \\* i \\_ j \\\\ #tag",
    );
  });

  it("enforces the 3000 character limit and warns on dashes", async () => {
    const { ctx } = makeCtx(ENV);
    await expect(callTool(ctx, "linkedin_stage_post", { text: "a".repeat(3001) })).rejects.toThrow(/limit is 3000/);
    const s = await callTool(ctx, "linkedin_stage_post", { text: "Big news — finally shipped." });
    expect(s.warnings[0]).toContain("em dash");
  });

  it("explains missing credentials", async () => {
    const { ctx } = makeCtx({});
    await expect(callTool(ctx, "linkedin_profile_info", {})).rejects.toThrow(/LinkedIn is not configured\. Missing: LINKEDIN_ACCESS_TOKEN/);
  });

  it("validates LinkedIn video staging (missing, empty, non-mp4, >200MB, title without path) and records SHA-256", async () => {
    const { ctx } = makeCtx(ENV);
    const dir = tempDir("li-vid-");
    await expect(callTool(ctx, "linkedin_stage_post", { text: "hi", video_title: "Demo" })).rejects.toThrow(/video_title requires video_path/);
    await expect(callTool(ctx, "linkedin_stage_post", { text: "hi", video_path: join(dir, "missing.mp4") })).rejects.toThrow(/not found/);

    const emptyMp4 = join(dir, "empty.mp4");
    writeFileSync(emptyMp4, Buffer.alloc(0));
    await expect(callTool(ctx, "linkedin_stage_post", { text: "hi", video_path: emptyMp4 })).rejects.toThrow(/non-empty/);

    const wrongExt = join(dir, "clip.mov");
    writeFileSync(wrongExt, Buffer.from("abc"));
    await expect(callTool(ctx, "linkedin_stage_post", { text: "hi", video_path: wrongExt })).rejects.toThrow(/\.mp4/);

    const okMp4 = join(dir, "demo.mp4");
    const bytes = Buffer.from("0123456789abcdef");
    writeFileSync(okMp4, bytes);
    const s = await callTool(ctx, "stage_post", {
      platform: "linkedin",
      text: "Check out this video",
      video_path: okMp4,
      video_title: "Product Demo",
    });
    expect(s.preview).toContain("LinkedIn video post");
    expect(s.preview).toContain("Product Demo");
    const draft = ctx.store.load(s.draft_id)!;
    expect(draft.content.video_file_size).toBe(bytes.length);
    expect(draft.content.video_sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(MAX_LINKEDIN_VIDEO_BYTES).toBe(200 * 1024 * 1024);
  });

  it("rejects LinkedIn video publish if file was tampered with (even with identical size) and skips upload in dry_run", async () => {
    const dir = tempDir("li-tamper-");
    const mp4 = join(dir, "demo.mp4");
    writeFileSync(mp4, Buffer.from("original-content-1234"));

    const { ctx: dryCtx, mock: dryMock } = makeCtx({ ...ENV, SOCIAL_OPS_DRY_RUN: "1", LINKEDIN_AUTHOR_URN: "urn:li:person:p" });
    const stagedDry = await callTool(dryCtx, "linkedin_stage_post", { text: "Dry run video", video_path: mp4 });
    const dryRes = await callTool(dryCtx, "publish_approved_draft", {
      draft_id: stagedDry.draft_id,
      approval_hash: stagedDry.approval_hash,
      confirm_human_approved: true,
    });
    expect(dryRes.dry_run).toBe(true);
    expect(dryMock.calls).toHaveLength(0);

    // Tamper with exact same byte length -> SHA-256 check catches it!
    writeFileSync(mp4, Buffer.from("tampered-content-1234"));
    await expect(
      callTool(dryCtx, "publish_approved_draft", {
        draft_id: stagedDry.draft_id,
        approval_hash: stagedDry.approval_hash,
        confirm_human_approved: true,
      }),
    ).rejects.toThrow(/changed after staging/);
    expect(dryMock.calls).toHaveLength(0);
  });

  it("executes LinkedIn rest/videos chunked initializeUpload, PUT parts, finalizeUpload, rest/posts, and first_comment", async () => {
    const dir = tempDir("li-pub-");
    const mp4 = join(dir, "launch.mp4");
    const payload = Buffer.from("AAAAABBBBB"); // 10 bytes split into two 5-byte chunks
    writeFileSync(mp4, payload);

    const { ctx, mock } = makeCtx({ ...ENV, LINKEDIN_AUTHOR_URN: "urn:li:person:p99" });
    mock.on("POST", "/rest/videos?action=initializeUpload", {
      json: {
        value: {
          video: "urn:li:video:vid-777",
          uploadToken: "tok-upload",
          uploadInstructions: [
            { uploadUrl: "https://upload.linkedin.test/part1", firstByte: 0, lastByte: 4 },
            { uploadUrl: "https://upload.linkedin.test/part2", firstByte: 5, lastByte: 9 },
          ],
        },
      },
    });
    mock.on("PUT", "upload.linkedin.test/part1", { status: 200, headers: { etag: '"etag-1"' }, text: "" });
    mock.on("PUT", "upload.linkedin.test/part2", { status: 200, headers: { etag: '"etag-2"' }, text: "" });
    mock.on("POST", "/rest/videos?action=finalizeUpload", { status: 200, json: {} });
    mock.on("POST", "/rest/posts", { status: 201, json: {}, headers: { "x-restli-id": "urn:li:share:888" } });
    mock.on("POST", "/comments", { status: 201, json: {} });

    const staged = await callTool(ctx, "linkedin_stage_post", {
      text: "Video launch!",
      video_path: mp4,
      video_title: "Launch Walkthrough",
      first_comment: "Docs link here",
    });
    const res = await callTool(ctx, "publish_approved_draft", {
      draft_id: staged.draft_id,
      approval_hash: staged.approval_hash,
      confirm_human_approved: true,
    });

    expect(res).toMatchObject({
      published: true,
      post_urn: "urn:li:share:888",
      video_urn: "urn:li:video:vid-777",
      first_comment_posted: true,
    });
    expect(mock.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /rest/videos",
      "PUT /part1",
      "PUT /part2",
      "POST /rest/videos",
      "POST /rest/posts",
      "POST /rest/socialActions/urn%3Ali%3Ashare%3A888/comments",
    ]);

    const initCall = mock.calls[0]!;
    expect(initCall.json).toEqual({
      initializeUploadRequest: { owner: "urn:li:person:p99", fileSizeBytes: 10, uploadCaptions: false, uploadThumbnail: false },
    });

    const put1 = mock.calls[1]!;
    const put2 = mock.calls[2]!;
    expect(Buffer.from(put1.bytes!).toString("utf8")).toBe("AAAAA");
    expect(Buffer.from(put2.bytes!).toString("utf8")).toBe("BBBBB");
    expect(put1.headers["content-type"]).toBe("application/octet-stream");
    expect(put1.headers.authorization).toBeUndefined();

    const finalizeCall = mock.calls[3]!;
    expect(finalizeCall.json).toEqual({
      finalizeUploadRequest: {
        video: "urn:li:video:vid-777",
        uploadToken: "tok-upload",
        uploadedPartIds: ['"etag-1"', '"etag-2"'],
      },
    });

    const postCall = mock.calls[4]!;
    expect(postCall.json.content).toEqual({
      media: { id: "urn:li:video:vid-777", title: "Launch Walkthrough" },
    });
  });
});
