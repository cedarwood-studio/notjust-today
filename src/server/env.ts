// The Worker's bindings and settings (wrangler.jsonc and the Worker's secrets).
// Declared here, small, so the app does not depend on Cloudflare's type package.

export interface KV {
  get(key: string): Promise<string | null>;
  /** `expiration` is an absolute time (epoch seconds); `expirationTtl` is seconds from now. */
  put(key: string, value: string, opts?: { expirationTtl?: number; expiration?: number; metadata?: Record<string, string> }): Promise<void>;
  delete(key: string): Promise<void>;
}

/**
 * Cloudflare's key listing on the same binding, up to 1,000 names a call with their metadata; `cursor` continues it. Only
 * the scheduled sweep (sweep.ts) lists, so it is kept apart from KV and every other caller works without it.
 */
export interface KVListing {
  list(opts: { prefix: string; cursor?: string; limit?: number }): Promise<{ keys: { name: string; metadata?: unknown }[]; list_complete: boolean; cursor?: string }>;
}

export interface RateLimiter {
  limit(opts: { key: string }): Promise<{ success: boolean }>;
}

export interface Assets {
  fetch(req: Request): Promise<Response>;
}

export interface Env {
  /** One record per signed-in browser (the encrypted key), its answer to the Pro question if it gave one (poll.ts), and,
   *  only while the Pro preorder is open, the preorder records (pro-account.ts). */
  SESSIONS: KV;
  ASSETS: Assets;
  /** Cloudflare's rate limiting binding for the sign-in routes. Optional so local tools work without it. */
  AUTH_LIMITER?: RateLimiter;
  /** Cloudflare's rate limiting binding for the read API (/api/calendars, /api/events, /api/changes), per session. Optional as above. */
  API_LIMITER?: RateLimiter;
  /** Optional: the app's one address, for example "https://notjust.today". Other hostnames redirect to it. */
  CANONICAL_ORIGIN?: string;
  /** Secret: 32 random bytes, base64. Encrypts every stored key. */
  TOKEN_KEY: string;
  /** Anything else (each calendar service reads its own settings and secrets). */
  [name: string]: unknown;
}

export interface Ctx {
  waitUntil(p: Promise<unknown>): void;
}

/** What a cron trigger hands the `scheduled` handler (only the time is read). */
export interface ScheduledController {
  scheduledTime: number;
  cron: string;
}
