// The in-app question "What should Pro do first?". A signed-in person picks one of four answers and can change it.
//
// Storage: one record per signed-in browser, `poll:pro-first:<hash>`, where <hash> is the same hash of the session
// id that names that browser's session record (src/server/session.ts). No new identifier, no email, nothing from a
// calendar. The value is the answer, and the answer is also the record's metadata, so the studio's tally is one
// listing of the `poll:pro-first:` keys (scripts/poll-tally.ts) with no read per vote.
//
// Why no counter: a shared counter would be one more write per vote, and two votes at once could lose one. Here a vote
// is exactly one write to that person's own record, and the tally is derived from the records, so there is nothing
// to race. A vote that repeats the current answer writes nothing. Disconnect deletes the record with the session.

import { sha256hex } from "./crypto.ts";
import type { Env } from "./env.ts";
import { converged } from "./store.ts";
import { isPollChoice as isChoice, type PollChoice } from "../sources/http/wire.ts";

export const POLL_ID = "pro-first";
export const POLL_PREFIX = `poll:${POLL_ID}:`;
/** Same as a session record's lifetime: a vote never outlives the connection that cast it by much. */
export const POLL_TTL_S = 400 * 24 * 3600;

/** The vote's key, from the session's store key (`session:<hash>`). */
export const pollKey = (storeKey: string) => `${POLL_PREFIX}${storeKey.slice(storeKey.indexOf(":") + 1)}`;

export async function readVote(env: Env, storeKey: string): Promise<PollChoice | null> {
  const v = await env.SESSIONS.get(pollKey(storeKey));
  return isChoice(v) ? v : null;
}

/** Writes the answer unless it is already the stored one. Returns whether it wrote. */
export async function writeVote(env: Env, storeKey: string, choice: PollChoice): Promise<boolean> {
  if ((await readVote(env, storeKey)) === choice) return false;
  // A double submit within a second: the store refuses the second write, and the answer is already this one.
  await converged(
    () => env.SESSIONS.put(pollKey(storeKey), choice, { expirationTtl: POLL_TTL_S, metadata: { c: choice } }),
    async () => (await readVote(env, storeKey)) === choice,
  );
  return true;
}

export async function deleteVote(env: Env, storeKey: string): Promise<void> {
  await env.SESSIONS.delete(pollKey(storeKey));
}

/** Counts a listing of the poll's keys (as `wrangler kv key list` prints it). Keys from elsewhere are ignored. */
export function tally(keys: { name: string; metadata?: unknown }[]): Record<PollChoice, number> & { total: number } {
  const out = { accounts: 0, calendars: 0, ical: 0, total: 0 };
  for (const k of keys) {
    if (!k.name.startsWith(POLL_PREFIX)) continue;
    const c = (k.metadata as { c?: unknown } | undefined)?.c;
    if (!isChoice(c)) continue;
    out[c]++;
    out.total++;
  }
  return out;
}

// ---------- the vote that comes with a Pro preorder ----------
//
// After paying on Stripe, the buyer comes back to /pro/thanks?session_id=<Checkout Session id> (the Payment Link's
// after-payment redirect fills the id in). That page offers this vote. The preorder is open only with STRIPE_READ_KEY
// and PRO_LINK_ID set, so the server asks Stripe and takes a vote only for an id Stripe confirmed as a paid preorder
// from PRO_LINK_ID (src/server/stripe.ts). A vote an older version took on the id's format alone is unverified until the
// tally is matched against the payments in Stripe's dashboard (scripts/poll-tally.ts --match). Each vote is stored under the
// SHA-256 of the id. The id itself is never stored or logged.

export const PAID_POLL_PREFIX = "poll:pro-paid:";
export const PAID_CHOICES = ["accounts", "calendars", "ical"] as const;
export type PaidChoice = (typeof PAID_CHOICES)[number];
export const isPaidChoice = (v: unknown): v is PaidChoice => typeof v === "string" && (PAID_CHOICES as readonly string[]).includes(v);

/** A Stripe Checkout Session id as the redirect hands it over: `cs_live_...` or `cs_test_...`. Stripe states no length. */
const CHECKOUT_ID = /^cs_(live|test)_[A-Za-z0-9]{16,240}$/;
export const isCheckoutId = (v: unknown): v is string => typeof v === "string" && CHECKOUT_ID.test(v);

/** The vote's key: the prefix and the hex SHA-256 of the Checkout Session id. */
export async function paidPollKey(checkoutId: string): Promise<string> {
  return PAID_POLL_PREFIX + (await sha256hex(checkoutId));
}

export async function readPaidVote(env: Env, checkoutId: string): Promise<PaidChoice | null> {
  return readPaidVoteByHash(env, await sha256hex(checkoutId));
}

/** By the id's hash: the account's own record (pro-account.ts) keeps only the hash. */
export async function readPaidVoteByHash(env: Env, hash: string): Promise<PaidChoice | null> {
  const v = await env.SESSIONS.get(PAID_POLL_PREFIX + hash);
  return isPaidChoice(v) ? v : null;
}

/** Thrown by a write helper when `permit` says the caller has spent its budget of real store writes. */
export class WriteRefused extends Error {}

/**
 * Writes the answer unless it is already the stored one. The record carries the answer and the mode (live or test).
 * `permit` is asked only when a write would really happen, so a repeat of the stored answer costs nothing and is never refused.
 */
export async function writePaidVote(env: Env, checkoutId: string, choice: PaidChoice, permit?: () => boolean): Promise<boolean> {
  return writePaidVoteByHash(env, await sha256hex(checkoutId), checkoutId.startsWith("cs_live_") ? "live" : "test", choice, permit);
}

export async function writePaidVoteByHash(env: Env, hash: string, mode: "live" | "test", choice: PaidChoice, permit?: () => boolean): Promise<boolean> {
  if ((await readPaidVoteByHash(env, hash)) === choice) return false;
  if (permit && !permit()) throw new WriteRefused();
  await converged(
    () => env.SESSIONS.put(PAID_POLL_PREFIX + hash, choice, { expirationTtl: POLL_TTL_S, metadata: { c: choice, m: mode } }),
    async () => (await readPaidVoteByHash(env, hash)) === choice,
  );
  return true;
}

/** Counts a listing of the paid votes' keys. Test-mode votes are counted apart and never in the totals. */
export function tallyPaid(keys: { name: string; metadata?: unknown }[]): Record<PaidChoice, number> & { total: number; test: number; hashes: string[] } {
  const out = { accounts: 0, calendars: 0, ical: 0, total: 0, test: 0, hashes: [] as string[] };
  for (const k of keys) {
    if (!k.name.startsWith(PAID_POLL_PREFIX)) continue;
    const meta = k.metadata as { c?: unknown; m?: unknown } | undefined;
    if (!isPaidChoice(meta?.c)) continue;
    if (meta.m !== "live") {
      out.test++;
      continue;
    }
    out[meta.c]++;
    out.total++;
    out.hashes.push(k.name.slice(PAID_POLL_PREFIX.length));
  }
  return out;
}
