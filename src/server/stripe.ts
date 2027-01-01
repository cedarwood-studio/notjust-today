// Asking Stripe whether a Pro preorder was paid, and whether it was refunded. Used only by the Pro preorder, and only
// when the Worker holds the secret STRIPE_READ_KEY: a restricted key that can read Checkout Sessions, PaymentIntents,
// Charges and Disputes and nothing else (docs/handover.md, "The read-only Stripe key"). With PRO_LINK_ID set and no key,
// every check fails closed (below). A copy with neither has no open preorder (proOffer in pro.ts).
//
// Reads, all plain `fetch` with a bearer key and a short timeout, no SDK:
//   GET /v1/checkout/sessions/<id>?expand[]=payment_intent.latest_charge   settling one checkout (settle.ts): each webhook
//                                                                          delivery, the thanks page once per payment, and
//                                                                          a bank payment still clearing at most every 10
//                                                                          minutes while its buyer uses the app
//   GET /v1/checkout/sessions?payment_intent=<pi>&limit=10                 a refund or dispute webhook: which checkout
//   GET /v1/payment_intents/<pi>?expand[]=latest_charge                    the refund check's fallback, once a day per record
//   GET /v1/checkout/sessions?payment_link=<link>&status=complete&limit=100&expand[]=data.payment_intent.latest_charge
//                                                                          the daily sweep (sweep.ts): every completed
//                                                                          checkout on the link, a page of 100 a read
// and a third, only for a charge Stripe marks `disputed`:
//   GET /v1/disputes?charge=<ch>&limit=100                                 is any dispute on it lost?
// The Charge says only that it was disputed (`disputed: true`), never how the dispute ended, so a lost dispute can't be
// told from the first three permissions: the third read needs the key's "Disputes" permission (read). Without it Stripe
// answers 403 and the dispute is "not read": a disputed payment is then neither recorded nor removed, and the refund
// check asks again ten minutes later, so the permission is used as soon as it appears, with no deploy.
//
// A key that is missing (or empty) while PRO_LINK_ID is set fails closed: Stripe is never called, every read answers as
// Stripe would to no key (401), nothing is recorded or removed, and existing records keep working. A copy of the
// app with neither setting has no open preorder, so it asks Stripe nothing and records nothing.
//
// What Stripe says is read field by field and nothing from the answer, the key or an id is ever logged: a failure is
// reported to the caller as one of four words and the caller logs at most the HTTP status code. The webhook's signature
// check (checkSignature, below) is here too: it reads nothing from Stripe and logs nothing.

import type { Env } from "./env";
import { isFingerprint, isPaymentIntentId, PAYMENT_FAILED } from "./pro-account";
import { safeEqual, sha256hex } from "./crypto";
import { isCheckoutId } from "./poll";

const API = "https://api.stripe.com/v1";
/**
 * The Stripe API version every request names (the `Stripe-Version` header), so the shapes read below don't change when
 * the account's default version does. It is the version the payment path was rehearsed against end to end. To move it:
 * read Stripe's changelog between the two versions for Checkout Sessions, PaymentIntents, Charges and Disputes (the fields
 * read here: ids, `object`, `livemode`, `mode`, `status`, `payment_status`, `payment_link`, `client_reference_id`,
 * `payment_intent.latest_charge`, `refunded`, `amount`, `amount_refunded`, `disputed`, `created`, a list's `data` and
 * `has_more`), change this one line, and rehearse on a sandbox copy before deploying (docs/handover.md, "The Stripe API
 * version"). Webhook events are not affected: their shape follows the webhook endpoint's own version.
 */
export const STRIPE_API_VERSION = "2025-08-27.basil";
/** Longest the page or the session check waits for Stripe. */
export const STRIPE_TIMEOUT_MS = 5000;

/** The injectable `fetch`, so tests can stand in for Stripe. */
export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export interface StripeSettings {
  key: string;
  /** The Payment Link every real preorder came from (plink_...), or null if the setting is missing. */
  link: string | null;
  /** A test-mode key (rk_test_ or sk_test_) also accepts test-mode payments; a live key never does. */
  test: boolean;
  /** Only the browser tests set it (see stripeSettings): the stand-in Stripe's address. Otherwise the real one. */
  base?: string;
}

/**
 * The Stripe settings, or null only when the Worker holds neither a key nor PRO_LINK_ID (a copy of the app that never
 * verifies). With the link set and the key missing, the settings carry an empty key: every read then fails closed.
 */
export function stripeSettings(env: Env): StripeSettings | null {
  const key = typeof env.STRIPE_READ_KEY === "string" ? env.STRIPE_READ_KEY.trim() : "";
  const rawLink = typeof env.PRO_LINK_ID === "string" ? env.PRO_LINK_ID.trim() : "";
  if (!key && !rawLink) return null;
  const link = /^plink_[A-Za-z0-9]{10,100}$/.test(rawLink) ? rawLink : null;
  // The browser tests point the app at a stand-in Stripe on this machine. Only a local address is accepted, so a
  // mistaken setting in production can never send the key anywhere but Stripe (the same rule as GOOGLE_TEST_BASE).
  const testBase = typeof env.STRIPE_TEST_BASE === "string" ? env.STRIPE_TEST_BASE.trim() : "";
  const base = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(testBase) ? `${testBase}/v1` : undefined;
  return { key, link, test: /^(rk|sk)_test_/.test(key), ...(base ? { base } : {}) };
}

export type Verdict =
  /** Paid, from the right link, not refunded, naming an account. */
  | { kind: "paid"; fp: string; h: string; m: "live" | "test"; pi: string }
  /**
   * Checkout finished on this link, but the payment hasn't cleared yet (a bank payment through Link). Never a preorder.
   * `fp`: the account Stripe holds as `client_reference_id`, or null when the checkout carries none (the bare link).
   */
  | { kind: "pending"; fp: string | null; m: "live" | "test" }
  /** Checkout on this link whose payment failed (a bank debit that didn't go through), or that expired. `fp` as for pending. */
  | { kind: "failed"; fp: string | null }
  /**
   * Paid on this app's link, then refunded in full or its dispute lost. Callers treat it as not a preorder;
   * the payment comes off the account's record and a pending record for it is done with. `fp` as for pending; `h` the id's hash.
   */
  | { kind: "reversed"; fp: string | null; h: string }
  /** Paid on this app's link, not refunded, but with no account reference: real money linked to nothing. Nothing is recorded. */
  | { kind: "unlinked" }
  /** Stripe has no such payment, or it isn't a paid, unrefunded preorder from this app's link. */
  | { kind: "not_a_preorder" }
  /** Stripe couldn't be asked or didn't answer in time. Nothing is known. */
  | { kind: "unavailable"; status: number };

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null);

async function getJson(s: StripeSettings, path: string, f: Fetch): Promise<{ status: number; body: Json | null }> {
  // No key: Stripe isn't called, and the answer is the one it would give (401).
  if (!s.key) return { status: 401, body: null };
  try {
    const res = await f(`${s.base ?? API}${path}`, { method: "GET", headers: { authorization: `Bearer ${s.key}`, "stripe-version": STRIPE_API_VERSION }, signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS) });
    let body: Json | null = null;
    try {
      body = obj(await res.json());
    } catch {
      body = null;
    }
    return { status: res.status, body };
  } catch {
    return { status: 0, body: null };
  }
}

/**
 * True when Stripe says the charge is refunded in full (`refunded: true`). False when it says it isn't (`refunded: false`
 * with `amount_refunded` below `amount`, or zero): a partial refund leaves the payment standing. Null for anything else
 * (not an expanded Charge, no `refunded`, `refunded: false` with `amount_refunded` at or above `amount`, fields that aren't
 * numbers): the answer doesn't say, nothing is removed and the check runs again.
 */
function refundedOf(charge: unknown): boolean | null {
  const c = obj(charge);
  if (!c || c.object !== "charge") return null;
  if (c.refunded === true) return true;
  if (c.refunded !== false) return null;
  const part = c.amount_refunded;
  if (part === undefined || part === 0) return c.amount === undefined || typeof c.amount === "number" ? false : null;
  return typeof part === "number" && typeof c.amount === "number" && part > 0 && part < c.amount ? false : null;
}

/** The charge's id, or null. */
function chargeIdOf(charge: unknown): string | null {
  const id = obj(charge)?.id;
  return typeof id === "string" && /^(ch|py)_[A-Za-z0-9]{8,100}$/.test(id) ? id : null;
}

/** True when Stripe marks the charge disputed, whatever came of it. */
const disputedOf = (charge: unknown): boolean => obj(charge)?.disputed === true;

/**
 * Whether a disputed charge's dispute was lost (resolved in the cardholder's favor, `status: "lost"`). Open, under review,
 * warning, won and prevented disputes all count as not lost. `unread`: Stripe didn't say (no Disputes permission on the key,
 * a failure or a timeout); the HTTP status is for one log line.
 */
async function disputeLost(s: StripeSettings, charge: unknown, f: Fetch): Promise<"lost" | "not_lost" | { unread: number }> {
  const ch = chargeIdOf(charge);
  if (!ch) return { unread: 0 };
  const { status, body } = await getJson(s, `/disputes?charge=${encodeURIComponent(ch)}&limit=100`, f);
  if (status !== 200 || !body || body.object !== "list" || !Array.isArray(body.data)) return { unread: status };
  const mine = body.data.map(obj).filter((d): d is Json => !!d && d.object === "dispute" && d.charge === ch);
  if (mine.some((d) => d.status === "lost")) return "lost";
  // A list that goes on past this page hasn't been read in full, so it can't say "not lost".
  return body.has_more === true ? { unread: status } : "not_lost";
}

/** Asks Stripe about the Checkout Session the buyer came back with. */
export async function verifyCheckout(s: StripeSettings, id: string, f: Fetch = fetch): Promise<Verdict> {
  if (!isCheckoutId(id)) return { kind: "not_a_preorder" };
  const { status, body } = await getJson(s, `/checkout/sessions/${encodeURIComponent(id)}?expand[]=payment_intent.latest_charge`, f);
  if (status === 404) return { kind: "not_a_preorder" };
  if (status !== 200 || !body) return { kind: "unavailable", status };
  // Without the payment link setting nothing can be told from another link's payment: fail closed, as unavailable.
  if (!s.link) return { kind: "unavailable", status: 0 };
  // A 200 that isn't this Checkout Session (a proxy's page, a changed API, a mix-up) is no answer at all.
  if (body.id !== id || body.object !== "checkout.session" || typeof body.livemode !== "boolean") return { kind: "unavailable", status };
  const live = body.livemode === true;
  if (id.startsWith("cs_live_") !== live) return { kind: "not_a_preorder" };
  if (!live && !s.test) return { kind: "not_a_preorder" };
  if (body.mode !== "payment" || body.payment_link !== s.link) return { kind: "not_a_preorder" };
  const ref = isFingerprint(body.client_reference_id) ? body.client_reference_id : null;
  if (body.status === "expired") return { kind: "failed", fp: ref };
  // A delayed payment method (the link accepts a bank payment through Link) completes checkout as "unpaid" and clears
  // days later. Nothing is recorded as a preorder until Stripe says "paid". A failed debit leaves the session as it was
  // and puts its PaymentIntent back to `requires_payment_method` (or `canceled`): only a well-formed PaymentIntent that
  // says so counts as failed; anything else is still clearing.
  if (body.status === "complete" && body.payment_status === "unpaid") {
    const pi = obj(body.payment_intent);
    if (pi && pi.object === "payment_intent" && isPaymentIntentId(pi.id) && typeof pi.status === "string" && PAYMENT_FAILED.has(pi.status)) return { kind: "failed", fp: ref };
    return { kind: "pending", fp: ref, m: live ? "live" : "test" };
  }
  if (body.payment_status !== "paid") return { kind: "not_a_preorder" };
  const pi = obj(body.payment_intent);
  if (!pi || !isPaymentIntentId(pi.id)) return { kind: "unavailable", status };
  const refunded = refundedOf(pi.latest_charge);
  if (refunded === null) return { kind: "unavailable", status };
  if (refunded) return { kind: "reversed", fp: ref, h: await sha256hex(id) };
  if (disputedOf(pi.latest_charge)) {
    const d = await disputeLost(s, pi.latest_charge, f);
    if (d === "lost") return { kind: "reversed", fp: ref, h: await sha256hex(id) };
    // A disputed payment is recorded only once its dispute is read and isn't lost. Anything else, a key without the
    // Disputes permission (403) included, could write back a payment removed for a lost dispute, so the page says to reload.
    if (typeof d === "object") return { kind: "unavailable", status: d.unread };
  }
  // Opened without the app's reference (the bare link): the payment stands, but there's no account to give it to.
  if (!ref) return { kind: "unlinked" };
  return { kind: "paid", fp: ref, h: await sha256hex(id), m: live ? "live" : "test", pi: pi.id };
}

/**
 * The preorder's Checkout Session for a PaymentIntent (a refund or a dispute names only the payment):
 * GET /v1/checkout/sessions?payment_intent=<pi>, a documented filter. Only a session from this app's Payment Link counts;
 * none (another product on the account, or no such payment) is "none".
 */
export async function checkoutOfPayment(s: StripeSettings, pi: string, f: Fetch = fetch): Promise<{ kind: "found"; id: string } | { kind: "none" } | { kind: "unavailable"; status: number }> {
  if (!isPaymentIntentId(pi)) return { kind: "none" };
  if (!s.link) return { kind: "unavailable", status: 0 };
  const { status, body } = await getJson(s, `/checkout/sessions?payment_intent=${encodeURIComponent(pi)}&limit=10`, f);
  if (status !== 200 || !body || body.object !== "list" || !Array.isArray(body.data)) return { kind: "unavailable", status };
  const mine = body.data.map(obj).find((c) => !!c && c.object === "checkout.session" && c.payment_link === s.link && isCheckoutId(c.id));
  return mine ? { kind: "found", id: mine.id as string } : { kind: "none" };
}

/** A page of the preorder's completed checkouts, as the sweep reads them. */
export type CheckoutPage = { kind: "page"; data: Json[]; hasMore: boolean } | { kind: "unavailable"; status: number };

/**
 * One page (up to 100) of the completed Checkout Sessions on this app's Payment Link, newest first, each with its
 * PaymentIntent and that payment's latest Charge expanded, so a refund shows. `after` is the last id of the page before
 * (Stripe's own paging; the id stays in memory for the run and is never stored or logged). `beforeS`, when given, reads
 * only checkouts created at or before that time (Stripe's `created[lte]`): where a walk over several days stands. Anything but a well-formed
 * list of Checkout Sessions is "unavailable". Covered by the key's Checkout Sessions, PaymentIntents and Charges read.
 */
export async function listCheckouts(s: StripeSettings, after: string | null, f: Fetch = fetch, beforeS: number | null = null): Promise<CheckoutPage> {
  if (!s.link) return { kind: "unavailable", status: 0 };
  if (after !== null && !isCheckoutId(after)) return { kind: "unavailable", status: 0 };
  if (beforeS !== null && !(Number.isInteger(beforeS) && beforeS > 0)) return { kind: "unavailable", status: 0 };
  const q = `payment_link=${encodeURIComponent(s.link)}&status=complete&limit=100&expand[]=data.payment_intent.latest_charge${beforeS !== null ? `&created[lte]=${beforeS}` : ""}${after ? `&starting_after=${encodeURIComponent(after)}` : ""}`;
  const { status, body } = await getJson(s, `/checkout/sessions?${q}`, f);
  if (status !== 200 || !body || body.object !== "list" || !Array.isArray(body.data) || typeof body.has_more !== "boolean") return { kind: "unavailable", status };
  const data = body.data.map(obj);
  if (data.some((d) => !d || d.object !== "checkout.session" || !isCheckoutId(d.id))) return { kind: "unavailable", status };
  // A page that says more follow but holds none would page forever.
  if (body.has_more && data.length === 0) return { kind: "unavailable", status };
  return { kind: "page", data: data as Json[], hasMore: body.has_more };
}

// ---------- the webhook's signature ----------

/** How far a signed delivery's time may be from the Worker's clock (Stripe's own libraries use the same five minutes). */
export const SIGNATURE_TOLERANCE_S = 300;

/**
 * Checks Stripe's `Stripe-Signature` header (`t=<epoch seconds>,v1=<hex>[,v1=<hex>...]`, other schemes ignored) against
 * the raw body: HMAC-SHA256 under the endpoint's signing secret of `<t>.<body>`, compared in constant time with each
 * `v1` (while a rolled secret overlaps, Stripe signs with both). Nothing here is logged.
 */
export async function checkSignature(secret: string, header: string | null, body: string, nowS: number): Promise<"ok" | "malformed" | "stale" | "mismatch"> {
  if (!secret || !header || header.length > 4096) return "malformed";
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 1) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t" && /^\d{1,12}$/.test(v)) t = Number(v);
    else if (k === "v1" && /^[0-9a-f]{64}$/.test(v)) v1.push(v);
  }
  if (t === null || v1.length === 0 || v1.length > 8) return "malformed";
  if (Math.abs(nowS - t) > SIGNATURE_TOLERANCE_S) return "stale";
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${t}.${body}`)));
  const expected = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
  let match = false;
  // Every entry is compared, so the time taken doesn't say which one matched.
  for (const v of v1) match = safeEqual(expected, v) || match;
  return match ? "ok" : "mismatch";
}

/**
 * Asks Stripe whether a PaymentIntent that was paid has since been refunded, or its payment dispute lost ("lost" is
 * treated like a refund). "held": neither. "dispute_unread": not refunded, but the charge is disputed and the dispute
 * couldn't be read (`status` is for one log line). "unknown" when it can't tell about the refund.
 */
export async function checkRefund(s: StripeSettings, pi: string, f: Fetch = fetch): Promise<{ result: "refunded" | "lost" | "held" | "dispute_unread" | "unknown"; status?: number }> {
  if (!isPaymentIntentId(pi)) return { result: "unknown", status: 0 };
  const { status, body } = await getJson(s, `/payment_intents/${encodeURIComponent(pi)}?expand[]=latest_charge`, f);
  if (status !== 200 || !body || body.id !== pi || body.object !== "payment_intent") return { result: "unknown", status };
  const r = refundedOf(body.latest_charge);
  if (r === null) return { result: "unknown", status };
  if (r) return { result: "refunded" };
  if (!disputedOf(body.latest_charge)) return { result: "held" };
  const d = await disputeLost(s, body.latest_charge, f);
  if (d === "lost") return { result: "lost" };
  return typeof d === "object" ? { result: "dispute_unread", status: d.unread } : { result: "held" };
}
