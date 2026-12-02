#!/usr/bin/env node
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { loadEnvFile } from "node:process";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createContext } from "./context.js";
import { createServer } from "./server.js";

function loadSafeEnvFile(envFile: string): void {
  if (!isAbsolute(envFile)) {
    throw new Error("SOCIAL_OPS_ENV_FILE must be an absolute path.");
  }
  const mode = statSync(envFile).mode & 0o777;
  if ((mode & 0o077) !== 0) {
    console.error(`social-ops-mcp warning: ${envFile} has permissions ${mode.toString(8)}; restrict to 600 (chmod 600).`);
  }
  // Drop blank env vars (e.g. empty placeholders pasted from .env.example) so non-empty values
  // in SOCIAL_OPS_ENV_FILE (including SOCIAL_OPS_DRY_RUN=1) are never silently masked.
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && v.trim() === "") delete process.env[k];
  }
  loadEnvFile(envFile);
}

async function main(): Promise<void> {
  const envFile = process.env.SOCIAL_OPS_ENV_FILE?.trim();
  if (envFile) loadSafeEnvFile(envFile);
  const ctx = createContext(process.env);
  const server = createServer(ctx);
  await server.connect(new StdioServerTransport());
  // stdout is the protocol channel, so diagnostics go to stderr only.
  console.error(`social-ops-mcp ready (state: ${ctx.settings.stateDir}, dry run: ${ctx.settings.dryRun})`);
}

// `social-ops-mcp init ...` or `social-ops-mcp auth ...` run CLI wizards instead of the stdio server.
if (process.argv[2] === "init") {
  const { runCli } = await import("./cli-init.js");
  process.exitCode = await runCli(process.argv.slice(3));
} else if (process.argv[2] === "auth") {
  const { runAuthCli } = await import("./cli-auth.js");
  process.exitCode = await runAuthCli(process.argv.slice(3));
} else {
  main().catch((err) => {
    console.error(`social-ops-mcp failed to start: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
