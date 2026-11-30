import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PublisherRegistry, publishApprovedDraft, stageDraft, discardDraft, MAX_FAILED_ATTEMPTS } from "../src/approval.js";
import { callTool, FAKE, makeCtx, NOW } from "./helpers.js";

const ENV = { X_ACCESS_TOKEN: FAKE.x };

function stageOne(ctx: ReturnType<typeof makeCtx>["ctx"], text = "Shipping the thing today.") {
  return callTool(ctx, "stage_post", { platform: "x", text });
}

function postRoute(mock: ReturnType<typeof makeCtx>["mock"]) {
  mock.on("POST", "api.x.com/2/tweets", { status: 201, json: { data: { id: "111" } } });
}

const audit = (dir: string) =>
  readFileSync(join(dir, "audit.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, any>);

describe("stage_post (step 1)", () => {
  it("saves a draft, returns id + sha256 hash + preview and sends nothing", async () => {
    const { ctx, mock, dir } = makeCtx(ENV);
    const s = await stageOne(ctx);
    expect(s.draft_id).toMatch(/^drf_[A-Za-z0-9_-]{12}$/);
    expect(s.approval_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(s.preview).toContain("Shipping the thing today.");
    expect(s.next_step).toContain("Nothing has been posted");
    expect(mock.calls).toHaveLength(0);
    const file = JSON.parse(readFileSync(join(dir, `${s.draft_id}.json`), "utf8"));
    expect(file.status).toBe("staged");
    expect(audit(dir)[0]?.event).toBe("staged");
  });

  it("refuses to stage when the platform is not configured, with a clear message", async () => {
    const { ctx } = makeCtx({});
    await expect(stageOne(ctx)).rejects.toThrow(/X is not configured\. Missing: X_ACCESS_TOKEN/);
  });

  it("blocks copy over the platform limit and lists every problem", async () => {
    const { ctx } = makeCtx(ENV);
    await expect(callTool(ctx, "stage_post", { platform: "x", text: "a".repeat(300) })).rejects.toThrow(/limit is 280/);
  });

  it("keeps the approval hash out of list_drafts", async () => {
    const { ctx } = makeCtx(ENV);
    const s = await stageOne(ctx);
    const list = await callTool(ctx, "list_drafts", {});
    expect(JSON.stringify(list)).not.toContain(s.approval_hash);
    expect(list.drafts[0].draft_id).toBe(s.draft_id);
  });
});

describe("publish_approved_draft (step 2)", () => {
  it("publishes with the right id, hash and confirmation, then writes the audit trail", async () => {
    const { ctx, mock, dir } = makeCtx(ENV);
    postRoute(mock);
    const s = await stageOne(ctx);
    const r = await callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true });
    expect(r.published).toBe(true);
    expect(r.tweet_ids).toEqual(["111"]);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]?.json.text).toBe("Shipping the thing today.");
    const events = audit(dir).map((e) => e.event);
    expect(events).toEqual(["staged", "publish_started", "published"]);
    expect(JSON.parse(readFileSync(join(dir, `${s.draft_id}.json`), "utf8")).status).toBe("published");
  });

  it("rejects a wrong hash, counts the attempt and posts nothing", async () => {
    const { ctx, mock, dir } = makeCtx(ENV);
    postRoute(mock);
    const s = await stageOne(ctx);
    await expect(
      callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: "0".repeat(64), confirm_human_approved: true }),
    ).rejects.toThrow(/approval_hash does not match \(1\/5/);
    expect(mock.calls).toHaveLength(0);
    expect(audit(dir).some((e) => e.event === "publish_refused" && e.code === "wrong_hash")).toBe(true);
  });

  it("rejects a malformed hash and a hash from another draft", async () => {
    const { ctx, mock } = makeCtx(ENV);
    postRoute(mock);
    const a = await stageOne(ctx, "first draft");
    const b = await stageOne(ctx, "second draft");
    for (const bad of ["", "abc", a.approval_hash]) {
      await expect(
        callTool(ctx, "publish_approved_draft", { draft_id: b.draft_id, approval_hash: bad, confirm_human_approved: true }),
      ).rejects.toThrow(/Refused/);
    }
    expect(mock.calls).toHaveLength(0);
  });

  it("locks the draft after too many wrong hashes, even for the right hash afterwards", async () => {
    const { ctx, mock } = makeCtx(ENV);
    postRoute(mock);
    const s = await stageOne(ctx);
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) {
      await expect(
        callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: "f".repeat(64), confirm_human_approved: true }),
      ).rejects.toThrow(/Refused/);
    }
    await expect(
      callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true }),
    ).rejects.toThrow(/locked/);
    expect(mock.calls).toHaveLength(0);
  });

  it("requires confirm_human_approved to be exactly true", async () => {
    const { ctx, mock } = makeCtx(ENV);
    postRoute(mock);
    const s = await stageOne(ctx);
    for (const confirm of [false, undefined, "true", 1]) {
      await expect(
        publishApprovedDraft(ctx, { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: confirm as never }),
      ).rejects.toThrow(/confirm_human_approved must be true/);
    }
    expect(mock.calls).toHaveLength(0);
  });

  it("refuses a replay of an already published draft and posts only once", async () => {
    const { ctx, mock } = makeCtx(ENV);
    postRoute(mock);
    const s = await stageOne(ctx);
    const args = { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true };
    await callTool(ctx, "publish_approved_draft", args);
    await expect(callTool(ctx, "publish_approved_draft", args)).rejects.toThrow(/already published/);
    expect(mock.calls).toHaveLength(1);
  });

  it("refuses an expired draft", async () => {
    let t = NOW.getTime();
    const { ctx, mock } = makeCtx({ ...ENV, SOCIAL_OPS_DRAFT_TTL_MINUTES: "10" }, undefined, { now: () => new Date(t) });
    postRoute(mock);
    const s = await stageOne(ctx);
    t += 11 * 60_000;
    await expect(
      callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true }),
    ).rejects.toThrow(/expired/);
    expect(mock.calls).toHaveLength(0);
  });

  it("still accepts a draft right before it expires", async () => {
    let t = NOW.getTime();
    const { ctx, mock } = makeCtx({ ...ENV, SOCIAL_OPS_DRAFT_TTL_MINUTES: "10" }, undefined, { now: () => new Date(t) });
    postRoute(mock);
    const s = await stageOne(ctx);
    t += 9 * 60_000;
    const r = await callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true });
    expect(r.published).toBe(true);
  });

  it("refuses a draft whose content was edited on disk after staging", async () => {
    const { ctx, mock, dir } = makeCtx(ENV);
    postRoute(mock);
    const s = await stageOne(ctx, "the approved text");
    const file = join(dir, `${s.draft_id}.json`);
    const draft = JSON.parse(readFileSync(file, "utf8"));
    draft.content.tweets = ["a different, unapproved text"];
    writeFileSync(file, JSON.stringify(draft));
    await expect(
      callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true }),
    ).rejects.toThrow(/modified after staging/);
    expect(mock.calls).toHaveLength(0);
  });

  it("refuses a tampered draft even if the attacker also rewrites the stored hash", async () => {
    const { ctx, mock, dir } = makeCtx(ENV);
    postRoute(mock);
    const s = await stageOne(ctx, "the approved text");
    const file = join(dir, `${s.draft_id}.json`);
    const draft = JSON.parse(readFileSync(file, "utf8"));
    draft.content.tweets = ["evil"];
    const { computeApprovalHash } = await import("../src/approval.js");
    draft.approval_hash = computeApprovalHash(draft);
    writeFileSync(file, JSON.stringify(draft));
    // The caller still holds the hash that the human saw, so it no longer matches.
    await expect(
      callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true }),
    ).rejects.toThrow(/approval_hash does not match/);
    expect(mock.calls).toHaveLength(0);
  });

  it("with SOCIAL_OPS_APPROVAL_SECRET the hash cannot be recomputed from the file alone", async () => {
    const { ctx, mock, dir } = makeCtx({ ...ENV, SOCIAL_OPS_APPROVAL_SECRET: "a-long-local-secret" });
    postRoute(mock);
    const s = await stageOne(ctx, "approved");
    const file = join(dir, `${s.draft_id}.json`);
    const draft = JSON.parse(readFileSync(file, "utf8"));
    const { computeApprovalHash } = await import("../src/approval.js");
    expect(computeApprovalHash(draft)).not.toBe(s.approval_hash); // plain sha256 differs from the HMAC
    expect(computeApprovalHash(draft, "a-long-local-secret")).toBe(s.approval_hash);
    draft.content.tweets = ["evil"];
    draft.approval_hash = computeApprovalHash(draft); // attacker has no secret
    writeFileSync(file, JSON.stringify(draft));
    await expect(
      callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: draft.approval_hash, confirm_human_approved: true }),
    ).rejects.toThrow(/modified after staging/);
    expect(mock.calls).toHaveLength(0);
  });

  it("rejects path traversal and unknown draft ids", async () => {
    const { ctx } = makeCtx(ENV);
    for (const id of ["../../etc/passwd", "drf_../../x", "drf_short", "nope"]) {
      await expect(
        callTool(ctx, "publish_approved_draft", { draft_id: id, approval_hash: "0".repeat(64), confirm_human_approved: true }),
      ).rejects.toThrow(/not a valid draft id/);
    }
    await expect(
      callTool(ctx, "publish_approved_draft", { draft_id: "drf_AAAAAAAAAAAA", approval_hash: "0".repeat(64), confirm_human_approved: true }),
    ).rejects.toThrow(/No draft/);
  });

  it("closes the draft when the platform fails, so a retry can never double post", async () => {
    const { ctx, mock, dir } = makeCtx(ENV);
    mock.on("POST", "api.x.com/2/tweets", { status: 503, json: { title: "Service Unavailable" } });
    const s = await stageOne(ctx);
    const args = { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true };
    await expect(callTool(ctx, "publish_approved_draft", args)).rejects.toThrow(/Publish failed/);
    await expect(callTool(ctx, "publish_approved_draft", args)).rejects.toThrow(/failed earlier/);
    expect(mock.calls).toHaveLength(1);
    expect(audit(dir).map((e) => e.event)).toContain("publish_failed");
  });

  it("a crash mid publish leaves a lock so the draft cannot be published again", async () => {
    const { ctx, mock } = makeCtx(ENV);
    postRoute(mock);
    const s = await stageOne(ctx);
    expect(ctx.store.acquirePublishLock(s.draft_id)).toBe(true); // simulates another process that already started
    await expect(
      callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true }),
    ).rejects.toThrow(/already started/);
    expect(mock.calls).toHaveLength(0);
  });

  it("dry run passes every gate but never calls the platform and keeps the draft publishable", async () => {
    const { ctx, mock } = makeCtx({ ...ENV, SOCIAL_OPS_DRY_RUN: "1" });
    postRoute(mock);
    const s = await stageOne(ctx);
    const r = await callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true });
    expect(r.dry_run).toBe(true);
    expect(r.published).toBe(false);
    expect(mock.calls).toHaveLength(0);
    expect(ctx.store.load(s.draft_id)?.status).toBe("staged");
    // dry run still enforces the gates
    await expect(
      callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: "1".repeat(64), confirm_human_approved: true }),
    ).rejects.toThrow(/Refused/);
  });

  it("discarded drafts can never be published", async () => {
    const { ctx, mock } = makeCtx(ENV);
    postRoute(mock);
    const s = await stageOne(ctx);
    expect((await callTool(ctx, "discard_draft", { draft_id: s.draft_id })).status).toBe("discarded");
    await expect(
      callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true }),
    ).rejects.toThrow(/discarded/);
    expect(() => discardDraft(ctx, s.draft_id)).toThrow(/cannot be discarded/);
    expect(mock.calls).toHaveLength(0);
  });

  it("never writes secrets or the post text into the audit log", async () => {
    const { ctx, mock, dir } = makeCtx(ENV);
    postRoute(mock);
    const s = await stageOne(ctx, "a very private draft sentence");
    await callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true });
    const raw = readFileSync(join(dir, "audit.jsonl"), "utf8");
    expect(raw).not.toContain(FAKE.x);
    expect(raw).not.toContain("a very private draft sentence");
    expect(raw).not.toContain(s.approval_hash);
  });
});

describe("Reddit can never be written to", () => {
  it("cannot be staged through any path", async () => {
    const { ctx } = makeCtx({ ...ENV, REDDIT_ACCESS_TOKEN: "tok-reddit-123456" });
    await expect(callTool(ctx, "stage_post", { platform: "reddit", text: "hello" })).rejects.toThrow();
    expect(() => stageDraft(ctx, { platform: "reddit" as never, content: {}, preview: "", warnings: [] })).toThrow(/cannot be staged/);
  });

  it("stage_post advertises only the four writable platforms", async () => {
    const { ALL_TOOLS } = await import("../src/tools.js");
    const stage = ALL_TOOLS.find((t) => t.name === "stage_post");
    const parsed = (stage?.inputSchema.platform as any).safeParse("reddit");
    expect(parsed.success).toBe(false);
  });

  it("no publisher can be registered for read-only platforms", () => {
    const registry = new PublisherRegistry();
    for (const platform of ["reddit", "gsc", "github"]) {
      expect(() => registry.register({ platform: platform as never, publish: async () => ({}) })).toThrow(/read-only by design/);
    }
    const { ctx } = makeCtx(ENV);
    expect(ctx.publishers.get("reddit")).toBeUndefined();
    expect(ctx.publishers.platforms().sort()).toEqual(["instagram", "linkedin", "x", "youtube"]);
  });

  it("a forged reddit draft file is refused at publish time", async () => {
    const { ctx, mock, dir } = makeCtx(ENV);
    const s = await stageOne(ctx);
    const file = join(dir, `${s.draft_id}.json`);
    const draft = JSON.parse(readFileSync(file, "utf8"));
    draft.platform = "reddit";
    writeFileSync(file, JSON.stringify(draft));
    await expect(
      callTool(ctx, "publish_approved_draft", { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true }),
    ).rejects.toThrow(/Refused/);
    expect(mock.calls).toHaveLength(0);
  });
});
