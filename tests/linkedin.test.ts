import { describe, expect, it } from "vitest";
import { escapeLinkedInText } from "../src/adapters/linkedin.js";
import { callTool, FAKE, makeCtx } from "./helpers.js";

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
});
