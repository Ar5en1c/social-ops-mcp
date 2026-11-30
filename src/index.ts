#!/usr/bin/env node
import { loadEnvFile } from "node:process";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createContext } from "./context.js";
import { createServer } from "./server.js";

async function main(): Promise<void> {
  const envFile = process.env.SOCIAL_OPS_ENV_FILE?.trim();
  if (envFile) loadEnvFile(envFile); // existing env vars win, no dotenv dependency
  const ctx = createContext(process.env);
  const server = createServer(ctx);
  await server.connect(new StdioServerTransport());
  // stdout is the protocol channel, so diagnostics go to stderr only.
  console.error(`social-ops-mcp ready (state: ${ctx.settings.stateDir}, dry run: ${ctx.settings.dryRun})`);
}

main().catch((err) => {
  console.error(`social-ops-mcp failed to start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
