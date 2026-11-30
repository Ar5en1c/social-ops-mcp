import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parsePostId, redditRequest, TOKEN_URL } from "../src/adapters/reddit.js";
import { ALL_TOOLS } from "../src/tools.js";
import { callTool, FAKE, makeCtx } from "./helpers.js";

const ENV = { REDDIT_CLIENT_ID: "cid123", REDDIT_CLIENT_SECRET: FAKE.reddit_secret, REDDIT_USER_AGENT: "tests/1.0" };

function oauthRoute(mock: ReturnType<typeof makeCtx>["mock"]) {
  mock.on("POST", TOKEN_URL, { json: { access_token: "reddit-app-token", expires_in: 86400 } });
}

describe("reddit adapter (read-only)", () => {
  it("fetches live subreddit rules and settings", async () => {
    const { ctx, mock } = makeCtx(ENV);
    oauthRoute(mock);
    mock.on("GET", "/r/typescript/about/rules", { json: { rules: [{ priority: 0, short_name: "Be civil", kind: "all", description: "No attacks", violation_reason: "Incivility" }] } });
    mock.on("GET", "/r/typescript/about?", { json: { data: { title: "TypeScript", subscribers: 250000, over18: false, submission_type: "any", public_description: "Types!" } } });
    const r = await callTool(ctx, "reddit_subreddit_rules", { subreddit: "r/typescript" });
    expect(r.rules[0]).toMatchObject({ name: "Be civil", priority: 0 });
    expect(r.info).toMatchObject({ subscribers: 250000, over_18: false });
    expect(r.read_only_notice).toContain("never writes");
    const get = mock.calls.find((c) => c.path === "/r/typescript/about/rules")!;
    expect(get.headers.authorization).toBe("Bearer reddit-app-token");
    expect(get.headers["user-agent"]).toBe("tests/1.0");
  });

  it("returns post metrics and top comments", async () => {
    const { ctx, mock } = makeCtx({ REDDIT_ACCESS_TOKEN: "direct-token-123" });
    mock.on("GET", "/comments/abc123", {
      json: [
        { data: { children: [{ data: { id: "abc123", subreddit: "typescript", title: "Hello", author: "u1", score: 321, upvote_ratio: 0.94, num_comments: 58, created_utc: 1781000000, permalink: "/r/typescript/comments/abc123/hello/" } }] } },
        { data: { children: [{ kind: "t1", data: { author: "u2", score: 12, body: "nice", created_utc: 1781000100 } }, { kind: "more", data: {} }] } },
      ],
    });
    const r = await callTool(ctx, "reddit_post_metrics", { post: "https://www.reddit.com/r/typescript/comments/abc123/hello/" });
    expect(r).toMatchObject({ id: "abc123", score: 321, upvote_ratio: 0.94, comments: 58, permalink: "https://www.reddit.com/r/typescript/comments/abc123/hello/" });
    expect(r.top_comments).toEqual([expect.objectContaining({ author: "u2", score: 12, body: "nice" })]);
    expect(mock.calls.every((c) => c.method === "GET")).toBe(true);
    expect(mock.calls.some((c) => c.path === "/api/v1/access_token")).toBe(false); // direct token, no OAuth call
  });

  it("parses urls, fullnames and bare ids", () => {
    expect(parsePostId("https://reddit.com/r/x/comments/1abcde/title/")).toBe("1abcde");
    expect(parsePostId("t3_1ABCDE")).toBe("1abcde");
    expect(parsePostId("1abcde")).toBe("1abcde");
    expect(() => parsePostId("not a post")).toThrow(/post id/);
  });

  it("validates subreddit names", async () => {
    const { ctx } = makeCtx(ENV);
    await expect(callTool(ctx, "reddit_subreddit_rules", { subreddit: "../../api/submit" })).rejects.toThrow(/valid subreddit/);
  });

  it("explains missing credentials", async () => {
    const { ctx } = makeCtx({});
    await expect(callTool(ctx, "reddit_subreddit_rules", { subreddit: "typescript" })).rejects.toThrow(/Reddit is not configured\. Missing: REDDIT_CLIENT_ID, REDDIT_CLIENT_SECRET/);
  });

  it("the Reddit guard blocks every write, and only the OAuth token endpoint may use POST", async () => {
    const { ctx, mock } = makeCtx(ENV);
    for (const method of ["POST", "PUT"] as const) {
      await expect(redditRequest(ctx, { method, url: "https://oauth.reddit.com/api/submit" })).rejects.toThrow(/read-only/);
      await expect(redditRequest(ctx, { method, url: "https://oauth.reddit.com/api/comment" })).rejects.toThrow(/read-only/);
      await expect(redditRequest(ctx, { method, url: "https://oauth.reddit.com/api/vote" })).rejects.toThrow(/read-only/);
    }
    expect(mock.calls).toHaveLength(0);
  });

  it("across a full tool run the only non-GET call is the OAuth token fetch", async () => {
    const { ctx, mock } = makeCtx(ENV);
    oauthRoute(mock);
    mock.on("GET", "/about/rules", { json: { rules: [] } });
    mock.on("GET", "/about?", { json: { data: {} } });
    await callTool(ctx, "reddit_subreddit_rules", { subreddit: "typescript" });
    const writes = mock.calls.filter((c) => c.method !== "GET");
    expect(writes.map((c) => c.url)).toEqual([TOKEN_URL]);
    expect(writes[0]?.body).toBe("grant_type=client_credentials");
  });

  it("exposes no Reddit tool that can write", () => {
    const reddit = ALL_TOOLS.filter((t) => /reddit/i.test(t.name));
    expect(reddit.map((t) => t.name).sort()).toEqual(["reddit_post_metrics", "reddit_subreddit_rules"]);
    for (const t of reddit) {
      expect(t.annotations.readOnlyHint).toBe(true);
      expect(t.annotations.destructiveHint).toBe(false);
    }
    expect(ALL_TOOLS.some((t) => /(submit|comment|vote|reply|message).*reddit|reddit.*(submit|comment|vote|reply|message|stage|publish|post_to)/i.test(t.name))).toBe(false);
  });

  it("source has no Reddit write endpoints", () => {
    const src = readFileSync(join(__dirname, "../src/adapters/reddit.ts"), "utf8");
    for (const endpoint of ["/api/submit", "/api/comment", "/api/vote", "/api/compose", "/api/del", "/api/editusertext"]) {
      expect(src).not.toContain(endpoint);
    }
    // and no other adapter mentions reddit publishing
    for (const f of readdirSync(join(__dirname, "../src/adapters"))) {
      if (f === "reddit.ts") continue;
      expect(readFileSync(join(__dirname, "../src/adapters", f), "utf8").toLowerCase()).not.toContain("oauth.reddit.com");
    }
  });
});
