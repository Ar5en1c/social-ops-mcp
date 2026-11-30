import { redact } from "./config.js";
import { ApiError, SocialOpsError } from "./errors.js";
import type { Ctx } from "./types.js";

export interface RequestOptions {
  method?: "GET" | "POST" | "PUT";
  url: string;
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  json?: unknown;
  form?: Record<string, string>;
  body?: BodyInit;
  timeoutMs?: number;
  /** HTTP statuses that count as success besides 2xx (for example 308 on resumable uploads). */
  okStatuses?: number[];
}

export interface ApiResponse {
  status: number;
  headers: Headers;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
}

function buildUrl(url: string, query?: RequestOptions["query"]): string {
  if (!query) return url;
  const u = new URL(url);
  for (const [k, v] of Object.entries(query)) if (v !== undefined) u.searchParams.set(k, String(v));
  return u.toString();
}

function errorMessage(data: unknown, raw: string): string {
  if (data && typeof data === "object") {
    const d = data as Record<string, unknown>;
    const err = d.error;
    const candidates = [
      typeof err === "object" && err ? (err as Record<string, unknown>).message : undefined,
      d.error_description,
      typeof err === "string" ? err : undefined,
      d.message,
      d.detail,
      d.title,
    ];
    const hit = candidates.find((c) => typeof c === "string" && c.length > 0);
    if (typeof hit === "string") return hit;
  }
  return raw.slice(0, 300) || "no error body";
}

/** One shared path for every platform call: timeout, JSON parsing, clear and redacted errors. */
export async function request(ctx: Ctx, platform: string, opts: RequestOptions): Promise<ApiResponse> {
  const method = opts.method ?? "GET";
  const url = buildUrl(opts.url, opts.query);
  const headers: Record<string, string> = { Accept: "application/json", ...opts.headers };
  let body: BodyInit | undefined = opts.body;
  if (opts.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.json);
  } else if (opts.form) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(opts.form).toString();
  }
  const where = `${method} ${new URL(url).pathname}`;
  let res: Response;
  try {
    res = await ctx.fetch(url, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
      ...(body && typeof body === "object" && "getReader" in body ? { duplex: "half" } : {}),
    } as RequestInit);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new SocialOpsError(`${platform} request failed (${where}): ${redact(reason, ctx.env)}`, "network_error");
  }
  const raw = await res.text();
  let data: unknown;
  try {
    data = raw ? JSON.parse(raw) : undefined;
  } catch {
    data = undefined;
  }
  const ok = (res.status >= 200 && res.status < 300) || (opts.okStatuses ?? []).includes(res.status);
  if (!ok) {
    let hint = "";
    if (res.status === 401) hint = " The token is missing, expired or revoked.";
    else if (res.status === 403) hint = " The token may lack the required scope or permission.";
    else if (res.status === 429) hint = " Rate limited, wait and retry later.";
    const message = redact(errorMessage(data, raw), ctx.env);
    throw new ApiError(`${platform} API ${where} failed with HTTP ${res.status}: ${message}.${hint}`.replace("..", "."), res.status);
  }
  return { status: res.status, headers: res.headers, data: data ?? (raw ? { raw } : {}) };
}
