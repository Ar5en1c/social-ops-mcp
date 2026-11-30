import { request } from "../http.js";
import type { Ctx } from "../types.js";
import { requireEnv } from "./shared.js";

/** Caches the in-flight promise too, so parallel tool calls share one token exchange. */
const cache = new WeakMap<Ctx, Map<string, { token: Promise<string>; expiresAt: number }>>();

interface GoogleProduct {
  platform: string;
  accessEnv: string;
  refreshEnv: string;
}

/**
 * Returns a Google access token. A ready access token env var wins. Otherwise the refresh
 * token is exchanged at the OAuth token endpoint and cached in memory until it nearly expires.
 */
export async function googleAccessToken(ctx: Ctx, p: GoogleProduct): Promise<string> {
  const direct = ctx.env[p.accessEnv]?.trim();
  if (direct) return direct;
  const cfg = requireEnv(
    ctx.env,
    p.platform,
    [p.refreshEnv, "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"],
    `Provide ${p.accessEnv}, or the OAuth client plus ${p.refreshEnv}.`,
  );
  const perCtx = cache.get(ctx) ?? new Map();
  cache.set(ctx, perCtx);
  const hit = perCtx.get(p.refreshEnv);
  if (hit && hit.expiresAt > ctx.now().getTime() + 60_000) return hit.token;
  const token = (async () => {
    const res = await request(ctx, p.platform, {
      method: "POST",
      url: "https://oauth2.googleapis.com/token",
      form: {
        client_id: cfg.GOOGLE_CLIENT_ID as string,
        client_secret: cfg.GOOGLE_CLIENT_SECRET as string,
        refresh_token: cfg[p.refreshEnv] as string,
        grant_type: "refresh_token",
      },
    });
    const access = res.data?.access_token as string | undefined;
    if (!access) throw new Error(`${p.platform}: Google did not return an access token.`);
    perCtx.set(p.refreshEnv, {
      token: Promise.resolve(access),
      expiresAt: ctx.now().getTime() + (Number(res.data.expires_in) || 3600) * 1000,
    });
    return access;
  })();
  // Optimistic entry while in flight, replaced on success, dropped on failure.
  perCtx.set(p.refreshEnv, { token, expiresAt: ctx.now().getTime() + 3600_000 });
  token.catch(() => perCtx.delete(p.refreshEnv));
  return token;
}
