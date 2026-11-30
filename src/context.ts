import { instagramPublisher } from "./adapters/instagram.js";
import { linkedinPublisher } from "./adapters/linkedin.js";
import { xPublisher } from "./adapters/x.js";
import { youtubePublisher } from "./adapters/youtube.js";
import { DraftStore, PublisherRegistry } from "./approval.js";
import { loadSettings } from "./config.js";
import type { Ctx, Env } from "./types.js";

export function createContext(env: Env, overrides: Partial<Pick<Ctx, "fetch" | "now" | "sleep">> = {}): Ctx {
  const settings = loadSettings(env);
  const now = overrides.now ?? (() => new Date());
  const publishers = new PublisherRegistry();
  for (const p of [xPublisher, linkedinPublisher, instagramPublisher, youtubePublisher]) publishers.register(p);
  return {
    env,
    settings,
    fetch: overrides.fetch ?? ((input, init) => globalThis.fetch(input, init)),
    now,
    sleep: overrides.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    store: new DraftStore(settings.stateDir, now),
    publishers,
  };
}
