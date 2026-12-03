import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/server.js";
import { ALL_TOOLS } from "../src/tools.js";
import { FAKE, makeCtx } from "./helpers.js";

async function connect(env: Record<string, string> = {}) {
  const { ctx, mock, dir } = makeCtx(env);
  const server = createServer(ctx);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, ctx, mock, dir };
}

describe("MCP tools/list completeness", () => {
  it("every tool and every argument has a clear description (0 missing)", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const problems: string[] = [];
    for (const t of tools) {
      if (!t.description || t.description.trim().length < 40) problems.push(`${t.name}: description missing or too short`);
      if (!t.title) problems.push(`${t.name}: title missing`);
      if (!t.annotations || t.annotations.readOnlyHint === undefined || t.annotations.destructiveHint === undefined) {
        problems.push(`${t.name}: annotations missing`);
      }
      const schema = t.inputSchema as { type: string; properties?: Record<string, { description?: string }>; required?: string[] };
      if (schema.type !== "object") problems.push(`${t.name}: inputSchema is not an object`);
      for (const [arg, def] of Object.entries(schema.properties ?? {})) {
        if (!def.description || def.description.trim().length < 10) problems.push(`${t.name}.${arg}: argument description missing`);
      }
    }
    expect(problems).toEqual([]);
    expect(tools.length).toBe(ALL_TOOLS.length);
  });

  it("exposes the full tool set with unique names", async () => {
    const { client } = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.sort()).toEqual(
      [
        "connector_status", "stage_post", "publish_approved_draft", "list_drafts", "discard_draft", "lint_copy",
        "gsc_performance", "gsc_sitemaps", "youtube_channel_stats", "youtube_stage_draft",
        "instagram_account_stats", "instagram_stage_post", "linkedin_stage_post", "linkedin_profile_info",
        "x_stage_post", "x_account_stats", "x_bookmarks", "reddit_subreddit_rules", "reddit_post_metrics", "github_repo_stats",
      ].sort(),
    );
  });

  it("only publish_approved_draft is a destructive remote write; read tools are marked read-only", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const destructive = tools.filter((t) => t.annotations?.destructiveHint).map((t) => t.name);
    expect(destructive).toEqual(["publish_approved_draft"]);
    for (const t of tools.filter((t) => /(_stats|_bookmarks|_performance|_sitemaps|_rules|_metrics|_info|connector_status|list_drafts|lint_copy)$/.test(t.name))) {
      expect(t.annotations?.readOnlyHint, t.name).toBe(true);
    }
    for (const t of tools.filter((t) => /stage/.test(t.name))) expect(t.annotations?.openWorldHint, t.name).toBe(false);
  });

  it("publish_approved_draft requires all three arguments", async () => {
    const { client } = await connect();
    const tool = (await client.listTools()).tools.find((t) => t.name === "publish_approved_draft")!;
    expect((tool.inputSchema as { required: string[] }).required.sort()).toEqual(["approval_hash", "confirm_human_approved", "draft_id"]);
  });

  it("ships server instructions that describe the approval flow", async () => {
    const { client } = await connect();
    expect(client.getInstructions()).toMatch(/publish_approved_draft/);
    expect(client.getServerVersion()?.name).toBe("social-ops-mcp");
  });
});

describe("MCP tool calls", () => {
  it("runs the whole stage then publish flow over the protocol", async () => {
    const { client, mock } = await connect({ X_ACCESS_TOKEN: FAKE.x });
    mock.on("POST", "/2/tweets", { status: 201, json: { data: { id: "42" } } });
    const staged = await client.callTool({ name: "stage_post", arguments: { platform: "x", text: "hello world" } });
    expect(staged.isError).toBeFalsy();
    const s = JSON.parse((staged.content as { text: string }[])[0]!.text);
    expect(mock.calls).toHaveLength(0);
    const done = await client.callTool({ name: "publish_approved_draft", arguments: { draft_id: s.draft_id, approval_hash: s.approval_hash, confirm_human_approved: true } });
    expect(JSON.parse((done.content as { text: string }[])[0]!.text)).toMatchObject({ published: true, tweet_ids: ["42"] });
  });

  it("returns refusals and config problems as isError results, not protocol failures", async () => {
    const { client } = await connect({});
    const missing = await client.callTool({ name: "gsc_sitemaps", arguments: { site_url: "https://example.com/" } });
    expect(missing.isError).toBe(true);
    expect((missing.content as { text: string }[])[0]!.text).toContain("not configured");
    const refused = await client.callTool({ name: "publish_approved_draft", arguments: { draft_id: "drf_AAAAAAAAAAAA", approval_hash: "0".repeat(64), confirm_human_approved: true } });
    expect(refused.isError).toBe(true);
    expect((refused.content as { text: string }[])[0]!.text).toContain("Refused");
  });

  it("rejects stage_post for reddit at the schema level", async () => {
    const { client } = await connect({});
    const r = await client.callTool({ name: "stage_post", arguments: { platform: "reddit", text: "hi" } }).catch((e: Error) => e);
    const text = r instanceof Error ? r.message : JSON.stringify(r);
    expect(r instanceof Error || (r as { isError?: boolean }).isError).toBeTruthy();
    expect(text.toLowerCase()).toContain("invalid");
  });

  it("lint_copy works over the protocol with dashes", async () => {
    const { client } = await connect({});
    const r = await client.callTool({ name: "lint_copy", arguments: { text: "one — two", target: "x" } });
    expect(JSON.parse((r.content as { text: string }[])[0]!.text).warnings[0].code).toBe("dash");
  });
});

describe("repo hygiene", () => {
  const root = join(__dirname, "..");
  const files = ["package.json", ".env.example", "src/config.ts", "src/status.ts", "src/server.ts"];
  it("contains no personal tokens or private paths in tracked config", () => {
    for (const f of files) {
      const text = readFileSync(join(root, f), "utf8");
      expect(text, f).not.toMatch(/\/Users\/|C:\\Users\\|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,}/);
    }
  });
});

describe("docs", () => {
  it("README lists every tool and SETUP covers every platform", () => {
    const root = join(__dirname, "..");
    const readme = readFileSync(join(root, "README.md"), "utf8");
    const setup = readFileSync(join(root, "SETUP.md"), "utf8");
    for (const t of ALL_TOOLS) expect(readme, t.name).toContain(`\`${t.name}\``);
    for (const h of ["Google Search Console", "YouTube", "Instagram", "LinkedIn", "## X", "Reddit", "GitHub"]) expect(setup, h).toContain(h);
    const envExample = readFileSync(join(root, ".env.example"), "utf8");
    for (const name of ["GSC_REFRESH_TOKEN", "YOUTUBE_REFRESH_TOKEN", "INSTAGRAM_ACCESS_TOKEN", "LINKEDIN_ACCESS_TOKEN", "X_ACCESS_TOKEN", "REDDIT_CLIENT_ID", "GITHUB_TOKEN"]) {
      expect(envExample, name).toContain(name);
      expect(setup, name).toContain(name);
    }
  });
});
