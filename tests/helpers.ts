import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { createContext } from "../src/context.js";
import type { Ctx, Env } from "../src/types.js";

export interface Call {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body: string | undefined;
  bytes?: Uint8Array;
  json: any;
}

type Handler = (call: Call) => { status?: number; json?: unknown; text?: string; headers?: Record<string, string> } | undefined;

export interface MockFetch {
  fetch: typeof fetch;
  calls: Call[];
  /** Routes are matched in order by "METHOD pattern" where pattern is a substring or RegExp of the full URL. */
  on(method: string, match: string | RegExp, handler: Handler | { status?: number; json?: unknown; text?: string; headers?: Record<string, string> }): void;
}

export function mockFetch(): MockFetch {
  const calls: Call[] = [];
  const routes: { method: string; match: string | RegExp; handler: Handler }[] = [];
  const impl = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const body = typeof init?.body === "string" ? init.body : undefined;
    const bytes = init?.body instanceof Uint8Array ? init.body : undefined;
    let json: unknown;
    try {
      json = body ? JSON.parse(body) : undefined;
    } catch {
      json = undefined;
    }
    const call: Call = { method, url, path: new URL(url).pathname, headers, body, ...(bytes ? { bytes } : {}), json };
    calls.push(call);
    for (const r of routes) {
      const hit = typeof r.match === "string" ? url.includes(r.match) : r.match.test(url);
      if (r.method === method && hit) {
        const out = r.handler(call);
        if (!out) continue;
        const payload = out.text ?? JSON.stringify(out.json ?? {});
        return new Response(payload, { status: out.status ?? 200, headers: out.headers });
      }
    }
    return new Response(JSON.stringify({ error: { message: `no mock route for ${method} ${url}` } }), { status: 599 });
  };
  return {
    fetch: impl as unknown as typeof fetch,
    calls,
    on(method, match, handler) {
      routes.push({ method: method.toUpperCase(), match, handler: typeof handler === "function" ? handler : () => handler });
    },
  };
}

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

export function tempDir(prefix = "social-ops-test-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

export const NOW = new Date("2026-06-15T12:00:00.000Z");

export function makeCtx(env: Env = {}, mock: MockFetch = mockFetch(), opts: { now?: () => Date } = {}): { ctx: Ctx; mock: MockFetch; dir: string; slept: number[] } {
  const dir = tempDir();
  const slept: number[] = [];
  const ctx = createContext(
    { SOCIAL_OPS_STATE_DIR: dir, ...env },
    {
      fetch: mock.fetch,
      now: opts.now ?? (() => NOW),
      sleep: async (ms) => {
        slept.push(ms);
      },
    },
  );
  return { ctx, mock, dir, slept };
}

/** Run a tool by name against a context, the way the MCP server does. */
export async function callTool(ctx: Ctx, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const { ALL_TOOLS } = await import("../src/tools.js");
  const tool = ALL_TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.handler(args, ctx);
}

export const FAKE = {
  x: "x-user-token-AAAA1111",
  linkedin: "li-token-BBBB2222",
  instagram: "ig-token-CCCC3333",
  ig_user: "17841400000000000",
  github: "ghp_DDDD4444eeee5555",
  google_secret: "google-secret-EEEE6666",
  refresh: "1//refresh-FFFF7777",
  reddit_secret: "reddit-secret-GGGG8888",
};
