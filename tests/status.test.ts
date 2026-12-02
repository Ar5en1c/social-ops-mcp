import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { redact, SECRET_ENV_NAMES } from "../src/config.js";
import { callTool, makeCtx, tempDir } from "./helpers.js";

const SECRETS: Record<string, string> = Object.fromEntries(SECRET_ENV_NAMES.map((n, i) => [n, `SECRET-VALUE-${i}-do-not-leak-0123456789`]));

describe("connector_status", () => {
  it("reports every platform as not configured on an empty environment", async () => {
    const { ctx, mock } = makeCtx({});
    const r = await callTool(ctx, "connector_status", {});
    expect(r.platforms.map((p: any) => p.platform)).toEqual(["gsc", "youtube", "instagram", "linkedin", "x", "reddit", "github"]);
    const by = Object.fromEntries(r.platforms.map((p: any) => [p.platform, p]));
    for (const id of ["gsc", "youtube", "instagram", "linkedin", "x", "reddit"]) expect(by[id].status).toBe("not_configured");
    expect(by.github.status).toBe("public_access_only");
    expect(by.github.can_read).toBe(true);
    expect(by.instagram.missing).toEqual(["INSTAGRAM_ACCESS_TOKEN", "INSTAGRAM_USER_ID"]);
    expect(mock.calls).toHaveLength(0); // never touches the network
  });

  it("detects configured, partial and read-only states from the live environment", async () => {
    const { ctx } = makeCtx({
      X_ACCESS_TOKEN: "x-token-abcdef",
      INSTAGRAM_ACCESS_TOKEN: "ig-token-abcdef", // user id missing
      REDDIT_CLIENT_ID: "id-only",
      GSC_ACCESS_TOKEN: "gsc-token-abcdef",
      X_BEARER_TOKEN: "",
    });
    const r = await callTool(ctx, "connector_status", {});
    const by = Object.fromEntries(r.platforms.map((p: any) => [p.platform, p]));
    expect(by.x).toMatchObject({ status: "configured", can_read: true, can_stage_and_publish: true, writes: "approval_gated" });
    expect(by.instagram).toMatchObject({ status: "partial", can_stage_and_publish: false, missing: ["INSTAGRAM_USER_ID"] });
    expect(by.reddit).toMatchObject({ status: "partial", missing: ["REDDIT_CLIENT_SECRET"], writes: "never", can_stage_and_publish: false });
    expect(by.gsc).toMatchObject({ status: "configured", writes: "never", can_stage_and_publish: false });
    expect(r.server.publishable_platforms.sort()).toEqual(["instagram", "linkedin", "x", "youtube"]);
  });

  it("a bearer-only X setup can read but not publish", async () => {
    const { ctx } = makeCtx({ X_BEARER_TOKEN: "app-bearer-abcdef" });
    const x = (await callTool(ctx, "connector_status", { platform: "x" })).platforms[0];
    expect(x).toMatchObject({ status: "configured", can_read: true, can_stage_and_publish: false });
  });

  it("never leaks a secret value, even with every secret set", async () => {
    const { ctx } = makeCtx({ ...SECRETS, GSC_SITE_URL: "sc-domain:example.com", GITHUB_TOKEN: SECRETS.GITHUB_TOKEN });
    const out = JSON.stringify(await callTool(ctx, "connector_status", {}));
    for (const value of Object.values(SECRETS)) expect(out).not.toContain(value);
    expect(out).not.toContain("sc-domain:example.com"); // even non-secret values are names only
    expect(out).toContain("GITHUB_TOKEN"); // names are fine
    expect(JSON.parse(out).server.approval_secret_set).toBe(true);
  });

  it("filters to one platform", async () => {
    const { ctx } = makeCtx({});
    expect((await callTool(ctx, "connector_status", { platform: "reddit" })).platforms).toHaveLength(1);
  });
});

describe("secret redaction", () => {
  it("scrubs env secret values and token patterns", () => {
    const env = { GITHUB_TOKEN: "ghp_realsecretvalue123" };
    expect(redact("boom ghp_realsecretvalue123 boom", env)).toBe("boom [redacted] boom");
    expect(redact("url?access_token=abc123&x=1", {})).toBe("url?access_token=[redacted]&x=1");
    expect(redact("Authorization: Bearer abcdefghijklmnop", {})).toBe("Authorization: Bearer [redacted]");
  });

  it("network failures never echo credentials", async () => {
    const { ctx } = makeCtx({ GITHUB_TOKEN: "ghp_realsecretvalue123" });
    ctx.fetch = (async () => {
      throw new Error("connect failed for Bearer ghp_realsecretvalue123");
    }) as typeof fetch;
    const err = await callTool(ctx, "github_repo_stats", { repo: "a/b" }).catch((e: Error) => e);
    expect(err.message).toContain("request failed");
    expect(err.message).not.toContain("ghp_realsecretvalue123");
  });
});

describe("dry-run clarity and X refresh status", () => {
  it("clearly flags active SOCIAL_OPS_DRY_RUN and detects MCP config override against SOCIAL_OPS_ENV_FILE", async () => {
    const envFile = join(tempDir("status-env-"), "env");
    writeFileSync(envFile, "GITHUB_TOKEN=ghp_123456\n", { mode: 0o600 });
    const { ctx } = makeCtx({ SOCIAL_OPS_DRY_RUN: "1", SOCIAL_OPS_ENV_FILE: envFile });
    const r = await callTool(ctx, "connector_status", {});
    expect(r.warning).toMatch(/DRY RUN IS ACTIVE/);
    expect(r.warning).toMatch(/overridden by MCP config/);
    expect(r.server.dry_run).toBe(true);
    expect(r.server.dry_run_status).toMatch(/ACTIVE/);
    expect(r.server.dry_run_hint).toMatch(/MCP client config env block/);
  });

  it("reports X as read+write configured when X_CLIENT_ID and X_REFRESH_TOKEN are set without X_ACCESS_TOKEN", async () => {
    const { ctx } = makeCtx({ X_CLIENT_ID: "x-client-id-1", X_REFRESH_TOKEN: "x-refresh-secret-123" });
    const r = await callTool(ctx, "connector_status", { platform: "x" });
    expect(r.platforms[0]).toMatchObject({
      platform: "x",
      status: "configured",
      can_read: true,
      can_stage_and_publish: true,
    });
  });
});
