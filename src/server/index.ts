// The server (the app is named in src/brand.ts): one Cloudflare Worker that serves the front end and a
// small API. It signs a person in with their calendar service, keeps only the
// encrypted key for it, and forwards read-only calendar requests for the
// signed-in browser. It stores no events.
//
// Routes:
//   GET  /auth/start       begin sign-in (redirect to the service)
//   GET  /auth/callback    the service sends the person back here
//   POST /auth/disconnect  revoke at the service, delete the key, clear the cookie
//   GET  /api/session      { connected }
//   GET  /api/calendars    the calendar list and the primary time zone
//   GET  /api/events       one page of an initial load: calendar, from, to[, page]
//   GET  /api/changes      one page of a delta: calendar, cursor[, page]
//   GET  /api/pro-vote     this browser's own answer to "What should Pro do first?" (src/server/poll.ts)
//   POST /api/pro-vote     { choice }: give or change that answer (same-origin, the app's header); closed while
//                          the Pro preorder is open, when the vote moves behind payment (next two)
//   POST /api/pro-start    { accepted: true }: the person pressed Continue on the preorder notice; keeps the account
//                          fingerprint with the session. Answers { url }: the payment page, or /pro/thanks (already
//                          preordered, or a bank payment still clearing: never a second checkout)
//   GET  /api/key-check    { check }: eight hex characters that identify ACCOUNT_KEY without revealing it
//   GET  /pro/thanks       ?session_id=<Stripe Checkout Session id>: the page Stripe sends a buyer back to, with the
//                          vote on what you want most from Pro (src/server/pro.ts); only while the preorder is open. With the
//                          secret STRIPE_READ_KEY the Worker asks Stripe whether the payment is real (src/server/stripe.ts)
//   POST /pro/thanks       the vote, or the free-text idea (idea.ts), as a plain form (same-origin), then back to the page
//   POST /stripe/webhook   Stripe's notice that a preorder's payment completed, cleared, failed, was refunded or that a
//                          dispute on it closed (src/server/webhook.ts): signed with STRIPE_WEBHOOK_SECRET, settled from Stripe
//   GET  /                 the app for a browser with a session cookie; the home page for one without
//   GET  /privacy          the privacy notice (operator and contact come from settings)
//   GET  /terms            the terms (same settings)
//   GET  /robots.txt       closed to search engines until the launch switch ALLOW_INDEXING is "yes"
//   GET  /sitemap.xml      the indexable pages (/, /privacy, /terms), once the launch switch is on
//   everything else        the front end's files

import { importKey, open, pkceChallenge, randomId, safeEqual, seal, sha256hex } from "./crypto";
import type { Ctx, Env, RateLimiter, ScheduledController } from "./env";
import { apiError, clearCookie, cookie, deployedCommit, documentPage, json, log, logThrottled, page, readBodyCapped, readCookie, withSecurityHeaders } from "./http";
import { landingHtml, manifestJson, robotsTxt, siteSettings, sitemapXml, termsHtml } from "./landing";
import { deleteVote, isCheckoutId, isPaidChoice, readPaidVoteByHash, readVote, WriteRefused, writePaidVoteByHash, writeVote } from "./poll";
import { aiHelper, preorderPrivacy, proOffer, sellsPro, thanksHtml, thanksMissingHtml, thanksFailed, thanksPending, thanksRefunded, thanksUnlinked, type ThanksSaved } from "./pro";
import { readIdeaByHash, writeIdeaByHash } from "./idea";
import { checkedLately, dropPending, fingerprint, isFingerprint, isGone, keyCheck, latestId, noteCheck, notePendingCheck, pendingCheckedLately, readOk, readPending, readPro, removePayment, type PendingRecord, type ProRecord } from "./pro-account";
import { checkRefund, stripeSettings, type StripeSettings } from "./stripe";
import { settle, type Settlement } from "./settle";
import { guardStore, StoreWriteError } from "./store";
import { runSweep } from "./sweep";
import { stripeWebhook } from "./webhook";
import { APP_NAME } from "../brand";
import { AccessExpired, ConnectionEnded, ServiceError, type CalendarProvider, type EventsQuery } from "./provider";
import { defaultProvider, providers } from "./providers";
import { deleteSession, dueForRenewal, LEGACY_COOKIES, isSessionId, loadSession, newSession, readPaidPi, renewSession, saveNewSession, saveSession, SESSION_COOKIE, SESSION_MAX_AGE_S, setAccount, setPaidAt, type Session } from "./session";
import { classify } from "../core/rule";
import { addressKey, dailyFactor, DailyBudget, READ_LIMIT_PER_MINUTE, SIGNIN_WRITES_PER_DAY, THANKS_WRITES_PER_DAY, UNKNOWN_SESSIONS_PER_DAY } from "./limits";
import { isPollChoice, LIMITS, toWire, type CalendarsResponse, type EventsPage, type ProStartResponse, type ProVoteResponse, type SessionResponse } from "../sources/http/wire";

const OAUTH_COOKIE = "__Host-njt_signin";
const OAUTH_MAX_AGE_S = 600;

/** Access tokens live in memory only, per Worker instance, until shortly before they expire. */
const accessTokens = new Map<string, { token: string; until: number }>();

/** Used when the rate limiting binding is not configured (local tools): per instance, per minute. */
const localCounts = new Map<string, { n: number; window: number }>();

async function allowed(env: Env, key: string, perMinute = 10, limiter: RateLimiter | undefined = env.AUTH_LIMITER): Promise<boolean> {
  if (limiter) return (await limiter.limit({ key })).success;
  const window = Math.floor(Date.now() / 60_000);
  const c = localCounts.get(key);
  if (!c || c.window !== window) {
    localCounts.set(key, { n: 1, window });
    return true;
  }
  c.n++;
  return c.n <= perMinute;
}

/** The address a request is counted under: IPv4 as given, IPv6 by its /64 (addressKey in limits.ts). */
const clientIp = (req: Request) => addressKey(req.headers.get("cf-connecting-ip") ?? "local");

/** Sign-ins that write a session record, per address per day (SIGNIN_WRITES_PER_DAY). */
const signInWrites = new DailyBudget(SIGNIN_WRITES_PER_DAY);
/** Session cookies that named no stored session, per address per day (UNKNOWN_SESSIONS_PER_DAY). */
const unknownSessions = new DailyBudget(UNKNOWN_SESSIONS_PER_DAY);

/** Thrown before a store read when the address has sent too many cookies that named no session today; answered 429. */
class TooManyUnknownSessions extends Error {}

/**
 * The session for the request's cookie. A well-formed cookie costs a store read even when it is made up, so an address
 * that has sent UNKNOWN_SESSIONS_PER_DAY cookies naming no session today gets a 429 before the read. A cookie for a
 * real session never counts, so a signed-in browser is never held up by its own use.
 */
async function sessionFor(req: Request, env: Env): Promise<Session | null> {
  const id = readCookie(req, SESSION_COOKIE);
  if (!id || !isSessionId(id)) return null;
  const ip = clientIp(req);
  const factor = dailyFactor(env);
  if (!unknownSessions.left(ip, factor)) throw new TooManyUnknownSessions();
  const session = await loadSession(env, id);
  if (!session) unknownSessions.take(ip, factor);
  return session;
}

function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ location, "cache-control": "no-store" });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(null, { status: 302, headers });
}

function redirectUri(req: Request): string {
  return `${new URL(req.url).origin}/auth/callback`;
}

// ---------- sign-in ----------

async function startSignIn(req: Request, env: Env): Promise<Response> {
  if (!(await allowed(env, `auth:${clientIp(req)}`))) {
    log("warn", "auth.rate_limited", { route: "start" });
    return page(429, "Too many tries", "Please wait a minute, then try connecting again.", { "retry-after": "60" });
  }
  if (!signInWrites.left(clientIp(req), dailyFactor(env))) return signInsSpent();
  const problem = defaultProvider.checkConfig(env);
  if (problem) {
    log("error", "auth.config_missing", { provider: defaultProvider.id });
    return page(503, "Not set up yet", `The sign-in for this copy of ${APP_NAME} is not set up yet. The handover's deployment steps cover it.`);
  }
  // One line per sign-in start, no fields; bursts are throttled (logThrottled in http.ts).
  logThrottled("auth.start", "info", "auth.start");
  const state = randomId(32);
  const verifier = randomId(48);
  const sealed = await seal(await importKey(env.TOKEN_KEY), JSON.stringify({ state, verifier, exp: Date.now() + OAUTH_MAX_AGE_S * 1000 }), "signin");
  const url = defaultProvider.authorizeUrl(env, { state, codeChallenge: await pkceChallenge(verifier), redirectUri: redirectUri(req) });
  return redirect(url, [cookie(OAUTH_COOKIE, sealed, OAUTH_MAX_AGE_S)]);
}

function signInsSpent(): Response {
  log("warn", "auth.daily_limit");
  return page(429, "Too many sign-ins today", "There have been a lot of sign-ins from this network today. Please try again tomorrow.", { "retry-after": "3600" });
}

async function finishSignIn(req: Request, env: Env, ctx: Ctx): Promise<Response> {
  const clear = clearCookie(OAUTH_COOKIE);
  const fail = (status: number, title: string, message: string, reason: string, action?: { href: string; label: string }) => {
    log("warn", "auth.callback_failed", { reason });
    return page(status, title, message, { "set-cookie": clear }, action);
  };
  if (!(await allowed(env, `auth:${clientIp(req)}`))) {
    log("warn", "auth.rate_limited", { route: "callback" });
    return page(429, "Too many tries", "Please wait a minute, then try connecting again.", { "retry-after": "60" });
  }
  // Checked before the code is exchanged, so a refused sign-in leaves no grant behind at the service.
  if (!signInWrites.left(clientIp(req), dailyFactor(env))) return signInsSpent();
  const url = new URL(req.url);
  const p = url.searchParams;
  if (p.get("error")) {
    const denied = p.get("error") === "access_denied";
    return fail(
      denied ? 403 : 400,
      denied ? "Not connected" : "Sign-in didn't finish",
      denied ? `${APP_NAME} wasn't given access to your calendar, so it can't show your year. You can connect again at any time.` : `${defaultProvider.label} didn't complete the sign-in. Please try again.`,
      denied ? "access_denied" : "provider_error",
    );
  }
  const code = p.get("code") ?? "";
  const state = p.get("state") ?? "";
  const sealed = readCookie(req, OAUTH_COOKIE);
  if (!code || !state || code.length > 2048 || state.length > 256 || !sealed) {
    return fail(400, "Sign-in didn't finish", "The sign-in took too long or was started in another window. Please connect again.", "missing_state");
  }
  let saved: { state: string; verifier: string; exp: number };
  try {
    saved = JSON.parse(await open(await importKey(env.TOKEN_KEY), sealed, "signin"));
  } catch {
    return fail(400, "Sign-in didn't finish", "The sign-in took too long or was started in another window. Please connect again.", "bad_signin_cookie");
  }
  if (!(saved.exp > Date.now()) || !safeEqual(saved.state, state)) {
    return fail(400, "Sign-in didn't finish", "The sign-in took too long or was started in another window. Please connect again.", "state_mismatch");
  }
  let tokens;
  try {
    tokens = await defaultProvider.exchangeCode(env, { code, codeVerifier: saved.verifier, redirectUri: redirectUri(req) });
  } catch (err) {
    return fail(502, "Sign-in didn't finish", `${defaultProvider.label} didn't accept the sign-in. Please connect again.`, err instanceof ServiceError ? `exchange_${err.status}` : "exchange_error");
  }
  const missing = defaultProvider.scopes.filter((s) => !tokens.granted.includes(s));
  if (missing.length) {
    // The person unticked a permission on the service's screen. Give the grant back rather than keep a partial one.
    await defaultProvider.revoke(env, tokens.refreshToken ?? tokens.accessToken).catch(() => false);
    return fail(
      403,
      "Both boxes need to be ticked",
      `${defaultProvider.label}'s screen has two boxes, one for your list of calendars and one for the events on them. ${APP_NAME} needs both, so nothing was connected.`,
      "scopes_missing",
      { href: "/auth/start", label: "Connect again" },
    );
  }
  if (!tokens.refreshToken) {
    return fail(502, "Sign-in didn't finish", `${defaultProvider.label} didn't give ${APP_NAME} a key to stay signed in. Please connect again.`, "no_long_lived_key");
  }
  // Spent here, just before the one write a sign-in makes; a sign-in that failed above spent nothing.
  signInWrites.take(clientIp(req), dailyFactor(env));
  const session = await newSession(defaultProvider.id, tokens.refreshToken);
  accessTokens.set(session.storeKey, { token: tokens.accessToken, until: Date.now() + (tokens.expiresIn - 120) * 1000 });
  // While the Pro preorder is open, look for this account's paid record so a fresh sign-in shows it (never fails or
  // holds up the sign-in). The look writes nothing itself: what it found goes into the session's one write below.
  if (proOffer(env)) await lookUpPreorder(env, session, ctx);
  await saveNewSession(env, session);
  log("info", "auth.connected", { provider: defaultProvider.id });
  // "?fresh": the app clears this device's cached year before drawing anything (ui/App.tsx).
  const legacy = LEGACY_COOKIES.filter((name) => readCookie(req, name) !== undefined).map(clearCookie);
  return redirect("/?fresh", [clear, cookie(SESSION_COOKIE, session.id, SESSION_MAX_AGE_S), ...legacy]);
}

/** Same-origin requests only, with the app's own header, so no other site can trigger it. */
function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  const self = new URL(req.url).origin;
  if (origin !== null && origin !== self) return false;
  const site = req.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") return false;
  if (origin === null && site === null) return false;
  return req.headers.get("x-notjust-today") === "1";
}

async function disconnect(req: Request, env: Env): Promise<Response> {
  if (!sameOrigin(req)) return apiError(403, "bad_request", `This request has to come from ${APP_NAME} itself.`);
  const session = await sessionFor(req, env);
  if (session) {
    const provider = providers[session.provider];
    let revoked = false;
    try {
      revoked = provider ? await provider.revoke(env, session.refreshToken) : false;
    } catch (err) {
      // Keep the key so the person can press Disconnect again; the grant is still live at the service.
      log("warn", "auth.revoke_failed", { provider: session.provider, status: err instanceof ServiceError ? err.status : 0 });
      return apiError(502, "upstream", "Couldn't reach the calendar service to end the connection. Please try again.");
    }
    accessTokens.delete(session.storeKey);
    await deleteSession(env, session.storeKey);
    await deleteVote(env, session.storeKey);
    log("info", "auth.disconnected", { provider: session.provider, revoked });
  }
  // A Pro preorder's record (pro-account.ts) is not this browser's: it records a purchase and stays.
  return new Response(null, { status: 204, headers: { "set-cookie": clearCookie(SESSION_COOKIE), "cache-control": "no-store" } });
}

// ---------- the Pro question ----------

/**
 * GET reads this browser's own answer; POST gives or changes it. Only for a signed-in browser, and POST only from the
 * app itself (as Disconnect). Totals never leave the server; the studio reads them with scripts/poll-tally.ts.
 */
async function proVote(req: Request, env: Env): Promise<Response> {
  if (req.method !== "GET" && req.method !== "POST") return apiError(405, "bad_request", "Only GET and POST are allowed here.", { allow: "GET, POST" });
  if (req.method === "POST" && !sameOrigin(req)) return apiError(403, "bad_request", `This request has to come from ${APP_NAME} itself.`);
  const session = await sessionFor(req, env);
  if (!session) return apiError(401, "not_connected", "Not signed in.", { "set-cookie": clearCookie(SESSION_COOKIE) });
  if (req.method === "GET") return json({ choice: await readVote(env, session.storeKey) } satisfies ProVoteResponse);
  // While the preorder is open the vote comes with a preorder (/pro/thanks); answers given before stay as they are.
  if (proOffer(env)) return apiError(410, "bad_request", "This question is closed. Preorders vote on Pro now.");
  if (!(req.headers.get("content-type") ?? "").startsWith("application/json")) return apiError(415, "bad_request", "Send the answer as JSON.");
  const tooLong = () => apiError(413, "bad_request", "The request is too long.");
  const raw = await readBodyCapped(req, 200);
  if (raw === null || raw.length > 200) return tooLong();
  let choice: unknown;
  try {
    choice = (JSON.parse(raw) as { choice?: unknown } | null)?.choice;
  } catch {
    choice = undefined;
  }
  if (!isPollChoice(choice)) return apiError(400, "bad_request", "That isn't one of the answers.");
  // Each answer is one write to this browser's own record; this keeps one browser from spending the store's writes.
  if (!(await allowed(env, `vote:${session.storeKey}`))) return apiError(429, "rate_limited", "Too many changes. Please wait a minute.", { "retry-after": "60" });
  await writeVote(env, session.storeKey, choice);
  return json({ choice } satisfies ProVoteResponse);
}

// ---------- starting a preorder ----------

/**
 * POST: the person pressed Continue on the preorder notice. The fingerprint is worked out here (accountOf) and kept
 * with the session; the lookup at sign-in (lookUpPreorder) keeps one only when a paid record matches. Loading the
 * page, syncing and the thanks page never work one out. The answer is where to go next: the payment page with the fingerprint as its order reference, or the thanks page if this account has already
 * preordered. Same-origin only, with the app's header, as Disconnect.
 */
async function proStart(req: Request, env: Env, ctx: Ctx): Promise<Response> {
  if (req.method !== "POST") return apiError(405, "bad_request", "Only POST is allowed here.", { allow: "POST" });
  if (!sameOrigin(req)) return apiError(403, "bad_request", `This request has to come from ${APP_NAME} itself.`);
  const offer = proOffer(env);
  if (!offer) return apiError(404, "not_found", "The preorder isn't open.");
  const session = await sessionFor(req, env);
  if (!session) return apiError(401, "not_connected", "Not signed in.", { "set-cookie": clearCookie(SESSION_COOKIE) });
  if (!(req.headers.get("content-type") ?? "").startsWith("application/json")) return apiError(400, "bad_request", "Send the answer as JSON.");
  const raw = await readBodyCapped(req, 100);
  if (raw === null) return apiError(400, "bad_request", "Send the answer as JSON.");
  let accepted: unknown;
  try {
    accepted = raw.length <= 100 ? (JSON.parse(raw) as { accepted?: unknown } | null)?.accepted : undefined;
  } catch {
    accepted = undefined;
  }
  if (accepted !== true) return apiError(400, "bad_request", "The notice has to be accepted first.");
  if (!(await allowed(env, `prostart:${session.storeKey}`))) return apiError(429, "rate_limited", "Too many tries. Please wait a minute.", { "retry-after": "60" });
  const fp = await accountOf(env, session);
  if (!fp) return apiError(502, "upstream", "Couldn't reach the calendar service. Nothing was saved. Please try again.");
  // Just paid in this browser: the record may not read as there yet at this location (paidHint).
  if ((await paidRecord(env, fp)) || (await paidHint(env, ctx, session, null))) return json({ url: "/pro/thanks" } satisfies ProStartResponse);
  // A bank payment still clearing for this account: no second checkout; the thanks page says it's on its way.
  if (await pendingRecord(env, fp)) return json({ url: "/pro/thanks" } satisfies ProStartResponse);
  if (!canSell(env)) return apiError(404, "not_found", "The preorder isn't open.");
  const link = new URL(offer.url);
  link.searchParams.set("client_reference_id", fp);
  return json({ url: link.toString() } satisfies ProStartResponse);
}

// ---------- the thanks page after a Pro preorder ----------

/**
 * The thanks page's second, slower limit, on writes only. The 10-a-minute limit above bounds bursts, but alone it
 * still lets one address make about 14,000 store writes a day against the free plan's 1,000 a day for the whole
 * account. A real buyer votes, changes their mind and adds an idea a few times, so 30 real writes a day from one address
 * is generous, and a write that changes nothing is skipped before it gets here and never counts. The count lives in
 * this Worker instance's memory (nothing about an address is stored); instances come and go, so it is a best-effort
 * brake that holds while an address keeps hitting a warm instance, which is the case that matters. Reads are not limited by it.
 */
const thanksWrites = new DailyBudget(THANKS_WRITES_PER_DAY);
const thanksWritePermit = (ip: string, env: Env): boolean => thanksWrites.take(ip, dailyFactor(env));
const writeLimited = () => page(429, "Too many changes today", "That's a lot of changes for one day. Please try again tomorrow.", { "retry-after": "3600" });

/** The largest thanks-page form: 280 code points, each up to 12 bytes percent-encoded, with the checkout id. */
const IDEA_BODY_MAX = 4000;

/**
 * A plain form can't carry the app's header, so the form's check is the browser's own same-origin signals. Under the
 * app's `Referrer-Policy: no-referrer` a browser sends a form's Origin as "null", so that counts as no Origin, and
 * Sec-Fetch-Site (every current browser sends it) has to say same-origin.
 */
function sameOriginForm(req: Request): boolean {
  const raw = req.headers.get("origin");
  const origin = raw === "null" ? null : raw;
  const site = req.headers.get("sec-fetch-site");
  if (origin === null && site === null) return false;
  if (origin !== null && origin !== new URL(req.url).origin) return false;
  return site === null || site === "same-origin";
}

const nowS = () => Math.floor(Date.now() / 1000);

/**
 * Whether a new preorder may be sold. Not while either Stripe setting is missing or unusable (PRO_LINK_ID set and
 * STRIPE_READ_KEY missing or empty, or a key with no valid PRO_LINK_ID): every payment would go unconfirmed. Existing
 * preorders still show. (A copy with neither setting has no open preorder at all: proOffer is null.)
 */
function canSell(env: Env): boolean {
  const s = stripeSettings(env);
  return !!s && s.key !== "" && s.link !== null;
}

/** The account's record, as the app may show and use it: only a `paid` one counts (an old `claimed` one is unverified and is never shown). */
async function paidRecord(env: Env, fp: string): Promise<ProRecord | null> {
  const r = await readPro(env, fp);
  return r && r.s === "paid" ? r : null;
}

/** The account's bank payment still clearing (pro-account.ts). Never a preorder. */
async function pendingRecord(env: Env, fp: string): Promise<PendingRecord | null> {
  return readPending(env, fp);
}

/**
 * How long after this browser's thanks page saw its own account's payment confirmed the app treats the account as
 * preordered, whatever the paid record reads as at this location. The store can keep a missing key cached as missing for
 * up to a minute where it was read (and Continue read it just before paying), while the webhook writes the record near
 * Stripe. It only keeps the payment page from being offered again; nothing reads it as a preorder.
 */
const PAID_HINT_S = 600;
function paidLately(session: Session | null): boolean {
  const at = session?.paidAt;
  return typeof at === "number" && isFingerprint(session?.acct) && nowS() >= at && nowS() - at < PAID_HINT_S;
}

/** Notes the payment on this browser's session when Stripe named the session's own account. A refused write only loses the hint. */
async function notePaidHere(env: Env, session: Session | null, fp: string | null, s: Settlement): Promise<void> {
  if (!session || !fp || s.verdict.kind !== "paid" || s.verdict.fp !== fp || s.outcome === "tombstoned" || paidLately(session)) return;
  await setPaidAt(env, session, nowS(), s.verdict.pi).catch(() => log("warn", "pro.paid_note_failed"));
}

/** Within this long of `paidAt` a missing record is the store's staleness, not a refund: Stripe isn't asked. */
const PAID_ASK_AFTER_S = 60;
/** After that, Stripe is asked about the noted payment at most this often per session (per Worker instance). */
const PAID_ASK_EVERY_MS = 30_000;
const paidAsked = new Map<string, number>();
function paidAskDue(storeKey: string): boolean {
  const last = paidAsked.get(storeKey);
  if (last !== undefined && Date.now() - last < PAID_ASK_EVERY_MS) return false;
  if (paidAsked.size > 500) paidAsked.clear();
  paidAsked.set(storeKey, Date.now());
  return true;
}

/**
 * The "just paid" note (paidLately), unless the payment it notes is known to be gone. Once the account's paid record reads
 * as there, the record speaks for itself and the note is dropped, so a later refund or deletion shows as soon as the record
 * goes. While the record reads as missing, and more than a minute after paying (before that a missing read is the store's
 * staleness), Stripe is asked whether that payment was refunded or its dispute lost, at most every 30 seconds per session
 * and waiting at most RECHECK_CAP_MS; if it was, the note is dropped. A failure to ask keeps the note: it grants nothing,
 * and only keeps the payment page from being offered twice. The payment's id is never logged.
 */
async function paidHint(env: Env, ctx: Ctx, session: Session, record: ProRecord | null): Promise<boolean> {
  if (!paidLately(session)) return false;
  if (!record) {
    const stripe = stripeSettings(env);
    if (!stripe || nowS() - session.paidAt! <= PAID_ASK_AFTER_S || !paidAskDue(session.storeKey)) return true;
    const pi = await readPaidPi(env, session);
    if (!pi) return true;
    const r = await capped(ctx, checkRefund(stripe, pi).then((c) => c.result, () => "unknown" as const), "unknown");
    if (r !== "refunded" && r !== "lost") return true;
  }
  await setPaidAt(env, session, null).catch(() => log("warn", "pro.paid_note_failed"));
  return false;
}

const couldntConfirm = (contact: string) =>
  page(503, "Couldn't confirm your payment yet", `This doesn't change your payment, and reloading won't charge you again. Reload in a minute, and if it still says this, write to ${contact}.`, { "retry-after": "60" });

/**
 * Stripe sends the buyer to GET /pro/thanks?session_id=<id> after paying. With the secret STRIPE_READ_KEY the Worker
 * asks Stripe (src/server/stripe.ts) whether that id is a paid, unrefunded preorder from this app's Payment Link, and
 * writes the account's record for the fingerprint Stripe holds as `client_reference_id`, not for anything the browser
 * says. A confirmed id gets a marker (pro-account.ts), and votes and ideas are accepted only for an id with one. A
 * made-up or unpaid id writes nothing. If Stripe can't be reached nothing is written and the page says to reload.
 * A copy with neither the key nor PRO_LINK_ID has no open preorder, so this page is a 404 there and writes nothing. Neither the id, the vote, the
 * idea, the key nor anything Stripe answered is ever logged.
 */
async function proThanks(req: Request, env: Env, ctx: Ctx): Promise<Response> {
  const offer = proOffer(env);
  // An open preorder always has Stripe settings (proOffer); the second check only narrows the type.
  const stripe = stripeSettings(env);
  if (!offer || !stripe) return page(404, "Page not found", "There's nothing at this address.");
  const site = siteSettings(env);
  if (req.method !== "GET" && req.method !== "POST") return page(405, "Not allowed", `${APP_NAME} only shows pages here.`, { allow: "GET, POST" });
  // Each view is one read and each vote one write (and a new id one question to Stripe); this keeps one address from spending the store's allowance.
  if (!(await allowed(env, `thanks:${clientIp(req)}`))) return page(429, "Too many tries", "Please wait a minute, then try again.", { "retry-after": "60" });
  // A signed-in buyer's preorder is recorded for their account (pro-account.ts); the vote stays under the checkout id's hash.
  const session = await sessionFor(req, env);
  // Only a fingerprint the browser's session already holds (kept at Continue, or at sign-in when a paid record matched).
  const fp = session && isFingerprint(session.acct) ? session.acct : null;
  const record = fp ? await paidRecord(env, fp) : null;
  const missing = () => withNoStore(documentPage("Preorder", thanksMissingHtml(site.contact)), 400);
  // A refunded payment's page offers a new preorder only to a signed-in account left with no preorder, no payment clearing,
  // and no payment noted in the last 10 minutes (whose record may not read as there yet).
  const refunded = async () => page(200, ...thanksRefunded(site.contact, !!fp && !paidLately(session) && !(await paidRecord(env, fp)) && !(await pendingRecord(env, fp))));
  if (req.method === "POST") {
    if (!sameOriginForm(req)) return page(403, "Not allowed", `This form has to be sent from ${APP_NAME} itself.`);
    if (!(req.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded")) return page(415, "Not allowed", "That isn't a form this page sends.");
    // A vote is a few bytes. An idea is at most 280 code points, which a form can spend at 12 bytes each.
    const raw = await readBodyCapped(req, IDEA_BODY_MAX);
    if (raw === null || raw.length > IDEA_BODY_MAX) return page(413, "Too long", "That request is too long.");
    const form = new URLSearchParams(raw);
    const isIdea = form.has("idea");
    if (!isIdea && raw.length > 400) return page(413, "Too long", "That request is too long.");
    const id = form.get("session_id");
    const choice = form.get("choice");
    const byRecord = id === null && record ? latestId(record) : null;
    if (!isCheckoutId(id) && !byRecord) return missing();
    // With a Stripe key, an id counts only once Stripe has confirmed it (its marker).
    const idHash = isCheckoutId(id) ? await sha256hex(id) : null;
    // A marker read seconds after the page wrote it can still come back absent (the store's cache), so on a miss Stripe is
    // asked once before refusing (the page's per-address limit already brakes this); a paid answer settles and counts.
    if (idHash && !(await readOk(env, idHash))) {
      const c = await confirmedByStripe(env, stripe, id!, idHash);
      if (c === "unavailable") return couldntConfirm(site.contact);
      if (c === "reversed") return refunded();
      if (c !== "paid") return missing();
    }
    const hash = idHash ?? byRecord!;
    const mode: "live" | "test" = isCheckoutId(id) ? (id.startsWith("cs_live_") ? "live" : "test") : record!.ids.at(-1)!.m;
    // Writes cost the store's free allowance (1,000 a day for the whole account): see thanksWritePermit.
    const permit = () => thanksWritePermit(clientIp(req), env);
    const back = (saved: string) => `${isCheckoutId(id) ? `/pro/thanks?session_id=${encodeURIComponent(id)}&saved=` : "/pro/thanks?saved="}${saved}`;
    if (isIdea) {
      // The idea is outsider text: cleaned (idea.ts), stored, and shown back escaped. Nothing else touches it.
      try {
        const stored = await writeIdeaByHash(env, hash, mode, form.get("idea"), permit);
        return new Response(null, { status: 303, headers: { location: back(stored ? "idea" : "cleared"), "cache-control": "no-store" } });
      } catch (err) {
        if (err instanceof WriteRefused) return writeLimited();
        throw err;
      }
    }
    if (!isPaidChoice(choice)) return page(400, "That isn't one of the answers", "Please go back and pick one of the answers.");
    try {
      await writePaidVoteByHash(env, hash, mode, choice, permit);
    } catch (err) {
      if (err instanceof WriteRefused) return writeLimited();
      throw err;
    }
    return new Response(null, { status: 303, headers: { location: back("1"), "cache-control": "no-store" } });
  }
  const url = new URL(req.url);
  const id = url.searchParams.get("session_id");
  const flag = url.searchParams.get("saved");
  const saved: ThanksSaved = flag === "1" ? "vote" : flag === "idea" ? "idea" : flag === "cleared" ? "cleared" : "";
  if (isCheckoutId(id)) {
    const hash = await sha256hex(id);
    if (await readOk(env, hash)) {
      // Confirmed already, usually by the webhook, near Stripe. This browser's location may still read the account's
      // record as missing; a signed-in buyer whose record doesn't show this payment here settles it once more, which
      // writes the record where they are and notes the payment on their session (paidLately). Display only: a failure
      // here changes nothing and the page shows as usual.
      if (fp && !record?.ids.some((i) => i.h === hash) && !paidLately(session)) {
        await settleQuietly(env, stripe, id).then((s) => (s ? notePaidHere(env, session, fp, s) : undefined));
      }
    } else {
      // A preorder deleted on request stays deleted: Stripe isn't asked, and nothing is written back.
      if (await isGone(env, hash)) return missing();
      const settled = await settle(env, stripe, id);
      const { verdict, outcome } = settled;
      if (verdict.kind === "unavailable") {
        log("warn", "pro.verify_unavailable", { status: verdict.status });
        return couldntConfirm(site.contact);
      }
      if (outcome === "unavailable") {
        // Stripe answered, and the store refused a write (most often the webhook's write of the same record in the same
        // second). Nothing is lost: the webhook, or a reload, finishes it. A payment Stripe confirmed for this browser's
        // own account is still noted on the session, so the app doesn't offer the payment page again meanwhile.
        await notePaidHere(env, session, fp, settled);
        log("warn", "pro.store_unavailable");
        return couldntConfirm(site.contact);
      }
      if (verdict.kind === "reversed") return refunded();
      if (verdict.kind === "not_a_preorder") return missing();
      if (verdict.kind === "unlinked") return page(200, ...thanksUnlinked(site.contact));
      if (verdict.kind === "pending") {
        // Stripe confirmed a completed checkout on this link naming an account: that account shows "Preorder pending"
        // and can't start a second checkout until the payment clears or fails (never Pro meanwhile).
        if (verdict.fp) {
          log("info", "pro.pending");
          return page(200, ...thanksPending(offer.shipsBy, site.contact));
        }
        log("info", "pro.verify_pending");
        return page(200, "Your payment is still going through", `Bank payments can take a few business days to clear, and there's nothing more to pay. Bookmark this page and open it again after that to record your preorder, or write to ${site.contact} and we'll do it.`);
      }
      // The bank payment failed or the checkout expired: nothing was charged, and a pending record for it is gone.
      if (verdict.kind === "failed") return page(200, ...thanksFailed());
      if (outcome === "tombstoned") return missing();
      if (outcome === "recorded") log("info", "pro.recorded");
      await notePaidHere(env, session, fp, settled);
    }
    return withNoStore(documentPage("Thanks", thanksHtml(offer, site.contact, id, await readPaidVoteByHash(env, hash), saved, await readIdeaByHash(env, hash))), 200);
  }
  // The app's "Pro preordered" entry: no reference in the address, the account's own record instead.
  const byRecord = id === null && record ? latestId(record) : null;
  if (!byRecord) {
    // The app's "Preorder pending" entry: the account's bank payment is still clearing.
    if (id === null && fp && (await pendingRecord(env, fp))) return page(200, ...thanksPending(offer.shipsBy, site.contact));
    // Just paid in this browser, and the record doesn't read as there yet at this location: it grants nothing.
    if (id === null && session && (await paidHint(env, ctx, session, null))) return page(200, "Thanks. Your preorder is being recorded", "Your payment went through. It can take a minute to show up here, so reload this page shortly.");
    return missing();
  }
  return withNoStore(documentPage("Thanks", thanksHtml(offer, site.contact, null, await readPaidVoteByHash(env, byRecord), saved, await readIdeaByHash(env, byRecord))), 200);
}

/**
 * "paid" when Stripe says this id is a paid preorder and settling it recorded it (or it was already recorded); never for a
 * deleted preorder. "unavailable", with one log line as on the GET (Stripe: pro.verify_unavailable with its status; the
 * store: pro.store_unavailable), when either failed: the vote is neither taken nor refused. "reversed" for a refunded
 * one; otherwise "no".
 */
async function confirmedByStripe(env: Env, stripe: StripeSettings, id: string, hash: string): Promise<"paid" | "reversed" | "unavailable" | "no"> {
  if (await isGone(env, hash)) return "no";
  const s = await settleQuietly(env, stripe, id);
  if (s?.verdict.kind === "unavailable") {
    log("warn", "pro.verify_unavailable", { status: s.verdict.status });
    return "unavailable";
  }
  if (!s || s.outcome === "unavailable") {
    log("warn", "pro.store_unavailable");
    return "unavailable";
  }
  if (s.verdict.kind === "reversed") return "reversed";
  return s.verdict.kind === "paid" && (s.outcome === "recorded" || s.outcome === "nothing") ? "paid" : "no";
}

/** settle() for display only: a failed read is null; a refused write still carries Stripe's verdict (notePaidHere reads only that). */
async function settleQuietly(env: Env, stripe: StripeSettings, id: string): Promise<Settlement | null> {
  try {
    return await settle(env, stripe, id);
  } catch {
    return null;
  }
}

/** The thanks page carries the buyer's checkout reference in its address: never cached anywhere. */
function withNoStore(res: Response, status: number): Response {
  const out = new Response(res.body, { status, headers: res.headers });
  out.headers.set("cache-control", "no-store");
  return out;
}

// ---------- the API ----------

async function accessToken(env: Env, session: Session, provider: CalendarProvider, fresh = false): Promise<string> {
  const cached = accessTokens.get(session.storeKey);
  if (!fresh && cached && cached.until > Date.now()) return cached.token;
  const t = await provider.refresh(env, session.refreshToken);
  accessTokens.set(session.storeKey, { token: t.accessToken, until: Date.now() + (t.expiresIn - 120) * 1000 });
  return t.accessToken;
}

/**
 * The account's fingerprint for a signed-in session (pro-account.ts), worked out from the primary calendar's id in one
 * calendar-list call and kept nowhere. Null if the calendar service can't be reached.
 */
async function fingerprintOf(env: Env, session: Session): Promise<string | null> {
  if (isFingerprint(session.acct)) return session.acct;
  const provider = providers[session.provider];
  if (!provider || typeof env.ACCOUNT_KEY !== "string") return null;
  try {
    const { calendars } = await withAccess(env, session, provider, (t) => provider.listCalendars(env, t));
    const primary = calendars.find((c) => c.primary)?.id;
    return primary ? await fingerprint(env.ACCOUNT_KEY, primary) : null;
  } catch {
    log("warn", "pro.account_unavailable");
    return null;
  }
}

/** The fingerprint, kept on the session's record. Called when the person presses Continue on the preorder notice. */
async function accountOf(env: Env, session: Session): Promise<string | null> {
  if (isFingerprint(session.acct)) return session.acct;
  const fp = await fingerprintOf(env, session);
  // Kept on the session so later checks find the account. The store may refuse the write (a renewal of this session in
  // the same second): the fingerprint is still right for this answer, and the next Continue keeps it.
  if (fp) await setAccount(env, session, fp).catch(() => log("warn", "pro.account_note_failed"));
  return fp;
}

/** How long the sign-in or the session check waits on the look for a paid record before it carries on without it. */
const LOOKUP_CAP_MS = 3000;
/** A look that didn't finish (the calendar service was slow or down) is tried again by the session check at most this often, per session and Worker instance. */
const LOOKUP_RETRY_MS = 10 * 60_000;
const lookTried = new Map<string, number>();
function lookupDue(storeKey: string): boolean {
  const last = lookTried.get(storeKey);
  if (last !== undefined && Date.now() - last < LOOKUP_RETRY_MS) return false;
  if (lookTried.size > 500) lookTried.clear();
  lookTried.set(storeKey, Date.now());
  return true;
}

/**
 * Looks for this account's paid Pro record (only while the preorder is open): works the fingerprint out, reads the record,
 * and puts the fingerprint on the session only if a paid record matches. Otherwise nothing is kept but the time of the
 * look. A failure or a slow answer never fails the sign-in or the session check: after 3 seconds it is let go (it may
 * still finish in the background, but writes nothing) and one line without identifiers is logged. A look that finishes
 * in time sets its time on the session (`lkAt`), so the session check doesn't look again for that session, and returns
 * true. It changes only the session in memory and never writes: the caller stores it (the store allows one write a
 * second per key, and sign-in writes the new session once, with this in it).
 */
async function lookUpPreorder(env: Env, session: Session, ctx: Ctx): Promise<boolean> {
  const work = (async (): Promise<{ fp: string; paid: boolean } | null> => {
    const fp = await fingerprintOf(env, session);
    // A bank payment still clearing counts here too, so every browser on the account shows it as pending.
    return fp ? { fp, paid: !!(await paidRecord(env, fp)) || !!(await pendingRecord(env, fp)) } : null;
  })().catch(() => null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<"slow">((resolve) => {
    timer = setTimeout(() => resolve("slow"), LOOKUP_CAP_MS);
  });
  const outcome = await Promise.race([work, cap]);
  clearTimeout(timer);
  if (outcome === "slow") {
    // Let it finish, but write nothing from it: by then the person may have pressed Continue (whose fingerprint must
    // stay) or Disconnect (whose deletion must stay), and a late write from this look would undo either. The session
    // check looks again later.
    ctx.waitUntil(work);
    log("warn", "pro.lookup_skipped", { reason: "slow" });
    return false;
  }
  if (!outcome) {
    log("warn", "pro.lookup_skipped", { reason: "failed" });
    return false;
  }
  // Within the cap the reply hasn't gone out yet, so nothing else can have changed this session's record meanwhile.
  if (outcome.paid) session.acct = outcome.fp;
  session.lkAt = nowS();
  return true;
}

/**
 * The fallback for refunds and lost disputes (the webhook is the real-time path): one Stripe question per record per day
 * while its owner uses the app. Has the newest payment been refunded, or its dispute lost? Either deletes it, its vote and
 * its idea. When it was last asked is kept in its own key (`chk:`, noteCheck), never on the record, so the note can't
 * bring back a payment removed while Stripe was being asked.
 */
const REFUND_CHECK_EVERY_S = 24 * 3600;
/**
 * After Stripe fails to answer (no key, a refused key, a missing permission, a limit, an error, a timeout), ask again in
 * ten minutes rather than a day, so a fixed key or a permission added later (Disputes: Read) is used within ten minutes.
 */
const REFUND_RETRY_S = 600;
/** How long the session check waits on the refund check before it answers with the record as it stands (the check goes on in the background). */
const RECHECK_CAP_MS = 3000;

async function recheckRefund(env: Env, fp: string, record: ProRecord): Promise<ProRecord | null> {
  const stripe = stripeSettings(env);
  const last = record.ids.at(-1);
  // Just recorded (`v`), or asked lately (`chk:`): not yet.
  if (!stripe || !last?.pi || (typeof record.v === "number" && nowS() - record.v < REFUND_CHECK_EVERY_S)) return record;
  if (await checkedLately(env, fp)) return record;
  const { result, status } = await checkRefund(stripe, last.pi);
  if (result === "refunded" || result === "lost") {
    await removePayment(env, fp, last.h);
    log("info", result === "lost" ? "pro.dispute_lost_seen" : "pro.refund_seen");
    return paidRecord(env, fp);
  }
  try {
    // Any failure, the dispute read's 403 (no Disputes permission) included, is asked again in ten minutes.
    const retry = result === "unknown" || result === "dispute_unread";
    await noteCheck(env, fp, nowS(), retry ? REFUND_RETRY_S : REFUND_CHECK_EVERY_S);
  } catch {
    // The note is only to limit the questions; a failed write means Stripe is asked again on the next load.
  }
  if (result === "unknown") log("warn", "pro.refund_check_unavailable", { status: status ?? 0 });
  if (result === "dispute_unread") log("warn", "pro.dispute_check_unavailable", { status });
  return record;
}

/**
 * The refund check as the session check runs it: never longer than RECHECK_CAP_MS. A slow Stripe (up to two 5 second
 * reads) goes on in the background and the answer shows the record as it stands; the check's own writes are only a
 * removal on a refund or a lost dispute Stripe confirmed, and the time of the check (in its own key).
 */
async function recheckRefundCapped(env: Env, ctx: Ctx, fp: string, record: ProRecord): Promise<ProRecord | null> {
  return capped(ctx, recheckRefund(env, fp, record).catch(() => record), record);
}

/** Waits on `work` at most RECHECK_CAP_MS; a slower one goes on in the background and the answer is `meanwhile`. */
async function capped<T>(ctx: Ctx, work: Promise<T>, meanwhile: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<"slow">((resolve) => {
    timer = setTimeout(() => resolve("slow"), RECHECK_CAP_MS);
  });
  const outcome = await Promise.race([work, cap]);
  clearTimeout(timer);
  if (outcome !== "slow") return outcome as T;
  ctx.waitUntil(work);
  return meanwhile;
}

/** At most this often per pending record, while its buyer uses the app, the Worker asks Stripe whether a bank payment cleared. */
const PENDING_CHECK_EVERY_S = 600;

/**
 * A bank payment still clearing, checked when its buyer opens the app (at most every 10 minutes per record): the webhook's
 * fallback. The checkout is settled from Stripe (settle.ts, the same as the webhook and a thanks visit: link, mode, refund,
 * dispute, tombstone). Paid: recorded. The payment failed, the checkout expired, or it was refunded or its dispute lost:
 * the pending record is removed. Anything else (still unpaid, any failure to ask, a malformed answer, an answer that isn't
 * a preorder) changes nothing but the time of the check (its own key, `pchk:`), and the record ends on its own after 14 days at the latest.
 */
async function recheckPending(env: Env, fp: string, p: PendingRecord): Promise<"paid" | "pending" | "none"> {
  const stripe = stripeSettings(env);
  const now = nowS();
  if (!stripe) return "none";
  // Just recorded (`v`), or asked lately (`pchk:`): not yet.
  if ((typeof p.v === "number" && now >= p.v && now - p.v < PENDING_CHECK_EVERY_S) || (await pendingCheckedLately(env, fp))) return "pending";
  const { verdict, outcome } = await settle(env, stripe, p.cs);
  // Stripe answered and the store refused a write: as it stands, and asked again at the next load.
  if (outcome === "unavailable" && verdict.kind !== "unavailable") return "pending";
  if (verdict.kind === "paid") {
    if (outcome === "recorded") log("info", "pro.recorded");
    // Stripe names the account; a checkout's reference never changes, so it is this one.
    if (verdict.fp !== fp) await dropPending(env, fp, p.cs);
    return outcome !== "tombstoned" && verdict.fp === fp ? "paid" : "none";
  }
  if (verdict.kind === "failed" || verdict.kind === "reversed") {
    // Failed or expired, or paid and then refunded or its dispute lost: settle removed the pending record Stripe's
    // reference names, which is this one.
    if (verdict.fp !== fp) await dropPending(env, fp, p.cs);
    log("info", verdict.kind === "failed" ? "pro.pending_failed" : "pro.pending_reversed");
    return "none";
  }
  if (verdict.kind === "unavailable") log("warn", "pro.pending_check_unavailable", { status: verdict.status });
  try {
    await notePendingCheck(env, fp, now, PENDING_CHECK_EVERY_S);
  } catch {
    // The note only limits the questions; a failed write leaves the record as it was.
  }
  return "pending";
}

/** The account's preorder state from its pending record, for the session check: never longer than RECHECK_CAP_MS. */
async function pendingState(env: Env, ctx: Ctx, fp: string): Promise<"paid" | "pending" | "none"> {
  const p = await pendingRecord(env, fp);
  if (!p) return "none";
  return capped(ctx, recheckPending(env, fp, p).catch(() => "pending" as const), "pending");
}

/** Calls the service with a cached access token, refreshing once if it was refused. */
async function withAccess<T>(env: Env, session: Session, provider: CalendarProvider, call: (token: string) => Promise<T>): Promise<T> {
  try {
    return await call(await accessToken(env, session, provider));
  } catch (err) {
    if (!(err instanceof AccessExpired)) throw err;
    return call(await accessToken(env, session, provider, true));
  }
}

const CONTROL = /[\u0000-\u001f\u007f]/;

function param(p: URLSearchParams, name: string, max: number): string | null {
  const v = p.get(name);
  if (v === null || v.length === 0 || v.length > max || CONTROL.test(v)) return null;
  return v;
}

function parseInstant(v: string | null): Date | null {
  if (!v || v.length > 40 || !/^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/.test(v)) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

async function api(req: Request, env: Env, ctx: Ctx, path: string): Promise<Response> {
  if (req.method !== "GET") return apiError(405, "bad_request", "Only reading is allowed here.", { allow: "GET" });
  const url = new URL(req.url);
  if (url.search.length > 8192) return apiError(414, "bad_request", "The request is too long.");
  // The session check is the one API route with no limit of its own, and a cookie costs it a store read: per address,
  // the read API's own 200 a minute (the app asks it on opening and on coming back to the window, the home page likewise).
  if (path === "/api/session" && readCookie(req, SESSION_COOKIE) && !(await allowed(env, `session:${clientIp(req)}`, READ_LIMIT_PER_MINUTE, env.API_LIMITER))) {
    return apiError(429, "rate_limited", "Too many requests. Please wait a minute.", { "retry-after": "60" });
  }
  const session = await sessionFor(req, env);
  if (path === "/api/session") {
    // The preorder goes only to a signed-in browser: it is offered inside the app, never to a signed-out visitor.
    let pro: SessionResponse["pro"] | null = session ? proOffer(env) : null;
    if (pro && session) {
      // A session that signed in before the sign-in lookup existed, or whose lookup failed, looks here, until one look finishes.
      if (!isFingerprint(session.acct) && !session.lkAt && lookupDue(session.storeKey) && (await lookUpPreorder(env, session, ctx))) {
        // The note only spares later looks; a failed write leaves the answer as it is and the next check looks again.
        await saveSession(env, session).catch(() => log("warn", "pro.lookup_note_failed"));
      }
      // Only a session that holds a fingerprint (kept when a paid record matched, or at Continue on the notice) can show
      // "preordered". A person who only views the calendar has none, and the check never keeps one itself.
      const acct = isFingerprint(session.acct) ? session.acct : null;
      const record = acct ? await paidRecord(env, acct) : null;
      // A preorder (paid record) wins; otherwise a bank payment still clearing shows as pending, and is checked with Stripe.
      const state = (await paidHint(env, ctx, session, record)) || (record && (await recheckRefundCapped(env, ctx, acct!, record))) ? "paid" : acct ? await pendingState(env, ctx, acct) : "none";
      if (state === "paid") pro = { ...pro, url: "/pro/thanks", done: true };
      else if (state === "pending") pro = { ...pro, url: "/pro/thanks", pending: true };
      // With no way to confirm a payment, the offer isn't shown at all; a preorder already made still is.
      else if (!canSell(env)) pro = null;
    }
    // A copy that doesn't sell Pro says so, so the app shows no Pro entry at all (not even the free question).
    return json({ connected: !!session, ...(pro ? { pro } : {}), ...(sellsPro(env) ? {} : { noPro: true as const }), ...(siteSettings(env).sourceUrl ? { source: siteSettings(env).sourceUrl! } : {}) } satisfies SessionResponse, 200, session ? {} : { "set-cookie": clearCookie(SESSION_COOKIE) });
  }
  if (!session) return apiError(401, "not_connected", "Not signed in.", { "set-cookie": clearCookie(SESSION_COOKIE) });
  if (path === "/api/key-check") {
    // Lets the owner check a paper backup of ACCOUNT_KEY without revealing it (docs/handover.md). Never logged.
    if (typeof env.ACCOUNT_KEY !== "string" || !env.ACCOUNT_KEY) return apiError(404, "not_found", "No such address.");
    if (!(await allowed(env, `keycheck:${session.storeKey}`))) return apiError(429, "rate_limited", "Too many tries. Please wait a minute.", { "retry-after": "60" });
    return json({ check: await keyCheck(env.ACCOUNT_KEY) });
  }
  const provider = providers[session.provider];
  if (!provider) return apiError(401, "session_ended", "This connection's calendar service is no longer available.");
  // Per session, so one browser can't spend the studio's Google quota. See READ_LIMIT_PER_MINUTE.
  if (!(await allowed(env, `read:${session.storeKey}`, READ_LIMIT_PER_MINUTE, env.API_LIMITER))) {
    return apiError(429, "rate_limited", "Too many requests. Please wait a minute.", { "retry-after": "60" });
  }

  // Keep a session that is in use alive: renew the record and the cookie about once a day.
  const extra: Record<string, string> = {};
  if (dueForRenewal(session)) {
    ctx.waitUntil(renewSession(env, session).catch(() => log("warn", "session.renew_failed")));
    extra["set-cookie"] = cookie(SESSION_COOKIE, session.id, SESSION_MAX_AGE_S);
  }

  const p = url.searchParams;
  try {
    if (path === "/api/calendars") {
      const r = await withAccess(env, session, provider, (t) => provider.listCalendars(env, t));
      return json({ calendars: r.calendars, ...(r.timeZone ? { timeZone: r.timeZone } : {}) } satisfies CalendarsResponse, 200, extra);
    }
    if (path === "/api/events" || path === "/api/changes") {
      const calendar = param(p, "calendar", LIMITS.id);
      const pageToken = p.has("page") ? param(p, "page", LIMITS.cursor) : undefined;
      if (!calendar || pageToken === null) return apiError(400, "bad_request", "Missing or invalid calendar or page.");
      let query: EventsQuery;
      if (path === "/api/events") {
        const from = parseInstant(p.get("from"));
        const to = parseInstant(p.get("to"));
        if (!from || !to || to <= from || to.getTime() - from.getTime() > LIMITS.windowDays * 86_400_000) {
          return apiError(400, "bad_request", "Missing or invalid from and to.");
        }
        query = { window: { from, to } };
      } else {
        const cursor = param(p, "cursor", LIMITS.cursor);
        if (!cursor) return apiError(400, "bad_request", "Missing or invalid cursor.");
        query = { cursor };
      }
      const r = await withAccess(env, session, provider, (t) => provider.listEvents(env, t, calendar, query, pageToken));
      if (r.kind === "resync") return json({ resync: true }, 410, extra);
      // Only events the year can ever show leave the server: a timed event under 24 hours never does, whatever the
      // settings (src/core/rule.ts). On a work calendar that is most events, so this is most of the bytes, the
      // browser's memory and its storage. In a delta, an event that has become one of those is passed as deleted, so
      // the browser lets go of the version it held.
      const events: EventsPage["events"] = [];
      const deletedIds = [...r.deletedIds];
      for (const e of r.events) {
        if (classify(e) !== "hidden") events.push(toWire(e));
        else if ("cursor" in query) deletedIds.push(e.id);
      }
      const body: EventsPage = {
        events,
        deletedIds,
        ...(r.next ? { next: r.next } : {}),
        ...(r.cursor ? { cursor: r.cursor } : {}),
      };
      return json(body, 200, extra);
    }
    return apiError(404, "not_found", "No such address.");
  } catch (err) {
    if (err instanceof ConnectionEnded) {
      accessTokens.delete(session.storeKey);
      await deleteSession(env, session.storeKey);
      await deleteVote(env, session.storeKey);
      log("info", "auth.ended_by_provider", { provider: provider.id });
      return apiError(401, "session_ended", "The calendar service ended this connection.", { "set-cookie": clearCookie(SESSION_COOKIE) });
    }
    if (err instanceof ServiceError) {
      log(err.status >= 500 || err.status === 429 ? "warn" : "info", "api.service_error", { route: routeName(path), status: err.status, reason: err.reason });
      if (err.status === 404) return apiError(404, "not_found", "No such calendar.");
      if (err.status === 400) return apiError(400, "bad_request", "The calendar service refused the request.");
      if (err.status === 429) return apiError(503, "rate_limited", "The calendar service asked us to slow down.", { "retry-after": "60" });
      if (err.status === 403) return apiError(403, "upstream", "The calendar service refused access to that calendar.");
      return apiError(502, "upstream", `The calendar service didn't answer. ${APP_NAME} will try again.`);
    }
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError" || err instanceof TypeError)) {
      log("warn", "api.service_unreachable", { route: routeName(path), name: err.name });
      return apiError(502, "upstream", `The calendar service didn't answer. ${APP_NAME} will try again.`);
    }
    throw err;
  }
}

// ---------- the Worker ----------

/** Responses search engines may index once the launch switch is on: the public pages and what they load. */
const indexablePages = new WeakSet<Response>();
const publicPage = (res: Response): Response => (indexablePages.add(res), res);
const PUBLIC_FILES = new Set(["/landing.css", "/plain.css", "/sample-year-light.svg", "/sample-year-dark.svg", "/icon.svg", "/home.js"]);

/** The one address the app answers on, when set (for example "https://notjust.today"). Others redirect to it. */
function canonical(env: Env): string | null {
  const c = typeof env.CANONICAL_ORIGIN === "string" ? env.CANONICAL_ORIGIN.trim() : "";
  return /^https:\/\/[a-z0-9.-]+$/i.test(c) ? c.toLowerCase() : null;
}

async function route(req: Request, env: Env, ctx: Ctx): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  // One origin for sign-in, cookies and the redirect address: www and the workers.dev address send people here.
  const home = canonical(env);
  if (home && url.origin !== home && (req.method === "GET" || req.method === "HEAD")) {
    return new Response(null, { status: 301, headers: { location: `${home}${path}${url.search}`, "cache-control": "no-store" } });
  }
  // Browsers ask for /favicon.ico on pages without an icon link (the plain pages); the answer is "no icon", not a 404.
  if (path === "/favicon.ico") return new Response(null, { status: 204, headers: { "cache-control": "public, max-age=86400" } });
  if (path === "/healthz" && (req.method === "GET" || req.method === "HEAD")) {
    // Answers without touching the store or any secret. COMMIT is set at deploy time by scripts/deploy.ts (scripts/deploy-hosted.ts for the hosted copy).
    const full = deployedCommit(env);
    const commit = full ? ` ${full.replace(/^([0-9a-f]{12})[0-9a-f]+/, "$1")}` : "";
    return new Response(`${APP_NAME} ok${commit}\n`, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  }
  // The full commit, for `npm run verify` (/healthz shows only twelve characters). Unknown, it answers as any unknown address does.
  if (path === "/version" && (req.method === "GET" || req.method === "HEAD") && deployedCommit(env)) {
    return new Response(`${deployedCommit(env)}\n`, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  }
  // A copy that doesn't sell Pro has none of these: they answer as any unknown address does.
  if (!sellsPro(env) && PRO_ROUTES.has(path)) return path.startsWith("/api/") ? apiError(404, "not_found", "No such address.") : page(404, "Page not found", "There's nothing at this address.");
  if (path === "/api/pro-vote") return proVote(req, env);
  if (path === "/api/pro-start") return proStart(req, env, ctx);
  if (path === "/pro/thanks") return proThanks(req, env, ctx);
  if (path === "/stripe/webhook") return stripeWebhook(req, env);
  if (path.startsWith("/api/")) return api(req, env, ctx, path);
  if (path === "/auth/start" && req.method === "GET") return startSignIn(req, env);
  if (path === "/auth/callback" && req.method === "GET") return finishSignIn(req, env, ctx);
  if (path === "/auth/disconnect" && req.method === "POST") return disconnect(req, env);
  if (path.startsWith("/auth/")) return page(405, "Not here", "That address doesn't do anything on its own.");
  const site = siteSettings(env);
  if (path === "/privacy" || path === "/privacy/") {
    return publicPage(documentPage("Privacy", defaultProvider.privacyHtml({ operator: site.operator, contact: site.contact, pro: sellsPro(env), extra: proOffer(env) ? preorderPrivacy(site.operator, typeof env.STRIPE_WEBHOOK_SECRET === "string" && env.STRIPE_WEBHOOK_SECRET.trim() !== "", aiHelper(env)) : undefined }), site.indexable, site.sourceUrl, site.commit));
  }
  if (path === "/terms" || path === "/terms/") return publicPage(documentPage("Terms", termsHtml(site, env), site.indexable, site.sourceUrl, site.commit));
  if (req.method !== "GET" && req.method !== "HEAD") return page(405, "Not allowed", `${APP_NAME} only shows pages here.`, { allow: "GET, HEAD" });
  if (path === "/manifest.webmanifest") {
    return publicPage(new Response(manifestJson(site.label), { headers: { "content-type": "application/manifest+json", "cache-control": "public, max-age=3600" } }));
  }
  if (path === "/robots.txt") {
    return publicPage(new Response(robotsTxt(site.indexable, home ?? url.origin), { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=3600" } }));
  }
  if (path === "/sitemap.xml") {
    if (!site.indexable) return page(404, "Page not found", "There's nothing at this address.");
    return publicPage(new Response(sitemapXml(home ?? url.origin), { headers: { "content-type": "application/xml; charset=utf-8", "cache-control": "public, max-age=3600" } }));
  }
  if (path === "/") {
    // A browser that holds a session goes straight to its year; the app checks the session itself.
    // One without gets the home page: plain HTML, one tiny script (public/home.js), nothing from the store.
    if (!readCookie(req, SESSION_COOKIE)) {
      return publicPage(new Response(landingHtml(site, defaultProvider.limitedUseHtml(), canSell(env) ? proOffer(env) : null), {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", vary: "cookie" },
      }));
    }
    const app = await env.ASSETS.fetch(req);
    // A rehearsal copy names itself in the tab title too (COPY_LABEL); every other copy serves the page untouched.
    const body = site.label && app.status === 200 ? (await app.text()).replace(`<title>${APP_NAME}</title>`, `<title>${APP_NAME} (${site.label})</title>`) : app.body;
    const out = new Response(body, app);
    // The body changed, so the file's own length and tag no longer describe it.
    if (site.label) (out.headers.delete("content-length"), out.headers.delete("etag"));
    out.headers.set("vary", "cookie");
    out.headers.set("cache-control", "no-cache");
    return out;
  }
  const res = await env.ASSETS.fetch(req);
  if (res.ok && PUBLIC_FILES.has(path)) return publicPage(res);
  if (res.status === 404) return page(404, "Page not found", "There's nothing at this address.");
  // The build names every script and style after its content (/assets/index-<hash>.js), so a name never changes
  // meaning: the browser keeps them a year and never asks again. The page itself is always checked (it is
  // small, and answers "not modified" when nothing changed), so a new deploy shows on the next load.
  // Also on "not modified", whose headers replace the ones the browser stored: a file whose name did not change
  // across a deploy was stored under the old rule and would otherwise be checked on every load.
  if ((res.status === 200 || res.status === 304) && /^\/assets\/[\w.-]+-[\w-]{8,}\.(js|css)$/.test(path)) {
    const out = new Response(res.body, res);
    out.headers.set("cache-control", "public, max-age=31536000, immutable");
    return out;
  }
  return res;
}

/**
 * The route as a fixed name, never the raw address: an address can carry whatever a stranger typed. Known routes keep
 * their own path, files under /assets/ share one name, and everything else is "other".
 */
const PRO_ROUTES = new Set(["/api/pro-vote", "/api/pro-start", "/api/key-check", "/pro/thanks", "/stripe/webhook"]);
const KNOWN_ROUTES = new Set(["/", "/healthz", "/privacy", "/terms", "/robots.txt", "/sitemap.xml", "/manifest.webmanifest", "/pro/thanks", "/auth/start", "/auth/callback", "/auth/disconnect", "/api/session", "/api/calendars", "/api/events", "/api/changes", "/api/pro-vote", "/api/pro-start", "/stripe/webhook"]);
function routeName(path: string): string {
  const p = path.length > 1 ? path.replace(/\/$/, "") : path;
  if (KNOWN_ROUTES.has(p)) return p;
  return p.startsWith("/api/") ? "/api/other" : p.startsWith("/assets/") ? "/assets/*" : "other";
}

/**
 * Responses in the 400 range, so a spike (a broken link, a probe, a bug that refuses real people) can be seen in Workers
 * Logs. Route name and status only: never the query, an id, a cookie, a body or an address. At most 5 lines a minute for
 * each route and status in one Worker instance; the next line after a quiet minute says how many were skipped (logThrottled).
 */
function logClientError(route: string, status: number): void {
  logThrottled(`${route} ${status}`, "info", "client_error", { route, status });
}

export default {
  async fetch(req: Request, env: Env, ctx: Ctx): Promise<Response> {
    const started = Date.now();
    let res: Response;
    try {
      // Every write to the store that fails, and isn't already handled where it happens, becomes a StoreWriteError.
      res = await route(req, { ...env, SESSIONS: guardStore(env.SESSIONS) }, ctx);
    } catch (err) {
      const path = new URL(req.url).pathname;
      if (err instanceof TooManyUnknownSessions) {
        log("warn", "session.unknown_limited", { route: routeName(path) });
        res = path.startsWith("/api/")
          ? apiError(429, "rate_limited", "Too many requests. Please wait a minute.", { "retry-after": "3600" })
          : page(429, "Too many tries", "Please try again later.", { "retry-after": "3600" });
        return withSecurityHeaders(res, false);
      }
      if (err instanceof StoreWriteError) {
        // Most often a second write to one key inside a second (the store allows one). Nothing is half-done: every writer
        // converges when it runs again, so the answer is "try again in a minute", never "something went wrong".
        // Error level, so Cloudflare's error detection (Workers Issues) sees it: the answer was a 503.
        // Throttled per route (logThrottled: five a minute, then a count), so one person repeating a refused write can't flood it.
        logThrottled(`store.write_refused ${routeName(path)}`, "error", "store.write_refused", { route: routeName(path) });
        res = path.startsWith("/api/") || path === "/stripe/webhook"
          ? apiError(503, "server", "Busy for a moment. Please try again in a minute.", { "retry-after": "60" })
          : page(503, "Busy for a moment", "Please try again in a minute.", { "retry-after": "60" });
        return withSecurityHeaders(res, false);
      }
      log("error", "unhandled", { route: routeName(path), name: err instanceof Error ? err.name : typeof err });
      res = new URL(req.url).pathname.startsWith("/api/")
        ? apiError(500, "server", `Something went wrong on ${APP_NAME}'s side. It will try again.`)
        : page(500, "Something went wrong", `${APP_NAME} hit a problem on its side. Please try again in a minute.`);
    }
    // The webhook logs its own 5xx answers (`stripe.webhook`, throttled when unconfigured): no second, unthrottled line here.
    if (res.status >= 500 && new URL(req.url).pathname === "/stripe/webhook") return withSecurityHeaders(res, false);
    if (res.status >= 500) log("warn", "response", { route: routeName(new URL(req.url).pathname), status: res.status, ms: Date.now() - started });
    else if (res.status >= 400) logClientError(routeName(new URL(req.url).pathname), res.status);
    return withSecurityHeaders(res, indexablePages.has(res) && siteSettings(env).indexable);
  },

  /** The cron trigger (the `demo` block of wrangler.jsonc): the daily sweep of the preorder's records (sweep.ts). */
  async scheduled(_controller: ScheduledController, env: Env, _ctx: Ctx): Promise<void> {
    await runSweep({ ...env, SESSIONS: guardStore(env.SESSIONS) });
  },
};
