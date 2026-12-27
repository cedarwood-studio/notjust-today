// Sessions. The only thing the app stores: per signed-in browser, the calendar
// service's long-lived key, encrypted with AES-GCM under TOKEN_KEY. The browser
// holds a random session id in an HttpOnly cookie; the store is keyed by a hash
// of that id, so the store alone does not give anyone a working cookie.

import { importKey, open, randomId, seal, sha256hex } from "./crypto";
import type { Env } from "./env";

export const SESSION_COOKIE = "__Host-njt_session";
/** The cookies this app set under its first name. Sign-in clears them; delete this once no browser can still hold one (400 days after the rename). */
export const LEGACY_COOKIES = ["__Host-yv_session", "__Host-yv_view"];
/** Chrome caps cookie lifetimes at 400 days; the session is renewed on use, so it lasts as long as it is used. */
export const SESSION_MAX_AGE_S = 400 * 24 * 3600;
/** Renew the record and cookie at most this often, which keeps store writes far inside the free plan. */
const RENEW_AFTER_MS = 24 * 3600 * 1000;
const ID = /^[A-Za-z0-9_-]{43}$/;

/** Whether a cookie value has a session id's shape; anything else is never looked up. */
export const isSessionId = (id: string): boolean => ID.test(id);

interface StoredSession {
  v: 1;
  provider: string;
  /** The sealed refresh token. */
  key: string;
  created: number;
  renewed: number;
  /** Only while the Pro preorder is open: the account's fingerprint (src/server/pro-account.ts). */
  acct?: string;
  /** Only while the Pro preorder is open: when sign-in or the session check last looked for a paid record (epoch seconds). */
  lkAt?: number;
  /**
   * Only while the Pro preorder is open: when this browser's thanks page saw Stripe confirm a payment for this session's
   * own account (epoch seconds). For a few minutes the app treats the account as preordered whatever a stale read of
   * the paid record says, so it never offers the payment page again straight after paying. It grants nothing.
   */
  paidAt?: number;
}

export interface Session {
  id: string;
  storeKey: string;
  provider: string;
  refreshToken: string;
  renewed: number;
  acct?: string;
  lkAt?: number;
  paidAt?: number;
}

/** The optional fields a record carries beside the sealed key, so every writer keeps all of them. */
const extras = (s: { acct?: string; lkAt?: number; paidAt?: number }) => ({
  ...(s.acct ? { acct: s.acct } : {}),
  ...(s.lkAt ? { lkAt: s.lkAt } : {}),
  ...(s.paidAt ? { paidAt: s.paidAt } : {}),
});

/** A just-written record can take a moment to be readable elsewhere in the store; keep it here meanwhile. */
const recent = new Map<string, { value: StoredSession; until: number }>();

async function storeKeyOf(id: string): Promise<string> {
  return `session:${await sha256hex(id)}`;
}

async function write(env: Env, storeKey: string, s: StoredSession): Promise<void> {
  await env.SESSIONS.put(storeKey, JSON.stringify(s), { expirationTtl: SESSION_MAX_AGE_S });
  recent.set(storeKey, { value: s, until: Date.now() + 60_000 });
}

/** A new session, not yet stored: sign-in may add the account's fingerprint or the time of its look first (saveNewSession). */
export async function newSession(provider: string, refreshToken: string): Promise<Session> {
  const id = randomId(32);
  return { id, storeKey: await storeKeyOf(id), provider, refreshToken, renewed: Date.now() };
}

/**
 * Stores a new session in one write. The store takes one write a second per key, so sign-in writes the record once,
 * with whatever the preorder lookup found, never a second time straight after.
 */
export async function saveNewSession(env: Env, s: Session): Promise<void> {
  const key = await seal(await importKey(env.TOKEN_KEY), s.refreshToken, s.storeKey);
  await write(env, s.storeKey, { v: 1, provider: s.provider, key, created: s.renewed, renewed: s.renewed, ...extras(s) });
}

/** The session for a cookie value, or null if there is none or it cannot be opened. */
export async function loadSession(env: Env, id: string | undefined): Promise<Session | null> {
  if (!id || !ID.test(id)) return null;
  const storeKey = await storeKeyOf(id);
  let stored: StoredSession | null = null;
  const raw = await env.SESSIONS.get(storeKey);
  if (raw) {
    try {
      stored = JSON.parse(raw) as StoredSession;
    } catch {
      return null;
    }
  } else {
    // The store answers first; this instance's own recent write only bridges the moment before it is readable.
    const cached = recent.get(storeKey);
    stored = cached && cached.until > Date.now() ? cached.value : null;
    if (!stored) return null;
  }
  if (stored?.v !== 1 || typeof stored.key !== "string") return null;
  try {
    const refreshToken = await open(await importKey(env.TOKEN_KEY), stored.key, storeKey);
    return { id, storeKey, provider: stored.provider, refreshToken, renewed: stored.renewed, ...(typeof stored.acct === "string" ? { acct: stored.acct } : {}), ...(typeof stored.lkAt === "number" ? { lkAt: stored.lkAt } : {}), ...(typeof stored.paidAt === "number" ? { paidAt: stored.paidAt } : {}) };
  } catch {
    // Changed, moved between records, or sealed under another key: treat as no session.
    return null;
  }
}

/** True when the record (and so the cookie) is due for renewal. */
export function dueForRenewal(s: Session): boolean {
  return Date.now() - s.renewed > RENEW_AFTER_MS;
}

export async function renewSession(env: Env, s: Session): Promise<void> {
  const key = await seal(await importKey(env.TOKEN_KEY), s.refreshToken, s.storeKey);
  const now = Date.now();
  await write(env, s.storeKey, { v: 1, provider: s.provider, key, created: now, renewed: now, ...extras(s) });
}

/** Keeps the account's fingerprint on the session's record (Pro preorder only), and notes when it was looked for. Same sealed key, same dates. */
export async function setAccount(env: Env, s: Session, acct: string, lookedAt?: number): Promise<void> {
  s.acct = acct;
  if (lookedAt) s.lkAt = lookedAt;
  await rewrite(env, s);
}

/**
 * That payment's PaymentIntent id (`pi_...`, not a secret), beside the session's `paidAt`: `paidpi:<session store key>`,
 * so a refund inside those minutes can end the note. A key of its own with a 10-minute expiry, so the store drops it by
 * itself whether or not the buyer comes back; Disconnect deletes it too.
 */
export const PAID_PI_PREFIX = "paidpi:";
export const PAID_PI_TTL_S = 600;

/**
 * Notes on the session's record that its thanks page just saw this account's payment confirmed (`paidAt`, above), with
 * the payment's id in its own expiring key; with null, drops the note (the key ends on its own).
 */
export async function setPaidAt(env: Env, s: Session, at: number | null, pi?: string): Promise<void> {
  if (at) s.paidAt = at;
  else delete s.paidAt;
  await rewrite(env, s);
  if (at && pi) await env.SESSIONS.put(PAID_PI_PREFIX + s.storeKey, pi, { expirationTtl: PAID_PI_TTL_S });
}

/** The PaymentIntent id noted with `paidAt`, or null once its 10 minutes are over. */
export async function readPaidPi(env: Env, s: Session): Promise<string | null> {
  return env.SESSIONS.get(PAID_PI_PREFIX + s.storeKey);
}

/** Writes the record again as it stands (the session check's note of a finished look). */
export async function saveSession(env: Env, s: Session): Promise<void> {
  await rewrite(env, s);
}

async function rewrite(env: Env, s: Session): Promise<void> {
  const key = await seal(await importKey(env.TOKEN_KEY), s.refreshToken, s.storeKey);
  await write(env, s.storeKey, { v: 1, provider: s.provider, key, created: s.renewed, renewed: s.renewed, ...extras(s) });
}

export async function deleteSession(env: Env, storeKey: string): Promise<void> {
  recent.delete(storeKey);
  await env.SESSIONS.delete(storeKey);
  // No read first (a stale read would leave it), and a failed delete doesn't stop Disconnect: the key expires by itself.
  await env.SESSIONS.delete(PAID_PI_PREFIX + storeKey).catch(() => {});
}
