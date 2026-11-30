import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { redact } from "./config.js";
import { ALL_TOOLS } from "./tools.js";
import type { Ctx } from "./types.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { version: string };

const INSTRUCTIONS = [
  "social-ops-mcp reads analytics from official platform APIs and publishes only through a two step approval gate.",
  "Read tools run directly. To post: call a stage tool (stage_post, x_stage_post, linkedin_stage_post, instagram_stage_post or youtube_stage_draft), show the returned preview to the human, and call publish_approved_draft with the draft_id, the exact approval_hash and confirm_human_approved true only after the human explicitly approves.",
  "Never publish on your own initiative and never invent an approval_hash. Reddit is read-only: use reddit_subreddit_rules and reddit_post_metrics to prepare, the human posts manually.",
  "Run connector_status first to see which platforms are configured.",
].join(" ");

export function createServer(ctx: Ctx): McpServer {
  const server = new McpServer({ name: "social-ops-mcp", version: pkg.version }, { instructions: INSTRUCTIONS });
  for (const tool of ALL_TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
      },
      (async (args: unknown) => {
        try {
          const result = await tool.handler(args ?? {}, ctx);
          return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          const message = redact(err instanceof Error ? err.message : String(err), ctx.env);
          return { isError: true, content: [{ type: "text" as const, text: message }] };
        }
      }) as never,
    );
  }
  return server;
}
