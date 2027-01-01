// The Pro preorder's record, anchored on the connected calendar account, so a preorder shows in every browser where
// that account is connected, and survives Disconnect (it records a purchase). Free use stays accountless: a record
// exists only for an account that has preordered.
//
// The account fingerprint: HMAC-SHA256 under the Worker secret ACCOUNT_KEY of the primary calendar's id (for Google,
// the account's email address), lower-cased, base64url. It comes from the calendar list the app already reads, so it
// needs no new permission. It is never accepted from a browser: the server works it out from the signed-in session
// and keeps it on that session's record (src/server/session.ts), and sends it to Stripe as the Payment Link's
// `client_reference_id`, so a payment can be matched to the account even when the buyer never reaches the thanks page.
//
// None of this runs unless the preorder is open (proOffer() in pro.ts, which needs PRO_PREORDER "on" and ACCOUNT_KEY),
// and the fingerprint is worked out at sign-in, at the first session check of a session with none, and when a signed-in
// person presses Continue on the preorder notice (POST /api/pro-start in index.ts). It is kept on the session record only
// for an account that has a paid or pending record, or once Continue is pressed. Never on page load, sync or the thanks page.
//
// The record, `pro:<fingerprint>`, holds the hashes of the Checkout Session ids seen for it (the vote stays under the
// id's hash, poll.ts) and a state:
//   - "paid": written by /pro/thanks after the Worker asked Stripe about the payment (src/server/stripe.ts, when the
//     secret STRIPE_READ_KEY is set), or by the studio's admin command (scripts/pro-records.ts) from Stripe's own record
//     of the payment, or by the Stripe webhook (src/server/webhook.ts; all three through settle.ts). Either way the
//     fingerprint comes from Stripe's `client_reference_id`, never from the browser. No expiry. Each id also carries its
//     PaymentIntent id (`pi`), so a refund can be seen later (the webhook, or the daily check in index.ts).
//   - "claimed": no longer written. An older copy of the app with no Stripe key wrote it from /pro/thanks, unverified, with
//     a 30-day expiry. Such a record is still read (readPro) and counts for nothing: only "paid" does. The admin command
//     lists it, and `sync` clears or replaces it.
//
// Beside the record, each verified checkout id has a small marker, `poll:pro-ok:<id hash>`, with the vote's lifetime.
// Votes and ideas are accepted only for an id whose marker exists, so Stripe is asked once per payment and not on each view.
//
// A bank payment that hasn't cleared has its own record, `pend:<fingerprint>` (PendingRecord, below), apart from `pro:`,
// so nothing that reads `pro:` can ever take it for a preorder.

import { b64url, sha256hex } from "./crypto.ts";
import type { Env } from "./env.ts";
import { IDEA_PREFIX } from "./idea.ts";
import { isCheckoutId } from "./poll.ts";
import { converged } from "./store.ts";

export const PRO_PREFIX = "pro:";
const MAX_IDS = 5;
const FINGERPRINT = /^[A-Za-z0-9_-]{43}$/;
export const isFingerprint = (v: unknown): v is string => typeof v === "string" && FINGERPRINT.test(v);

export interface ProRecord {
  /** "claimed" is only ever read, from a record an older copy wrote (see the top of this file); nothing writes it. */
  s: "claimed" | "paid";
  /** Checkout Session id hashes (hex SHA-256), oldest first, each with its mode and, once Stripe has confirmed it, the PaymentIntent id. */
  ids: { h: string; m: "live" | "test"; pi?: string }[];
  /** When the newest payment was recorded (epoch seconds). The refund check's later notes go in their own key (CHECKED_PREFIX), never here. */
  v?: number;
}

export const OK_PREFIX = "poll:pro-ok:";
/**
 * A deletion request's tombstone, one per checkout id the deleted record held: `gone:<id hash>`, value "1", no metadata,
 * no expiry. Neither the buyer's old thanks link (recordPayment) nor `sync` writes a record for that id again. It holds
 * the same one-way hash the record held and nothing else.
 */
export const GONE_PREFIX = "gone:";

export async function isGone(env: Env, hash: string): Promise<boolean> {
  return (await env.SESSIONS.get(GONE_PREFIX + hash)) !== null;
}
const PAYMENT_INTENT = /^pi_[A-Za-z0-9]{8,200}$/;
export const isPaymentIntentId = (v: unknown): v is string => typeof v === "string" && PAYMENT_INTENT.test(v);

export async function fingerprint(secret: string, primaryCalendarId: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`njt-pro-account:v1:${primaryCalendarId.trim().toLowerCase()}`));
  return b64url(new Uint8Array(mac));
}

/** Eight hex characters of HMAC-SHA256(ACCOUNT_KEY, "njt-key-check:v1"): says which key this is without giving it away. */
export async function keyCheck(secret: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("njt-key-check:v1")));
  return Array.from(mac.slice(0, 4), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function readPro(env: Env, fp: string): Promise<ProRecord | null> {
  const raw = await env.SESSIONS.get(PRO_PREFIX + fp);
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as ProRecord;
    return (r.s === "claimed" || r.s === "paid") && Array.isArray(r.ids) ? r : null;
  } catch {
    return null;
  }
}

export async function writePro(env: Env, fp: string, r: ProRecord): Promise<void> {
  // The metadata lets the admin command find records by state and id hash with one listing.
  await env.SESSIONS.put(PRO_PREFIX + fp, JSON.stringify(r), {
    metadata: { s: r.s, h: r.ids.map((i) => i.h.slice(0, 16)).join(",") },
  });
}

/** The vote's lifetime (poll.ts POLL_TTL_S), repeated here so this file keeps no import from poll.ts. */
const OK_TTL_S = 400 * 24 * 3600;

export async function readOk(env: Env, hash: string): Promise<boolean> {
  return (await env.SESSIONS.get(OK_PREFIX + hash)) !== null;
}

/** Remembers that Stripe confirmed this checkout id (by its hash), so votes and ideas for it are accepted. A marker already there is left as it is. */
export async function writeOk(env: Env, hash: string, mode: "live" | "test"): Promise<void> {
  if (await readOk(env, hash)) return;
  await converged(
    () => env.SESSIONS.put(OK_PREFIX + hash, "1", { expirationTtl: OK_TTL_S, metadata: { m: mode } }),
    () => readOk(env, hash),
  );
}

/** What Stripe confirmed about one payment, for the account Stripe names. */
export interface VerifiedPayment {
  fp: string;
  h: string;
  m: "live" | "test";
  pi: string;
}

/** True when the record is paid and holds this payment with its PaymentIntent: there is nothing to write. */
const holdsPayment = (r: ProRecord | null, p: VerifiedPayment): boolean => !!r && r.s === "paid" && r.ids.some((i) => i.h === p.h && i.pi === p.pi);

/**
 * Writes the paid record for the account Stripe named, and the marker. Adds the payment if it isn't there; never removes
 * another. Null, with nothing written, for a payment whose record was deleted on request (its tombstone). A record that
 * already holds the payment is not written again (`wrote` false), so the webhook and the thanks page arriving a second
 * apart cost one write, not two against the store's one-a-second limit.
 */
export async function recordPayment(env: Env, p: VerifiedPayment, nowS: number): Promise<{ record: ProRecord; wrote: boolean } | null> {
  if (await isGone(env, p.h)) return null;
  const held = await readPro(env, p.fp);
  let record = held!;
  let wrote = false;
  if (!holdsPayment(held, p)) {
    const r: ProRecord = held ? { ...held, ids: [...held.ids] } : { s: "paid", ids: [] };
    r.s = "paid";
    const at = r.ids.findIndex((i) => i.h === p.h);
    if (at >= 0) r.ids[at] = { ...r.ids[at], pi: p.pi };
    else r.ids = [...r.ids, { h: p.h, m: p.m, pi: p.pi }].slice(-MAX_IDS);
    r.v = nowS;
    // The record read may be up to a minute old and hold payments deleted on request since: each one's tombstone is read
    // on its own key just before the write. That read can itself come from the edge cache (a cached "not there" lasts up
    // to 60 s), so this narrows the window rather than closing it; the rest is "Known races" in docs/handover.md.
    const keep: ProRecord["ids"] = [];
    for (const i of r.ids) if (i.h === p.h || !(await isGone(env, i.h))) keep.push(i);
    r.ids = keep;
    await converged(
      () => writePro(env, p.fp, r),
      async () => holdsPayment(await readPro(env, p.fp), p),
    );
    record = r;
    wrote = true;
  }
  await writeOk(env, p.h, p.m);
  return { record, wrote };
}

/** A delete that may be refused counts as done when the key is gone anyway. */
const deleteKey = (env: Env, key: string) => converged(() => env.SESSIONS.delete(key), async () => (await env.SESSIONS.get(key)) === null);

/**
 * Takes one payment off the account's record, with its vote, idea and marker. A key is deleted only when a read shows it
 * present, so replaying a refunded checkout id spends no deletes once they are gone (a read can be up to a minute old
 * where it is made; a key that read as missing and is still there goes with the next call). A record with nothing left
 * is deleted, and a record that doesn't hold the payment isn't written. True when anything was removed.
 */
export async function removePayment(env: Env, fp: string, hash: string): Promise<boolean> {
  let removed = false;
  for (const key of [`poll:pro-paid:${hash}`, IDEA_PREFIX + hash, OK_PREFIX + hash]) {
    if ((await env.SESSIONS.get(key)) !== null) {
      await deleteKey(env, key);
      removed = true;
    }
  }
  const r = await readPro(env, fp);
  if (!r || !r.ids.some((i) => i.h === hash)) return removed;
  // The record read may be up to a minute old and hold payments deleted on request since (a deletion seconds ago, read
  // stale here): each remaining one's tombstone is read on its own key, as recordPayment does, so none is written back.
  const left: ProRecord["ids"] = [];
  for (const i of r.ids) if (i.h !== hash && !(await isGone(env, i.h))) left.push(i);
  r.ids = left;
  if (r.ids.length === 0) await deleteKey(env, PRO_PREFIX + fp);
  else await converged(() => writePro(env, fp, r), async () => !(await readPro(env, fp))?.ids.some((i) => i.h === hash));
  return true;
}

/**
 * The refund check's note, `chk:<fingerprint>`: its presence means Stripe was asked about the account's newest payment
 * lately, and its store expiry is when to ask again. A key of its own, so the note never rewrites the paid record and
 * can't bring back a payment a refund removed meanwhile (the webhook, `sync`, another tab). Value "1", nothing else.
 */
export const CHECKED_PREFIX = "chk:";

export async function checkedLately(env: Env, fp: string): Promise<boolean> {
  return (await env.SESSIONS.get(CHECKED_PREFIX + fp)) !== null;
}

/** Notes that Stripe was asked about this account's record; the next question is due `againInS` from now (the store refuses under 60). */
export async function noteCheck(env: Env, fp: string, nowS: number, againInS: number): Promise<void> {
  await env.SESSIONS.put(CHECKED_PREFIX + fp, "1", { expiration: nowS + Math.max(60, againInS) });
}

/** The id hash whose vote the account's thanks page shows: the newest. */
export const latestId = (r: ProRecord) => r.ids.at(-1)?.h ?? null;

// ---------- a bank payment that hasn't cleared ----------

/**
 * `pend:<fingerprint>`: written by /pro/thanks only when Stripe confirms a completed checkout on this app's Payment Link,
 * in the accepted mode, naming the account as `client_reference_id`, whose payment hasn't cleared (a bank payment through
 * Link). It never grants Pro: nothing that reads `pro:` reads it. It holds the Checkout Session id (`cs`), so the Worker
 * can ask Stripe about that one checkout again, its mode, when it ends (`exp`, also the store's own expiry, so it goes on
 * its own after 14 days whatever happens) and when it was recorded (`v`; the time of the last question is a key of its own, `pchk:`). Metadata: the first 16 hex characters of
 * the id's hash, so `sync` finds it with one listing. One per account: a second one replaces the first (the sweep still
 * records the first when it clears).
 */
export const PENDING_PREFIX = "pend:";
export const PENDING_TTL_S = 14 * 24 * 3600;

export interface PendingRecord {
  cs: string;
  m: "live" | "test";
  exp: number;
  v?: number;
}

/** The account's pending payment, or null (none, unreadable, or past its end). */
export async function readPending(env: Env, fp: string, nowS = Math.floor(Date.now() / 1000)): Promise<PendingRecord | null> {
  const raw = await env.SESSIONS.get(PENDING_PREFIX + fp);
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as PendingRecord;
    return isCheckoutId(p?.cs) && (p.m === "live" || p.m === "test") && typeof p.exp === "number" && p.exp > nowS ? p : null;
  } catch {
    return null;
  }
}

async function putPending(env: Env, fp: string, p: PendingRecord): Promise<void> {
  await env.SESSIONS.put(PENDING_PREFIX + fp, JSON.stringify(p), { expiration: p.exp, metadata: { h: (await sha256hex(p.cs)).slice(0, 16) } });
}

/**
 * Writes the pending record for this checkout, noting that Stripe was just asked. The same checkout already pending
 * writes nothing (and keeps its end).
 */
export async function writePending(env: Env, fp: string, cs: string, m: "live" | "test", nowS: number): Promise<"written" | "same" | "gone"> {
  if ((await readPending(env, fp, nowS))?.cs === cs) return "same";
  if (await isGone(env, await sha256hex(cs))) return "gone";
  await converged(
    () => putPending(env, fp, { cs, m, exp: nowS + PENDING_TTL_S, v: nowS }),
    async () => (await readPending(env, fp, nowS))?.cs === cs,
  );
  return "written";
}

/**
 * The pending check's note, `pchk:<fingerprint>`, in the manner of `chk:`: its presence means Stripe was asked about the
 * account's pending payment lately, and its store expiry is when to ask again. A key of its own, so the note never
 * rewrites the pending record and can't bring back one that failed meanwhile. Value "1", nothing else; a deletion request
 * takes it too.
 */
export const PENDING_CHECKED_PREFIX = "pchk:";

export async function pendingCheckedLately(env: Env, fp: string): Promise<boolean> {
  return (await env.SESSIONS.get(PENDING_CHECKED_PREFIX + fp)) !== null;
}

/** Notes that Stripe was asked about this account's pending payment; the next question is due `againInS` from now (the store refuses under 60). */
export async function notePendingCheck(env: Env, fp: string, nowS: number, againInS: number): Promise<void> {
  await env.SESSIONS.put(PENDING_CHECKED_PREFIX + fp, "1", { expiration: nowS + Math.max(60, againInS) });
}

/** Removes the account's pending record if it is for this checkout (it cleared, or its payment failed). True when it did. */
export async function dropPending(env: Env, fp: string, cs: string): Promise<boolean> {
  const raw = await env.SESSIONS.get(PENDING_PREFIX + fp);
  if (!raw) return false;
  let held: unknown;
  try {
    held = (JSON.parse(raw) as { cs?: unknown }).cs;
  } catch {
    held = null;
  }
  if (held !== cs) return false;
  await deleteKey(env, PENDING_PREFIX + fp);
  return true;
}

// ---------- the operator's admin side (scripts/pro-records.ts), from Stripe's own record of a payment ----------

/** What the admin command reads: Stripe's Checkout Session, retrieved with `expand[]=payment_intent.latest_charge`. */
export interface StripeCheckout {
  id: string;
  /** "payment" for a preorder; `sync` refuses any other. */
  mode?: string;
  /** False for a test-mode session; `sync` refuses one. */
  livemode?: boolean;
  /** "complete", "open" or "expired". */
  status?: string;
  payment_status?: string;
  client_reference_id?: string | null;
  /** The Payment Link the session came from (plink_...); `sync` refuses a session from any other. */
  payment_link?: string | null;
  payment_intent?: { id?: string; status?: string; latest_charge?: StripeCharge | string | null } | string | null;
  /** When the checkout was opened, in Unix seconds (only the scheduled reconciler reads it). */
  created?: number;
}

/**
 * A PaymentIntent whose payment failed: after a failed bank debit Stripe puts it back to `requires_payment_method`, and a
 * cancelled one is `canceled`. The Checkout Session itself stays `complete` and `unpaid`, so only the PaymentIntent says so.
 */
export const PAYMENT_FAILED = new Set(["requires_payment_method", "canceled"]);

/**
 * True while a checkout's payment may still clear: unpaid, not expired, and its PaymentIntent (when the input carries it
 * expanded) not failed. Anything else (paid, refunded, failed, expired) means a pending record for it is done with.
 */
export function stillClearing(s: StripeCheckout): boolean {
  if (s.payment_status !== "unpaid" || s.status === "expired") return false;
  const pi = s.payment_intent && typeof s.payment_intent === "object" ? s.payment_intent : null;
  return !(pi && typeof pi.status === "string" && PAYMENT_FAILED.has(pi.status));
}

/**
 * What a Charge says about refunds. "full": `refunded: true`. "standing": `refunded: false` with `amount_refunded` below
 * `amount` (or zero or absent), or no `refunded` field and no full refund in the amounts (as `sync` always read a charge
 * without it). "unknown": anything contradictory or unreadable (`refunded: false` with `amount_refunded` at or above
 * `amount`, a `refunded` that isn't a boolean, amounts that aren't numbers): nothing is removed and nothing is written.
 */
export function refundState(c: StripeCharge | null | undefined): "full" | "standing" | "unknown" {
  if (!c) return "standing";
  if (c.refunded === true) return "full";
  if (c.refunded !== false && c.refunded !== undefined) return "unknown";
  const part = c.amount_refunded;
  if (part !== undefined && (typeof part !== "number" || !Number.isFinite(part) || part < 0)) return "unknown";
  if (c.amount !== undefined && typeof c.amount !== "number") return "unknown";
  if (!part) return "standing";
  return typeof c.amount === "number" && c.amount > part ? "standing" : "unknown";
}

/** True only for `refunded: true` (a full refund). A partial refund leaves the payment standing; a contradictory answer is "unknown" (refundState) and removes nothing. */
export function fullyRefunded(c: StripeCharge | null | undefined): boolean {
  return refundState(c) === "full";
}

/** The part of a Charge that `sync` reads. A dispute's outcome is on the Dispute, not on the Charge (see stripe.ts). */
export interface StripeCharge {
  /** When the charge was made, in Unix seconds (only the scheduled reconciler reads it). */
  created?: number;
  /** Stripe sets it only when the whole charge is refunded. */
  refunded?: boolean;
  amount?: number;
  amount_refunded?: number;
  disputed?: boolean;
  /** Disputes the caller attached to the charge (a Dispute object, or a list of them), each with a `status`. */
  dispute?: { status?: string } | string | null;
  disputes?: { status?: string }[];
}

/** "lost" when an attached dispute is lost; "unread" when the charge is disputed and no dispute outcome came with it; else "none". */
export function disputeOutcome(c: StripeCharge): "lost" | "unread" | "none" {
  // Only a dispute that says how it stands counts as read; one without a status is no answer.
  const attached = [...(Array.isArray(c.disputes) ? c.disputes : []), ...(c.dispute && typeof c.dispute === "object" ? [c.dispute] : [])].filter(
    (d) => typeof d?.status === "string",
  );
  if (attached.some((d) => d?.status === "lost")) return "lost";
  if (c.disputed === true && attached.length === 0) return "unread";
  return "none";
}

export interface AdminKV {
  /** The value, or null only when the store says the key does not exist. Any other failure throws. */
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number; metadata?: Record<string, string> }): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<{ name: string; metadata?: unknown }[]>;
}

/**
 * The store as `sync` sees it over a whole run: each prefix is listed once, and the listing is kept in step with this
 * run's own writes and deletes, so a run over many sessions lists each prefix once instead of once per session.
 */
export function listedOnce(kv: AdminKV): AdminKV {
  const lists = new Map<string, Map<string, unknown>>();
  return {
    get: (key) => kv.get(key),
    async put(key, value, opts) {
      await kv.put(key, value, opts);
      for (const [prefix, names] of lists) if (key.startsWith(prefix)) names.set(key, opts?.metadata);
    },
    async delete(key) {
      await kv.delete(key);
      for (const [prefix, names] of lists) if (key.startsWith(prefix)) names.delete(key);
    },
    async list(prefix) {
      let names = lists.get(prefix);
      if (!names) {
        names = new Map((await kv.list(prefix)).map((k) => [k.name, k.metadata] as const));
        lists.set(prefix, names);
      }
      return [...names].map(([name, metadata]) => ({ name, metadata }));
    },
  };
}

/** True when the listing under `prefix` holds `key`: a delete is sent only for a key that exists. */
const listed = async (kv: AdminKV, prefix: string, key: string) => (await kv.list(prefix)).some((k) => k.name === key);

/**
 * Why `sync` refuses a session, or null: it must come from `link` (the preorder's Payment Link), in payment mode, in
 * live mode. The sweep asks Stripe for that link's sessions only, so any other is a mistake to stop on, not to skip.
 */
export function refusal(s: StripeCheckout, link: string, testMode = false): string | null {
  if (s.payment_link !== link) return "a session from another Payment Link";
  if (s.mode !== "payment") return "a session that isn't a one-time payment";
  // The sandbox rehearsal copy's sweep (scripts/pro-records.ts --test-mode) takes test sessions and only test sessions.
  if (testMode) return s.id.startsWith("cs_test_") && s.livemode === false ? null : "a live-mode session in a test-mode run";
  if (!s.id.startsWith("cs_live_") || s.livemode !== true) return "a test-mode session";
  return null;
}

export interface SyncResult {
  action: "confirmed" | "removed" | "nothing";
  /** Paid, not refunded, with no account reference: the payment is real and linked to nothing (the buyer has to write in). */
  unlinked?: boolean;
  reason: string;
  /** The charge is disputed and the outcome wasn't in the input: nothing was changed for it. */
  disputeUnread?: boolean;
  /** The charge's refund answer contradicts itself or can't be read: nothing was changed for it. */
  refundUnread?: boolean;
  /** Records the checkout id was taken off (a refund, or an old claim by an account that isn't the payer's). */
  cleared: number;
}

/**
 * Brings the records in line with one Checkout Session as Stripe reports it:
 *   - paid, not refunded, with a fingerprint as client_reference_id: that account's record is "paid" and holds the id
 *     (this also covers a buyer who closed the tab before the thanks page loaded);
 *   - the same id claimed by any other account is taken off it (a forged or borrowed reference);
 *   - refunded, unpaid, or without a reference: the id is taken off every record and its vote is deleted.
 * A record is deleted only when it has no ids left. A paid record that loses one id stays paid while another id on it
 * carries a confirmed payment (its `pi`); with none left the record is deleted (the ids it still holds were never confirmed,
 * and a sync from Stripe writes them again if they were paid).
 * A payment with a deletion request's tombstone is never recorded again, and is taken off any record that holds it.
 * A paid payment with no reference stays on a paid record that holds it with its own PaymentIntent (linked by hand).
 * It writes only what changes: no put when the stored record already matches, no delete for a key that isn't there.
 * Pass the store through listedOnce for a run over many sessions. It refuses (throws) a session from another link, in
 * another mode, or in test mode (refusal, above).
 */
export async function syncCheckout(kv: AdminKV, s: StripeCheckout, link: string, testMode = false, nowS = Math.floor(Date.now() / 1000)): Promise<SyncResult> {
  const refused = refusal(s, link, testMode);
  if (refused) throw new Error(`sync refuses ${refused}.`);
  const h = await sha256hex(s.id);
  const m: "live" | "test" = s.id.startsWith("cs_live_") ? "live" : "test";
  const charge = s.payment_intent && typeof s.payment_intent === "object" ? s.payment_intent.latest_charge : null;
  if (s.payment_status === "paid" && (!charge || typeof charge !== "object")) throw new Error("Expand payment_intent.latest_charge so a refund can be seen.");
  const state = charge && typeof charge === "object" ? refundState(charge) : "standing";
  const refunded = state === "full";
  const outcome = charge && typeof charge === "object" ? disputeOutcome(charge) : "none";
  const lost = outcome === "lost";
  // A paid charge whose refund answer contradicts itself or can't be read: not removed and not written, the run says so.
  if (state === "unknown" && !lost && s.payment_status === "paid") return { action: "nothing", reason: "refund answer unclear in the input; left as it is", cleared: 0, refundUnread: true };
  // A disputed charge whose outcome isn't in the input: a record the Worker removed for a lost dispute must not be
  // written back by a scheduled run, so nothing is touched. A buyer's own thanks link (which can read the dispute) or an
  // input that carries the dispute's status settles it.
  if (outcome === "unread" && !refunded && s.payment_status === "paid") return { action: "nothing", reason: "disputed, outcome not in the input; left as it is", cleared: 0, disputeUnread: true };
  const ref = s.client_reference_id;
  const standingFor = s.payment_status === "paid" && !refunded && !lost && isFingerprint(ref) ? ref : null;
  // A deletion request's tombstone: the payment is never recorded again, and it comes off any record that holds it
  // anyway (a write-back by a writer whose read of the tombstone was stale, one `delete <cs_id>` left in place, or a
  // delete that stopped halfway), with its vote, idea and marker, as a refund's would.
  const deleted = standingFor !== null && (await listed(kv, GONE_PREFIX, GONE_PREFIX + h));
  const keep = deleted ? null : standingFor;
  const pi = s.payment_intent && typeof s.payment_intent === "object" && isPaymentIntentId(s.payment_intent.id) ? s.payment_intent.id : undefined;
  // Paid, standing, with no account reference: the Worker never records one, so a paid record holding it with this
  // payment's own PaymentIntent was linked by hand at the buyer's request, and stays.
  const unlinked = s.payment_status === "paid" && !refunded && !lost && !isFingerprint(ref);

  // Every read comes first and every write after, so a read that fails (the store down, a token refused) stops the
  // command with nothing written. A missing key is a null from kv.get; any other failure must throw, never return null:
  // a failed read taken for "no record" would overwrite the record and drop its other checkout ids.
  const writes: (() => Promise<void>)[] = [];
  const asEnv = { SESSIONS: kv } as unknown as Env;
  let cleared = 0;
  // A pending record for this checkout (a bank payment the Worker saw before it cleared) stays while the payment may still
  // clear. Once Stripe says paid, refunded, failed or expired it is done with: removed after the record is written, so a
  // run that stops halfway leaves it for the rerun.
  const pendingDone: string[] = [];
  if (!stillClearing(s)) {
    for (const k of await kv.list(PENDING_PREFIX)) {
      if ((k.metadata as { h?: unknown } | undefined)?.h !== h.slice(0, 16)) continue;
      const raw = await kv.get(k.name);
      let cs: unknown = null;
      try {
        cs = raw ? (JSON.parse(raw) as { cs?: unknown }).cs : null;
      } catch {
        // An unreadable record isn't this checkout's; it ends on its own.
      }
      if (cs === s.id) pendingDone.push(k.name);
    }
  }
  const after = pendingDone.map((key) => () => kv.delete(key));
  for (const k of await kv.list(PRO_PREFIX)) {
    const fp = k.name.slice(PRO_PREFIX.length);
    if (fp === keep) continue;
    const meta = String((k.metadata as { h?: unknown } | undefined)?.h ?? "");
    if (!meta.split(",").includes(h.slice(0, 16))) continue;
    const raw = await kv.get(k.name);
    const r = raw ? (JSON.parse(raw) as ProRecord) : null;
    if (!r || !r.ids.some((i) => i.h === h)) continue;
    // A hand link: kept by every pass, daily or full. A payment with no reference reaches a paid record only by hand (the
    // Worker never records one); one carrying another PaymentIntent than Stripe's is not this payment and comes off.
    if (unlinked && r.s === "paid" && r.ids.some((i) => i.h === h && (i.pi === undefined || i.pi === pi))) continue;
    r.ids = r.ids.filter((i) => i.h !== h);
    cleared++;
    writes.push(async () => {
      // Just before the write, each remaining payment's tombstone is read on its own key, so a record deleted on request
      // since the read above isn't written back with what it held. A read can still be up to a minute stale; the admin
      // command also refuses to write for two minutes after a deletion (scripts/pro-records-lock.ts) for that reason.
      const left: ProRecord["ids"] = [];
      for (const i of r.ids) if ((await kv.get(GONE_PREFIX + i.h)) === null) left.push(i);
      // Another payment on the record that Stripe confirmed (it carries a `pi`) still stands: the record stays as it was.
      const stands = r.s === "paid" && left.some((i) => isPaymentIntentId(i.pi));
      if (left.length === 0 || !stands) await kv.delete(k.name);
      else await writePro(asEnv, fp, { ...r, ids: left, s: "paid" });
    });
  }
  if (!keep) {
    // The marker, vote and idea go before any record changes, so a delete that fails leaves the record as it was, and
    // the rerun (which lists what is still there) finishes the job.
    // A paid payment with no reference keeps its marker: only a hand link writes one.
    const gone = unlinked ? [] : [OK_PREFIX + h, ...(refunded || lost || deleted ? [`poll:pro-paid:${h}`, IDEA_PREFIX + h] : [])];
    const first: (() => Promise<void>)[] = [];
    for (const key of gone) {
      const prefix = key.slice(0, key.length - h.length);
      if (await listed(kv, prefix, key)) first.push(() => kv.delete(key));
    }
    writes.unshift(...first);
    const reason = deleted ? "deleted on request" : refunded ? "refunded" : lost ? "dispute lost" : s.payment_status !== "paid" ? `not paid (${s.payment_status ?? "unknown"})` : "no account reference on the payment";
    for (const w of [...writes, ...after]) await w();
    return { action: cleared || pendingDone.length ? "removed" : "nothing", reason, cleared, ...(unlinked ? { unlinked } : {}) };
  }
  const raw = await kv.get(PRO_PREFIX + keep);
  // Compared as parsed, never as text: `wrangler kv key get --text` ends the value with a newline.
  const held = raw ? JSON.stringify(JSON.parse(raw)) : null;
  const r: ProRecord = held ? (JSON.parse(held) as ProRecord) : { s: "paid", ids: [] };
  // A read can be up to a minute old: a payment deleted on request (its tombstone) is never carried back with this one.
  const gone = new Set((await kv.list(GONE_PREFIX)).map((k) => k.name.slice(GONE_PREFIX.length)));
  r.ids = r.ids.filter((i) => !gone.has(i.h));
  r.s = "paid";
  const at = r.ids.findIndex((i) => i.h === h);
  if (at < 0) r.ids = [...r.ids, { h, m, ...(pi ? { pi } : {}) }].slice(-MAX_IDS);
  else if (pi) r.ids[at] = { ...r.ids[at], pi };
  // The same record, already stored: nothing to write. A record written carries `v`, as the Worker's own does, so the
  // daily refund check doesn't run at once on a record sync just wrote.
  if (JSON.stringify(r) !== held) {
    // Point reads of the tombstones, just before the write: the listing above may predate a deletion request that
    // landed during this run. A point read can still be up to a minute stale, which is why the admin command also waits
    // two minutes after a deletion before it writes. This payment deleted meanwhile: nothing recorded.
    for (const w of writes) await w();
    if ((await kv.get(GONE_PREFIX + h)) !== null) {
      for (const w of after) await w();
      return { action: "nothing", reason: "deleted on request", cleared };
    }
    const left: ProRecord["ids"] = [];
    for (const i of r.ids) if (i.h === h || (await kv.get(GONE_PREFIX + i.h)) === null) left.push(i);
    await writePro(asEnv, keep, { ...r, ids: left, v: nowS });
    for (const w of after) await w();
    return { action: "confirmed", reason: "paid", cleared };
  }
  for (const w of [...writes, ...after]) await w();
  return { action: "confirmed", reason: "paid", cleared };
}

/** The tombstone, then the vote, the idea and the marker under one checkout id's hash. Any failure throws. */
async function forgetHash(kv: AdminKV, h: string): Promise<void> {
  await kv.put(GONE_PREFIX + h, "1");
  await kv.delete(`poll:pro-paid:${h}`);
  await kv.delete(IDEA_PREFIX + h);
  await kv.delete(OK_PREFIX + h);
}

/**
 * Why a deletion request stopped before writing anything. `open`: this account's checkouts still open in Stripe (a buyer
 * could still pay on one); `unlisted`: id hashes (16 hex characters) on the account's records that no checkout in the
 * listing has, which says the listing isn't the whole one for this link.
 */
export class DeletionRefused extends Error {
  readonly open: string[];
  readonly unlisted: string[];
  constructor(open: string[], unlisted: string[]) {
    super(open.length ? "a checkout naming the account is still open in Stripe" : "the account's record holds a payment the listing doesn't have");
    this.open = open;
    this.unlisted = unlisted;
  }
}

/** A complete checkout whose payment went through or is still clearing: a payment, refunded since or not. */
const isPayment = (s: StripeCheckout) => s.status === "complete" && (s.payment_status === "paid" || stillClearing(s));

/**
 * A deletion request, by the account's fingerprint, given Stripe's listing of every checkout on the preorder's link, of
 * any status. A tombstone for each of the account's payments (so the old thanks link, the webhook and `sync` never write
 * it back), the vote and idea under each, the pending record and the checks' notes, and the record last. A failed delete
 * throws, with the record still there, so the request can be run again. Returns how many checkout ids were tombstoned.
 *
 * The account's payments are the checkouts on its record and pending record, and every checkout in the listing that names
 * it. The store alone can't say: its read of the record can be up to a minute old, and a payment the webhook records
 * between that read and the record's delete goes with the record; with no tombstone, every later writer would record it
 * again. A tombstone is written only for a payment (complete, and paid or still clearing), never for an expired, failed
 * or open checkout, and never for one the listing says is another account's (an old unverified "claimed" entry).
 *
 * It refuses (DeletionRefused, nothing written) when a checkout naming the account is still open, since a payment on it
 * after the request would have no tombstone, and when a record holds a payment the listing doesn't have, unless
 * `unlistedOk` names its hash prefix (16 hex characters: a payment from outside this link, put on the record by hand; it
 * then gets a tombstone as before). `true` allows any, for tests of the store's side only. `beforeWrite` runs once, after
 * every check and just before the first write (and is awaited: the admin command holds the Worker's sweep there and
 * waits), so a refused request is never taken for a deletion and writes nothing.
 */
export async function deleteAccountData(
  kv: AdminKV,
  fp: string,
  listing: readonly StripeCheckout[],
  o: { unlistedOk?: true | ReadonlySet<string>; beforeWrite?: () => void | Promise<void> } = {},
): Promise<number> {
  const open = listing.filter((s) => s.client_reference_id === fp && s.status === "open").map((s) => s.id);
  if (open.length) throw new DeletionRefused(open, []);
  const raw = await kv.get(PRO_PREFIX + fp);
  const pendingRaw = await kv.get(PENDING_PREFIX + fp);
  const held: string[] = [];
  if (raw) {
    try {
      for (const i of (JSON.parse(raw) as ProRecord).ids ?? []) if (typeof i?.h === "string" && /^[0-9a-f]{64}$/.test(i.h)) held.push(i.h);
    } catch {
      // An unreadable record holds no hash to remove; it is still deleted below.
    }
  }
  // A bank payment still clearing gets a tombstone too, so neither the Worker nor `sync` records it once it clears.
  let pendingId: unknown = null;
  try {
    pendingId = pendingRaw ? (JSON.parse(pendingRaw) as { cs?: unknown }).cs : null;
  } catch {
    // Unreadable: nothing to tombstone; the record is still deleted below.
  }
  if (isCheckoutId(pendingId)) held.push(await sha256hex(pendingId));
  const byHash = new Map<string, StripeCheckout>();
  for (const s of listing) byHash.set(await sha256hex(s.id), s);
  const hashes: string[] = [];
  const unlisted: string[] = [];
  for (const h of held) {
    const s = byHash.get(h);
    if (!s) unlisted.push(h);
    // Another account's checkout on an old claim, or a checkout that was never paid: not this account's payment.
    else if ((isFingerprint(s.client_reference_id) && s.client_reference_id !== fp) || !isPayment(s)) continue;
    if (!hashes.includes(h)) hashes.push(h);
  }
  const refused = unlisted.map((h) => h.slice(0, 16)).filter((h) => o.unlistedOk !== true && !o.unlistedOk?.has(h));
  if (refused.length) throw new DeletionRefused([], refused);
  for (const [h, s] of byHash) if (s.client_reference_id === fp && isPayment(s) && !hashes.includes(h)) hashes.push(h);
  await o.beforeWrite?.();
  for (const h of hashes) await forgetHash(kv, h);
  if (pendingRaw !== null) await kv.delete(PENDING_PREFIX + fp);
  // The refund and pending checks' notes hold only a time, under the same code; they go too.
  if ((await kv.get(CHECKED_PREFIX + fp)) !== null) await kv.delete(CHECKED_PREFIX + fp);
  if ((await kv.get(PENDING_CHECKED_PREFIX + fp)) !== null) await kv.delete(PENDING_CHECKED_PREFIX + fp);
  await kv.delete(PRO_PREFIX + fp);
  return hashes.length;
}

/**
 * A deletion request from a buyer with no account record: the vote and idea under one checkout id's hash, its tombstone,
 * and a pending record that holds that checkout id.
 */
export async function deleteByCheckoutId(kv: AdminKV, checkoutId: string): Promise<void> {
  const h = await sha256hex(checkoutId);
  await forgetHash(kv, h);
  for (const k of await kv.list(PENDING_PREFIX)) {
    if ((k.metadata as { h?: unknown } | undefined)?.h !== h.slice(0, 16)) continue;
    const raw = await kv.get(k.name);
    let cs: unknown = null;
    try {
      cs = raw ? (JSON.parse(raw) as { cs?: unknown }).cs : null;
    } catch {
      // Not this checkout's.
    }
    // A failed delete throws, so the request can be run again.
    if (cs === checkoutId) await kv.delete(k.name);
  }
}

/** The checkout hashes Stripe has confirmed: held by a `paid` record (the Worker's own check, or `sync`) or marked by the Worker's check. */
export async function paidHashes(kv: AdminKV): Promise<Set<string>> {
  const out = new Set<string>();
  for (const k of await kv.list(OK_PREFIX)) {
    const h = k.name.slice(OK_PREFIX.length);
    if (/^[0-9a-f]{64}$/.test(h)) out.add(h);
  }
  for (const k of await kv.list(PRO_PREFIX)) {
    if ((k.metadata as { s?: string } | undefined)?.s !== "paid") continue;
    const raw = await kv.get(k.name);
    try {
      const r = JSON.parse(raw ?? "") as ProRecord;
      if (r.s !== "paid") continue;
      for (const i of r.ids ?? []) if (typeof i.h === "string" && /^[0-9a-f]{64}$/.test(i.h)) out.add(i.h);
    } catch {
      // An unreadable record vouches for nothing.
    }
  }
  return out;
}
