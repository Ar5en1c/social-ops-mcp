// Live stdio handshake against the built server: initialize, then tools/list, then fail on any missing description.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const stateDir = mkdtempSync(join(tmpdir(), "social-ops-smoke-"));
const entry = new URL("../dist/index.js", import.meta.url).pathname;
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [entry],
  env: { PATH: process.env.PATH ?? "", SOCIAL_OPS_STATE_DIR: stateDir },
  stderr: "pipe",
});
const client = new Client({ name: "smoke", version: "1.0.0" });

try {
  await client.connect(transport); // sends initialize + initialized
  const info = client.getServerVersion();
  const { tools } = await client.listTools();
  let missing = 0;
  for (const t of tools) {
    if (!t.description?.trim()) missing++;
    for (const [arg, def] of Object.entries(t.inputSchema.properties ?? {})) {
      if (!def.description?.trim()) {
        missing++;
        console.error(`missing description: ${t.name}.${arg}`);
      }
    }
  }
  const status = await client.callTool({ name: "connector_status", arguments: {} });
  console.log(`initialize ok: ${info?.name} ${info?.version}`);
  console.log(`tools/list: ${tools.length} tools, ${missing} missing descriptions`);
  console.log(`connector_status call: ${status.isError ? "ERROR" : "ok"}`);
  // The init wizard: bootstrap an env file in a temp dir, then check it. Must end up mode 600 and healthy.
  const cli = new URL("../dist/cli-init.js", import.meta.url).pathname;
  const envFile = join(stateDir, "init", ".env");
  execFileSync(process.execPath, [cli, "--non-interactive", "--file", envFile], { stdio: "pipe" });
  execFileSync(process.execPath, [cli, "--check", "--non-interactive", "--file", envFile], { stdio: "pipe" });
  const initMode = (statSync(envFile).mode & 0o777).toString(8);
  console.log(`init bootstrap + check: ok (mode ${initMode})`);
  process.exitCode = missing === 0 && !status.isError && tools.length > 0 && initMode === "600" ? 0 : 1;
} catch (err) {
  console.error(`smoke test failed: ${err instanceof Error ? err.message : err}`);
  process.exitCode = 1;
} finally {
  await client.close().catch(() => {});
  rmSync(stateDir, { recursive: true, force: true });
}
