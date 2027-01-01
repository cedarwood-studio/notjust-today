// The server, tested directly (no browser): sign-in, sessions, who can see what,
// Disconnect, input checks, headers, rate limits and logs. Google is the
// stand-in from src/sources/google/fake.ts, reached through the same fetch the
// Worker uses.
import { createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "./index";
import { APP_NAME } from "../brand";
import type { Env, KV } from "./env";
import { HOLIDAY_CALENDAR_ID, ODD_CALENDAR_IDS } from "../../tests/fixtures/calendar";
import { createFakeGoogle, FAKE_CLIENT_ID, FAKE_CLIENT_SECRET } from "../sources/google/fake";
import { createHttpSource, NotConnected } from "../sources/http";
import { TemporaryFailure } from "../sources/types";
import { SyncEngine } from "../sync/engine";
import { memoryStore } from "../sync/store";
import { selectBlocks } from "../core/rule";
import { cleanIdea, IDEA_MAX, IDEA_PREFIX, ideaRecords } from "./idea";
import { PAID_POLL_PREFIX, POLL_PREFIX, POLL_TTL_S, readPaidVoteByHash, tally, tallyPaid } from "./poll";
import { sha256hex } from "./crypto";
import { hasPro, sellsPro } from "./pro";
import { readBodyCapped } from "./http";
import { checkSignature, stripeSettings } from "./stripe";
import { READ_LIMIT_PER_MINUTE, SIGNIN_WRITES_PER_DAY, THANKS_WRITES_PER_DAY, UNKNOWN_SESSIONS_PER_DAY } from "./limits";
import { PAID_PI_PREFIX } from "./session";
import { writePro, CHECKED_PREFIX, deleteAccountData, deleteByCheckoutId, fingerprint, keyCheck, noteCheck, PENDING_CHECKED_PREFIX, notePendingCheck, OK_PREFIX, paidHashes, PENDING_PREFIX, PENDING_TTL_S, PRO_PREFIX, removePayment, syncCheckout, type AdminKV, type StripeCheckout } from "./pro-account";

const ORIGIN = "https://njt.test";
/** A complete Pro preorder setting, as a deployed copy carries it once its Payment Link exists. */
const ACCOUNT_KEY = "test-account-key-0123456789abcdefghijklmnop";
/** The offer's own settings with no Stripe setting: a copy that can't confirm payments, so the preorder stays closed. */
const OFFER_NO_STRIPE = { PRO_URL: "https://buy.example.test/pro", PRO_PRICE: "$19", PRO_SHIPS_BY: "February 2027", PRO_PREORDER: "on", ACCOUNT_KEY };
/** A preorder that is open: the offer plus the Stripe key and Payment Link that let the Worker confirm a payment. */
const OFFER = { ...OFFER_NO_STRIPE, PRO_LINK_ID: "plink_1StubLink0123456789", STRIPE_READ_KEY: "rk_live_stubkey0123456789abcdef" };
/** A checkout reference the tests use. */
const CHECKOUT = "cs_live_a1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXyZa1B2c3D4e5F6g7H8i9J0kLmN";
/**
 * Marks checkout references as confirmed by Stripe (the marker the Worker leaves, pro-account.ts), so a vote or an idea
 * can be taken for them without a Stripe stand-in. How a payment gets confirmed is tested in the Stripe describe below.
 */
async function confirmCheckouts(...ids: string[]): Promise<void> {
  for (const id of ids) {
    const key = `${OK_PREFIX}${await sha256hex(id)}`;
    env.SESSIONS.map.set(key, "1");
    env.SESSIONS.meta.set(key, { m: id.startsWith("cs_live_") ? "live" : "test" });
  }
}
/** The open preorder, with CHECKOUT, its test-mode twin and one more live reference already confirmed. */
async function openConfirmed(): Promise<void> {
  Object.assign(env, OFFER);
  await confirmCheckouts(CHECKOUT, CHECKOUT.replace("cs_live_", "cs_test_"), CHECKOUT.slice(0, -1) + "Q");
}
const GOOGLE = "http://localhost:9999";
/** The preorder's Payment Link as the admin command's tests pass it; `sync` refuses any session not from it, in live payment mode. */
const SYNC_LINK = "plink_1StubLink0123456789";
const syncLive = (kv: AdminKV, s: StripeCheckout) => syncCheckout(kv, { mode: "payment", livemode: true, payment_link: SYNC_LINK, ...s }, SYNC_LINK);
const fake = createFakeGoogle({ redirectUris: [`${ORIGIN}/auth/callback`] });

function memoryKV(): KV & { map: Map<string, string>; meta: Map<string, unknown>; ttl: Map<string, number | undefined>; expires: Map<string, number | undefined>; puts: number; list(prefix: string): Promise<{ name: string; metadata?: unknown }[]> } {
  const map = new Map<string, string>();
  const meta = new Map<string, unknown>();
  const ttl = new Map<string, number | undefined>();
  // An absolute expiry (epoch seconds), as Cloudflare's store keeps it: a key past it reads as missing.
  const expires = new Map<string, number | undefined>();
  const kv = {
    map,
    meta,
    ttl,
    expires,
    puts: 0,
    async get(k: string) {
      const e = expires.get(k);
      return e !== undefined && Date.now() / 1000 >= e ? null : (map.get(k) ?? null);
    },
    async put(k: string, v: string, o?: { metadata?: unknown; expirationTtl?: number; expiration?: number }) { kv.puts++; map.set(k, v); meta.set(k, o?.metadata); ttl.set(k, o?.expirationTtl); expires.set(k, o?.expiration); },
    async delete(k: string) { map.delete(k); meta.delete(k); ttl.delete(k); expires.delete(k); },
    async list(prefix: string) { return [...map.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name, metadata: meta.get(name) })); },
  };
  return kv;
}

let env: Env & { SESSIONS: ReturnType<typeof memoryKV> };
let logs: string[];
/** Every outbound call to Stripe's API, and the stand-in that answers it (see the Stripe describe below). */
let stripeCalls: { url: string; authorization: string | null; signal: AbortSignal | null }[];
let stripeHandler: ((req: Request) => Response | Promise<Response>) | null;
/** Lets one test make the stand-in Google fail or stall on a request; return nothing to let it through. */
let googleHook: ((req: Request) => Response | Promise<Response> | undefined) | null;
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
let ipCounter = 0;

beforeEach(() => {
  fake.reset();
  const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  env = {
    SESSIONS: memoryKV(),
    ASSETS: { fetch: async (r: Request) => (new URL(r.url).pathname === "/" ? new Response("<!doctype html><title>app</title>", { headers: { "content-type": "text/html" } }) : new Response("nope", { status: 404 })) },
    TOKEN_KEY: key,
    GOOGLE_CLIENT_ID: FAKE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: FAKE_CLIENT_SECRET,
    GOOGLE_TEST_BASE: GOOGLE,
    // A copy that sells Pro, as the hosted one does; the self-run tests below take this out.
    PRO_PREORDER: "on",
  };
  // The Worker's outbound fetch goes to the stand-in Google.
  stripeCalls = [];
  stripeHandler = null;
  googleHook = null;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    if (req.url.startsWith("https://api.stripe.com/")) {
      // Stripe is a stand-in too, and only where a test sets one up: a call with none is a failure of the test.
      stripeCalls.push({ url: req.url, authorization: req.headers.get("authorization"), signal: init?.signal ?? null });
      if (!stripeHandler) throw new Error("unexpected outbound fetch to api.stripe.com");
      return stripeHandler(req);
    }
    if (!req.url.startsWith(GOOGLE)) throw new Error(`unexpected outbound fetch to ${new URL(req.url).host}`);
    const hooked = googleHook?.(req);
    if (hooked) return hooked;
    return fake.handle(req);
  });
  logs = [];
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...a: unknown[]) => void logs.push(a.join(" ")));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function call(path: string, init: RequestInit & { cookie?: string; ip?: string } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set("cookie", init.cookie);
  headers.set("cf-connecting-ip", init.ip ?? `10.0.0.${++ipCounter % 250}`);
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers }), env, ctx);
  await Promise.all(pending.splice(0));
  return res;
}

const setCookies = (res: Response) => res.headers.getSetCookie();
const cookieValue = (res: Response, name: string) => setCookies(res).find((c) => c.startsWith(`${name}=`))?.split(";")[0];

/** Signs in through the whole flow: /auth/start, the stand-in's consent screen, /auth/callback. */
async function signIn(user = "test@example.com", opts: { untick?: string; ip?: string; extraCookie?: string } = {}) {
  const start = await call("/auth/start", { ip: opts.ip });
  expect(start.status).toBe(302);
  const signinCookie = cookieValue(start, "__Host-njt_signin")!;
  const auth = new URL(start.headers.get("location")!);
  const scopes = auth.searchParams.get("scope")!.split(" ").filter((s) => s !== opts.untick);
  const approve = new URL(`${GOOGLE}/o/oauth2/v2/auth/approve`);
  for (const k of ["redirect_uri", "state", "code_challenge"]) approve.searchParams.set(k, auth.searchParams.get(k)!);
  approve.searchParams.set("user", user);
  for (const s of scopes) approve.searchParams.append("grant", s);
  const back = await fake.handle(new Request(approve));
  const cb = new URL(back.headers.get("location")!);
  const res = await call(`${cb.pathname}${cb.search}`, { cookie: opts.extraCookie ? `${signinCookie}; ${opts.extraCookie}` : signinCookie, ip: opts.ip });
  return { res, auth, cookie: cookieValue(res, "__Host-njt_session"), signinCookie, callback: `${cb.pathname}${cb.search}` };
}

const getJson = async (path: string, cookie?: string) => {
  const res = await call(path, { cookie });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};

describe("sign-in", () => {
  it("asks Google for only the two read-only permissions, offline, with PKCE and state (check 12)", async () => {
    const { auth } = await signIn();
    expect(auth.searchParams.get("scope")!.split(" ").sort()).toEqual([
      "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
      "https://www.googleapis.com/auth/calendar.events.readonly",
    ]);
    expect(auth.searchParams.get("access_type")).toBe("offline");
    expect(auth.searchParams.get("code_challenge_method")).toBe("S256");
    expect(auth.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(auth.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(auth.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/callback`);
  });

  it("sets a long-lived HttpOnly, Secure, SameSite=Lax session cookie and goes to the year (check 10)", async () => {
    const { res } = await signIn();
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/?fresh");
    const c = setCookies(res).find((x) => x.startsWith("__Host-njt_session="))!;
    expect(c).toMatch(/; HttpOnly/);
    expect(c).toMatch(/; Secure/);
    expect(c).toMatch(/; SameSite=Lax/);
    expect(c).toMatch(/; Path=\//);
    expect(Number(/Max-Age=(\d+)/.exec(c)![1])).toBeGreaterThan(30 * 24 * 3600);
    expect(setCookies(res).some((x) => x.startsWith("__Host-njt_signin=;") && /Max-Age=0/.test(x))).toBe(true);
  });

  it("stores only an encrypted key, under a hash of the session id", async () => {
    const { cookie } = await signIn();
    const id = cookie!.split("=")[1];
    expect(env.SESSIONS.map.size).toBe(1);
    const [[k, v]] = [...env.SESSIONS.map.entries()];
    expect(k).toMatch(/^session:[0-9a-f]{64}$/);
    expect(k).not.toContain(id);
    expect(v).not.toMatch(/rt_|at_|test@example\.com/);
    expect(JSON.parse(v)).toMatchObject({ v: 1, provider: "google" });
  });

  it("refuses a callback whose state does not match", async () => {
    const { callback, signinCookie } = await signIn();
    const other = await call("/auth/start");
    const res = await call(callback, { cookie: cookieValue(other, "__Host-njt_signin") });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Sign-in didn&#39;t finish");
    expect(signinCookie).toBeTruthy();
  });

  it("refuses a callback with no sign-in cookie, and a code used twice", async () => {
    const { callback, signinCookie } = await signIn();
    expect((await call(callback)).status).toBe(400);
    expect((await call(callback, { cookie: signinCookie })).status).toBe(502);
  });

  it("sign-in clears the cookies this app set under its first name, and only those the browser sent", async () => {
    const old = await signIn("legacy@example.com", { extraCookie: "__Host-yv_session=old; __Host-yv_view=next12" });
    const cleared = old.res.headers.getSetCookie().filter((c) => c.includes("Max-Age=0"));
    expect(cleared.map((c) => c.split("=")[0]).sort()).toEqual(["__Host-njt_signin", "__Host-yv_session", "__Host-yv_view"]);
    expect(old.cookie).toBeTruthy();
    const fresh = await signIn("fresh@example.com");
    expect(fresh.res.headers.getSetCookie().filter((c) => c.startsWith("__Host-yv_"))).toEqual([]);
  });

  it("shows a plain page when the person cancels at Google", async () => {
    const res = await call(`/auth/callback?error=access_denied&state=x`);
    expect(res.status).toBe(403);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("wasn&#39;t given access");
  });

  it("gives the grant back and explains when a permission was unticked", async () => {
    const { res, cookie } = await signIn("test@example.com", { untick: "https://www.googleapis.com/auth/calendar.events.readonly" });
    expect(res.status).toBe(403);
    expect(cookie).toBeUndefined();
    const html = await res.text();
    expect(html).toContain("Both boxes need to be ticked");
    expect(html).toContain("Google&#39;s screen has two boxes, one for your list of calendars and one for the events on them. Not Just Today needs both, so nothing was connected.");
    expect(html).toContain('<a href="/auth/start">Connect again</a>');
    expect(logs.join("\n")).toContain("scopes_missing");
    const state = (await (await fake.handle(new Request(`${GOOGLE}/_control/state`))).json()) as { grants: { revoked: boolean }[] };
    expect(state.grants.every((g) => g.revoked)).toBe(true);
    expect(env.SESSIONS.map.size).toBe(0);
  });

  it("slows down repeated sign-in attempts from one address", async () => {
    const statuses = [];
    for (let i = 0; i < 12; i++) statuses.push((await call("/auth/start", { ip: "203.0.113.9" })).status);
    expect(statuses.slice(0, 10).every((s) => s === 302)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);
    expect((await call("/auth/callback?code=x&state=y", { ip: "203.0.113.9" })).status).toBe(429);
  });
});

describe("each session sees only its own calendars", () => {
  it("lists only the signed-in person's calendars", async () => {
    const a = await signIn("test@example.com");
    const b = await signIn("other@example.com");
    const ca = await getJson("/api/calendars", a.cookie);
    const cb = await getJson("/api/calendars", b.cookie);
    expect(ca.body.calendars.map((c: { id: string }) => c.id)).toContain("test@example.com");
    expect(JSON.stringify(ca.body)).not.toContain("other@example.com");
    expect(JSON.stringify(cb.body)).not.toContain("test@example.com");
  });

  it("refuses one session's request for another person's calendar, directly against the server", async () => {
    const a = await signIn("test@example.com");
    const b = await signIn("other@example.com");
    const bCal = (await getJson("/api/calendars", b.cookie)).body.calendars.find((c: { name: string }) => c.name === "NJT test: Travel").id;
    const range = "from=2026-01-01T00:00:00Z&to=2028-01-01T00:00:00Z";
    const asB = await getJson(`/api/events?calendar=${encodeURIComponent(bCal)}&${range}`, b.cookie);
    expect(JSON.stringify(asB.body)).toContain("Other person's private trip");
    const asA = await getJson(`/api/events?calendar=${encodeURIComponent(bCal)}&${range}`, a.cookie);
    expect(asA.status).toBe(404);
    expect(JSON.stringify(asA.body)).not.toContain("private trip");
    // Nor with B's sync cursor.
    const cursor = asB.body.cursor;
    const delta = await call(`/api/changes?calendar=${encodeURIComponent(bCal)}&cursor=${encodeURIComponent(cursor)}`, { cookie: a.cookie });
    expect([404, 410]).toContain(delta.status);
    expect(await delta.text()).not.toContain("private trip");
  });

  it("answers 401 with no cookie, a made-up cookie, or a tampered record", async () => {
    const a = await signIn();
    expect((await call("/api/calendars")).status).toBe(401);
    expect((await call("/api/calendars", { cookie: `__Host-njt_session=${"A".repeat(43)}` })).status).toBe(401);
    expect((await call("/api/calendars", { cookie: "__Host-njt_session=../../etc" })).status).toBe(401);
    expect((await call("/api/calendars", { cookie: a.cookie })).status).toBe(200);
    const [k, v] = [...env.SESSIONS.map.entries()][0];
    const rec = JSON.parse(v);
    rec.key = rec.key.slice(0, 20) + (rec.key[20] === "A" ? "B" : "A") + rec.key.slice(21);
    env.SESSIONS.map.set(k, JSON.stringify(rec));
    expect((await call("/api/calendars", { cookie: a.cookie })).status).toBe(401);
  });

  it("a record moved under another session's key does not open", async () => {
    const a = await signIn("test@example.com");
    const b = await signIn("other@example.com");
    const entries = [...env.SESSIONS.map.entries()];
    expect(entries).toHaveLength(2);
    // Swap the two records: each cookie now points at the other person's sealed key.
    env.SESSIONS.map.set(entries[0][0], entries[1][1]);
    env.SESSIONS.map.set(entries[1][0], entries[0][1]);
    expect((await call("/api/calendars", { cookie: a.cookie })).status).toBe(401);
    expect((await call("/api/calendars", { cookie: b.cookie })).status).toBe(401);
  });
});

describe("the API", () => {
  it("returns the calendars with Google's colors and the primary time zone", async () => {
    const { cookie } = await signIn();
    const { body } = await getJson("/api/calendars", cookie);
    expect(body.timeZone).toBe("America/Los_Angeles");
    expect(body.calendars.find((c: { name: string }) => c.name === "NJT test: Travel").color).toBe("#f4511e");
    expect(body.calendars.every((c: { color: string }) => /^#[0-9a-f]{6}$/.test(c.color))).toBe(true);
  });

  it("checks its input", async () => {
    const { cookie } = await signIn();
    const bad = [
      "/api/events?calendar=x",
      "/api/events?calendar=x&from=yesterday&to=2027-01-01T00:00:00Z",
      "/api/events?calendar=x&from=2020-01-01T00:00:00Z&to=2030-01-01T00:00:00Z",
      "/api/events?calendar=x&from=2027-01-02T00:00:00Z&to=2027-01-01T00:00:00Z",
      `/api/events?calendar=${"x".repeat(2000)}&from=2026-01-01T00:00:00Z&to=2027-01-01T00:00:00Z`,
      "/api/events?calendar=a%0Ab&from=2026-01-01T00:00:00Z&to=2027-01-01T00:00:00Z",
      "/api/changes?calendar=x",
    ];
    for (const path of bad) expect((await call(path, { cookie })).status, path).toBe(400);
    expect((await call(`/api/calendars?${"q=1&".repeat(3000)}`, { cookie })).status).toBe(414);
    expect((await call("/api/calendars", { cookie, method: "POST" })).status).toBe(405);
    expect((await call("/api/nothing", { cookie })).status).toBe(404);
  });

  it("refreshes an expired access token and carries on", async () => {
    const { cookie } = await signIn();
    await fake.handle(new Request(`${GOOGLE}/_control/expire-access-tokens`, { method: "POST" }));
    expect((await call("/api/calendars", { cookie })).status).toBe(200);
    const state = (await (await fake.handle(new Request(`${GOOGLE}/_control/state`))).json()) as { refreshes: number };
    expect(state.refreshes).toBe(1);
  });

  it("ends the session when Google no longer honors the key, and says so", async () => {
    const { cookie } = await signIn();
    expect((await call("/api/calendars", { cookie })).status).toBe(200);
    // The person removes the app in their Google account: every token of the grant stops working.
    fake.reset();
    const res = await call("/api/calendars", { cookie });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toBe("session_ended");
    expect(env.SESSIONS.map.size).toBe(0);
  });

  it.each([
    [401, "unauthorized_client"],
    [401, "invalid_client"],
    [400, "unauthorized_client"],
    [400, "invalid_client"],
    [403, "access_denied"],
  ])("ends the session when the key belongs to another client (%i %s)", async (status, error) => {
    const { cookie } = await signIn();
    await fake.handle(new Request(`${GOOGLE}/_control/other-client`, { method: "POST", body: JSON.stringify({ status, error }) }));
    const res = await call("/api/calendars", { cookie });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toBe("session_ended");
    expect(env.SESSIONS.map.size).toBe(0);
    expect(setCookies(res).some((c) => /Max-Age=0|Expires=Thu, 01 Jan 1970/.test(c))).toBe(true);
    // Gone for good: the next request is simply not signed in, and Google is not asked again.
    expect((await call("/api/calendars", { cookie })).status).toBe(401);
    const state = (await (await fake.handle(new Request(`${GOOGLE}/_control/state`))).json()) as { refusedRefreshes: number };
    expect(state.refusedRefreshes).toBe(1);
  });

  it("keeps the session through a refresh that fails for a passing reason", async () => {
    const { cookie } = await signIn();
    await fake.handle(new Request(`${GOOGLE}/_control/other-client`, { method: "POST", body: JSON.stringify({ status: 503, error: "temporarily_unavailable" }) }));
    for (const _ of [1, 2]) expect((await call("/api/calendars", { cookie })).status).toBe(502);
    expect(env.SESSIONS.map.size).toBe(1);
    await fake.handle(new Request(`${GOOGLE}/_control/other-client`, { method: "POST", body: JSON.stringify({ status: 429, error: "rate_limit" }) }));
    expect((await call("/api/calendars", { cookie })).status).toBe(502);
    expect(env.SESSIONS.map.size).toBe(1);
  });

  it("renews a session in use about once a day (cookie and record)", async () => {
    const { cookie } = await signIn();
    expect(setCookies(await call("/api/calendars", { cookie })).length).toBe(0);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 25 * 3600 * 1000);
    const res = await call("/api/calendars", { cookie });
    expect(res.status).toBe(200);
    expect(setCookies(res).some((c) => c.startsWith(cookie!) && /Max-Age=34560000/.test(c))).toBe(true);
  });
});

describe("Disconnect (check 11)", () => {
  it("refuses a request without the app's header or from another site", async () => {
    const { cookie } = await signIn();
    expect((await call("/auth/disconnect", { method: "POST", cookie })).status).toBe(403);
    expect((await call("/auth/disconnect", { method: "POST", cookie, headers: { "x-notjust-today": "1", origin: "https://evil.example" } })).status).toBe(403);
    expect((await call("/auth/disconnect", { method: "POST", cookie, headers: { "x-notjust-today": "1", "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect(env.SESSIONS.map.size).toBe(1);
  });

  it("revokes at Google, deletes the record and clears the cookie", async () => {
    const { cookie } = await signIn();
    const res = await call("/auth/disconnect", { method: "POST", cookie, headers: { "x-notjust-today": "1", origin: ORIGIN, "sec-fetch-site": "same-origin" } });
    expect(res.status).toBe(204);
    expect(setCookies(res).some((c) => c.startsWith("__Host-njt_session=;") && /Max-Age=0/.test(c))).toBe(true);
    expect(env.SESSIONS.map.size).toBe(0);
    const state = (await (await fake.handle(new Request(`${GOOGLE}/_control/state`))).json()) as { revocations: number; grants: { revoked: boolean }[] };
    expect(state.revocations).toBe(1);
    expect(state.grants.every((g) => g.revoked)).toBe(true);
    expect((await getJson("/api/session", cookie)).body.connected).toBe(false);
  });
});

describe("the Pro question (/api/pro-vote)", () => {
  const app = { "x-notjust-today": "1", origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json" };
  const vote = (cookie: string | undefined, choice: unknown, headers: Record<string, string> = app) =>
    call("/api/pro-vote", { method: "POST", cookie, headers, body: JSON.stringify({ choice }) });
  const pollKeys = () => [...env.SESSIONS.map.keys()].filter((k) => k.startsWith(POLL_PREFIX));

  it("refuses a browser that isn't signed in, to read or to vote", async () => {
    expect((await call("/api/pro-vote")).status).toBe(401);
    expect((await vote(undefined, "accounts")).status).toBe(401);
    expect((await vote("__Host-njt_session=" + "a".repeat(43), "accounts")).status).toBe(401);
    expect(pollKeys()).toEqual([]);
  });

  it("refuses a vote without the app's header or from another site, like Disconnect", async () => {
    const { cookie } = await signIn();
    expect((await vote(cookie, "accounts", { "content-type": "application/json" })).status).toBe(403);
    expect((await vote(cookie, "accounts", { ...app, origin: "https://evil.example" })).status).toBe(403);
    expect((await vote(cookie, "accounts", { ...app, "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect(pollKeys()).toEqual([]);
  });

  it("keeps one answer per signed-in browser, under the session's own hash, and lets it change", async () => {
    const { cookie } = await signIn();
    expect((await getJson("/api/pro-vote", cookie)).body).toEqual({ choice: null });
    const res = await vote(cookie, "accounts");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ choice: "accounts" });
    const sessionKey = [...env.SESSIONS.map.keys()].find((k) => k.startsWith("session:"))!;
    expect(pollKeys()).toEqual([`${POLL_PREFIX}${sessionKey.slice("session:".length)}`]);
    expect(env.SESSIONS.map.get(pollKeys()[0])).toBe("accounts");
    expect(env.SESSIONS.meta.get(pollKeys()[0])).toEqual({ c: "accounts" });
    expect((await getJson("/api/pro-vote", cookie)).body).toEqual({ choice: "accounts" });
    await vote(cookie, "ical");
    expect(pollKeys().length).toBe(1);
    expect((await getJson("/api/pro-vote", cookie)).body).toEqual({ choice: "ical" });
  });

  it("writes nothing when the answer is unchanged, and checks its input", async () => {
    const { cookie } = await signIn();
    await vote(cookie, "calendars");
    const puts = env.SESSIONS.puts;
    expect((await vote(cookie, "calendars")).status).toBe(200);
    expect(env.SESSIONS.puts).toBe(puts);
    for (const bad of ["", "everything", "poster", 1, null, { c: "accounts" }]) expect((await vote(cookie, bad)).status, JSON.stringify(bad)).toBe(400);
    expect((await call("/api/pro-vote", { method: "POST", cookie, headers: app, body: "not json" })).status).toBe(400);
    expect((await call("/api/pro-vote", { method: "POST", cookie, headers: app, body: JSON.stringify({ choice: "ical", pad: "x".repeat(300) }) })).status).toBe(413);
    expect((await call("/api/pro-vote", { method: "POST", cookie, headers: { ...app, "content-type": "text/plain" }, body: '{"choice":"ical"}' })).status).toBe(415);
    expect((await call("/api/pro-vote", { method: "PUT", cookie, headers: app })).status).toBe(405);
    expect((await getJson("/api/pro-vote", cookie)).body).toEqual({ choice: "calendars" });
  });

  it("slows down a browser that keeps changing its answer", async () => {
    const { cookie } = await signIn();
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) codes.push((await vote(cookie, i % 2 ? "accounts" : "ical")).status);
    expect(codes.slice(0, 10).every((c) => c === 200)).toBe(true);
    expect(codes.at(-1)).toBe(429);
  });

  it("sends only this browser's own answer, never the totals", async () => {
    const a = await signIn("test@example.com");
    const b = await signIn("other@example.com");
    await vote(a.cookie, "accounts");
    await vote(b.cookie, "accounts");
    const body = (await getJson("/api/pro-vote", b.cookie)).body;
    expect(Object.keys(body)).toEqual(["choice"]);
  });

  it("Disconnect deletes the answer with the key; an ended connection does too", async () => {
    const a = await signIn();
    await vote(a.cookie, "ical");
    await call("/auth/disconnect", { method: "POST", cookie: a.cookie, headers: { "x-notjust-today": "1", origin: ORIGIN } });
    expect(env.SESSIONS.map.size).toBe(0);
    const b = await signIn();
    await vote(b.cookie, "accounts");
    fake.reset();
    expect((await call("/api/calendars", { cookie: b.cookie })).status).toBe(401);
    expect(env.SESSIONS.map.size).toBe(0);
  });

  it("logs nothing about who voted or what", async () => {
    const a = await signIn();
    await vote(a.cookie, "ical");
    await getJson("/api/pro-vote", a.cookie);
    const hash = [...env.SESSIONS.map.keys()].find((k) => k.startsWith("session:"))!.slice("session:".length);
    const all = logs.join("\n");
    for (const bad of [hash, a.cookie!.split("=")[1], "ical", "pro-vote"]) expect(all, bad).not.toContain(bad);
  });

  it("the studio's tally counts the answers from a listing of the poll's keys only", async () => {
    for (const [i, c] of (["accounts", "accounts", "ical"] as const).entries()) await vote((await signIn(`u${i}@example.com`)).cookie, c);
    const listing = [...env.SESSIONS.map.keys()].map((name) => ({ name, metadata: env.SESSIONS.meta.get(name) }));
    expect(tally(listing)).toEqual({ accounts: 2, calendars: 0, ical: 1, total: 3 });
    expect(tally([{ name: "session:x", metadata: { c: "poster" } }, { name: `${POLL_PREFIX}y`, metadata: { c: "poster" } }, { name: `${POLL_PREFIX}z`, metadata: { c: "nope" } }]).total).toBe(0);
  });
});

describe("the privacy page", () => {
  it("returns 200 with the security headers, the operator and the contact from settings, and escapes them", async () => {
    env.PRIVACY_OPERATOR = "Acme <b>Co</b>";
    env.PRIVACY_CONTACT = "privacy@acme.test";
    const res = await call("/privacy");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(res.headers.get("x-robots-tag")).toContain("noindex");
    const html = await res.text();
    expect(html).toContain("Acme &lt;b&gt;Co&lt;/b&gt;");
    expect(html).toContain("privacy@acme.test");
    expect(html).toContain("what Pro should do first");
    // Google's verification asked for the data protection disclosures (2026-11-30); keep them on the page.
    expect(html).toContain("How your data is protected");
    expect(html).toContain("AES-256-GCM");
    expect(html).toContain("How long it's kept");
    expect(html).toContain('content="noindex, nofollow"');
    expect(html).not.toMatch(/<script|style=|onclick/i);
  });
});

describe("the home page and the terms", () => {
  it("a browser without a session gets the home page: no app script, the Connect action, privacy and terms linked", async () => {
    env.PRIVACY_OPERATOR = "Acme <b>Co</b>";
    env.PRIVACY_CONTACT = "hello@acme.test";
    const res = await call("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("vary")).toContain("cookie");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await res.text();
    expect(html).not.toMatch(/style=|onclick/i);
    expect([...html.matchAll(/<script[^>]*>/g)].map((m) => m[0])).toEqual(['<script src="/home.js" defer>']);
    expect(html).toContain('href="/auth/start"');
    expect(html).toContain('href="/privacy"');
    expect(html).toContain('href="/terms"');
    expect(html).toContain("draws a Google Calendar as one year");
    expect(html).not.toContain("Why it asks for calendar access");
    expect(html).toContain("Acme &lt;b&gt;Co&lt;/b&gt;");
    expect(html).toContain("hello@acme.test");
    expect(html).toContain("/sample-year-light.svg");
    expect(html).not.toContain("<title>app</title>");
  });

  it("a browser with a session cookie skips the home page and gets the app", async () => {
    const { cookie } = await signIn();
    const res = await call("/", { cookie });
    expect(await res.text()).toContain("<title>app</title>");
    expect(res.headers.get("vary")).toContain("cookie");
  });

  it("the home page states the open preorder from its settings, and never links to the payment", async () => {
    const before = await (await call("/")).text();
    expect(before).toContain("A paid upgrade, Pro, is planned.");
    expect(before).toContain("more than one Google account");
    expect(before).toContain("Apple and Outlook calendars");
    expect(before).not.toContain("poster");
    expect(before).not.toContain("Preorder Pro");
    expect(before).not.toContain("$19");
    // Settings without a way to confirm a payment don't open the preorder, so the home page doesn't state it either.
    Object.assign(env, OFFER_NO_STRIPE);
    expect(await (await call("/")).text()).toBe(before);
    // Nor does a partial Stripe setting: the app can't sell, so there is no button for the copy to point at. Nor a link
    // the app would refuse (its check takes only a lowercase https://).
    for (const partial of [{ PRO_LINK_ID: "" }, { STRIPE_READ_KEY: "" }, { PRO_LINK_ID: "plink_?" }, { PRO_URL: "HTTPS://buy.example.test/pro" }]) {
      Object.assign(env, OFFER, partial);
      expect(await (await call("/")).text()).toBe(before);
    }
    Object.assign(env, OFFER);
    const after = await (await call("/")).text();
    const pro = after.slice(after.indexOf('<section class="pro"'), after.indexOf("</section>", after.indexOf('<section class="pro"')));
    expect(pro).toContain("A preorder is $19");
    expect(pro).toContain("by the end of February 2027");
    expect(pro).toContain("refunded in full on request");
    expect(pro).toContain("Preorder Pro");
    expect(pro).not.toContain("is planned");
    expect(pro).not.toContain("you can vote on which comes first");
    expect(after).not.toContain("buy.example.test");
    expect(after).not.toMatch(/<a [^>]*class="btn[^"]*"[^>]*>[^<]*Pro/);
    // Only the Pro section changes.
    expect(after.replace(pro, "")).toBe(before.replace(before.slice(before.indexOf('<section class="pro"'), before.indexOf("</section>", before.indexOf('<section class="pro"'))), ""));
    // With the switch off, the section is gone (src/server/server.test.ts, "a copy that doesn't sell Pro").
    env.PRO_PREORDER = "off";
    const off = await (await call("/")).text();
    expect(off).not.toContain("Pro");
    expect(off).toContain("The year at a glance");
  });

  it("the terms name the operator from settings", async () => {
    env.PRIVACY_OPERATOR = "Acme Co";
    const res = await call("/terms");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`${APP_NAME}, run by Acme Co.`);
    expect(html).toContain('content="noindex, nofollow"');
    expect(html).not.toMatch(/<script|style=|onclick/i);
  });
});

describe("the name", () => {
  it("carries Google's Limited Use statement in the home page footer", async () => {
    const html = await (await call("/")).text();
    expect(html).toContain(
      `<p class="fine">${APP_NAME}'s use of information received from Google APIs will adhere to the <a href="https://developers.google.com/terms/api-services-user-data-policy" rel="noopener noreferrer">Google API Services User Data Policy</a>, including its Limited Use requirements.</p>\n</footer>`,
    );
  });

  it("links SOURCE_URL as Source on the home page, privacy and terms, and shows nothing without it", async () => {
    for (const p of ["/", "/privacy", "/terms"]) expect(await (await call(p)).text()).not.toContain(">Source</a>");
    env.SOURCE_URL = "https://code.example.test/copy";
    for (const p of ["/", "/privacy", "/terms"]) {
      expect(await (await call(p)).text()).toContain(`<span aria-hidden="true">·</span> <a href="https://code.example.test/copy">Source</a>`);
    }
    env.SOURCE_URL = "javascript:alert(1)";
    expect(await (await call("/")).text()).not.toContain(">Source</a>");
  });

  it("COPY_LABEL names a rehearsal copy in the manifest, the home page title and the app's title; without it nothing changes", async () => {
    expect((await (await call("/manifest.webmanifest")).json()).name).toBe(APP_NAME);
    env.COPY_LABEL = "test";
    const manifest = await (await call("/manifest.webmanifest")).json();
    expect(manifest).toMatchObject({ name: `${APP_NAME} (test)`, short_name: "NJT (test)" });
    expect(manifest.short_name.length).toBeLessThanOrEqual(12);
    expect(await (await call("/")).text()).toContain(`<title>${APP_NAME} (test):`);
    const { cookie } = await signIn();
    env.ASSETS = { fetch: async () => new Response(`<!doctype html><title>${APP_NAME}</title>`, { headers: { "content-type": "text/html", etag: '"abc"', "content-length": "40" } }) };
    const labelled = await call("/", { cookie });
    // The body changed, so the file's own length and tag are not passed on.
    expect(labelled.headers.get("etag")).toBeNull();
    expect(labelled.headers.get("content-length")).toBeNull();
    expect(await labelled.text()).toContain(`<title>${APP_NAME} (test)</title>`);
    delete env.COPY_LABEL;
    const plain = await call("/", { cookie });
    expect(plain.headers.get("etag")).toBe('"abc"');
    expect(await plain.text()).toContain(`<title>${APP_NAME}</title>`);
    env.COPY_LABEL = "toolong";
    expect((await (await call("/manifest.webmanifest")).json()).name).toBe(APP_NAME);
    env.COPY_LABEL = "<b>x</b>";
    expect((await (await call("/manifest.webmanifest")).json()).name).toBe(APP_NAME);
    delete env.COPY_LABEL;
  });

  it("comes from src/brand.ts: the manifest, the home page, the terms and the plain pages", async () => {
    const manifest = await (await call("/manifest.webmanifest")).json();
    expect(manifest).toMatchObject({ name: APP_NAME, display: "standalone", start_url: "/" });
    expect(manifest.short_name.length).toBeLessThanOrEqual(12);
    expect(await (await call("/")).text()).toContain(`<title>${APP_NAME}:`);
    expect(await (await call("/terms")).text()).toContain(`${APP_NAME}, run by`);
    expect(await (await call("/nowhere")).text()).toContain(`Back to ${APP_NAME}`);
    for (const path of ["/", "/terms", "/privacy", "/nowhere"]) expect(await (await call(path)).text(), path).not.toContain("Year View");
  });
});

describe("the launch switch (ALLOW_INDEXING)", () => {
  const publicPaths = ["/", "/privacy", "/terms", "/robots.txt"];

  it("is off by default: everything noindex, robots.txt closed", async () => {
    for (const path of publicPaths) expect((await call(path)).headers.get("x-robots-tag"), path).toContain("noindex");
    expect(await (await call("/robots.txt")).text()).toBe("User-agent: *\nDisallow: /\n");
    expect(await (await call("/")).text()).toContain('content="noindex, nofollow"');
    env.ALLOW_INDEXING = "true"; // only the exact word "yes" opens it
    expect((await call("/")).headers.get("x-robots-tag")).toContain("noindex");
  });

  it('"yes" opens the public pages only; the app, the API and sign-in stay closed', async () => {
    env.ALLOW_INDEXING = "yes";
    for (const path of publicPaths) expect((await call(path)).headers.get("x-robots-tag"), path).toBeNull();
    expect(await (await call("/")).text()).toContain('content="index, follow"');
    const robots = await (await call("/robots.txt")).text();
    expect(robots).toContain("Disallow: /api/");
    expect(robots).toContain("Disallow: /auth/");
    expect(robots).not.toMatch(/Disallow: \/\n/);
    expect(robots).toContain(`Sitemap: ${ORIGIN}/sitemap.xml`);
    const { cookie } = await signIn();
    for (const [path, c] of [["/", cookie], ["/api/session", undefined], ["/auth/start", undefined], ["/nowhere", undefined]] as const) {
      expect((await call(path, { cookie: c })).headers.get("x-robots-tag"), path).toContain("noindex");
    }
  });
});

describe("the sitemap", () => {
  it("is not served until the launch switch is on", async () => {
    expect((await call("/sitemap.xml")).status).toBe(404);
    expect(await (await call("/robots.txt")).text()).not.toContain("Sitemap");
  });

  it("lists only the home page, privacy and terms, at the canonical address", async () => {
    env.ALLOW_INDEXING = "yes";
    env.CANONICAL_ORIGIN = "https://njt.test";
    const res = await call("/sitemap.xml");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("xml");
    expect(res.headers.get("x-robots-tag")).toBeNull();
    const xml = await res.text();
    expect([...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1])).toEqual([`${ORIGIN}/`, `${ORIGIN}/privacy`, `${ORIGIN}/terms`]);
    expect(xml).toContain('xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"');
    expect(xml).not.toMatch(/\/api|\/auth/);
    expect(await (await call("/robots.txt")).text()).toContain("Sitemap: https://njt.test/sitemap.xml");
  });
});

describe("one address", () => {
  it("redirects other hostnames to CANONICAL_ORIGIN, keeping the path", async () => {
    env.CANONICAL_ORIGIN = "https://notjust.today";
    const res = await call("/api/session?x=1");
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("https://notjust.today/api/session?x=1");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    env.CANONICAL_ORIGIN = ORIGIN;
    expect((await call("/api/session")).status).toBe(200);
  });
});

describe("headers, errors and logs", () => {
  it("puts the security headers on every response", async () => {
    const { cookie } = await signIn();
    for (const [path, c] of [["/", undefined], ["/missing", undefined], ["/api/calendars", cookie], ["/api/calendars", undefined], ["/auth/start", undefined]] as const) {
      const res = await call(path, { cookie: c });
      const csp = res.headers.get("content-security-policy")!;
      expect(csp, path).toContain("default-src 'none'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).not.toContain("unsafe-inline");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(res.headers.get("strict-transport-security")).toMatch(/max-age=\d{8}/);
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("permissions-policy")).toContain("camera=()");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("x-robots-tag")).toContain("noindex");
    }
  });

  it("lets the browser keep content-named scripts and styles for a year, and always checks the page", async () => {
    const served = (cc: string) => async (r: Request) => new Response("x", { headers: { "cache-control": cc, "content-type": new URL(r.url).pathname.endsWith(".css") ? "text/css" : "text/javascript" } });
    env.ASSETS = { fetch: served("public, max-age=0, must-revalidate") };
    for (const path of ["/assets/index-D7MHahMa.js", "/assets/index-Y7gltnqS.css"]) {
      const res = await call(path);
      expect(res.headers.get("cache-control"), path).toBe("public, max-age=31536000, immutable");
      expect(res.headers.get("content-security-policy"), path).toContain("default-src 'none'");
    }
    env.ASSETS = { fetch: async () => new Response(null, { status: 304, headers: { "cache-control": "public, max-age=0, must-revalidate" } }) };
    expect((await call("/assets/index-D7MHahMa.css")).headers.get("cache-control"), "a 304 updates what the browser stored").toBe("public, max-age=31536000, immutable");
    env.ASSETS = { fetch: served("public, max-age=0, must-revalidate") };
    // Not named after their content: the page, the manifest, icons, and anything else under /assets.
    for (const path of ["/icon.svg", "/assets/plain.js"]) {
      expect((await call(path)).headers.get("cache-control"), path).toBe("public, max-age=0, must-revalidate");
    }
    // The home page and the app's page are checked on every load too (the answer depends on the cookie).
    expect((await call("/")).headers.get("cache-control"), "/").toBe("no-cache");
    // The manifest is written by the Worker (it carries the name) and kept for an hour.
    expect((await call("/manifest.webmanifest")).headers.get("cache-control")).toBe("public, max-age=3600");
  });

  it("shows a plain page for an unknown address and a crash, with no detail", async () => {
    const missing = await call("/nowhere");
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain("Page not found");
    env.ASSETS = { fetch: async () => { throw new Error("boom with secret detail"); } };
    const crash = await call("/", { cookie: "__Host-njt_session=anything" });
    expect(crash.status).toBe(500);
    const text = await crash.text();
    expect(text).toContain("Something went wrong");
    expect(text).not.toContain("boom");
  });

  it("X21: a 5xx logs the route's fixed name, never the address as typed", async () => {
    env.ASSETS = { fetch: async () => { throw new Error("boom"); } };
    for (const path of ["/someone@example.com/cs_live_abc", "/assets/someone@example.com-12345678.js"]) {
      logs.length = 0;
      expect((await call(path)).status).toBe(500);
      const all = logs.join("\n");
      for (const bad of ["someone", "cs_live_abc", "example.com"]) expect(all, bad).not.toContain(bad);
      expect(logs.map((l) => JSON.parse(l).route)).toEqual(path.startsWith("/assets/") ? ["/assets/*", "/assets/*"] : ["other", "other"]);
    }
  });

  it("never logs a token, a code, a cookie or calendar contents", async () => {
    const a = await signIn("test@example.com");
    const cal = (await getJson("/api/calendars", a.cookie)).body.calendars.find((c: { name: string }) => c.name === "NJT test: Travel").id;
    await call(`/api/events?calendar=${encodeURIComponent(cal)}&from=2026-01-01T00:00:00Z&to=2028-01-01T00:00:00Z`, { cookie: a.cookie });
    await call("/auth/callback?code=leakycode123&state=leakystate456");
    await call("/auth/disconnect", { method: "POST", cookie: a.cookie, headers: { "x-notjust-today": "1", origin: ORIGIN } });
    const all = logs.join("\n");
    expect(logs.length).toBeGreaterThan(2);
    for (const bad of ["rt_", "at_", "code_", "leakycode123", "leakystate456", a.cookie!.split("=")[1], "Tahoe", "test@example.com", "Bearer"]) {
      expect(all, bad).not.toContain(bad);
    }
  });
});

describe("the browser's sync, end to end through the server", () => {
  async function engineFor(cookie: string) {
    const source = createHttpSource(ORIGIN, (input, init) => {
      const url = new URL(String(input));
      return call(`${url.pathname}${url.search}`, { ...init, cookie, headers: { ...(init?.headers as Record<string, string>), origin: ORIGIN } });
    });
    let t = Date.parse("2026-11-26T12:00:00Z");
    return { source, advance: (ms: number) => (t += ms), engine: new SyncEngine(source, { userId: "me" }, memoryStore(), () => t) };
  }
  const range = { start: new Date("2027-01-01T08:00:00Z"), end: new Date("2028-01-01T08:00:00Z") };
  const control = (path: string, body: unknown) => fake.handle(new Request(`${GOOGLE}/_control/${path}`, { method: "POST", body: JSON.stringify(body) }));

  it("sends only events the year can show: a short timed event stays on the server, and in a delta it comes as a deletion", async () => {
    const { cookie } = await signIn();
    const { engine } = await engineFor(cookie!);
    const first = await engine.sync(range);
    const all = await engine.sync({ start: new Date("2026-01-01T08:00:00Z"), end: new Date("2028-01-01T08:00:00Z") });
    expect(all.held.some((e) => e.title === "Dentist")).toBe(false);
    expect(all.held.some((e) => e.title === "Tahoe ski weekend")).toBe(true);
    expect(first.held.every((e) => e.kind === "allDay" || e.end.getTime() - e.start.getTime() >= 86_400_000)).toBe(true);
    // A delta with a new one-hour meeting: the browser hears only that this id is not one to keep.
    const cal = (await getJson("/api/calendars", cookie)).body.calendars.find((c: { name: string }) => c.name === "NJT test: Travel").id;
    const load = await getJson(`/api/events?calendar=${encodeURIComponent(cal)}&from=2026-01-01T00:00:00Z&to=2028-01-01T00:00:00Z`, cookie);
    const added = (await (await control("add", { calendar: "travel", title: "Quick sync", start: "2026-12-07T10:00", end: "2026-12-07T11:00" })).json()) as { id: string };
    const delta = await getJson(`/api/changes?calendar=${encodeURIComponent(cal)}&cursor=${encodeURIComponent(load.body.cursor)}`, cookie);
    expect(delta.body.events).toEqual([]);
    expect(delta.body.deletedIds).toContain(added.id);
  });

  it("loads, then applies a move and a delete as deltas, and reloads on an expired cursor", async () => {
    const { cookie } = await signIn();
    const { engine, advance } = await engineFor(cookie!);
    const first = await engine.sync(range);
    expect(first.stats.initialLoads).toBe(7);
    const tahoe = first.events.find((e) => e.title === "Tahoe ski weekend")!;
    expect(tahoe.kind).toBe("timed");

    await control("move", { title: "Tahoe ski weekend", days: 7 });
    const moved = await engine.sync(range, { force: true });
    expect(moved.stats).toMatchObject({ initialLoads: 0, deltas: 6 });
    expect(moved.stats.resyncs).toBe(1); // the holiday calendar, which never accepts a sync token
    const t2 = moved.events.filter((e) => e.title === "Tahoe ski weekend");
    expect(t2).toHaveLength(1);
    expect(t2[0].kind === "timed" && tahoe.kind === "timed" && t2[0].start.getTime() - tahoe.start.getTime()).toBe(7 * 86_400_000);

    await control("delete", { title: "Tahoe ski weekend" });
    const gone = await engine.sync(range, { force: true });
    expect(gone.events.some((e) => e.title === "Tahoe ski weekend")).toBe(false);

    await control("expire-sync-tokens", {});
    advance(3_600_000);
    const again = await engine.sync(range, { force: true });
    // Six calendars take the expired cursor and reload; the holiday calendar had none and is read again in full.
    expect(again.stats).toMatchObject({ resyncs: 6, polls: 1, initialLoads: 0, failed: 0 });
  });

  it("expands recurring events, hides the declined trip and the short ones", async () => {
    const { cookie } = await signIn();
    const { engine } = await engineFor(cookie!);
    const { events } = await engine.sync({ start: new Date("2026-11-01T07:00:00Z"), end: new Date("2027-12-31T08:00:00Z") });
    // A recurring all-day event comes one per occurrence, each with its own id. The weekly one-hour meeting never
    // shows on the year, so the server does not send it at all.
    const reunions = (await engine.sync({ start: new Date("2026-01-01T08:00:00Z"), end: new Date("2029-01-01T08:00:00Z") })).held.filter((e) => e.title === "Family reunion");
    expect(reunions.length).toBe(3);
    expect(new Set(reunions.map((e) => e.id)).size).toBe(3);
    expect(events.filter((e) => e.title === "Weekly planning")).toEqual([]);
    expect(events.find((e) => e.title === "Sales kickoff, Phoenix")?.declined).toBe(true);
    const shown = selectBlocks(events, { timeZone: "America/Los_Angeles", showSingleDay: false }).map((b) => b.title);
    expect(shown).toContain("On call");
    expect(shown).toContain("Tahoe ski weekend");
    for (const hidden of ["Weekly planning", "Dentist", "Dinner with Alex", "Hackathon", "Sales kickoff, Phoenix", "Sam's birthday"]) expect(shown).not.toContain(hidden);
  });

  it("treats what comes from Google as text", async () => {
    const { cookie } = await signIn();
    await control("add", { calendar: "travel", title: '<img src=x onerror="alert(1)">\u0007Trip', start: "2027-02-05T18:00", end: "2027-02-08T09:00" });
    const { engine } = await engineFor(cookie!);
    const { events } = await engine.sync(range);
    const e = events.find((x) => x.title.includes("img"))!;
    expect(e.title).toBe('<img src=x onerror="alert(1)"> Trip');
  });

  it("the holiday calendar, with a '#' in its id, loads and is not asked for a sync token again after Google refuses it", async () => {
    const { cookie } = await signIn();
    const { engine, advance } = await engineFor(cookie!);
    const wide = { start: new Date("2026-01-01T08:00:00Z"), end: new Date("2028-01-01T08:00:00Z") };
    const first = await engine.sync(wide, { force: true });
    expect(first.events.filter((e) => e.calendarId === HOLIDAY_CALENDAR_ID).map((e) => e.title)).toContain("Thanksgiving Day");
    const eventsCallsFor = () => fake.stateCalls().filter((c) => c.path.includes(encodeURIComponent(HOLIDAY_CALENDAR_ID)) || c.path.includes(HOLIDAY_CALENDAR_ID));
    for (let i = 0; i < 6; i++) await engine.sync(wide, { force: true });
    const syncTokenAsks = eventsCallsFor().filter((c) => c.params.syncToken);
    // One refused ask is how the app learns it; after that it never asks Google for a delta of this calendar again.
    expect(syncTokenAsks).toHaveLength(1);
    // Six refreshes inside a minute read the calendar no more than the one reload.
    expect(eventsCallsFor().filter((c) => !c.params.syncToken)).toHaveLength(2);
    advance(61_000);
    await engine.sync(wide, { force: true });
    expect(eventsCallsFor().filter((c) => c.params.syncToken)).toHaveLength(1);
  });
});

describe("calendar ids that need care in an address", () => {
  it("round-trip through the browser's request, the server and Google, and come back unchanged", async () => {
    const { cookie } = await signIn("odd@example.com");
    const sent: string[] = [];
    const source = createHttpSource(ORIGIN, (input, init) => {
      const url = new URL(String(input));
      sent.push(String(input));
      return call(`${url.pathname}${url.search}`, { ...init, cookie, headers: { ...(init?.headers as Record<string, string>), origin: ORIGIN } });
    });
    const engine = new SyncEngine(source, { userId: "me" }, memoryStore());
    const res = await engine.sync({ start: new Date("2026-11-01T08:00:00Z"), end: new Date("2027-02-01T08:00:00Z") }, { force: true });
    expect(res.stats.failed).toBe(0);
    for (const id of ODD_CALENDAR_IDS) {
      expect(res.calendars.map((c) => c.id)).toContain(id);
      expect(res.events.filter((e) => e.calendarId === id).map((e) => e.title)).toEqual([`Trip on ${id}`]);
    }
    // No raw '#', space or '%' ever leaves the browser inside a query value.
    for (const u of sent) expect(u.slice(u.indexOf("?") + 1)).not.toMatch(/[# ]|%(?![0-9A-F]{2})/);
    // The same ids come back from a delta, and as IndexedDB-style keys.
    const again = await engine.sync({ start: new Date("2026-11-01T08:00:00Z"), end: new Date("2027-02-01T08:00:00Z") }, { force: true });
    expect(again.stats.deltas).toBe(ODD_CALENDAR_IDS.length + 1);
  });
});

describe("the content security policy", () => {
  it("uses 'none' only on its own in a directive, which is the one way every browser reads it", async () => {
    const res = await call("/privacy");
    const csp = res.headers.get("content-security-policy")!;
    for (const d of csp.split(";").map((x) => x.trim())) {
      const [name, ...sources] = d.split(/\s+/);
      if (sources.includes("'none'")) expect({ name, sources }).toEqual({ name, sources: ["'none'"] });
    }
  });
});

describe("the Pro preorder (PRO_URL, PRO_PRICE, PRO_SHIPS_BY)", () => {
  const ID = "cs_live_a1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXyZa1B2c3D4e5F6g7H8i9J0kLmN";
  const form = { origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };
  const castVote = (id: string, choice: string, headers: Record<string, string> = form, ip?: string) =>
    call("/pro/thanks", { method: "POST", headers, body: new URLSearchParams({ session_id: id, choice }).toString(), ip });
  const paidKeys = () => [...env.SESSIONS.map.keys()].filter((k) => k.startsWith(PAID_POLL_PREFIX));
  const open = openConfirmed;
  const appHeaders = { "x-notjust-today": "1", origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json" };
  /** Presses Continue on the preorder notice: the one request that works out the account's fingerprint. */
  const start = (cookie: string | undefined, body: unknown = { accepted: true }, headers: Record<string, string> = appHeaders) =>
    call("/api/pro-start", { method: "POST", cookie, headers, body: JSON.stringify(body) });

  it("is open only with all three settings, an https link and a month and year", async () => {
    const { cookie } = await signIn();
    expect((await getJson("/api/session", cookie)).body).toEqual({ connected: true });
    for (const partial of [
      { ...OFFER, ACCOUNT_KEY: "" },
      { ...OFFER, ACCOUNT_KEY: "short" },
      { ...OFFER, PRO_URL: "" },
      { ...OFFER, PRO_PRICE: "" },
      { ...OFFER, PRO_SHIPS_BY: "" },
      { ...OFFER, PRO_URL: "javascript:alert(1)" },
      { ...OFFER, PRO_URL: "http://buy.example.test/pro" },
      { ...OFFER, PRO_SHIPS_BY: "soon" },
    ]) {
      Object.assign(env, partial);
      expect((await getJson("/api/session", cookie)).body, JSON.stringify(partial)).toEqual({ connected: true });
      expect((await call(`/pro/thanks?session_id=${ID}`)).status).toBe(404);
    }
    // Off: no fingerprint worked out or stored, no record, and Google asked nothing for it.
    expect([...env.SESSIONS.map.keys()].filter((k) => !k.startsWith("session:"))).toEqual([]);
    expect([...env.SESSIONS.map.values()].some((v) => v.includes("acct"))).toBe(false);
    await open();
    const fp = await fingerprint(ACCOUNT_KEY, "test@example.com");
    // The offer carries the bare payment link: no account reference until the notice is accepted.
    expect((await getJson("/api/session", cookie)).body).toEqual({ connected: true, pro: { url: OFFER.PRO_URL, price: "$19", shipsBy: "February 2027" } });
    expect(((await (await start(cookie)).json()) as { url: string }).url).toBe(`${OFFER.PRO_URL}?client_reference_id=${fp}`);
  });

  it("the browser's source picks the offer up from the session check, and drops a malformed one", async () => {
    const { cookie } = await signIn();
    const viaWorker = (async (input: RequestInfo | URL, init?: RequestInit) => call(new URL(String(input), ORIGIN).pathname, { ...init, cookie })) as typeof fetch;
    const source = createHttpSource("", viaWorker);
    expect(await source.isConnected()).toBe(true);
    expect(source.proOffer?.()).toBeNull();
    await open();
    await source.isConnected();
    expect(source.proOffer?.()).toEqual({ url: OFFER.PRO_URL, price: "$19", shipsBy: "February 2027" });
    const forged = createHttpSource("", (async () => Response.json({ connected: true, pro: { url: "javascript:alert(1)", price: "$1", shipsBy: "x" } })) as typeof fetch);
    await forged.isConnected();
    expect(forged.proOffer?.()).toBeNull();
    for (const url of ["//evil.example/pro/thanks", "/pro/thanks/../x", "http://evil.example/", ["https://x"]]) {
      const odd = createHttpSource("", (async () => Response.json({ connected: true, pro: { url, price: "$1", shipsBy: "x", done: true } })) as typeof fetch);
      await odd.isConnected();
      expect(odd.proOffer?.(), JSON.stringify(url)).toBeNull();
    }
  });

  it("goes only to a signed-in browser", async () => {
    await open();
    expect((await getJson("/api/session")).body).toEqual({ connected: false });
  });

  it("closes the free question while open; answers given before stay, and Disconnect still deletes them", async () => {
    const app = { "x-notjust-today": "1", origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json" };
    const { cookie } = await signIn();
    expect((await call("/api/pro-vote", { method: "POST", cookie, headers: app, body: JSON.stringify({ choice: "accounts" }) })).status).toBe(200);
    Object.assign(env, OFFER);
    expect((await call("/api/pro-vote", { method: "POST", cookie, headers: app, body: JSON.stringify({ choice: "ical" }) })).status).toBe(410);
    expect((await getJson("/api/pro-vote", cookie)).body).toEqual({ choice: "accounts" });
    await call("/auth/disconnect", { method: "POST", cookie, headers: { "x-notjust-today": "1", origin: ORIGIN } });
    expect(env.SESSIONS.map.size).toBe(0);
  });

  it("the thanks page needs a well-formed checkout reference, and is never cached or indexed", async () => {
    await open();
    for (const bad of ["", "?session_id=", "?session_id=pi_123", "?session_id={CHECKOUT_SESSION_ID}", `?session_id=${ID}%3Cb%3E`, `?session_id=cs_live_${"a".repeat(300)}`]) {
      const res = await call(`/pro/thanks${bad}`);
      expect(res.status, bad).toBe(400);
      expect(await res.text()).toContain("missing its preorder reference");
    }
    const res = await call(`/pro/thanks?session_id=${ID}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-robots-tag")).toContain("noindex");
    expect(res.headers.get("content-security-policy")).toContain("form-action 'self'");
    const html = await res.text();
    expect(html).toContain("Thanks for preordering Pro");
    expect(html).toContain("by the end of February 2027");
    expect(html).toContain("refunded without anyone having to ask");
    expect(html).toContain(`name="session_id" value="${ID}"`);
    expect([...html.matchAll(/name="choice" value="(\w+)"/g)].map((m) => m[1])).toEqual(["accounts", "calendars", "ical"]);
    expect(html).not.toMatch(/<script|style=|onclick/i);
    expect(paidKeys()).toEqual([]);
  });

  it("keeps one vote per checkout reference under its hash, and lets it change", async () => {
    await open();
    // As a browser sends the form under the app's no-referrer policy: Origin "null", Sec-Fetch-Site same-origin.
    expect((await castVote(ID, "accounts", { ...form, origin: "null" })).status).toBe(303);
    const res = await castVote(ID, "ical");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/pro/thanks?session_id=${ID}&saved=1`);
    const key = `${PAID_POLL_PREFIX}${await sha256hex(ID)}`;
    expect(paidKeys()).toEqual([key]);
    expect(env.SESSIONS.map.get(key)).toBe("ical");
    expect(env.SESSIONS.meta.get(key)).toEqual({ c: "ical", m: "live" });
    expect([...env.SESSIONS.map.values()].join(" ")).not.toContain(ID);
    let html = await (await call(`/pro/thanks?session_id=${ID}&saved=1`)).text();
    expect(html).toContain('value="ical" aria-pressed="true"');
    expect(html).toContain("Thanks. Your vote is saved.");
    await castVote(ID, "calendars");
    html = await (await call(`/pro/thanks?session_id=${ID}`)).text();
    expect(html).toContain('value="calendars" aria-pressed="true"');
    expect(html).toContain('value="ical" aria-pressed="false"');
    const puts = env.SESSIONS.puts;
    expect((await castVote(ID, "calendars")).status).toBe(303);
    expect(env.SESSIONS.puts).toBe(puts);
    await castVote(ID.replace("cs_live_", "cs_test_"), "accounts");
    expect(paidKeys().length).toBe(2);
  });

  it("refuses a vote from another site, a bad answer, the wrong type and an oversized body", async () => {
    await open();
    expect((await castVote(ID, "ical", { ...form, origin: "https://evil.example" })).status).toBe(403);
    expect((await castVote(ID, "ical", { ...form, "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await castVote(ID, "ical", { "content-type": form["content-type"] })).status).toBe(403);
    expect((await castVote(ID, "ical", { "content-type": form["content-type"], origin: "null" })).status).toBe(403);
    expect((await castVote(ID, "ical", { ...form, origin: "null", "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await castVote(ID, "ical", { ...form, "content-type": "application/json" })).status).toBe(415);
    expect((await castVote(ID, "everything")).status).toBe(400);
    // "enough" was an option until 2026-12-11 ("accounts" says it directly): refused like any unknown choice.
    expect((await castVote(ID, "enough")).status).toBe(400);
    expect((await castVote("cs_live_short", "ical")).status).toBe(400);
    // The printed poster was once an option: it is now an unknown choice, refused like any other and never stored.
    expect((await castVote(ID, "poster")).status).toBe(400);
    expect([...env.SESSIONS.map.keys()].filter((k) => k.startsWith(PAID_POLL_PREFIX))).toEqual([]);
    expect((await call("/pro/thanks", { method: "POST", headers: form, body: `session_id=${ID}&choice=ical&pad=${"x".repeat(400)}` })).status).toBe(413);
    expect((await call("/pro/thanks", { method: "PUT", headers: form })).status).toBe(405);
    expect(paidKeys()).toEqual([]);
  });

  it("treats a stored 'enough' as no vote: not shown as chosen, not tallied", async () => {
    await open();
    const hash = await sha256hex(ID);
    env.SESSIONS.map.set(`${PAID_POLL_PREFIX}${hash}`, "enough");
    env.SESSIONS.meta.set(`${PAID_POLL_PREFIX}${hash}`, { c: "enough", m: "live" });
    expect(await readPaidVoteByHash(env, hash)).toBeNull();
    const html = await (await call(`/pro/thanks?session_id=${ID}`)).text();
    expect(html).not.toContain('aria-pressed="true"');
    const listing = [...env.SESSIONS.map.keys()].map((name) => ({ name, metadata: env.SESSIONS.meta.get(name) }));
    expect(tallyPaid(listing)).toEqual({ accounts: 0, calendars: 0, ical: 0, total: 0, test: 0, hashes: [] });
  });

  it("slows down one address that keeps voting or loading the page", async () => {
    await open();
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) codes.push((await castVote(ID, i % 2 ? "ical" : "calendars", form, "10.9.9.9")).status);
    expect(codes.slice(0, 10).every((c) => c === 303)).toBe(true);
    expect(codes.at(-1)).toBe(429);
  });

  it("logs nothing about the reference, its hash or the vote", async () => {
    await open();
    await castVote(ID, "ical");
    await call(`/pro/thanks?session_id=${ID}`);
    const all = logs.join("\n");
    for (const bad of [ID, await sha256hex(ID), "ical", "pro/thanks"]) expect(all, bad).not.toContain(bad);
  });

  describe("the idea on the thanks page", () => {
    const sendIdea = (id: string | null, idea: string, headers: Record<string, string> = form, ip?: string, cookie?: string) =>
      call("/pro/thanks", { method: "POST", cookie, headers, body: new URLSearchParams({ ...(id ? { session_id: id } : {}), idea }).toString(), ip });
    const ideaKeys = () => [...env.SESSIONS.map.keys()].filter((k) => k.startsWith(IDEA_PREFIX));
    const ideaKey = async (id = ID) => IDEA_PREFIX + (await sha256hex(id));

    it("accepts the fourth choice and tallies it", async () => {
      await open();
      expect((await castVote(ID, "ical")).status).toBe(303);
      const key = `${PAID_POLL_PREFIX}${await sha256hex(ID)}`;
      expect(env.SESSIONS.map.get(key)).toBe("ical");
      const t = tallyPaid([...env.SESSIONS.map.keys()].map((name) => ({ name, metadata: env.SESSIONS.meta.get(name) })));
      expect(t).toMatchObject({ ical: 1, total: 1 });
      const html = await (await call(`/pro/thanks?session_id=${ID}`)).text();
      expect(html).toContain('value="ical" aria-pressed="true"');
      expect(html).toContain("Calendar files and feeds (iCal), for Thunderbird, Evolution and other desktop calendars");
    });

    it("cleans each way: control, zero-width, bidi, NFKC, whitespace, surrogates, cap, empty", () => {
      expect(cleanIdea("a\u0085b")).toBe("a b");
      expect(cleanIdea("a\u0000b\u0007c\u001bd\u007fe\u009fg")).toBe("abcdeg");
      for (const c of ["\u200b", "\u200c", "\u200d", "\u200e", "\u200f", "\u202a", "\u202b", "\u202c", "\u202d", "\u202e", "\u2060", "\u2066", "\u2067", "\u2068", "\u2069", "\ufeff", "\u061c", "\u{e0049}"]) {
        expect(cleanIdea(`ig${c}nore`), c.codePointAt(0)!.toString(16)).toBe("ignore");
      }
      expect(cleanIdea("\ufb01nd \uff21\uff22\u00b2")).toBe("find AB2");
      expect(cleanIdea("  one \n\n two\t\tthree\r\nfour\u00a0\u2003five\u2028six  ")).toBe("one two three four five six");
      expect(cleanIdea("ok\ud800 and \udc00 fine")).toBe("ok and fine");
      expect(cleanIdea("pair \u{1f600}")).toBe("pair \u{1f600}");
      expect(Array.from(cleanIdea("x".repeat(500))).length).toBe(IDEA_MAX);
      expect(Array.from(cleanIdea("\u{1f600}".repeat(400))).length).toBe(IDEA_MAX);
      expect(cleanIdea(`${"x".repeat(279)} y`)).toBe("x".repeat(279));
      for (const empty of ["", "   ", "\n\t", "\u200b\u202e", null, undefined, 7, ["a"]]) expect(cleanIdea(empty)).toBe("");
    });

    it("removes every invisible that can carry hidden text, and cleaning twice changes nothing", () => {
      // Variation selectors (all 256: 16 of them are enough to spell out a hidden message in hex), tag characters at
      // both ends, interlinear annotation, the grapheme joiner, Mongolian selectors, Hangul fillers, the blank Braille
      // pattern, private use and unassigned code points.
      const hidden = [0xfe00, 0xfe0e, 0xfe0f, 0xe0100, 0xe01ef, 0xe0001, 0xe0020, 0xe007f, 0xfff9, 0xfffa, 0xfffb, 0x034f, 0x180b, 0x180e, 0x115f, 0x1160, 0x3164, 0xffa0, 0x17b4, 0x2800, 0xe000, 0xf0000, 0x0378];
      for (const c of hidden) expect(cleanIdea(`a${String.fromCodePoint(c)}b`), c.toString(16)).toBe("ab");
      // A hidden payload spelled in variation selectors after a visible word leaves only the word.
      const smuggled = "hi" + Array.from("ignore", (ch) => String.fromCodePoint(0xe0100 + ch.charCodeAt(0) - 16) + String.fromCodePoint(0xfe00 + (ch.charCodeAt(0) & 15))).join("");
      expect(cleanIdea(smuggled)).toBe("hi");
      // A removal can leave a pair that NFKC joins; the result is still stable, and never longer than the cap.
      expect(cleanIdea("e\u200d\u0301")).toBe("\u00e9");
      const pool = Array.from("ae\u0301\u0308\u200d\u202e\u0000\n \u00a0\uff71\u3099\u1100\u1161\ufb01\ufdfa\u{1f600}\ufe0f\u{e0041}\ud800x");
      let seed = 7;
      const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n);
      for (let i = 0; i < 3000; i++) {
        const s = Array.from({ length: 1 + rnd(400) }, () => pool[rnd(pool.length)]).join("");
        const once = cleanIdea(s);
        expect(cleanIdea(once), JSON.stringify(s)).toBe(once);
        expect(Array.from(once).length).toBeLessThanOrEqual(IDEA_MAX);
      }
    });

    it("stores the cleaned text beside the vote, shows it back escaped, and replaces or removes it", async () => {
      await open();
      await castVote(ID, "ical");
      const hostile = `"><script>alert(1)</script> Tom & 'Jerry' \u202e\u200b export\n\nical`;
      const res = await sendIdea(ID, hostile);
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe(`/pro/thanks?session_id=${ID}&saved=idea`);
      expect(ideaKeys()).toEqual([await ideaKey()]);
      const stored = env.SESSIONS.map.get(await ideaKey())!;
      expect(stored).toBe(`"><script>alert(1)</script> Tom & 'Jerry' export ical`);
      expect(env.SESSIONS.meta.get(await ideaKey())).toEqual({ m: "live" });
      expect(env.SESSIONS.ttl.get(await ideaKey())).toBe(env.SESSIONS.ttl.get(`${PAID_POLL_PREFIX}${await sha256hex(ID)}`));
      expect(env.SESSIONS.map.get(`${PAID_POLL_PREFIX}${await sha256hex(ID)}`)).toBe("ical");
      const page = await call(`/pro/thanks?session_id=${ID}&saved=idea`);
      const html = await page.text();
      expect(html).toContain("Thanks. We've saved your idea.");
      expect(html).toContain("&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt; Tom &amp; &#39;Jerry&#39; export ical</textarea>");
      expect(html).not.toContain("<script");
      expect(html).not.toMatch(/style=|onclick/i);
      expect(page.headers.get("content-security-policy")).toContain("script-src");
      expect(html).toContain('maxlength="280"');
      expect(html).toContain("Something else? Tell us what we've missed.");
      // Nothing about the idea in any address: the redirect and the page carry a flag only.
      expect(res.headers.get("location")).not.toContain("script");
      // Changing the idea replaces it; the vote stays.
      await sendIdea(ID, "second thought");
      expect(env.SESSIONS.map.get(await ideaKey())).toBe("second thought");
      expect(ideaKeys().length).toBe(1);
      const again = await (await call(`/pro/thanks?session_id=${ID}`)).text();
      expect(again).toContain("This idea is saved.");
      expect(again).toContain(">second thought</textarea>");
      expect(again).toContain('value="ical" aria-pressed="true"');
      // An idea that cleans to nothing deletes the stored one.
      const gone = await sendIdea(ID, " \u200b\n ");
      expect(gone.headers.get("location")).toBe(`/pro/thanks?session_id=${ID}&saved=cleared`);
      expect(ideaKeys()).toEqual([]);
      expect(await (await call(`/pro/thanks?session_id=${ID}&saved=cleared`)).text()).toContain("Your idea is removed.");
      // A vote POST does not touch the idea, and an idea POST does not touch the vote.
      await sendIdea(ID, "keep me");
      await castVote(ID, "accounts");
      expect(env.SESSIONS.map.get(await ideaKey())).toBe("keep me");
      await sendIdea(ID, "");
      expect(env.SESSIONS.map.get(`${PAID_POLL_PREFIX}${await sha256hex(ID)}`)).toBe("accounts");
    });

    it("cuts a long idea at 280 code points and is not fooled by a stored value that was not cleaned", async () => {
      await open();
      await sendIdea(ID, "\u{1f600}".repeat(300));
      expect(Array.from(env.SESSIONS.map.get(await ideaKey())!).length).toBe(IDEA_MAX);
      env.SESSIONS.map.set(await ideaKey(), "<b>x</b>\u202e\u0000 raw");
      const html = await (await call(`/pro/thanks?session_id=${ID}`)).text();
      expect(html).toContain("&lt;b&gt;x&lt;/b&gt; raw</textarea>");
    });

    it("takes the same checks as the vote: another site, the wrong type, oversize, a bad reference, the rate limit", async () => {
      await open();
      expect((await sendIdea(ID, "hi", { ...form, origin: "https://evil.example" })).status).toBe(403);
      expect((await sendIdea(ID, "hi", { ...form, "sec-fetch-site": "cross-site" })).status).toBe(403);
      expect((await sendIdea(ID, "hi", { "content-type": form["content-type"] })).status).toBe(403);
      expect((await sendIdea(ID, "hi", { ...form, "content-type": "application/json" })).status).toBe(415);
      expect((await sendIdea(ID, "x".repeat(4000))).status).toBe(413);
      expect((await call("/pro/thanks", { method: "POST", headers: { ...form, "content-length": "5000" }, body: `session_id=${ID}&idea=hi` })).status).toBe(413);
      expect((await sendIdea("cs_live_short", "hi")).status).toBe(400);
      expect((await sendIdea(null, "hi")).status).toBe(400);
      expect(ideaKeys()).toEqual([]);
      const codes: number[] = [];
      for (let i = 0; i < 12; i++) codes.push((await sendIdea(ID, `idea ${i}`, form, "10.8.8.8")).status);
      expect(codes.at(-1)).toBe(429);
      // A vote's body still can't be big.
      expect((await call("/pro/thanks", { method: "POST", headers: form, body: `session_id=${ID}&choice=ical&pad=${"x".repeat(400)}` })).status).toBe(413);
    });

    it("never logs the idea, its reference or the address", async () => {
      await open();
      await sendIdea(ID, "zebra-crossing-idea");
      await call(`/pro/thanks?session_id=${ID}`);
      await sendIdea(ID, "x".repeat(4000));
      const all = logs.join("\n");
      // The refused oversized form is logged as a client error: its route and status, and nothing else.
      expect(logs.filter((l) => l.includes("pro/thanks"))).toEqual(['{"level":"info","event":"client_error","route":"/pro/thanks","status":413}']);
      for (const bad of ["zebra-crossing-idea", ID, await sha256hex(ID), "poll:pro-idea"]) expect(all, bad).not.toContain(bad);
    });

    it("a signed-in buyer's idea sits under the newest checkout hash, with no reference in the form", async () => {
      await open();
      // The buyer's paid record, as Stripe's own answer writes it; signing in finds it.
      await syncLive(env.SESSIONS as unknown as AdminKV, { id: ID, payment_status: "paid", client_reference_id: await fingerprint(ACCOUNT_KEY, "test@example.com"), payment_intent: { latest_charge: { refunded: false, amount_refunded: 0 } } });
      const a = await signIn();
      const res = await sendIdea(null, "from the account page", form, undefined, a.cookie);
      expect(res.headers.get("location")).toBe("/pro/thanks?saved=idea");
      expect(env.SESSIONS.map.get(await ideaKey())).toBe("from the account page");
      const html = await (await call("/pro/thanks", { cookie: a.cookie })).text();
      expect(html).toContain(">from the account page</textarea>");
      expect(html).not.toContain('name="session_id"');
    });

    it("the studio's export lists cleaned ideas by a short reference, and a deletion request removes them", async () => {
      await open();
      await sendIdea(ID, "export my calendar");
      await sendIdea(ID.replace("cs_live_", "cs_test_"), "test one");
      const hash = await sha256hex(ID);
      const rows = await ideaRecords({ get: async (k) => env.SESSIONS.map.get(k) ?? null, list: async (p) => [...env.SESSIONS.map.keys()].filter((k) => k.startsWith(p)).map((name) => ({ name, metadata: env.SESSIONS.meta.get(name) })) });
      expect(rows.find((r) => r.ref === `njt-idea:${hash.slice(0, 12)}`)).toEqual({ ref: `njt-idea:${hash.slice(0, 12)}`, mode: "live", paid: false, text: "export my calendar" });
      expect(rows.map((r) => r.mode).sort()).toEqual(["live", "test"]);
      // An idea is marked paid only when Stripe confirmed its checkout (a marker, or a paid record holding its hash); an old
      // `claimed` record, which nothing writes now, is not enough. The markers go first so only the records speak.
      for (const k of [...env.SESSIONS.map.keys()].filter((k) => k.startsWith(OK_PREFIX))) env.SESSIONS.map.delete(k);
      const admin = env.SESSIONS as unknown as AdminKV;
      const fp = await fingerprint(ACCOUNT_KEY, "test@example.com");
      const listKV = { get: async (k: string) => env.SESSIONS.map.get(k) ?? null, list: async (p: string) => [...env.SESSIONS.map.keys()].filter((k) => k.startsWith(p)).map((name) => ({ name, metadata: env.SESSIONS.meta.get(name) })) };
      await env.SESSIONS.put(`${PRO_PREFIX}${fp}`, JSON.stringify({ s: "claimed", ids: [{ h: hash, m: "live" }] }), { metadata: { s: "claimed" } });
      expect([...(await paidHashes(admin))]).toEqual([]);
      await syncLive(admin, { id: ID, payment_status: "paid", client_reference_id: fp, payment_intent: { latest_charge: { refunded: false, amount_refunded: 0 } } });
      expect([...(await paidHashes(admin))]).toEqual([hash]);
      const paidRows = await ideaRecords(listKV, await paidHashes(admin));
      expect(paidRows.find((r) => r.mode === "live")?.paid).toBe(true);
      expect(paidRows.find((r) => r.mode === "test")?.paid).toBe(false);
      // pro:records delete <fingerprint> removes the record, the vote and the idea.
      await confirmCheckouts(ID);
      await castVote(ID, "ical");
      await env.SESSIONS.put(`${PRO_PREFIX}${fp}`, JSON.stringify({ s: "paid", ids: [{ h: hash, m: "live" }] }));
      expect(await deleteAccountData(admin, fp, [], { unlistedOk: true })).toBe(1);
      expect(env.SESSIONS.map.has(`${PRO_PREFIX}${fp}`)).toBe(false);
      expect(env.SESSIONS.map.has(await ideaKey())).toBe(false);
      expect(env.SESSIONS.map.has(`${PAID_POLL_PREFIX}${hash}`)).toBe(false);
      // By checkout id, for a buyer with no record; other buyers' ideas stay.
      await confirmCheckouts(ID);
      await sendIdea(ID, "again");
      await deleteByCheckoutId(admin, ID);
      expect(ideaKeys()).toEqual([await ideaKey(ID.replace("cs_live_", "cs_test_"))]);
    });

    it("a refund removes the idea with the vote", async () => {
      await open();
      const fp = await fingerprint(ACCOUNT_KEY, "test@example.com");
      await sendIdea(ID, "refund me");
      await syncLive(env.SESSIONS as unknown as AdminKV, { id: ID, payment_status: "paid", client_reference_id: fp, payment_intent: { latest_charge: { refunded: true, amount_refunded: 1900 } } });
      expect(ideaKeys()).toEqual([]);
    });

    it("Disconnect leaves the idea, as it leaves the vote", async () => {
      await open();
      const a = await signIn();
      await sendIdea(ID, "stays");
      await call("/auth/disconnect", { method: "POST", cookie: a.cookie, headers: { "x-notjust-today": "1", origin: ORIGIN } });
      expect(ideaKeys().length).toBe(1);
    });

    it("the privacy notice says what an idea is for", async () => {
      await open();
      const privacy = await (await call("/privacy")).text();
      expect(privacy).toContain("a box for an idea of your own");
      expect(privacy).toContain("reads ideas, with the help of Anthropic's Claude, to decide what to build. To remove yours, empty the box and send");
      expect(privacy).not.toMatch(/anonymi[sz]/i);
    });

    it("PRIVACY_AI_HELPER names another AI service, or none when empty", async () => {
      await open();
      env.PRIVACY_AI_HELPER = "Example <AI> & Co's model";
      let privacy = await (await call("/privacy")).text();
      expect(privacy).toContain("reads ideas, with the help of Example &lt;AI&gt; &amp; Co's model, to decide what to build.");
      expect(privacy).not.toContain("Anthropic");
      env.PRIVACY_AI_HELPER = "";
      privacy = await (await call("/privacy")).text();
      expect(privacy).toContain("reads ideas to decide what to build. To remove yours, empty the box and send");
      expect(privacy).not.toContain("with the help of");
    });
  });

  describe("a preorder follows the Google account", () => {
    const fpOf = (email: string) => fingerprint(ACCOUNT_KEY, email);
    const proKeys = () => [...env.SESSIONS.map.keys()].filter((k) => k.startsWith(PRO_PREFIX));
    const stripe = (id: string, o: { ref?: string | null; status?: string; refunded?: boolean } = {}): StripeCheckout => ({
      id,
      payment_status: o.status ?? "paid",
      client_reference_id: o.ref ?? null,
      payment_intent: { latest_charge: { refunded: !!o.refunded, amount_refunded: o.refunded ? 1900 : 0 } },
    });
    const admin = () => env.SESSIONS as unknown as AdminKV;
    const voteForm = (cookie: string | undefined, choice: string, id?: string) =>
      call("/pro/thanks", { method: "POST", cookie, headers: form, body: new URLSearchParams({ ...(id ? { session_id: id } : {}), choice }).toString() });

    it("pays, shows as preordered in a second browser, and stays through Disconnect and a reconnect", async () => {
      await open();
      const a = await signIn();
      const fp = await fpOf("test@example.com");
      // Viewing the app (the session check) works nothing out and stores nothing.
      expect((await getJson("/api/session", a.cookie)).body.pro.url).toBe(OFFER.PRO_URL);
      expect(JSON.parse([...env.SESSIONS.map.entries()].find(([k]) => k.startsWith("session:"))![1]).acct).toBeUndefined();
      // Continue on the notice works the fingerprint out once and keeps it on that browser's record.
      expect(((await (await start(a.cookie)).json()) as { url: string }).url).toBe(`${OFFER.PRO_URL}?client_reference_id=${fp}`);
      const rec = JSON.parse([...env.SESSIONS.map.entries()].find(([k]) => k.startsWith("session:"))![1]);
      expect(rec.acct).toBe(fp);
      expect([...env.SESSIONS.map.values()].join(" ")).not.toContain("test@example.com");
      // Back from Stripe: the page shows, and the record comes only from Stripe's own answer (the stand-in here is the admin command's sync).
      const thanks = await call(`/pro/thanks?session_id=${ID}`, { cookie: a.cookie });
      expect(thanks.status).toBe(200);
      expect(setCookies(thanks)).toEqual([]);
      expect(proKeys()).toEqual([]);
      expect((await syncLive(admin(), stripe(ID, { ref: fp }))).action).toBe("confirmed");
      expect(proKeys()).toEqual([`${PRO_PREFIX}${fp}`]);
      expect(JSON.parse(env.SESSIONS.map.get(`${PRO_PREFIX}${fp}`)!)).toMatchObject({ s: "paid", ids: [{ h: await sha256hex(ID), m: "live" }] });
      expect(env.SESSIONS.ttl.get(`${PRO_PREFIX}${fp}`)).toBeUndefined();
      expect([...env.SESSIONS.map.values()].join(" ")).not.toContain(ID);
      expect((await voteForm(a.cookie, "ical", ID)).status).toBe(303);
      const done = { url: "/pro/thanks", price: "$19", shipsBy: "February 2027", done: true };
      expect((await getJson("/api/session", a.cookie)).body.pro).toEqual(done);
      // A second browser, same account: signing in finds the account's record and shows "preordered" at once, with no
      // Continue. Continue then points at the thanks page instead of a new checkout. The vote is there without the reference.
      const b = await signIn();
      expect((await getJson("/api/session", b.cookie)).body.pro.done).toBe(true);
      expect(await (await start(b.cookie)).json()).toEqual({ url: "/pro/thanks" });
      expect((await getJson("/api/session", b.cookie)).body.pro).toEqual(done);
      let html = await (await call("/pro/thanks", { cookie: b.cookie })).text();
      expect(html).toContain("Thanks for preordering Pro");
      expect(html).not.toContain('name="session_id"');
      expect(html).toContain('value="ical" aria-pressed="true"');
      // It changes from there, with no reference in the form.
      const r = await voteForm(b.cookie, "calendars");
      expect(r.headers.get("location")).toBe("/pro/thanks?saved=1");
      html = await (await call("/pro/thanks?saved=1", { cookie: b.cookie })).text();
      expect(html).toContain('value="calendars" aria-pressed="true"');
      expect(env.SESSIONS.map.get(`${PAID_POLL_PREFIX}${await sha256hex(ID)}`)).toBe("calendars");
      // Disconnect deletes that browser's session, not the purchase; connecting again shows it again.
      await call("/auth/disconnect", { method: "POST", cookie: a.cookie, headers: { "x-notjust-today": "1", origin: ORIGIN } });
      await call("/auth/disconnect", { method: "POST", cookie: b.cookie, headers: { "x-notjust-today": "1", origin: ORIGIN } });
      expect([...env.SESSIONS.map.keys()].filter((k) => k.startsWith("session:"))).toEqual([]);
      expect(proKeys()).toEqual([`${PRO_PREFIX}${fp}`]);
      const c = await signIn();
      expect(await (await start(c.cookie)).json()).toEqual({ url: "/pro/thanks" });
      expect((await getJson("/api/session", c.cookie)).body.pro).toEqual(done);
      // Thanks page opened twice with the same reference: same record, same vote, no second write.
      const puts = env.SESSIONS.puts;
      await call(`/pro/thanks?session_id=${ID}`, { cookie: c.cookie });
      expect(env.SESSIONS.puts).toBe(puts);
    });

    it("a person who only views the calendar never has a fingerprint worked out or stored", async () => {
      await open();
      const a = await signIn();
      let listCalls = 0;
      const real = fetch;
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        if (new URL(new Request(input, init).url).pathname.includes("/calendarList")) listCalls++;
        return real(input, init);
      });
      // Everything a viewer does: the session check (twice), the calendars, events, a changes poll, the privacy and
      // terms pages, the thanks page with a reference, and a refused start.
      await getJson("/api/session", a.cookie);
      await getJson("/api/session", a.cookie);
      expect((await getJson("/api/calendars", a.cookie)).status).toBe(200);
      expect(listCalls).toBe(1); // the calendar list the app itself asked for, nothing extra for a fingerprint
      await getJson(`/api/events?calendar=primary&from=2026-01-01T00:00:00Z&to=2026-12-31T00:00:00Z`, a.cookie);
      await call("/privacy");
      await call("/terms");
      expect((await call(`/pro/thanks?session_id=${ID}`, { cookie: a.cookie })).status).toBe(200);
      expect((await start(a.cookie, { accepted: false })).status).toBe(400);
      expect((await start(a.cookie, {}, { ...appHeaders, origin: "https://evil.example" })).status).toBe(403);
      expect((await call("/api/pro-start", { cookie: a.cookie })).status).toBe(405);
      expect(proKeys()).toEqual([]);
      expect([...env.SESSIONS.map.values()].some((v) => v.includes("acct"))).toBe(false);
      expect(JSON.parse([...env.SESSIONS.map.entries()].find(([k]) => k.startsWith("session:"))![1]).acct).toBeUndefined();
      // Only the one signed-in request that accepted the notice makes one, and nothing before it did.
      expect(listCalls).toBe(1);
      expect((await start(a.cookie)).status).toBe(200);
      expect(JSON.parse([...env.SESSIONS.map.entries()].find(([k]) => k.startsWith("session:"))![1]).acct).toBe(await fpOf("test@example.com"));
      // Signed out, or with the preorder closed, a start does nothing.
      expect((await start(undefined)).status).toBe(401);
      env.PRO_PREORDER = "off";
      expect((await start(a.cookie)).status).toBe(404);
    });

    it("a forged or borrowed reference writes no record, and the admin command takes an old claim of it off", async () => {
      await open();
      const buyer = await signIn("test@example.com");
      const other = await signIn("other@example.com");
      const fpBuyer = await fpOf("test@example.com");
      const fpOther = await fpOf("other@example.com");
      await start(buyer.cookie);
      await start(other.cookie);
      // The fingerprint is never taken from the browser: not from the address, a form field or a cookie. And the thanks
      // page writes no record at all, whoever opens it: only Stripe's own answer does.
      await call(`/pro/thanks?session_id=${ID}&client_reference_id=${fpBuyer}`, { cookie: `${other.cookie}; acct=${fpBuyer}` });
      expect(proKeys()).toEqual([]);
      // An old `claimed` record (a copy before this change wrote them, for the visitor's own account) is read as no preorder.
      const hID = await sha256hex(ID);
      await env.SESSIONS.put(`${PRO_PREFIX}${fpOther}`, JSON.stringify({ s: "claimed", ids: [{ h: hID, m: "live" }] }), { metadata: { s: "claimed", h: hID.slice(0, 16) } });
      expect((await getJson("/api/session", other.cookie)).body.pro.done).toBeUndefined();
      expect((await getJson("/api/session", buyer.cookie)).body.pro.done).toBeUndefined();
      // Stripe says the payment was the buyer's: the old claim by the other account goes, the buyer's record is written.
      const res = await syncLive(admin(), stripe(ID, { ref: fpBuyer }));
      expect(res).toEqual({ action: "confirmed", reason: "paid", cleared: 1 });
      expect(proKeys()).toEqual([`${PRO_PREFIX}${fpBuyer}`]);
      expect((await getJson("/api/session", other.cookie)).body.pro.done).toBeUndefined();
      expect((await getJson("/api/session", buyer.cookie)).body.pro.done).toBe(true);
      // An old claim of a made-up reference that Stripe doesn't know as paid: taken off.
      const fake = ID.replace("a1B2", "zzzz");
      const hFake = await sha256hex(fake);
      await env.SESSIONS.put(`${PRO_PREFIX}${fpOther}`, JSON.stringify({ s: "claimed", ids: [{ h: hFake, m: "live" }] }), { metadata: { s: "claimed", h: hFake.slice(0, 16) } });
      expect((await syncLive(admin(), stripe(fake, { status: "unpaid" }))).action).toBe("removed");
      expect(proKeys()).toEqual([`${PRO_PREFIX}${fpBuyer}`]);
      // Signed out, the thanks page still takes the vote by a confirmed reference, and writes no record.
      await call(`/pro/thanks?session_id=${ID}`);
      expect(proKeys()).toEqual([`${PRO_PREFIX}${fpBuyer}`]);
    });

    it("a copy with neither STRIPE_READ_KEY nor PRO_LINK_ID has no open preorder: nothing is offered, claimed or written", async () => {
      Object.assign(env, OFFER_NO_STRIPE);
      const a = await signIn();
      expect((await getJson("/api/session", a.cookie)).body).toEqual({ connected: true });
      expect((await start(a.cookie)).status).toBe(404);
      expect((await call(`/pro/thanks?session_id=${ID}`, { cookie: a.cookie })).status).toBe(404);
      expect((await call("/pro/thanks", { cookie: a.cookie })).status).toBe(404);
      expect((await voteForm(a.cookie, "ical", ID)).status).toBe(404);
      expect((await call("/pro/thanks", { method: "POST", cookie: a.cookie, headers: form, body: new URLSearchParams({ session_id: ID, idea: "hello" }).toString() })).status).toBe(404);
      expect(proKeys()).toEqual([]);
      expect([...env.SESSIONS.map.keys()].filter((k) => k.startsWith("poll:pro-") || k.startsWith("pend:") || k.startsWith("gone:"))).toEqual([]);
      expect(JSON.parse([...env.SESSIONS.map.entries()].find(([k]) => k.startsWith("session:"))![1]).proAt).toBeUndefined();
      expect(stripeCalls).toEqual([]);
      // The free question stays open there, as in any copy with no open preorder.
      const app = { "x-notjust-today": "1", origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json" };
      expect((await call("/api/pro-vote", { method: "POST", cookie: a.cookie, headers: app, body: JSON.stringify({ choice: "ical" }) })).status).toBe(200);
    });

    it("a buyer who closed the tab before the thanks page is reconciled from Stripe; a refund removes the record", async () => {
      await open();
      const a = await signIn();
      const fp = await fpOf("test@example.com");
      await start(a.cookie);
      expect((await getJson("/api/session", a.cookie)).body.pro.done).toBeUndefined();
      expect((await syncLive(admin(), stripe(ID, { ref: fp }))).action).toBe("confirmed");
      expect((await getJson("/api/session", a.cookie)).body.pro.done).toBe(true);
      await voteForm(a.cookie, "ical");
      expect(env.SESSIONS.map.get(`${PAID_POLL_PREFIX}${await sha256hex(ID)}`)).toBe("ical");
      // Refunded: the record and its vote are deleted, and the offer is back.
      expect(await syncLive(admin(), stripe(ID, { ref: fp, refunded: true }))).toEqual({ action: "removed", reason: "refunded", cleared: 1 });
      expect(proKeys()).toEqual([]);
      expect(env.SESSIONS.map.has(`${PAID_POLL_PREFIX}${await sha256hex(ID)}`)).toBe(false);
      expect((await getJson("/api/session", a.cookie)).body.pro.url).toBe(OFFER.PRO_URL);
      expect(((await (await start(a.cookie)).json()) as { url: string }).url).toBe(`${OFFER.PRO_URL}?client_reference_id=${fp}`);
    });

    it("sync: a partial refund keeps the payment recorded; partials that add up to the whole remove it", async () => {
      await open();
      const a = await signIn();
      const fp = await fpOf("test@example.com");
      await start(a.cookie);
      const sess = (charge: Record<string, unknown>) => ({ ...stripe(ID, { ref: fp }), payment_intent: { latest_charge: charge } });
      expect((await syncLive(admin(), sess({ refunded: false, amount: 1900, amount_refunded: 0 }))).action).toBe("confirmed");
      expect((await syncLive(admin(), sess({ refunded: false, amount: 1900, amount_refunded: 500 }))).action).not.toBe("removed");
      expect((await getJson("/api/session", a.cookie)).body.pro.done).toBe(true);
      // A contradictory answer (not refunded, yet refunded to the whole amount) changes nothing and says so.
      expect(await syncLive(admin(), sess({ refunded: false, amount: 1900, amount_refunded: 1900 }))).toMatchObject({ action: "nothing", refundUnread: true, cleared: 0 });
      expect(proKeys().length).toBe(1);
      expect(await syncLive(admin(), sess({ refunded: true, amount: 1900, amount_refunded: 1900 }))).toEqual({ action: "removed", reason: "refunded", cleared: 1 });
      expect(proKeys()).toEqual([]);
    });

    it("a payment with no account reference (like the paid-then-refunded test before this change) writes nothing", async () => {
      await open();
      expect(await syncLive(admin(), stripe(ID, { refunded: true }))).toEqual({ action: "nothing", reason: "refunded", cleared: 0 });
      expect(await syncLive(admin(), stripe(ID))).toEqual({ action: "nothing", reason: "no account reference on the payment", cleared: 0, unlinked: true });
      expect(await syncLive(admin(), stripe(ID, { ref: "not-a-fingerprint" }))).toMatchObject({ action: "nothing" });
      expect(proKeys()).toEqual([]);
      await expect(syncLive(admin(), { id: ID, payment_status: "paid", client_reference_id: null, payment_intent: "pi_123" })).rejects.toThrow(/Expand/);
    });

    it("the browser's source accepts the thanks page as the link only when done, and nothing odd", async () => {
      const viaJson = (pro: unknown) => createHttpSource("", (async () => Response.json({ connected: true, pro })) as typeof fetch);
      const ok = viaJson({ url: "/pro/thanks", price: "$1", shipsBy: "x", done: true });
      await ok.isConnected();
      expect(ok.proOffer?.()).toMatchObject({ url: "/pro/thanks", done: true });
      for (const url of ["//evil.example/pro/thanks", "/pro/thanks/../x", "http://evil.example/", ["https://x"]]) {
        const odd = viaJson({ url, price: "$1", shipsBy: "x", done: true });
        await odd.isConnected();
        expect(odd.proOffer?.(), JSON.stringify(url)).toBeNull();
      }
    });
  });

  it("the studio's tally counts live votes, keeps test-mode votes apart, and gives the hashes to match", async () => {
    await open();
    await castVote(ID, "ical");
    await castVote(ID.slice(0, -1) + "Q", "accounts");
    await castVote(ID.replace("cs_live_", "cs_test_"), "calendars");
    const listing = [...env.SESSIONS.map.keys()].map((name) => ({ name, metadata: env.SESSIONS.meta.get(name) }));
    const t = tallyPaid(listing);
    expect({ ...t, hashes: t.hashes.length }).toEqual({ accounts: 1, calendars: 0, ical: 1, total: 2, test: 1, hashes: 2 });
    expect(t.hashes).toContain(await sha256hex(ID));
    expect(tally(listing).total).toBe(0);
  });

  it("the terms and the privacy notice gain the preorder's paragraphs only while it is open", async () => {
    const terms0 = await (await call("/terms")).text();
    const privacy0 = await (await call("/privacy")).text();
    expect(terms0).toContain("If a paid version is offered");
    expect(terms0).toContain("Last updated November 26, 2026");
    expect(privacy0).not.toContain("Stripe");
    await open();
    const terms = await (await call("/terms")).text();
    const privacy = await (await call("/privacy")).text();
    expect(terms).toContain("one payment of $19, made through Stripe");
    expect(terms).toContain("by the end of February 2027");
    expect(terms).toContain("refunded without anyone having to ask");
    expect(terms).toContain("need a US billing address");
    expect(terms).toContain("Last updated December 3, 2026");
    expect(terms).toContain("A preorder belongs to the Google account that was connected when paying");
    expect(terms).not.toContain("If a paid version is offered");
    expect(privacy).toContain("Stripe, the payments processor");
    expect(privacy).toContain("one-way hash of Stripe's checkout reference");
    expect(privacy).toContain("While the preorder is open, the server makes a code from the id of your main calendar, which for a Google account is its email address. It does this when you connect");
    expect(privacy).toContain("The server uses it to check whether the account has preordered, and keeps it with that browser's record only if it has preordered, has a bank payment clearing, or once you press Continue to payment on the preorder notice, which also sends it to Stripe as the order reference.");
    expect(privacy).toContain("while the Pro preorder is open, to find or link a preorder for your account");
    expect(privacy).toContain("it holds no events, event titles or calendar names");
    expect(privacy).toContain("It can't be turned back into the address");
    expect(privacy).toContain("A preorder is linked to your Google account.");
    expect(privacy).toContain("It doesn't sell your Google data. Apart from the code that goes to Stripe, it shares none of it with anyone. It uses your Google data only to show you your own calendar and, while the Pro preorder is open, to find or link a preorder");
    expect(privacy).not.toContain("share it with anyone or use it for anything except");
    expect(privacy).toContain("kept after Disconnect, because together they record a purchase");
    expect(privacy).toContain("Disconnect doesn't delete a preorder's record or its vote");
    expect(privacy).toContain("Last updated December 21, 2026");
    expect(privacy).not.toMatch(/anonymi[sz]/i);
    // With the switch on but no key, both pages read exactly as before the preorder opened.
    Object.assign(env, OFFER, { ACCOUNT_KEY: "" });
    expect(await (await call("/privacy")).text()).toBe(privacy0);
  });
});

// ---------- the pre-launch hardening: read limit, body caps, write budget, client-error logs, /healthz ----------

describe("the Worker's entry module", () => {
  it("exports only its handler: any other export stops the Worker from starting (found by the browser tests' wrangler dev)", async () => {
    const entry = await import("./index");
    expect(Object.keys(entry)).toEqual(["default"]);
  });
});

describe("the read API's rate limit", () => {
  it("lets a normal browser's whole sync through: a first load, then refreshes every 5 minutes for an hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-11-26T12:00:00Z"));
    const { cookie } = await signIn();
    let requests = 0;
    let refused = 0;
    const source = createHttpSource(ORIGIN, async (input, init) => {
      const url = new URL(String(input));
      requests++;
      const res = await call(`${url.pathname}${url.search}`, { ...init, cookie });
      if (res.status === 429) refused++;
      return res;
    });
    let t = Date.now();
    const engine = new SyncEngine(source, { userId: "me" }, memoryStore(), () => t);
    const range = { start: new Date("2027-01-01T08:00:00Z"), end: new Date("2028-01-01T08:00:00Z") };
    await engine.sync(range);
    const firstLoad = requests;
    for (let i = 0; i < 12; i++) {
      t += 5 * 60_000;
      vi.setSystemTime(t);
      await engine.sync(range, { force: true });
    }
    expect(refused).toBe(0);
    // A first load of 7 calendars is one request each plus the list; 30 calendars is about four times that.
    expect(firstLoad * 5).toBeLessThan(READ_LIMIT_PER_MINUTE);
  });

  it("answers 429 with retry-after past the limit, per session, and never on /api/session", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date());
    const a = await signIn("test@example.com");
    const b = await signIn("other@example.com");
    for (let i = 0; i < READ_LIMIT_PER_MINUTE; i++) expect((await call("/api/calendars", { cookie: a.cookie, ip: "10.9.9.9" })).status, `request ${i}`).toBe(200);
    const over = await call("/api/calendars", { cookie: a.cookie });
    expect(over.status).toBe(429);
    expect(over.headers.get("retry-after")).toBe("60");
    expect(((await over.json()) as { error: string }).error).toBe("rate_limited");
    expect((await call("/api/events?calendar=x&from=2026-01-01T00:00:00Z&to=2027-01-01T00:00:00Z", { cookie: a.cookie })).status).toBe(429);
    expect((await call("/api/changes?calendar=x&cursor=y", { cookie: a.cookie })).status).toBe(429);
    expect((await call("/api/session", { cookie: a.cookie })).status).toBe(200);
    expect((await call("/api/calendars", { cookie: b.cookie })).status, "another session is untouched").toBe(200);
    vi.setSystemTime(Date.now() + 61_000);
    expect((await call("/api/calendars", { cookie: a.cookie })).status, "the next minute").toBe(200);
  });

  it("uses the Cloudflare binding when there is one, keyed by session", async () => {
    const keys: string[] = [];
    env.API_LIMITER = { limit: async ({ key }) => (keys.push(key), { success: keys.length < 3 }) };
    const { cookie } = await signIn();
    expect((await call("/api/calendars", { cookie })).status).toBe(200);
    expect((await call("/api/calendars", { cookie })).status).toBe(200);
    expect((await call("/api/calendars", { cookie })).status).toBe(429);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toMatch(/^read:session:/);
  });

  it("is read by the browser as a passing failure, with backoff, never as signed out", async () => {
    const refusing = (status: number) => createHttpSource(ORIGIN, async () => new Response(JSON.stringify({ error: "rate_limited", message: "x" }), { status, headers: { "retry-after": "60" } }));
    const src = refusing(429);
    const session = { userId: "me" };
    const range = { start: new Date("2027-01-01T00:00:00Z"), end: new Date("2027-02-01T00:00:00Z") };
    await expect(src.listCalendars(session)).rejects.toBeInstanceOf(TemporaryFailure);
    await expect(src.loadEvents(session, "c", range)).rejects.toBeInstanceOf(TemporaryFailure);
    await expect(src.changesSince(session, "c", "cur")).rejects.toBeInstanceOf(TemporaryFailure);
    await expect(src.listCalendars(session)).rejects.not.toBeInstanceOf(NotConnected);
    // A 401 is the signed-out answer, and stays one.
    await expect(refusing(401).listCalendars(session)).rejects.toBeInstanceOf(NotConnected);

    // Through the engine: after a good first load, a 429 on the calendars' reads keeps what is held, does not throw, and backs off.
    const { cookie } = await signIn();
    let limited: "no" | "events" | "all" = "no";
    let asked = 0;
    const source = createHttpSource(ORIGIN, async (input, init) => {
      const url = new URL(String(input));
      asked++;
      if (limited === "all" || (limited === "events" && url.pathname !== "/api/calendars")) return new Response("{}", { status: 429, headers: { "retry-after": "60" } });
      return call(`${url.pathname}${url.search}`, { ...init, cookie });
    });
    let t = Date.parse("2026-11-26T12:00:00Z");
    const engine = new SyncEngine(source, { userId: "me" }, memoryStore(), () => t);
    const wide = { start: new Date("2027-01-01T08:00:00Z"), end: new Date("2028-01-01T08:00:00Z") };
    const first = await engine.sync(wide);
    expect(first.held.length).toBeGreaterThan(0);
    limited = "events";
    t += 6 * 60_000;
    const during = await engine.sync(wide, { force: true });
    expect(during.stats.failed).toBeGreaterThan(0);
    expect(during.held).toEqual(first.held);
    const askedDuring = asked;
    t += 1000;
    const again = await engine.sync(wide, { force: true });
    expect(again.stats.failed).toBeGreaterThan(0);
    expect(asked - askedDuring, "inside the backoff only the calendar list is asked").toBe(1);
    // Even the calendar list refused: a temporary failure the app retries on its own timer (App.tsx), not NotConnected; the cache stays.
    limited = "all";
    t += 6 * 60_000;
    await expect(engine.sync(wide, { force: true })).rejects.toBeInstanceOf(TemporaryFailure);
    expect((await engine.cached(wide))?.held).toEqual(first.held);
  });
});

describe("request bodies without a declared length", () => {
  /** A body that streams `chunks` pieces of `size` bytes with no content-length, counting the pieces taken. */
  function chunked(chunks: number, size: number) {
    const state = { pulled: 0, cancelled: false };
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (state.pulled >= chunks) return c.close();
        state.pulled++;
        c.enqueue(new TextEncoder().encode("x".repeat(size)));
      },
      cancel() {
        state.cancelled = true;
      },
    });
    return { state, body };
  }
  const request = (body: ReadableStream<Uint8Array>, headers: Record<string, string>) =>
    new Request(`${ORIGIN}/x`, { method: "POST", body, headers, duplex: "half" } as RequestInit);

  it("readBodyCapped stops reading at the cap and cancels the stream", async () => {
    const { state, body } = chunked(1000, 1000);
    expect(await readBodyCapped(request(body, {}), 4000)).toBeNull();
    expect(state.pulled).toBeLessThan(10);
    expect(state.cancelled).toBe(true);
    const ok = chunked(3, 100);
    expect(await readBodyCapped(request(ok.body, {}), 4000)).toBe("x".repeat(300));
    expect(await readBodyCapped(new Request(`${ORIGIN}/x`, { method: "POST" }), 10)).toBe("");
    expect(await readBodyCapped(new Request(`${ORIGIN}/x`, { method: "POST", body: "hello", headers: { "content-length": "999" } }), 10)).toBeNull();
  });

  it("cuts off an oversized chunked POST to /pro/thanks early, with a 413", async () => {
    await openConfirmed();
    const { state, body } = chunked(5000, 1000);
    const headers = { origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "10.4.4.4" };
    const res = await worker.fetch(request(body, headers), { ...env }, ctx).then(() => null, () => null);
    expect(res).toBeNull(); // the helper above posts to /x; the real request follows
    const real = chunked(5000, 1000);
    const res2 = await worker.fetch(new Request(`${ORIGIN}/pro/thanks`, { method: "POST", body: real.body, headers, duplex: "half" } as RequestInit), env, ctx);
    expect(res2.status).toBe(413);
    expect(real.state.pulled).toBeLessThan(10);
    expect(real.state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThan(5000);
  });

  it("cuts off the other two body readers the same way", async () => {
    await openConfirmed();
    const { cookie } = await signIn();
    const json = { "x-notjust-today": "1", origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json", cookie: cookie! };
    for (const [path, status] of [["/api/pro-start", 400]] as const) {
      const c = chunked(5000, 1000);
      const res = await worker.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", body: c.body, headers: json, duplex: "half" } as RequestInit), env, ctx);
      expect(res.status, path).toBe(status);
      expect(c.state.pulled, path).toBeLessThan(10);
    }
    env.ACCOUNT_KEY = "";
    const v = chunked(5000, 1000);
    const res = await worker.fetch(new Request(`${ORIGIN}/api/pro-vote`, { method: "POST", body: v.body, headers: json, duplex: "half" } as RequestInit), env, ctx);
    expect(res.status).toBe(413);
    expect(v.state.pulled).toBeLessThan(10);
  });

  it("still accepts a normal small chunked form", async () => {
    await openConfirmed();
    const id = "cs_live_a1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXyZa1B2c3D4e5F6g7H8i9J0kLmN";
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(`session_id=${id}&choice=ical`)); c.close(); } });
    const headers = { origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "10.4.4.5" };
    const res = await worker.fetch(new Request(`${ORIGIN}/pro/thanks`, { method: "POST", body, headers, duplex: "half" } as RequestInit), env, ctx);
    expect(res.status).toBe(303);
  });
});

describe("the thanks page's store-write budget", () => {
  const ID = "cs_live_a1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXyZa1B2c3D4e5F6g7H8i9J0kLmN";
  const form = { origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };
  const post = (fields: Record<string, string>, ip: string) => call("/pro/thanks", { method: "POST", headers: form, body: new URLSearchParams({ session_id: ID, ...fields }).toString(), ip });
  const choices = ["accounts", "calendars", "ical"];

  it("skips the write when the stored vote or idea already equals the new one", async () => {
    await openConfirmed();
    expect((await post({ choice: "ical" }, "10.5.0.1")).status).toBe(303);
    const after = env.SESSIONS.puts;
    for (let i = 0; i < 3; i++) expect((await post({ choice: "ical" }, "10.5.0.1")).status).toBe(303);
    expect(env.SESSIONS.puts, "the same vote again writes nothing").toBe(after);
    await post({ idea: "  make it a poster " }, "10.5.0.1");
    const withIdea = env.SESSIONS.puts;
    await post({ idea: "make it a poster" }, "10.5.0.1");
    expect(env.SESSIONS.puts, "the same idea, cleaned, writes nothing").toBe(withIdea);
    const del = vi.spyOn(env.SESSIONS, "delete");
    await post({ idea: "   " }, "10.5.0.1");
    expect(del).toHaveBeenCalledTimes(1);
    await post({ idea: "" }, "10.5.0.1");
    expect(del, "clearing what is not there deletes nothing").toHaveBeenCalledTimes(1);
  });

  it("allows 30 real writes a day from one address, then refuses with a 429, and reads and repeats still work", async () => {
    await openConfirmed();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-10T08:00:00Z"));
    const ip = "10.5.1.1";
    let n = 0;
    const statuses: number[] = [];
    // Real writes, spread over minutes so the 10-a-minute limit is not what stops them: a vote that changes, an idea that changes.
    for (let i = 0; i < THANKS_WRITES_PER_DAY + 3; i++) {
      if (i % 8 === 0) vi.setSystemTime(Date.now() + 61_000);
      const res = i % 2 ? await post({ idea: `idea ${i}` }, ip) : await post({ choice: choices[n++ % choices.length] === env.SESSIONS.map.get(`${PAID_POLL_PREFIX}${await sha256hex(ID)}`) ? choices[n++ % choices.length] : choices[(n - 1) % choices.length] }, ip);
      statuses.push(res.status);
    }
    expect(statuses.slice(0, THANKS_WRITES_PER_DAY).every((x) => x === 303)).toBe(true);
    expect(statuses.slice(THANKS_WRITES_PER_DAY)).toEqual([429, 429, 429]);
    // A repeat of what is stored still goes through (it writes nothing), and so does viewing the page.
    const stored = env.SESSIONS.map.get(`${PAID_POLL_PREFIX}${await sha256hex(ID)}`)!;
    vi.setSystemTime(Date.now() + 61_000);
    expect((await post({ choice: stored }, ip)).status).toBe(303);
    expect((await call(`/pro/thanks?session_id=${ID}`, { ip })).status).toBe(200);
    // Another address is not affected, and the next day starts again.
    expect((await post({ choice: "accounts" }, "10.5.1.2")).status).toBe(303);
    vi.setSystemTime(Date.now() + 24 * 3600_000);
    expect((await post({ idea: "a new day" }, ip)).status).toBe(303);
  });

  it("lets a real buyer vote, change their mind and send an idea several times in a day", async () => {
    await openConfirmed();
    const ip = "10.5.2.1";
    for (const c of ["ical", "calendars", "accounts", "ical"]) expect((await post({ choice: c }, ip)).status).toBe(303);
    for (const t of ["first thought", "a better thought", "a third", ""]) expect((await post({ idea: t }, ip)).status).toBe(303);
  });
});

describe("client errors in the logs, and /healthz", () => {
  it("/favicon.ico answers 204 with no body, so a plain page's icon request logs no client error", async () => {
    logs.length = 0;
    const res = await call("/favicon.ico");
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(logs).toEqual([]);
  });

  it("each sign-in start logs one line with no fields, at most five a minute per instance, then how many were skipped", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2031, 0, 1, 12, 0, 5));
    logs.length = 0;
    for (let i = 0; i < 8; i++) expect((await call("/auth/start")).status).toBe(302);
    const lines = () => logs.map((l) => JSON.parse(l)).filter((l) => l.event === "auth.start");
    expect(lines()).toEqual(Array(5).fill({ level: "info", event: "auth.start" }));
    vi.setSystemTime(Date.UTC(2031, 0, 1, 12, 1, 5));
    await call("/auth/start");
    expect(lines().at(-1)).toEqual({ level: "info", event: "auth.start", skipped_last_minute: 3 });
    // A refused start (the per-address limit) isn't a start.
    logs.length = 0;
    vi.setSystemTime(Date.UTC(2031, 0, 1, 12, 2, 5));
    for (let i = 0; i < 12; i++) await call("/auth/start", { ip: "203.0.113.77" });
    vi.setSystemTime(Date.UTC(2031, 0, 1, 12, 3, 5));
    await call("/auth/start");
    // Ten starts were let through and two refused: five lines, then five skipped (not seven).
    expect(lines().length).toBe(6);
    expect(lines().at(-1)).toEqual({ level: "info", event: "auth.start", skipped_last_minute: 5 });
    expect(logs.join("\n")).not.toContain("203.0.113.77");
  });

  // The sampling counts are per minute and live as long as the module, so each test runs in a minute of its own.
  it("logs a response in the 400 range as its route and status only", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2027-03-01T10:00:00Z"));
    await call("/api/calendars?secret=abc123", { cookie: "__Host-njt_session=nothing-valid-here" });
    await call("/nowhere/with/an/id-1234567890");
    await call("/assets/index-secret1234.js?x=1");
    await call("/api/other-thing/987654", { cookie: "__Host-njt_session=nothing-valid-here" });
    const lines = logs.filter((l) => l.includes("client_error")).map((l) => {
      const { skipped_last_minute: _, ...line } = JSON.parse(l); // a count carried over from an earlier test's flood
      return line;
    });
    expect(lines).toEqual([
      { level: "info", event: "client_error", route: "/api/calendars", status: 401 },
      { level: "info", event: "client_error", route: "other", status: 404 },
      { level: "info", event: "client_error", route: "/assets/*", status: 404 },
      { level: "info", event: "client_error", route: "/api/other", status: 401 },
    ]);
    const all = logs.join("\n");
    for (const bad of ["abc123", "id-1234567890", "secret1234", "987654", "nothing-valid-here", "10.0.0."]) expect(all, bad).not.toContain(bad);
  });

  it("does not log successes or redirects as client errors", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2027-03-01T11:00:00Z"));
    await call("/privacy");
    await call("/robots.txt");
    await call("/", {});
    expect(logs.filter((l) => l.includes("client_error"))).toEqual([]);
  });

  it("samples a flood: five lines a minute for each route and status, then says how many were skipped", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2027-03-01T12:00:00Z"));
    for (let i = 0; i < 50; i++) await call("/nowhere");
    expect(logs.filter((l) => l.includes("client_error"))).toHaveLength(5);
    vi.setSystemTime(Date.now() + 61_000);
    await call("/nowhere");
    const last = JSON.parse(logs.filter((l) => l.includes("client_error")).at(-1)!);
    expect(last).toMatchObject({ route: "other", status: 404, skipped_last_minute: 45 });
  });

  it("answers /healthz with the app name and, when deployed, the short commit; no store, no secret", async () => {
    env.SESSIONS = new Proxy(env.SESSIONS, { get: (_t, k) => { throw new Error(`the store was touched (${String(k)})`); } }) as typeof env.SESSIONS;
    const res = await call("/healthz");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe(`${APP_NAME} ok\n`);
    env.COMMIT = "a1b2c3d4e5f6";
    expect(await (await call("/healthz")).text()).toBe(`${APP_NAME} ok a1b2c3d4e5f6\n`);
    env.COMMIT = "not a hash; <script>";
    expect(await (await call("/healthz")).text()).toBe(`${APP_NAME} ok\n`);
    expect((await call("/healthz", { method: "HEAD" })).status).toBe(200);
    expect(logs.filter((l) => l.includes("client_error"))).toEqual([]);
  });

  it("an unhandled failure is an error-level line (console.error, which Cloudflare's error detection reads) with the route only", async () => {
    const a = await signIn();
    const errors: string[] = [];
    vi.mocked(console.error).mockImplementation((...x: unknown[]) => void errors.push(x.join(" ")));
    env.SESSIONS.get = async () => {
      throw new Error("the store broke");
    };
    const res = await call("/api/calendars", { cookie: a.cookie });
    expect(res.status).toBe(500);
    expect(errors.map((l) => JSON.parse(l))).toEqual([{ level: "error", event: "unhandled", route: "/api/calendars", name: "Error" }]);
  });
});

// ---------- the Worker asks Stripe (STRIPE_READ_KEY), looks up Pro at sign-in, and the key check ----------

describe("Stripe confirms the preorder (STRIPE_READ_KEY, PRO_LINK_ID)", () => {
  const ID = "cs_live_a1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXyZa1B2c3D4e5F6g7H8i9J0kLmN";
  const KEY = "rk_live_stubkey0123456789abcdef";
  const LINK = "plink_1StubLink0123456789";
  const PI = "pi_3StubPaymentIntent0001";
  const form = { origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };
  const appHeaders = { "x-notjust-today": "1", origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json" };
  const DAY = 24 * 3600 * 1000;
  const sessions = new Map<string, Record<string, unknown>>();
  const intents = new Map<string, Record<string, unknown>>();
  const CH = "ch_3StubCharge0000000001";
  // What GET /v1/disputes answers: a status code and, for 200, the disputes on the charge.
  let disputeAnswer: { status: number; data?: { status: string }[] };
  const disputeCalls = () => stripeCalls.filter((c) => c.url.includes("/v1/disputes"));
  const disputedCharge = { id: CH, object: "charge", refunded: false, amount_refunded: 0, disputed: true };
  const fpOf = (email: string) => fingerprint(ACCOUNT_KEY, email);
  const keysWith = (prefix: string) => [...env.SESSIONS.map.keys()].filter((k) => k.startsWith(prefix));
  const proKeys = () => keysWith(PRO_PREFIX);
  const okKeys = () => keysWith(OK_PREFIX);
  const paidKeysIn = () => keysWith(PAID_POLL_PREFIX);
  const open2 = () => Object.assign(env, OFFER);
  const verified = () => Object.assign(env, OFFER, { STRIPE_READ_KEY: KEY, PRO_LINK_ID: LINK });
  const start = (cookie: string | undefined) => call("/api/pro-start", { method: "POST", cookie, headers: appHeaders, body: JSON.stringify({ accepted: true }) });
  const thanks = (id: string, cookie?: string) => call(`/pro/thanks?session_id=${id}`, { cookie });
  const post = (fields: Record<string, string>, cookie?: string) => call("/pro/thanks", { method: "POST", cookie, headers: form, body: new URLSearchParams(fields).toString() });
  const sessionRec = () => JSON.parse([...env.SESSIONS.map.entries()].find(([k]) => k.startsWith("session:"))![1]);
  const paidSession = (id: string, fp: string, over: Record<string, unknown> = {}) => ({
    id,
    object: "checkout.session",
    livemode: id.startsWith("cs_live_"),
    mode: "payment",
    payment_status: "paid",
    payment_link: LINK,
    client_reference_id: fp,
    payment_intent: { id: PI, object: "payment_intent", latest_charge: { object: "charge", refunded: false, amount_refunded: 0 } },
    ...over,
  });
  const piCalls = () => stripeCalls.filter((c) => c.url.includes("/payment_intents/"));

  beforeEach(() => {
    sessions.clear();
    intents.clear();
    disputeAnswer = { status: 200, data: [] };
    stripeHandler = async (req) => {
      const u = new URL(req.url);
      if (req.headers.get("authorization") !== `Bearer ${KEY}`) return Response.json({ error: { message: "Invalid API Key provided" } }, { status: 401 });
      if (u.pathname === "/v1/disputes") {
        expect(u.searchParams.get("charge")).toBe(CH);
        if (disputeAnswer.status !== 200) return Response.json({ error: { message: "The provided key does not have the required permissions" } }, { status: disputeAnswer.status });
        return Response.json({ object: "list", data: (disputeAnswer.data ?? []).map((d, i) => ({ id: `du_${i}`, object: "dispute", charge: CH, ...d })), has_more: false });
      }
      const s = /^\/v1\/checkout\/sessions\/(.+)$/.exec(u.pathname);
      if (s) {
        expect(u.searchParams.getAll("expand[]")).toEqual(["payment_intent.latest_charge"]);
        const found = sessions.get(decodeURIComponent(s[1]));
        return found ? Response.json(found) : Response.json({ error: { code: "resource_missing" } }, { status: 404 });
      }
      const p = /^\/v1\/payment_intents\/(.+)$/.exec(u.pathname);
      if (p) {
        expect(u.searchParams.getAll("expand[]")).toEqual(["latest_charge"]);
        const found = intents.get(decodeURIComponent(p[1]));
        return found ? Response.json(found) : Response.json({ error: { code: "resource_missing" } }, { status: 404 });
      }
      return new Response("nope", { status: 404 });
    };
  });

  it("writes a paid record for the account Stripe names, once, and the app shows it at once", async () => {
    verified();
    const a = await signIn();
    const fp = await fpOf("test@example.com");
    const url = ((await (await start(a.cookie)).json()) as { url: string }).url;
    expect(url).toBe(`${OFFER.PRO_URL}?client_reference_id=${fp}`);
    // The old two-hour marker is not used when Stripe can be asked.
    expect(sessionRec().proAt).toBeUndefined();
    sessions.set(ID, paidSession(ID, fp));
    const res = await thanks(ID, a.cookie);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Thanks for preordering Pro");
    const h = await sha256hex(ID);
    expect(proKeys()).toEqual([`${PRO_PREFIX}${fp}`]);
    const rec = JSON.parse(env.SESSIONS.map.get(`${PRO_PREFIX}${fp}`)!);
    expect(rec).toMatchObject({ s: "paid", ids: [{ h, m: "live", pi: PI }] });
    expect(env.SESSIONS.ttl.get(`${PRO_PREFIX}${fp}`)).toBeUndefined();
    expect(okKeys()).toEqual([`${OK_PREFIX}${h}`]);
    expect(env.SESSIONS.ttl.get(`${OK_PREFIX}${h}`)).toBe(POLL_TTL_S);
    expect([...env.SESSIONS.map.values()].join(" ")).not.toContain(ID);
    expect((await getJson("/api/session", a.cookie)).body.pro).toEqual({ url: "/pro/thanks", price: "$19", shipsBy: "February 2027", done: true });
    // One question to Stripe, with the key and a timeout; later views and votes ask nothing.
    expect(stripeCalls.length).toBe(1);
    expect(stripeCalls[0].authorization).toBe(`Bearer ${KEY}`);
    expect(stripeCalls[0].url).toContain(`/v1/checkout/sessions/${ID}`);
    expect(stripeCalls[0].signal).toBeTruthy();
    expect((await thanks(ID, a.cookie)).status).toBe(200);
    expect((await post({ session_id: ID, choice: "ical" }, a.cookie)).status).toBe(303);
    expect(env.SESSIONS.map.get(`${PAID_POLL_PREFIX}${h}`)).toBe("ical");
    expect(stripeCalls.length).toBe(1);
  });

  it("takes the account from Stripe, never from the browser, so a buyer who returns in another browser still gets the record", async () => {
    verified();
    const buyer = await fpOf("test@example.com");
    const otherFp = await fpOf("other@example.com");
    sessions.set(ID, paidSession(ID, buyer));
    const other = await signIn("other@example.com");
    await start(other.cookie);
    // Someone else's session opens the link: the record is the payer's, and this account gets nothing.
    expect((await thanks(ID, other.cookie)).status).toBe(200);
    expect(proKeys()).toEqual([`${PRO_PREFIX}${buyer}`]);
    expect((await getJson("/api/session", other.cookie)).body.pro.done).toBeUndefined();
    const later = await signIn("test@example.com");
    expect((await getJson("/api/session", later.cookie)).body.pro.done).toBe(true);
    // A reference taken from the address or a cookie changes nothing.
    const second = ID.replace("a1B2", "zzzz");
    sessions.set(second, paidSession(second, buyer));
    await call(`/pro/thanks?session_id=${second}&client_reference_id=${otherFp}`, { cookie: `${other.cookie}; acct=${otherFp}` });
    expect(proKeys()).toEqual([`${PRO_PREFIX}${buyer}`]);
    expect(JSON.parse(env.SESSIONS.map.get(`${PRO_PREFIX}${buyer}`)!).ids.length).toBe(2);
  });

  it("a signed-out buyer who paid gets the record, found at their next sign-in", async () => {
    verified();
    const fp = await fpOf("test@example.com");
    sessions.set(ID, paidSession(ID, fp));
    expect((await thanks(ID)).status).toBe(200);
    expect(proKeys()).toEqual([`${PRO_PREFIX}${fp}`]);
    const a = await signIn();
    expect(sessionRec().acct).toBe(fp);
    expect((await getJson("/api/session", a.cookie)).body.pro.done).toBe(true);
  });

  describe("what is not a preorder: the missing-reference page, nothing written", () => {
    const cases: [string, (fp: string) => Record<string, unknown> | null][] = [
      ["a made-up id (Stripe says 404)", () => null],
      ["unpaid", (fp) => paidSession(ID, fp, { payment_status: "unpaid" })],
      ["no payment required (a full discount)", (fp) => paidSession(ID, fp, { status: "complete", payment_status: "no_payment_required", payment_intent: null })],
      ["a bank payment still clearing, from another link", (fp) => paidSession(ID, fp, { status: "complete", payment_status: "unpaid", payment_link: "plink_1SomeOtherLink000000" })],
      ["a payment from another link", (fp) => paidSession(ID, fp, { payment_link: "plink_1SomeOtherLink000000" })],
      ["no link at all", (fp) => paidSession(ID, fp, { payment_link: null })],
      ["a subscription", (fp) => paidSession(ID, fp, { mode: "subscription" })],
      ["a test-mode payment under a live id", (fp) => paidSession(ID, fp, { livemode: false })],
    ];
    for (const [name, make] of cases) {
      it(name, async () => {
        verified();
        const a = await signIn();
        const fp = await fpOf("test@example.com");
        await start(a.cookie);
        const answer = make(fp);
        if (answer) sessions.set(ID, answer);
        const res = await thanks(ID, a.cookie);
        expect(res.status).toBe(400);
        expect(await res.text()).toContain("missing its preorder reference");
        expect(proKeys()).toEqual([]);
        expect(okKeys()).toEqual([]);
        expect(paidKeysIn()).toEqual([]);
        expect((await getJson("/api/session", a.cookie)).body.pro.done).toBeUndefined();
        // And nothing it could vote or write an idea under.
        expect((await post({ session_id: ID, choice: "ical" }, a.cookie)).status).toBe(400);
        expect((await post({ session_id: ID, idea: "a thing" }, a.cookie)).status).toBe(400);
        expect(paidKeysIn()).toEqual([]);
        expect(keysWith(IDEA_PREFIX)).toEqual([]);
      });
    }

    // A refunded checkout isn't a preorder either, and its old link says so in its own words (not "missing its reference").
    const refundedCases: [string, (fp: string) => Record<string, unknown>][] = [
      ["refunded in full", (fp) => paidSession(ID, fp, { payment_intent: { id: PI, latest_charge: { object: "charge", refunded: true, amount_refunded: 1900 } } })],
      ["refunded in two partials that add up to the whole", (fp) => paidSession(ID, fp, { payment_intent: { id: PI, latest_charge: { object: "charge", refunded: true, amount: 1900, amount_refunded: 1900 } } })],
      ["no account reference, refunded", (fp) => paidSession(ID, fp, { client_reference_id: null, payment_intent: { id: PI, latest_charge: { object: "charge", refunded: true, amount_refunded: 1900 } } })],
      ["its dispute lost", (fp) => paidSession(ID, fp, { payment_intent: { id: PI, latest_charge: disputedCharge } })],
    ];
    for (const [name, make] of refundedCases) {
      it(`${name}: the refunded page, on the link and on a vote or idea sent from it; nothing written`, async () => {
        verified();
        disputeAnswer = { status: 200, data: [{ status: "lost" }] };
        const a = await signIn();
        const fp = await fpOf("test@example.com");
        await start(a.cookie);
        sessions.set(ID, make(fp));
        // Signed in to an account left with nothing: the page offers a new preorder. Signed out, it can't know, so it doesn't.
        for (const [res, again] of [
          [await thanks(ID, a.cookie), true],
          [await thanks(ID), false],
          [await post({ session_id: ID, choice: "ical" }, a.cookie), true],
          [await post({ session_id: ID, idea: "a thing" }), false],
        ] as const) {
          expect(res.status).toBe(200);
          expect(res.headers.get("cache-control")).toBe("no-store");
          const html = await res.text();
          expect(html).toContain("<h1>This payment was refunded</h1>");
          expect(html).toContain(again ? "<p>It no longer counts as a Pro preorder. You can preorder again from Not Just Today. Questions? Write to " : "<p>It no longer counts as a Pro preorder. Questions? Write to ");
          expect(html).not.toContain("missing its preorder reference");
        }
        expect(proKeys()).toEqual([]);
        expect(okKeys()).toEqual([]);
        expect(paidKeysIn()).toEqual([]);
        expect(keysWith(IDEA_PREFIX)).toEqual([]);
        expect((await getJson("/api/session", a.cookie)).body.pro.done).toBeUndefined();
      });
    }

    it("paid twice, the duplicate refunded: its old link speaks of that payment only, never says the account lost Pro, and offers no new preorder", async () => {
      verified();
      const a = await signIn();
      const fp = await fpOf("test@example.com");
      await start(a.cookie);
      const PI2 = "pi_3StubPaymentIntent0002";
      const ID2 = ID.replace("a1B2", "d6T7");
      sessions.set(ID, paidSession(ID, fp));
      sessions.set(ID2, paidSession(ID2, fp, { payment_intent: { id: PI2, object: "payment_intent", latest_charge: { object: "charge", refunded: false, amount_refunded: 0 } } }));
      expect((await thanks(ID, a.cookie)).status).toBe(200);
      expect((await thanks(ID2, a.cookie)).status).toBe(200);
      // The second payment is refunded (the webhook takes it off), then its link is opened, signed in or out.
      sessions.set(ID2, paidSession(ID2, fp, { payment_intent: { id: PI2, object: "payment_intent", latest_charge: { object: "charge", refunded: true, amount_refunded: 1900 } } }));
      await removePayment(env, fp, await sha256hex(ID2));
      for (const cookie of [a.cookie, undefined]) {
        const html = await (await thanks(ID2, cookie)).text();
        expect(html).toContain("<h1>This payment was refunded</h1>");
        expect(html).toContain("<p>It no longer counts as a Pro preorder. Questions? Write to ");
        expect(html).not.toContain("preorder again");
      }
      // The account keeps Pro through the first payment.
      expect(JSON.parse(env.SESSIONS.map.get(`${PRO_PREFIX}${fp}`)!).ids.map((i: { pi: string }) => i.pi)).toEqual([PI]);
      expect((await getJson("/api/session", a.cookie)).body.pro.done).toBe(true);
    });

    it("an account that paid again in the last 10 minutes isn't told it can preorder again on a refunded payment's link", async () => {
      verified();
      const a = await signIn();
      const fp = await fpOf("test@example.com");
      await start(a.cookie);
      sessions.set(ID, paidSession(ID, fp, { payment_intent: { id: PI, latest_charge: { object: "charge", refunded: true, amount_refunded: 1900 } } }));
      expect(await (await thanks(ID, a.cookie)).text()).toContain("You can preorder again");
      // A payment noted on this session just now, whose record doesn't read as there yet.
      env.SESSIONS.map.set(
        [...env.SESSIONS.map.keys()].find((k) => k.startsWith("session:"))!,
        JSON.stringify({ ...sessionRec(), paidAt: Math.floor(Date.now() / 1000) }),
      );
      const html = await (await thanks(ID, a.cookie)).text();
      expect(html).toContain("<h1>This payment was refunded</h1>");
      expect(html).not.toContain("preorder again");
    });

    it("a test-mode id: refused with a live key, accepted with a test key", async () => {
      verified();
      const tid = ID.replace("cs_live_", "cs_test_");
      const fp = await fpOf("test@example.com");
      sessions.set(tid, paidSession(tid, fp));
      expect((await thanks(tid)).status).toBe(400);
      expect(proKeys()).toEqual([]);
      env.STRIPE_READ_KEY = "rk_test_stubkey0123456789abcdef";
      stripeHandler = async () => Response.json(sessions.get(tid));
      expect((await thanks(tid)).status).toBe(200);
      expect(JSON.parse(env.SESSIONS.map.get(`${PRO_PREFIX}${fp}`)!).ids[0].m).toBe("test");
    });
  });

  it("X2: a paid checkout with no account reference gets its own page and one log line with no ids; nothing is written", async () => {
    verified();
    for (const ref of [null, "someone@example.com"]) {
      logs.length = 0;
      sessions.set(ID, paidSession(ID, "", { client_reference_id: ref }));
      const res = await thanks(ID);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const html = await res.text();
      expect(html).toContain("<h1>Your payment went through</h1>");
      expect(html).toContain("Your payment is safe, but we couldn&#39;t link this preorder to a Google account. Write to ");
      expect(html).toContain("we&#39;ll sort it out.");
      expect(proKeys()).toEqual([]);
      expect(okKeys()).toEqual([]);
      expect(logs.map((l) => JSON.parse(l))).toEqual([{ level: "error", event: "pro.paid_unlinked", status: 200 }]);
    }
  });

  it("pro.paid_unlinked is throttled per checkout: a buyer reloading the page can't repeat it without end, and another checkout still logs", async () => {
    verified();
    const one = ID.slice(0, -2) + "Q1";
    const two = ID.slice(0, -2) + "Q2";
    sessions.set(one, paidSession(one, "", { client_reference_id: null }));
    sessions.set(two, paidSession(two, "", { client_reference_id: null }));
    // All inside one minute of the throttle's clock.
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start - (start % 60_000) + 1000);
    logs.length = 0;
    for (let i = 0; i < 12; i++) expect((await thanks(one)).status).toBe(200);
    expect((await thanks(two)).status).toBe(200);
    clock.mockRestore();
    const lines = logs.map((l) => JSON.parse(l)).filter((l) => l.event === "pro.paid_unlinked");
    expect(lines.length).toBe(6);
    expect(lines.every((l) => l.level === "error" && Object.keys(l).join() === "level,event,status")).toBe(true);
  });

  it("N2: a payment recorded from the thanks page logs one line, with no ids", async () => {
    verified();
    const a = await signIn();
    const fp = await fpOf("test@example.com");
    sessions.set(ID, paidSession(ID, fp));
    logs.length = 0;
    expect((await thanks(ID, a.cookie)).status).toBe(200);
    expect(logs.map((l) => JSON.parse(l))).toEqual([{ level: "info", event: "pro.recorded" }]);
    // Seen again: already recorded, so no second line and no second question to Stripe.
    const asked = stripeCalls.length;
    logs.length = 0;
    expect((await thanks(ID, a.cookie)).status).toBe(200);
    expect(stripeCalls.length).toBe(asked);
    expect(logs).toEqual([]);
  });

  it("X7: after a deletion request, the buyer's old thanks link writes nothing back and doesn't ask Stripe", async () => {
    verified();
    const a = await signIn();
    const fp = await fpOf("test@example.com");
    sessions.set(ID, paidSession(ID, fp));
    expect((await thanks(ID, a.cookie)).status).toBe(200);
    expect(proKeys()).toEqual([`${PRO_PREFIX}${fp}`]);
    expect(await deleteAccountData(env.SESSIONS as unknown as AdminKV, fp, [], { unlistedOk: true })).toBe(1);
    expect(proKeys()).toEqual([]);
    const asked = stripeCalls.length;
    const res = await thanks(ID, a.cookie);
    expect(res.status).toBe(400);
    expect(stripeCalls.length).toBe(asked);
    expect(proKeys()).toEqual([]);
    expect(okKeys()).toEqual([]);
    expect([...env.SESSIONS.map.keys()].filter((k) => k.startsWith("gone:"))).toEqual([`gone:${await sha256hex(ID)}`]);
    // A vote or an idea under it is refused too.
    expect((await post({ session_id: ID, choice: "ical" }, a.cookie)).status).toBe(400);
    expect(paidKeysIn()).toEqual([]);
  });

  describe("a vote or idea sent for an id with no marker yet: the fallback asks Stripe once", () => {
    const refusedEverything = () => {
      expect(proKeys()).toEqual([]);
      expect(okKeys()).toEqual([]);
      expect(paidKeysIn()).toEqual([]);
      expect(keysWith(IDEA_PREFIX)).toEqual([]);
    };

    it("deleted on request: the missing-reference page, Stripe not asked, nothing written", async () => {
      verified();
      const fp = await fpOf("test@example.com");
      sessions.set(ID, paidSession(ID, fp));
      await env.SESSIONS.put(`gone:${await sha256hex(ID)}`, "1");
      for (const fields of [{ session_id: ID, choice: "ical" }, { session_id: ID, idea: "a thing" }] as Record<string, string>[]) {
        const res = await post(fields);
        expect(res.status).toBe(400);
        expect(await res.text()).toContain("missing its preorder reference");
      }
      expect(stripeCalls.length).toBe(0);
      refusedEverything();
    });

    it("a bank payment that failed: the missing-reference page, nothing written", async () => {
      verified();
      const fp = await fpOf("test@example.com");
      sessions.set(ID, paidSession(ID, fp, { status: "complete", payment_status: "unpaid", payment_intent: { id: PI, object: "payment_intent", status: "requires_payment_method", latest_charge: null } }));
      for (const fields of [{ session_id: ID, choice: "ical" }, { session_id: ID, idea: "a thing" }] as Record<string, string>[]) expect((await post(fields)).status).toBe(400);
      refusedEverything();
    });

    it("the store refuses the record's write: the 'couldn't confirm' page (503) and one line, and the vote isn't taken", async () => {
      verified();
      const fp = await fpOf("test@example.com");
      sessions.set(ID, paidSession(ID, fp));
      const put = env.SESSIONS.put.bind(env.SESSIONS);
      env.SESSIONS.put = async (k: string, v: string, o?: Parameters<typeof put>[2]) => {
        if (k.startsWith(PRO_PREFIX)) throw new Error("KV PUT failed: 429 Too Many Requests");
        return put(k, v, o);
      };
      logs.length = 0;
      const res = await post({ session_id: ID, choice: "ical" });
      expect(res.status).toBe(503);
      expect(await res.text()).toContain("Couldn&#39;t confirm your payment yet");
      expect(logs.map((l) => JSON.parse(l)).filter((l) => l.event.startsWith("pro."))).toEqual([{ level: "warn", event: "pro.store_unavailable" }]);
      refusedEverything();
    });
  });

  describe("a bank payment that hasn't cleared (the pending record)", () => {
    const MIN = 60 * 1000;
    const pendKeys = () => keysWith(PENDING_PREFIX);
    const sessionCalls = () => stripeCalls.filter((c) => c.url.includes("/v1/checkout/sessions/"));
    /** A completed checkout whose bank payment is still clearing (or, with another PaymentIntent status, failed). */
    const bank = (id: string, fp: string | null, piStatus = "processing", over: Record<string, unknown> = {}) =>
      paidSession(id, fp ?? "", { status: "complete", payment_status: "unpaid", client_reference_id: fp, payment_intent: { id: PI, object: "payment_intent", status: piStatus, latest_charge: null }, ...over });
    const pendingOffer = { url: "/pro/thanks", price: "$19", shipsBy: "February 2027", pending: true };
    const PENDING_TEXT = "Bank payments take a few business days to clear, and there&#39;s nothing more you need to do.";
    const FAILED_TITLE = "Your payment didn&#39;t go through";
    const FAILED_BODY = "Your bank payment didn&#39;t go through, and nothing was charged. You can preorder again from Not Just Today.";
    /** A buyer who pressed Continue and paid by bank: the thanks page has written the pending record. */
    const paidByBank = async () => {
      verified();
      vi.useFakeTimers({ toFake: ["Date"] });
      const a = await signIn();
      const fp = await fpOf("test@example.com");
      await start(a.cookie);
      sessions.set(ID, bank(ID, fp));
      const res = await thanks(ID, a.cookie);
      return { a, fp, res, h: await sha256hex(ID), session: async () => (await getJson("/api/session", a.cookie)).body.pro };
    };

    it("the thanks page writes a pending record for the account Stripe names, and says nothing more is needed", async () => {
      const t0 = Math.floor(Date.now() / 1000);
      const { fp, res, h } = await paidByBank();
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const body = await res.text();
      expect(body).toContain("<h1>Thanks. Your payment is on its way</h1>");
      expect(body).toContain(PENDING_TEXT);
      expect(body).toContain("shows &quot;Preorder pending&quot;, and &quot;Pro preordered&quot; once it clears. Pro is set to ship by the end of February 2027.");
      expect(body).toContain("Questions? Write to ");
      expect(body).not.toContain("Bookmark");
      expect(body).not.toContain(ID);
      // The record: the checkout id, its mode, its end and the time Stripe was asked; nothing else. It ends on its own.
      expect(pendKeys()).toEqual([`${PENDING_PREFIX}${fp}`]);
      const rec = JSON.parse(env.SESSIONS.map.get(`${PENDING_PREFIX}${fp}`)!);
      expect(Object.keys(rec).sort()).toEqual(["cs", "exp", "m", "v"]);
      expect(rec.cs).toBe(ID);
      expect(rec.m).toBe("live");
      expect(rec.exp - t0).toBeGreaterThanOrEqual(PENDING_TTL_S);
      expect(rec.exp - t0).toBeLessThan(PENDING_TTL_S + 60);
      expect(PENDING_TTL_S).toBe(14 * 24 * 3600);
      expect(env.SESSIONS.expires.get(`${PENDING_PREFIX}${fp}`)).toBe(rec.exp);
      expect(env.SESSIONS.meta.get(`${PENDING_PREFIX}${fp}`)).toEqual({ h: h.slice(0, 16) });
      // Never a preorder: no paid record, no marker, no vote, no idea.
      expect(proKeys()).toEqual([]);
      expect(okKeys()).toEqual([]);
      expect(logs.filter((l) => l.includes("pro.pending")).map((l) => JSON.parse(l))).toEqual([{ level: "info", event: "pro.pending" }]);
      // Opened again: Stripe is asked again (no marker), but the record isn't written again and its end doesn't move.
      vi.setSystemTime(Date.now() + 60 * MIN);
      const puts = env.SESSIONS.puts;
      expect((await thanks(ID)).status).toBe(200);
      expect(env.SESSIONS.puts).toBe(puts);
      expect(JSON.parse(env.SESSIONS.map.get(`${PENDING_PREFIX}${fp}`)!).exp).toBe(rec.exp);
    });

    it("pending never gives Pro: no vote, no idea, no thanks page with forms, nothing the studio counts as paid", async () => {
      const { a, h } = await paidByBank();
      expect((await post({ session_id: ID, choice: "ical" }, a.cookie)).status).toBe(400);
      expect((await post({ session_id: ID, idea: "a poster" }, a.cookie)).status).toBe(400);
      expect((await post({ choice: "ical" }, a.cookie)).status).toBe(400);
      expect(paidKeysIn()).toEqual([]);
      expect(keysWith(IDEA_PREFIX)).toEqual([]);
      const own = await call("/pro/thanks", { cookie: a.cookie });
      expect(own.status).toBe(200);
      const html = await own.text();
      expect(html).toContain(PENDING_TEXT);
      expect(html).not.toContain("<form");
      expect(html).not.toContain("Thanks for preordering Pro");
      const pro = (await getJson("/api/session", a.cookie)).body.pro;
      expect(pro).toEqual(pendingOffer);
      expect(pro.done).toBeUndefined();
      const kv = env.SESSIONS as unknown as AdminKV;
      expect((await paidHashes(kv)).has(h)).toBe(false);
    });

    it("every browser on the account shows it as pending, and none can start a second checkout", async () => {
      const { a, fp, session } = await paidByBank();
      expect(await session()).toEqual(pendingOffer);
      expect(await (await start(a.cookie)).json()).toEqual({ url: "/pro/thanks" });
      // Another browser, signed in afresh: the sign-in lookup finds the pending record.
      const b = await signIn();
      const recs = [...env.SESSIONS.map.entries()].filter(([k]) => k.startsWith("session:")).map(([, v]) => JSON.parse(v));
      expect(recs.length).toBe(2);
      expect(recs.every((r) => r.acct === fp)).toBe(true);
      expect((await getJson("/api/session", b.cookie)).body.pro).toEqual(pendingOffer);
      const again = await start(b.cookie);
      expect(again.status).toBe(200);
      expect(JSON.stringify(await again.json())).not.toContain(OFFER.PRO_URL);
      // Another account isn't touched.
      const c = await signIn("other@example.com");
      expect((await getJson("/api/session", c.cookie)).body.pro.url).toBe(OFFER.PRO_URL);
      expect(((await (await start(c.cookie)).json()) as { url: string }).url).toContain("client_reference_id=");
    });

    it("clears through the same write as a paid thanks visit, asking Stripe at most every ten minutes", async () => {
      const { fp, h, session } = await paidByBank();
      const asked = sessionCalls().length;
      // Stripe was just asked by the thanks page: not again within ten minutes, however often the app loads.
      for (let i = 0; i < 3; i++) expect(await session()).toEqual(pendingOffer);
      expect(sessionCalls().length).toBe(asked);
      // Ten minutes on, still unpaid: one question, still pending, only the time of the check changes.
      const before = JSON.parse(env.SESSIONS.map.get(`${PENDING_PREFIX}${fp}`)!);
      vi.setSystemTime(Date.now() + 11 * MIN);
      expect(await session()).toEqual(pendingOffer);
      expect(await session()).toEqual(pendingOffer);
      expect(sessionCalls().length).toBe(asked + 1);
      const after = JSON.parse(env.SESSIONS.map.get(`${PENDING_PREFIX}${fp}`)!);
      // The check's time is a key of its own; the pending record is never rewritten.
      expect(after).toEqual(before);
      expect(env.SESSIONS.map.get(`${PENDING_CHECKED_PREFIX}${fp}`)).toBe("1");
      expect(env.SESSIONS.expires.get(`${PENDING_PREFIX}${fp}`)).toBe(before.exp);
      // It clears.
      sessions.set(ID, paidSession(ID, fp, { status: "complete" }));
      vi.setSystemTime(Date.now() + 11 * MIN);
      logs.length = 0;
      expect(await session()).toEqual({ url: "/pro/thanks", price: "$19", shipsBy: "February 2027", done: true });
      expect(sessionCalls().length).toBe(asked + 2);
      expect(JSON.parse(env.SESSIONS.map.get(`${PRO_PREFIX}${fp}`)!)).toMatchObject({ s: "paid", ids: [{ h, m: "live", pi: PI }] });
      expect(okKeys()).toEqual([`${OK_PREFIX}${h}`]);
      expect(pendKeys()).toEqual([]);
      expect(logs.map((l) => JSON.parse(l))).toEqual([{ level: "info", event: "pro.recorded" }]);
      // Now a preorder like any other: the vote, and the old thanks link with no question to Stripe.
      expect((await post({ session_id: ID, choice: "ical" })).status).toBe(303);
      expect((await thanks(ID)).status).toBe(200);
      expect(sessionCalls().length).toBe(asked + 2);
    });

    it("the buyer's own thanks link, opened after the payment clears, records it and removes the pending record", async () => {
      const { a, fp } = await paidByBank();
      sessions.set(ID, paidSession(ID, fp, { status: "complete" }));
      expect((await thanks(ID, a.cookie)).status).toBe(200);
      expect(JSON.parse(env.SESSIONS.map.get(`${PRO_PREFIX}${fp}`)!).s).toBe("paid");
      expect(pendKeys()).toEqual([]);
      expect((await getJson("/api/session", a.cookie)).body.pro.done).toBe(true);
    });

    it("clearing checks the payment like a thanks visit: another link or a 404 records nothing and removes nothing (a refund or a lost dispute removes the pending record, below)", async () => {
      const answers: [string, (fp: string) => Record<string, unknown> | null, () => void][] = [
        ["another link", (fp) => paidSession(ID, fp, { status: "complete", payment_link: "plink_1SomeOtherLink000000" }), () => {}],
        ["Stripe has no such checkout (404)", () => null, () => {}],
      ];
      for (const [name, make, also] of answers) {
        env.SESSIONS = memoryKV();
        const { fp, session } = await paidByBank();
        const answer = make(fp);
        if (answer) sessions.set(ID, answer);
        else sessions.delete(ID);
        also();
        vi.setSystemTime(Date.now() + 11 * MIN);
        expect(await session(), name).toEqual(pendingOffer);
        expect(proKeys(), name).toEqual([]);
        expect(okKeys(), name).toEqual([]);
        expect(pendKeys(), name).toEqual([`${PENDING_PREFIX}${fp}`]);
        vi.useRealTimers();
      }
    });

    for (const [name, make] of [
      ["the bank payment failed", (fp: string) => bank(ID, fp, "requires_payment_method")],
      ["the payment was cancelled", (fp: string) => bank(ID, fp, "canceled")],
      ["the checkout expired", (fp: string) => bank(ID, fp, "processing", { status: "expired" })],
    ] as const) {
      it(`${name}: the pending record is removed and the offer comes back`, async () => {
        const { a, fp, session } = await paidByBank();
        sessions.set(ID, make(fp));
        vi.setSystemTime(Date.now() + 11 * MIN);
        logs.length = 0;
        const pro = await session();
        expect(pro.pending).toBeUndefined();
        expect(pro.done).toBeUndefined();
        expect(pro.url).toBe(OFFER.PRO_URL);
        expect(pendKeys()).toEqual([]);
        expect(proKeys()).toEqual([]);
        expect(logs.map((l) => JSON.parse(l))).toEqual([{ level: "info", event: "pro.pending_failed" }]);
        expect(((await (await start(a.cookie)).json()) as { url: string }).url).toBe(`${OFFER.PRO_URL}?client_reference_id=${fp}`);
        // Its old thanks link says so and writes nothing back.
        const old = await thanks(ID, a.cookie);
        expect(old.status).toBe(200);
        expect(await old.text()).toContain(FAILED_BODY);
        expect(pendKeys()).toEqual([]);
        expect(proKeys()).toEqual([]);
      });
    }

    for (const [name, make] of [
      ["the bank payment failed", (fp: string) => bank(ID, fp, "requires_payment_method")],
      ["the payment was cancelled", (fp: string) => bank(ID, fp, "canceled")],
      ["the checkout expired", (fp: string) => bank(ID, fp, "processing", { status: "expired" })],
      ["an abandoned, expired checkout", (fp: string) => paidSession(ID, fp, { status: "expired", payment_status: "unpaid" })],
    ] as const) {
      it(`${name}: the thanks page says nothing was charged and removes the pending record`, async () => {
        const { a, fp } = await paidByBank();
        expect(pendKeys()).toEqual([`${PENDING_PREFIX}${fp}`]);
        sessions.set(ID, make(fp));
        const res = await thanks(ID, a.cookie);
        expect(res.status).toBe(200);
        const body = await res.text();
        expect(body).toContain(`<h1>${FAILED_TITLE}</h1>`);
        expect(body).toContain(FAILED_BODY);
        expect(body).toContain("Back to Not Just Today");
        expect(body).not.toContain("missing its preorder reference");
        expect(pendKeys()).toEqual([]);
        expect(proKeys()).toEqual([]);
        expect(okKeys()).toEqual([]);
        expect(((await (await start(a.cookie)).json()) as { url: string }).url).toBe(`${OFFER.PRO_URL}?client_reference_id=${fp}`);
      });
    }

    for (const [name, charge] of [
      ["refunded", { object: "charge", id: CH, refunded: true, amount_refunded: 1900 }],
      ["refunded in two partials that add up to the whole (Stripe says refunded)", { object: "charge", id: CH, refunded: true, amount: 1900, amount_refunded: 1900 }],
    ] as const) {
      it(`it cleared, then was ${name}: the check removes the pending record and records nothing`, async () => {
        const { a, fp, session } = await paidByBank();
        sessions.set(ID, paidSession(ID, fp, { status: "complete", payment_intent: { id: PI, latest_charge: charge } }));
        vi.setSystemTime(Date.now() + 11 * MIN);
        logs.length = 0;
        const pro = await session();
        expect(pro.pending).toBeUndefined();
        expect(pro.done).toBeUndefined();
        expect(pendKeys()).toEqual([]);
        expect(proKeys()).toEqual([]);
        expect(okKeys()).toEqual([]);
        expect(logs.map((l) => JSON.parse(l))).toEqual([{ level: "info", event: "pro.pending_reversed" }]);
        // Its thanks link says it was refunded.
        expect(await (await thanks(ID, a.cookie)).text()).toContain("<h1>This payment was refunded</h1>");
      });
    }

    it("it cleared, then was partly refunded: the payment is recorded, Pro stays, and the pending record goes", async () => {
      const { a, fp, h, session } = await paidByBank();
      sessions.set(ID, paidSession(ID, fp, { status: "complete", payment_intent: { id: PI, latest_charge: { object: "charge", id: CH, refunded: false, amount: 1900, amount_refunded: 500 } } }));
      vi.setSystemTime(Date.now() + 11 * MIN);
      const pro = await session();
      expect(pro.pending).toBeUndefined();
      expect(pro.done).toBe(true);
      expect(pendKeys()).toEqual([]);
      expect(JSON.parse(env.SESSIONS.map.get(`${PRO_PREFIX}${fp}`)!).s).toBe("paid");
      expect(env.SESSIONS.map.has(`${OK_PREFIX}${h}`)).toBe(true);
      expect(await (await thanks(ID, a.cookie)).text()).not.toContain("This payment was refunded");
    });

    it("it cleared, then its dispute was lost: the check removes the pending record", async () => {
      const { fp, session } = await paidByBank();
      sessions.set(ID, paidSession(ID, fp, { status: "complete", payment_intent: { id: PI, latest_charge: disputedCharge } }));
      disputeAnswer = { status: 200, data: [{ status: "lost" }] };
      vi.setSystemTime(Date.now() + 11 * MIN);
      const pro = await session();
      expect(pro.pending).toBeUndefined();
      expect(pendKeys()).toEqual([]);
      expect(proKeys()).toEqual([]);
    });

    it("a failed bank payment's pending record is never brought back by the check's note, which is a key of its own", async () => {
      const { fp } = await paidByBank();
      const key = `${PENDING_PREFIX}${fp}`;
      const rec = env.SESSIONS.map.get(key)!;
      const now = Math.floor(Date.now() / 1000);
      await notePendingCheck(env, fp, now, 600);
      expect(env.SESSIONS.map.get(key)).toBe(rec);
      expect(env.SESSIONS.map.get(`${PENDING_CHECKED_PREFIX}${fp}`)).toBe("1");
      expect(env.SESSIONS.expires.get(`${PENDING_CHECKED_PREFIX}${fp}`)).toBe(now + 600);
      // The payment failed and the record went; a note after that writes no record.
      await env.SESSIONS.delete(key);
      await notePendingCheck(env, fp, now, 600);
      expect(pendKeys()).toEqual([]);
      // A deletion request takes the note too.
      await deleteAccountData(env.SESSIONS as unknown as AdminKV, fp, [], { unlistedOk: true });
      expect(env.SESSIONS.map.has(`${PENDING_CHECKED_PREFIX}${fp}`)).toBe(false);
    });

    it("the refund check's note never touches the paid record: it is its own key, with only an end", async () => {
      verified();
      const fp = await fpOf("test@example.com");
      const h = await sha256hex(ID);
      const rec = JSON.stringify({ s: "paid" as const, ids: [{ h, m: "live" as const, pi: PI }], v: 1 });
      await env.SESSIONS.put(`${PRO_PREFIX}${fp}`, rec);
      const now = Math.floor(Date.now() / 1000);
      await noteCheck(env, fp, now, 600);
      expect(env.SESSIONS.map.get(`${PRO_PREFIX}${fp}`)).toBe(rec);
      expect(env.SESSIONS.map.get(`${CHECKED_PREFIX}${fp}`)).toBe("1");
      expect(env.SESSIONS.expires.get(`${CHECKED_PREFIX}${fp}`)).toBe(now + 600);
      // Removed meanwhile: a note after the removal brings nothing back.
      await removePayment(env, fp, h);
      await noteCheck(env, fp, now, 86400);
      expect(proKeys()).toEqual([]);
      // A deletion request takes the note too.
      await deleteAccountData(env.SESSIONS as unknown as AdminKV, fp, [], { unlistedOk: true });
      expect(env.SESSIONS.map.has(`${CHECKED_PREFIX}${fp}`)).toBe(false);
    });

    it("a PaymentIntent that isn't well formed never counts as failed: the record stays", async () => {
      for (const pi of [{ id: PI, status: "requires_payment_method" }, { object: "payment_intent", status: "canceled" }, PI]) {
        env.SESSIONS = memoryKV();
        const { fp, session } = await paidByBank();
        sessions.set(ID, bank(ID, fp, "processing", { payment_intent: pi }));
        vi.setSystemTime(Date.now() + 11 * MIN);
        expect(await session()).toEqual(pendingOffer);
        expect(pendKeys()).toEqual([`${PENDING_PREFIX}${fp}`]);
        vi.useRealTimers();
      }
    });

    it("it ends on its own after 14 days, with no question to Stripe", async () => {
      const { a, fp, session } = await paidByBank();
      const asked = stripeCalls.length;
      vi.setSystemTime(Date.now() + PENDING_TTL_S * 1000 + 1000);
      const pro = await session();
      expect(pro.pending).toBeUndefined();
      expect(pro.url).toBe(OFFER.PRO_URL);
      expect(stripeCalls.length).toBe(asked);
      expect(((await (await start(a.cookie)).json()) as { url: string }).url).toContain(`client_reference_id=${fp}`);
      expect((await call("/pro/thanks", { cookie: a.cookie })).status).toBe(400);
    });

    it("a deletion request removes it and leaves a tombstone, so the payment isn't recorded when it clears", async () => {
      const { a, fp, h } = await paidByBank();
      const kv = env.SESSIONS as unknown as AdminKV;
      expect(await deleteAccountData(kv, fp, [], { unlistedOk: true })).toBe(1);
      expect(pendKeys()).toEqual([]);
      expect(keysWith("gone:")).toEqual([`gone:${h}`]);
      sessions.set(ID, paidSession(ID, fp, { status: "complete" }));
      const asked = stripeCalls.length;
      expect((await thanks(ID, a.cookie)).status).toBe(400);
      expect(stripeCalls.length).toBe(asked);
      expect(proKeys()).toEqual([]);
      expect((await getJson("/api/session", a.cookie)).body.pro.pending).toBeUndefined();
    });

    it("a deletion by checkout id removes it too", async () => {
      const { fp, h } = await paidByBank();
      // Another account's pending record for another checkout stays.
      const other = await fpOf("other@example.com");
      const ID2 = ID.replace("a1B2", "p3N4");
      sessions.set(ID2, bank(ID2, other));
      await thanks(ID2);
      expect(pendKeys().sort()).toEqual([`${PENDING_PREFIX}${fp}`, `${PENDING_PREFIX}${other}`].sort());
      await deleteByCheckoutId(env.SESSIONS as unknown as AdminKV, ID);
      expect(pendKeys()).toEqual([`${PENDING_PREFIX}${other}`]);
      expect(keysWith("gone:")).toEqual([`gone:${h}`]);
    });

    it("a tombstone written while it was pending stops the record when it clears, and the pending record goes", async () => {
      const { fp, h, session } = await paidByBank();
      await env.SESSIONS.put(`gone:${h}`, "1");
      sessions.set(ID, paidSession(ID, fp, { status: "complete" }));
      vi.setSystemTime(Date.now() + 11 * MIN);
      const pro = await session();
      expect(pro.done).toBeUndefined();
      expect(pro.pending).toBeUndefined();
      expect(proKeys()).toEqual([]);
      expect(okKeys()).toEqual([]);
      expect(pendKeys()).toEqual([]);
    });

    it("a paid record wins: the account shows Pro, and the pending record isn't checked", async () => {
      const { a, fp } = await paidByBank();
      const ID2 = ID.replace("a1B2", "c4R5");
      sessions.set(ID2, paidSession(ID2, fp));
      expect((await thanks(ID2, a.cookie)).status).toBe(200);
      const asked = sessionCalls().length;
      vi.setSystemTime(Date.now() + 11 * MIN);
      expect((await getJson("/api/session", a.cookie)).body.pro.done).toBe(true);
      expect(sessionCalls().length).toBe(asked);
      expect(pendKeys()).toEqual([`${PENDING_PREFIX}${fp}`]);
    });

    it("a bank payment with no account reference (the bare link) stores nothing and keeps the old page", async () => {
      verified();
      sessions.set(ID, bank(ID, null));
      const res = await thanks(ID);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("Your payment is still going through");
      expect(pendKeys()).toEqual([]);
      expect(proKeys()).toEqual([]);
      expect(logs.filter((l) => l.includes("pro.")).map((l) => JSON.parse(l))).toEqual([{ level: "info", event: "pro.verify_pending" }]);
    });

    it("a bank payment still clearing from another link, or in test mode under a live key, stores nothing", async () => {
      verified();
      const fp = await fpOf("test@example.com");
      const tid = ID.replace("cs_live_", "cs_test_");
      sessions.set(ID, bank(ID, fp, "processing", { payment_link: "plink_1SomeOtherLink000000" }));
      sessions.set(tid, bank(tid, fp, "processing", { livemode: false }));
      expect((await thanks(ID)).status).toBe(400);
      expect((await thanks(tid)).status).toBe(400);
      expect(pendKeys()).toEqual([]);
    });

    it("no log line holds the checkout id, its hash, the account, the payment or anything Stripe said", async () => {
      const { fp, h, session } = await paidByBank();
      stripeHandler = async () => new Response(JSON.stringify({ error: { message: `bad ${ID} ${fp}` } }), { status: 500 });
      vi.setSystemTime(Date.now() + 11 * MIN);
      await session();
      expect(logs.some((l) => l.includes("pro.pending_check_unavailable"))).toBe(true);
      const all = logs.join("\n");
      for (const bad of [KEY, "rk_live", ID, PI, fp, h, h.slice(0, 16), "plink_", "bad "]) expect(all, bad).not.toContain(bad);
    });
  });

  it("when Stripe can't be asked (bad key, an error, a timeout), nothing is written and the page says to reload", async () => {
    verified();
    const fp = await fpOf("test@example.com");
    sessions.set(ID, paidSession(ID, fp));
    env.STRIPE_READ_KEY = "rk_live_wrongkey0123456789abcd";
    const bad = await thanks(ID);
    expect(bad.status).toBe(503);
    expect(bad.headers.get("cache-control")).toBe("no-store");
    expect(await bad.text()).toContain("This doesn&#39;t change your payment, and reloading won&#39;t charge you again. Reload in a minute");
    env.STRIPE_READ_KEY = KEY;
    const working = stripeHandler!;
    stripeHandler = async () => new Response("<html>oops</html>", { status: 500 });
    expect((await thanks(ID)).status).toBe(503);
    stripeHandler = async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    };
    expect((await thanks(ID)).status).toBe(503);
    expect(proKeys()).toEqual([]);
    expect(okKeys()).toEqual([]);
    const lines = logs.filter((l) => l.includes("pro.verify_unavailable"));
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      { level: "warn", event: "pro.verify_unavailable", status: 401 },
      { level: "warn", event: "pro.verify_unavailable", status: 500 },
      { level: "warn", event: "pro.verify_unavailable", status: 0 },
    ]);
    // Stripe is back: the same link works.
    stripeHandler = working;
    expect((await thanks(ID)).status).toBe(200);
    expect(proKeys()).toEqual([`${PRO_PREFIX}${fp}`]);
  });

  it("with a key but no PRO_LINK_ID the check fails closed: nothing is recorded", async () => {
    verified();
    delete env.PRO_LINK_ID;
    sessions.set(ID, paidSession(ID, await fpOf("test@example.com")));
    expect((await thanks(ID)).status).toBe(503);
    expect(proKeys()).toEqual([]);
  });

  it("votes and ideas are accepted only for an id Stripe confirmed", async () => {
    verified();
    const fp = await fpOf("test@example.com");
    sessions.set(ID, paidSession(ID, fp));
    // An id Stripe doesn't know as paid is refused, after one question to Stripe each time.
    const unknown = "cs_live_" + "z".repeat(40);
    expect((await post({ session_id: unknown, choice: "ical" })).status).toBe(400);
    expect(stripeCalls.length).toBe(1);
    expect(proKeys()).toEqual([]);
    // A paid id whose marker isn't there yet (the thanks page not yet viewed, or its marker read as absent): Stripe is asked, the
    // payment is settled, and the vote counts.
    expect((await post({ session_id: ID, choice: "ical" })).status).toBe(303);
    expect(env.SESSIONS.map.get(`${PAID_POLL_PREFIX}${await sha256hex(ID)}`)).toBe("ical");
    expect(proKeys()).toEqual([`${PRO_PREFIX}${fp}`]);
    await thanks(ID);
    expect((await post({ session_id: ID, choice: "ical" })).status).toBe(303);
    expect((await post({ session_id: ID, idea: "a poster of the year" })).status).toBe(303);
    const h = await sha256hex(ID);
    expect(env.SESSIONS.map.get(`${PAID_POLL_PREFIX}${h}`)).toBe("ical");
    expect(env.SESSIONS.map.get(`${IDEA_PREFIX}${h}`)).toBe("a poster of the year");
    // The studio's reader sees the idea as confirmed, because the marker says so.
    const kv = env.SESSIONS as unknown as AdminKV;
    expect((await ideaRecords(kv, await paidHashes(kv))).map((i) => i.paid)).toEqual([true]);
    // By account (no id in the form) the vote still works.
    const a = await signIn();
    expect((await post({ choice: "calendars" }, a.cookie)).status).toBe(303);
    expect(env.SESSIONS.map.get(`${PAID_POLL_PREFIX}${h}`)).toBe("calendars");
  });

  it("an old 'claimed' record (nothing writes one now) isn't shown as preordered, and the buyer's own link confirms it", async () => {
    open2();
    const fp = await fpOf("test@example.com");
    const claimed = await sha256hex(ID);
    await env.SESSIONS.put(`${PRO_PREFIX}${fp}`, JSON.stringify({ s: "claimed", ids: [{ h: claimed, m: "live" }] }), { metadata: { s: "claimed", h: claimed.slice(0, 16) } });
    const a = await signIn();
    expect(JSON.parse(env.SESSIONS.map.get(`${PRO_PREFIX}${fp}`)!).s).toBe("claimed");
    expect((await getJson("/api/session", a.cookie)).body.pro.done).toBeUndefined();
    expect(((await (await start(a.cookie)).json()) as { url: string }).url).toContain("client_reference_id=");
    sessions.set(ID, paidSession(ID, fp));
    await thanks(ID, a.cookie);
    expect(JSON.parse(env.SESSIONS.map.get(`${PRO_PREFIX}${fp}`)!).s).toBe("paid");
    expect((await getJson("/api/session", a.cookie)).body.pro.done).toBe(true);
  });

  describe("refunds", () => {
    const setup = async () => {
      verified();
      vi.useFakeTimers({ toFake: ["Date"] });
      const a = await signIn();
      const fp = await fpOf("test@example.com");
      await start(a.cookie);
      sessions.set(ID, paidSession(ID, fp));
      intents.set(PI, { id: PI, object: "payment_intent", latest_charge: { object: "charge", refunded: false, amount_refunded: 0 } });
      await thanks(ID, a.cookie);
      await post({ session_id: ID, choice: "ical" }, a.cookie);
      await post({ session_id: ID, idea: "a poster" }, a.cookie);
      return { a, fp, h: await sha256hex(ID), done: async () => (await getJson("/api/session", a.cookie)).body.pro.done };
    };

    it("is looked for at most once a day per record, and a refund deletes the record, the vote and the idea", async () => {
      const { a, fp, h, done } = await setup();
      // Within the day of the verification: no question to Stripe about the payment.
      expect(await done()).toBe(true);
      expect(await done()).toBe(true);
      expect(piCalls().length).toBe(0);
      // A day later: one question, "not refunded"; asked again at once, none.
      vi.setSystemTime(Date.now() + DAY + 1000);
      expect(await done()).toBe(true);
      expect(await done()).toBe(true);
      expect(piCalls().length).toBe(1);
      expect(piCalls()[0].url).toContain(`/v1/payment_intents/${PI}`);
      // Refunded at Stripe: the next day's check deletes everything for it.
      intents.set(PI, { id: PI, object: "payment_intent", latest_charge: { object: "charge", refunded: true, amount_refunded: 1900 } });
      vi.setSystemTime(Date.now() + DAY + 1000);
      expect(await done()).toBeUndefined();
      expect(piCalls().length).toBe(2);
      expect(proKeys()).toEqual([]);
      for (const k of [`${PAID_POLL_PREFIX}${h}`, `${IDEA_PREFIX}${h}`, `${OK_PREFIX}${h}`]) expect(env.SESSIONS.map.has(k), k).toBe(false);
      expect((await getJson("/api/session", a.cookie)).body.pro.url).toBe(OFFER.PRO_URL);
      expect(piCalls().length).toBe(2);
      // The old thanks link is no longer a preorder, says so, and takes no vote.
      sessions.set(ID, paidSession(ID, fp, { payment_intent: { id: PI, latest_charge: { object: "charge", refunded: true, amount_refunded: 1900 } } }));
      expect(await (await thanks(ID, a.cookie)).text()).toContain("<h1>This payment was refunded</h1>");
      expect(await (await post({ session_id: ID, choice: "ical" }, a.cookie)).text()).toContain("<h1>This payment was refunded</h1>");
      expect(env.SESSIONS.map.has(`${PAID_POLL_PREFIX}${h}`)).toBe(false);
    });

    const partly = (n: number) => ({ id: PI, object: "payment_intent", latest_charge: { object: "charge", refunded: false, amount: 1900, amount_refunded: n } });

    it("a partial refund changes nothing at the daily check; partials that add up to the whole remove the payment; an unreadable answer removes nothing", async () => {
      const { done, h } = await setup();
      const keys = [`${PAID_POLL_PREFIX}${h}`, `${IDEA_PREFIX}${h}`, `${OK_PREFIX}${h}`];
      intents.set(PI, partly(500));
      vi.setSystemTime(Date.now() + DAY + 1000);
      expect(await done()).toBe(true);
      expect(piCalls().length).toBe(1);
      expect(proKeys().length).toBe(1);
      for (const k of keys) expect(env.SESSIONS.map.has(k), k).toBe(true);
      // A second partial that completes the refund: Stripe then says refunded in full.
      intents.set(PI, { id: PI, object: "payment_intent", latest_charge: { object: "charge", refunded: true, amount: 1900, amount_refunded: 1900 } });
      vi.setSystemTime(Date.now() + DAY + 1000);
      expect(await done()).toBeUndefined();
      expect(proKeys()).toEqual([]);
      for (const k of keys) expect(env.SESSIONS.map.has(k), k).toBe(false);
    });

    it("a contradictory answer (refunded: false with amount_refunded at the whole amount) removes nothing", async () => {
      const { done } = await setup();
      intents.set(PI, { id: PI, object: "payment_intent", latest_charge: { object: "charge", refunded: false, amount: 1900, amount_refunded: 1900 } });
      vi.setSystemTime(Date.now() + DAY + 1000);
      expect(await done()).toBe(true);
      expect(proKeys().length).toBe(1);
    });

    it("a refund state that can't be read removes nothing", async () => {
      const { done } = await setup();
      intents.set(PI, { id: PI, object: "payment_intent", latest_charge: { object: "charge", amount: 1900 } });
      vi.setSystemTime(Date.now() + DAY + 1000);
      expect(await done()).toBe(true);
      expect(proKeys().length).toBe(1);
      intents.set(PI, { id: PI, object: "payment_intent", latest_charge: "ch_unexpanded" });
      vi.setSystemTime(Date.now() + DAY + 1000);
      expect(await done()).toBe(true);
      expect(proKeys().length).toBe(1);
    });

    it("the thanks link of a partly refunded payment is the normal page, on GET and on a vote or idea; the payment is recorded", async () => {
      verified();
      const a = await signIn();
      const fp = await fpOf("test@example.com");
      await start(a.cookie);
      sessions.set(ID, paidSession(ID, fp, { payment_intent: partly(500) }));
      const get = await thanks(ID, a.cookie);
      expect(get.status).toBe(200);
      expect(await get.text()).not.toContain("This payment was refunded");
      expect(proKeys().length).toBe(1);
      const vote = await post({ session_id: ID, choice: "ical" }, a.cookie);
      expect(vote.status).toBe(303);
      expect(env.SESSIONS.map.get(`${PAID_POLL_PREFIX}${await sha256hex(ID)}`)).toBe("ical");
      const idea = await post({ session_id: ID, idea: "a thing" }, a.cookie);
      expect(idea.status).toBe(303);
      expect(keysWith(IDEA_PREFIX).length).toBe(1);
    });

    it("replaying a refunded checkout id spends no store deletes once its keys are gone: 5 GETs, 0 deletes", async () => {
      const { a, fp, done } = await setup();
      // Refunded at Stripe: the daily check removes the record, vote, idea and marker.
      intents.set(PI, { id: PI, object: "payment_intent", latest_charge: { object: "charge", refunded: true, amount_refunded: 1900 } });
      vi.setSystemTime(Date.now() + DAY + 1000);
      expect(await done()).toBeUndefined();
      sessions.set(ID, paidSession(ID, fp, { payment_intent: { id: PI, latest_charge: { object: "charge", refunded: true, amount_refunded: 1900 } } }));
      expect(proKeys()).toEqual([]);
      const del = env.SESSIONS.delete.bind(env.SESSIONS);
      let deletes = 0;
      env.SESSIONS.delete = async (k: string) => (deletes++, del(k));
      for (let i = 0; i < 5; i++) {
        const res = await thanks(ID, i % 2 ? a.cookie : undefined);
        expect(res.status).toBe(200);
        expect(await res.text()).toContain("<h1>This payment was refunded</h1>");
      }
      expect(deletes).toBe(0);
    });

    it("the thanks page with no reference and a payment noted on the session lately, but no record yet: a page that grants nothing", async () => {
      verified();
      const a = await signIn();
      const fp = await fpOf("test@example.com");
      await start(a.cookie);
      // Without the note: the missing-reference page.
      expect((await call("/pro/thanks", { cookie: a.cookie })).status).toBe(400);
      const [sk, sv] = [...env.SESSIONS.map.entries()].find(([k]) => k.startsWith("session:"))!;
      env.SESSIONS.map.set(sk, JSON.stringify({ ...JSON.parse(sv), acct: fp, paidAt: Math.floor(Date.now() / 1000) }));
      const res = await call("/pro/thanks", { cookie: a.cookie });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("<h1>Thanks. Your preorder is being recorded</h1>");
      expect(html).toContain("<p>Your payment went through. It can take a minute to show up here, so reload this page shortly.</p>");
      expect(html).toContain("Back to ");
      expect(proKeys()).toEqual([]);
      expect(okKeys()).toEqual([]);
    });

    describe("the 'just paid' note never outlives a refund or a removal it can know of", () => {
      const refunded = { id: PI, object: "payment_intent", latest_charge: { object: "charge", refunded: true, amount_refunded: 1900 } };
      const sessionKey = () => [...env.SESSIONS.map.keys()].find((k) => k.startsWith("session:"))!;
      const piKey = () => `${PAID_PI_PREFIX}${sessionKey()}`;
      /** Paid and back on the thanks page: the record is written and the payment noted on this browser's session. */
      const paid = async () => {
        verified();
        vi.useFakeTimers({ toFake: ["Date"] });
        const a = await signIn();
        const fp = await fpOf("test@example.com");
        await start(a.cookie);
        sessions.set(ID, paidSession(ID, fp));
        intents.set(PI, { id: PI, object: "payment_intent", latest_charge: { object: "charge", refunded: false, amount_refunded: 0 } });
        expect((await thanks(ID, a.cookie)).status).toBe(200);
        expect(typeof sessionRec().paidAt).toBe("number");
        // The payment's id is never on the session record: its own key, which the store drops after 10 minutes.
        expect(sessionRec().paidPi).toBeUndefined();
        expect(env.SESSIONS.map.get(piKey())).toBe(PI);
        expect(env.SESSIONS.ttl.get(piKey())).toBe(600);
        return { a, fp, h: await sha256hex(ID) };
      };
      /** The webhook's removal of a refunded payment, before this browser's app has read the record. */
      const refundBeforeLooking = async (fp: string, h: string) => {
        intents.set(PI, refunded);
        await removePayment(env, fp, h);
      };
      const later = (s: number) => vi.setSystemTime(Date.now() + s * 1000);
      const sessionPro = async (a: { cookie?: string }) => (await getJson("/api/session", a.cookie)).body.pro;
      const startUrl = async (a: { cookie?: string }) => ((await (await start(a.cookie)).json()) as { url: string }).url;
      const offerAgain = async (a: { cookie?: string }, fp: string) => {
        const pro = await sessionPro(a);
        expect(pro.done).toBeUndefined();
        expect(pro.url).toBe(OFFER.PRO_URL);
        expect(await startUrl(a)).toBe(`${OFFER.PRO_URL}?client_reference_id=${fp}`);
        expect((await call("/pro/thanks", { cookie: a.cookie })).status).toBe(400);
      };

      it("refunded before the app read the record: after the first minute Stripe is asked about that payment once, and the offer is back", async () => {
        const { a, fp, h } = await paid();
        await refundBeforeLooking(fp, h);
        // Inside the first minute a missing record is the store's staleness: Stripe isn't asked.
        expect((await sessionPro(a)).done).toBe(true);
        expect(piCalls()).toEqual([]);
        later(61);
        logs.length = 0;
        await offerAgain(a, fp);
        expect(piCalls().map((c) => new URL(c.url).pathname)).toEqual([`/v1/payment_intents/${PI}`]);
        expect(sessionRec().paidAt).toBeUndefined();
        // The payment's reference is never logged on this path.
        expect(logs.join("\n")).not.toContain(PI);
      });

      it("a partial refund doesn't end the note: Stripe is asked, answers held, and the note stays", async () => {
        const { a, fp, h } = await paid();
        intents.set(PI, { id: PI, object: "payment_intent", latest_charge: { object: "charge", refunded: false, amount: 1900, amount_refunded: 500 } });
        await removePayment(env, fp, h);
        later(61);
        expect((await sessionPro(a)).done).toBe(true);
        expect(piCalls().length).toBe(1);
        expect(typeof sessionRec().paidAt).toBe("number");
      });

      it("Continue alone ends the note on a refund, with no session check first", async () => {
        const { a, fp, h } = await paid();
        await refundBeforeLooking(fp, h);
        later(61);
        expect(await startUrl(a)).toBe(`${OFFER.PRO_URL}?client_reference_id=${fp}`);
        expect(sessionRec().paidAt).toBeUndefined();
        expect(piCalls().length).toBe(1);
      });

      it("the 'being recorded' page alone ends the note on a refund, and shows the missing-reference page instead", async () => {
        const { a, fp, h } = await paid();
        await refundBeforeLooking(fp, h);
        later(61);
        const res = await call("/pro/thanks", { cookie: a.cookie });
        expect(res.status).toBe(400);
        expect(await res.text()).not.toContain("being recorded");
        expect(sessionRec().paidAt).toBeUndefined();
        expect(piCalls().length).toBe(1);
      });

      it("once the app has read the record, the note is dropped, so a later refund or deletion shows without asking Stripe", async () => {
        for (const remove of [(fp: string, h: string) => removePayment(env, fp, h), (fp: string) => deleteAccountData(env.SESSIONS as unknown as AdminKV, fp, [], { unlistedOk: true })]) {
          const { a, fp, h } = await paid();
          expect((await sessionPro(a)).done).toBe(true);
          expect(sessionRec().paidAt).toBeUndefined();
          await remove(fp, h);
          later(61);
          await offerAgain(a, fp);
          expect(piCalls()).toEqual([]);
          env.SESSIONS.map.clear();
        }
      });

      it("Stripe is asked at most every 30 seconds per session while the record reads as missing; a failure keeps the note, and the next answer that says refunded ends it", async () => {
        const { a, fp, h } = await paid();
        await removePayment(env, fp, h);
        intents.delete(PI); // Stripe answers 404: it can't tell
        later(61);
        for (let i = 0; i < 3; i++) expect((await sessionPro(a)).done).toBe(true);
        expect(await startUrl(a)).toBe("/pro/thanks");
        expect(await (await call("/pro/thanks", { cookie: a.cookie })).text()).toContain("<h1>Thanks. Your preorder is being recorded</h1>");
        expect(piCalls().length).toBe(1);
        later(31);
        expect((await sessionPro(a)).done).toBe(true);
        expect(piCalls().length).toBe(2);
        expect(okKeys()).toEqual([]);
        expect(logs.join("\n")).not.toContain(PI);
        intents.set(PI, refunded);
        later(31);
        await offerAgain(a, fp);
        expect(piCalls().length).toBe(3);
      });

      it("a slow Stripe is let go after 3 seconds: the session check answers with the note standing", async () => {
        const { a, fp, h } = await paid();
        await refundBeforeLooking(fp, h);
        later(61);
        let release: (r: Response) => void = () => {};
        stripeHandler = () => new Promise<Response>((res) => (release = res));
        vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
        const direct = () => worker.fetch(new Request(`${ORIGIN}/api/session`, { headers: new Headers({ cookie: a.cookie!, "cf-connecting-ip": "10.9.9.7" }) }), env, ctx);
        let settled = false;
        const checking = direct().then((r) => ((settled = true), r));
        for (let i = 0; i < 5000 && vi.getTimerCount() === 0; i++) await new Promise((r) => setImmediate(r));
        let ticks = 0;
        while (!settled && ticks < 60) {
          await vi.advanceTimersByTimeAsync(100);
          await new Promise((r) => setImmediate(r));
          ticks++;
        }
        expect(ticks).toBeGreaterThanOrEqual(29);
        expect(ticks).toBeLessThan(60);
        const res = await checking;
        expect(((await res.json()) as { pro: { done?: boolean } }).pro.done).toBe(true);
        release(new Response("late", { status: 502 }));
        vi.useRealTimers();
        await Promise.all(pending.splice(0));
        expect(logs.join("\n")).not.toContain(PI);
      });

      const disconnect = (a: { cookie?: string }) => call("/auth/disconnect", { method: "POST", cookie: a.cookie, headers: { "x-notjust-today": "1", origin: ORIGIN } });

      it("the payment's reference is deleted on Disconnect, even when a stale read would say it isn't there", async () => {
        const { a } = await paid();
        const key = piKey();
        const get = env.SESSIONS.get.bind(env.SESSIONS);
        env.SESSIONS.get = async (k: string) => (k === key ? null : get(k));
        expect((await disconnect(a)).status).toBe(204);
        expect(env.SESSIONS.map.has(key)).toBe(false);
      });

      it("a store failure deleting the payment's reference doesn't stop Disconnect: the vote goes, the cookie clears", async () => {
        const { a } = await paid();
        const key = piKey();
        const sk = sessionKey();
        env.SESSIONS.map.set(`${POLL_PREFIX}${sk.slice("session:".length)}`, "calendars");
        const del = env.SESSIONS.delete.bind(env.SESSIONS);
        env.SESSIONS.delete = async (k: string) => {
          if (k === key) throw new Error("KV DELETE failed: 500");
          return del(k);
        };
        const res = await disconnect(a);
        expect(res.status).toBe(204);
        expect(setCookies(res)).toContain("__Host-njt_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax");
        expect(env.SESSIONS.map.has(sk)).toBe(false);
        expect([...env.SESSIONS.map.keys()].filter((k) => k.startsWith(POLL_PREFIX))).toEqual([]);
        expect(env.SESSIONS.map.has(key)).toBe(true); // left to expire by itself
      });
    });

    it("a lost dispute removes the record, the vote and the idea exactly as a refund does, and the old link no longer records it", async () => {
      const { a, fp, h, done } = await setup();
      intents.set(PI, { id: PI, object: "payment_intent", latest_charge: disputedCharge });
      disputeAnswer = { status: 200, data: [{ status: "lost" }] };
      vi.setSystemTime(Date.now() + DAY + 1000);
      expect(await done()).toBeUndefined();
      expect(disputeCalls().length).toBe(1);
      expect(proKeys()).toEqual([]);
      for (const k of [`${PAID_POLL_PREFIX}${h}`, `${IDEA_PREFIX}${h}`, `${OK_PREFIX}${h}`]) expect(env.SESSIONS.map.has(k), k).toBe(false);
      expect((await getJson("/api/session", a.cookie)).body.pro.url).toBe(OFFER.PRO_URL);
      expect(logs.join("\n")).toContain("pro.dispute_lost_seen");
      // The thanks link reads the dispute too, so it doesn't write the record back.
      sessions.set(ID, paidSession(ID, fp, { payment_intent: { id: PI, latest_charge: disputedCharge } }));
      expect(await (await thanks(ID, a.cookie)).text()).toContain("<h1>This payment was refunded</h1>");
      expect(proKeys()).toEqual([]);
    });

    it.each(["needs_response", "under_review", "warning_needs_response", "won", "prevented", "warning_closed"])("a dispute that is %s changes nothing, and is read at most once a day", async (status) => {
      const { done } = await setup();
      intents.set(PI, { id: PI, object: "payment_intent", latest_charge: disputedCharge });
      disputeAnswer = { status: 200, data: [{ status }] };
      vi.setSystemTime(Date.now() + DAY + 1000);
      expect(await done()).toBe(true);
      expect(await done()).toBe(true);
      expect(disputeCalls().length).toBe(1);
      expect(proKeys().length).toBe(1);
      expect(logs.join("\n")).not.toContain("dispute_check_unavailable");
    });

    it("an earlier lost dispute counts even when a later one on the charge is won; a charge not marked disputed never asks", async () => {
      const { done } = await setup();
      intents.set(PI, { id: PI, object: "payment_intent", latest_charge: { ...disputedCharge, disputed: false } });
      disputeAnswer = { status: 200, data: [{ status: "lost" }] };
      vi.setSystemTime(Date.now() + DAY + 1000);
      expect(await done()).toBe(true);
      expect(disputeCalls().length).toBe(0);
      intents.set(PI, { id: PI, object: "payment_intent", latest_charge: disputedCharge });
      disputeAnswer = { status: 200, data: [{ status: "won" }, { status: "lost" }] };
      vi.setSystemTime(Date.now() + DAY + 1000);
      expect(await done()).toBeUndefined();
    });

    it("without the Disputes permission the dispute can't be read: one log line, nothing shown, the record stays, and the refund check still works", async () => {
      const { done } = await setup();
      intents.set(PI, { id: PI, object: "payment_intent", latest_charge: disputedCharge });
      disputeAnswer = { status: 403 };
      vi.setSystemTime(Date.now() + DAY + 1000);
      expect(await done()).toBe(true);
      expect(await done()).toBe(true);
      expect(disputeCalls().length).toBe(1);
      expect(logs.filter((l) => l.includes("pro.dispute_check_unavailable")).length).toBe(1);
      expect(logs.join("\n")).toContain('"status":403');
      expect(proKeys().length).toBe(1);
      // A refund is still seen, with the dispute unreadable (a refund wins before the dispute is asked).
      intents.set(PI, { id: PI, object: "payment_intent", latest_charge: { ...disputedCharge, refunded: true, amount_refunded: 1900 } });
      vi.setSystemTime(Date.now() + DAY + 1000);
      expect(await done()).toBeUndefined();
      expect(proKeys()).toEqual([]);
      expect(disputeCalls().length).toBe(1);
    });

    it("a timeout or a malformed answer on the dispute read degrades the same way", async () => {
      const { done } = await setup();
      intents.set(PI, { id: PI, object: "payment_intent", latest_charge: disputedCharge });
      disputeAnswer = { status: 200 };
      const base = stripeHandler;
      stripeHandler = async (req) => {
        if (new URL(req.url).pathname === "/v1/disputes") return Response.json({ object: "list" });
        return base!(req);
      };
      vi.setSystemTime(Date.now() + DAY + 1000);
      expect(await done()).toBe(true);
      expect(logs.filter((l) => l.includes("pro.dispute_check_unavailable")).length).toBe(1);
      stripeHandler = async (req) => {
        if (new URL(req.url).pathname === "/v1/disputes") throw new DOMException("timeout", "TimeoutError");
        return base!(req);
      };
      vi.setSystemTime(Date.now() + DAY + 1000);
      expect(await done()).toBe(true);
      expect(proKeys().length).toBe(1);
    });

    it("a passing failure of the dispute read is tried again in ten minutes, not tomorrow", async () => {
      const { done } = await setup();
      intents.set(PI, { id: PI, object: "payment_intent", latest_charge: disputedCharge });
      disputeAnswer = { status: 500 };
      vi.setSystemTime(Date.now() + DAY + 1000);
      expect(await done()).toBe(true);
      disputeAnswer = { status: 200, data: [{ status: "lost" }] };
      vi.setSystemTime(Date.now() + 11 * 60 * 1000);
      expect(await done()).toBeUndefined();
      expect(disputeCalls().length).toBe(2);
    });

    it("a dispute list that goes on past one page and shows no lost dispute is not read as 'not lost'", async () => {
      const { done } = await setup();
      intents.set(PI, { id: PI, object: "payment_intent", latest_charge: disputedCharge });
      const base = stripeHandler;
      stripeHandler = async (req) => {
        if (new URL(req.url).pathname === "/v1/disputes") return Response.json({ object: "list", data: [{ id: "du_0", object: "dispute", charge: CH, status: "won" }], has_more: true });
        return base!(req);
      };
      vi.setSystemTime(Date.now() + DAY + 1000);
      expect(await done()).toBe(true);
      expect(logs.filter((l) => l.includes("pro.dispute_check_unavailable")).length).toBe(1);
      expect(proKeys().length).toBe(1);
    });

    it("after a lost dispute removed it, a thanks link whose dispute read fails in passing asks for a reload and writes nothing back", async () => {
      const { a, fp, done } = await setup();
      intents.set(PI, { id: PI, object: "payment_intent", latest_charge: disputedCharge });
      disputeAnswer = { status: 200, data: [{ status: "lost" }] };
      vi.setSystemTime(Date.now() + DAY + 1000);
      expect(await done()).toBeUndefined();
      sessions.set(ID, paidSession(ID, fp, { payment_intent: { id: PI, latest_charge: disputedCharge } }));
      const base = stripeHandler;
      stripeHandler = async (req) => {
        if (new URL(req.url).pathname === "/v1/disputes") throw new DOMException("timeout", "TimeoutError");
        return base!(req);
      };
      expect((await thanks(ID, a.cookie)).status).toBe(503);
      disputeAnswer = { status: 429 };
      stripeHandler = base;
      expect((await thanks(ID, a.cookie)).status).toBe(503);
      expect(proKeys()).toEqual([]);
    });

    it("a thanks link whose payment is disputed records nothing while the dispute can't be read (no Disputes permission), and records it once the read shows it isn't lost", async () => {
      verified();
      const fp = await fpOf("test@example.com");
      sessions.set(ID, paidSession(ID, fp, { payment_intent: { id: PI, latest_charge: disputedCharge } }));
      disputeAnswer = { status: 403 };
      expect((await thanks(ID)).status).toBe(503);
      expect(proKeys()).toEqual([]);
      expect(okKeys()).toEqual([]);
      expect(logs.filter((l) => l.includes("pro.verify_unavailable")).map((l) => JSON.parse(l))).toEqual([{ level: "warn", event: "pro.verify_unavailable", status: 403 }]);
      disputeAnswer = { status: 200, data: [{ status: "won" }] };
      expect((await thanks(ID)).status).toBe(200);
      expect(proKeys()).toEqual([`${PRO_PREFIX}${fp}`]);
    });

    it("after sync removed a payment for a lost dispute, a key without the Disputes permission can't write it back from the old thanks link", async () => {
      const { a, fp, h } = await setup();
      // The admin command, reading the dispute's status with the studio's own key, removes it.
      await syncLive(env.SESSIONS as unknown as AdminKV, {
        id: ID,
        payment_status: "paid",
        client_reference_id: fp,
        payment_intent: { id: PI, latest_charge: { refunded: false, amount_refunded: 0, disputed: true, disputes: [{ status: "lost" }] } },
      });
      expect(proKeys()).toEqual([]);
      expect(env.SESSIONS.map.has(`${OK_PREFIX}${h}`)).toBe(false);
      sessions.set(ID, paidSession(ID, fp, { payment_intent: { id: PI, latest_charge: disputedCharge } }));
      disputeAnswer = { status: 403 };
      expect((await thanks(ID, a.cookie)).status).toBe(503);
      expect(proKeys()).toEqual([]);
      expect(okKeys()).toEqual([]);
    });

    it("a Stripe failure leaves the record as it is, and is tried again in ten minutes, not on every load", async () => {
      const { done } = await setup();
      intents.delete(PI); // Stripe answers 404 for the intent: it can't be seen, so the record stays
      vi.setSystemTime(Date.now() + DAY + 1000);
      expect(await done()).toBe(true);
      expect(await done()).toBe(true);
      expect(piCalls().length).toBe(1);
      vi.setSystemTime(Date.now() + 11 * 60 * 1000);
      expect(await done()).toBe(true);
      expect(piCalls().length).toBe(2);
      // A timeout does the same.
      stripeHandler = async () => {
        throw new DOMException("timeout", "TimeoutError");
      };
      vi.setSystemTime(Date.now() + 11 * 60 * 1000);
      expect(await done()).toBe(true);
      expect(proKeys().length).toBe(1);
    });
  });

  // The failure matrix (docs/handover.md, "When the Stripe key fails"). Each row breaks Stripe one way; each test walks
  // every place the key is used and checks that nothing is written or removed, the calendar and an existing Pro keep
  // working, the buyer sees only the existing "couldn't confirm" page, each failure logs one line with a status only,
  // and the check is tried again in ten minutes and works as soon as Stripe does.
  describe("the failure matrix: every way the key or Stripe can fail, at every place the key is used", () => {
    type Endpoint = "sessions" | "intents" | "disputes";
    type Row = { name: string; status: number; fails: Endpoint[]; noCalls?: boolean; apply: (base: NonNullable<typeof stripeHandler>, fails: Endpoint[]) => void };
    const endpointOf = (req: Request): Endpoint | null => {
      const p = new URL(req.url).pathname;
      return p.startsWith("/v1/checkout/sessions/") ? "sessions" : p.startsWith("/v1/payment_intents/") ? "intents" : p === "/v1/disputes" ? "disputes" : null;
    };
    const failing = (base: NonNullable<typeof stripeHandler>, fails: Endpoint[], answer: (e: Endpoint, req: Request) => Response | Promise<Response>) => {
      stripeHandler = async (req) => {
        const e = endpointOf(req);
        return e && fails.includes(e) ? answer(e, req) : base(req);
      };
    };
    const ALL: Endpoint[] = ["sessions", "intents", "disputes"];
    const status = (code: number) => (b: NonNullable<typeof stripeHandler>, f: Endpoint[]) => failing(b, f, () => Response.json({ error: { message: "nope" } }, { status: code }));
    const body200 = (make: (e: Endpoint, req: Request) => unknown) => (b: NonNullable<typeof stripeHandler>, f: Endpoint[]) =>
      failing(b, f, async (e, req) => {
        const v = make(e, req);
        return typeof v === "string" ? new Response(v, { status: 200, headers: { "content-type": "text/html" } }) : Response.json(v);
      });
    // What a real answer looks like, then bent: the endpoint's own good answer with one thing wrong.
    const bent = (change: (good: Record<string, any>, e: Endpoint) => unknown) => (b: NonNullable<typeof stripeHandler>, f: Endpoint[]) =>
      failing(b, f, async (e, req) => Response.json(change(await (await b(req)).json(), e)));
    const rows: Row[] = [
      { name: "(a) the secret is absent", status: 401, fails: ALL, noCalls: true, apply: () => void delete env.STRIPE_READ_KEY },
      { name: "(a) the secret is empty", status: 401, fails: ALL, noCalls: true, apply: () => void (env.STRIPE_READ_KEY = "") },
      { name: "(a) the secret is only spaces", status: 401, fails: ALL, noCalls: true, apply: () => void (env.STRIPE_READ_KEY = "  \n") },
      { name: "(b) the key is invalid or revoked (401)", status: 401, fails: ALL, apply: () => void (env.STRIPE_READ_KEY = "rk_live_revoked0123456789abcdef") },
      { name: "(c) no Checkout Sessions permission (403)", status: 403, fails: ["sessions"], apply: status(403) },
      // The thanks page's read expands the PaymentIntent and its Charge, so it needs both permissions too.
      { name: "(c) no PaymentIntents permission (403)", status: 403, fails: ["sessions", "intents"], apply: status(403) },
      { name: "(c) no Charges permission (403)", status: 403, fails: ["sessions", "intents"], apply: status(403) },
      { name: "(c) no Disputes permission (403)", status: 403, fails: ["disputes"], apply: status(403) },
      { name: "(d) rate limited (429)", status: 429, fails: ALL, apply: status(429) },
      { name: "(e) a Stripe error (500)", status: 500, fails: ALL, apply: status(500) },
      { name: "(e) Stripe unavailable (503)", status: 503, fails: ALL, apply: status(503) },
      {
        name: "(f) a timeout",
        status: 0,
        fails: ALL,
        apply: (b, f) =>
          failing(b, f, () => {
            throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
          }),
      },
      {
        name: "(f) a network error",
        status: 0,
        fails: ALL,
        apply: (b, f) =>
          failing(b, f, () => {
            throw new TypeError("fetch failed");
          }),
      },
      { name: "(g) a 200 that is an HTML page", status: 200, fails: ALL, apply: body200(() => "<html><body>Just a moment...</body></html>") },
      { name: "(g) a 200 with an empty object", status: 200, fails: ALL, apply: body200(() => ({})) },
      { name: "(g) a 200 with an array", status: 200, fails: ALL, apply: body200(() => []) },
      { name: "(g) a 200 naming another object", status: 200, fails: ALL, apply: bent((g) => ({ ...g, object: "customer" })) },
      { name: "(g) a 200 naming another id", status: 200, fails: ["sessions", "intents"], apply: bent((g) => ({ ...g, id: `${g.id}x` })) },
      { name: "(g) a 200 with no livemode", status: 200, fails: ["sessions"], apply: bent((g) => ({ ...g, livemode: undefined })) },
      {
        name: "(g) a 200 whose Charge isn't expanded",
        status: 200,
        fails: ["sessions", "intents"],
        apply: bent((g, e) => (e === "sessions" ? { ...g, payment_intent: { ...g.payment_intent, latest_charge: CH } } : { ...g, latest_charge: CH })),
      },
      { name: "(g) a 200 whose PaymentIntent isn't expanded", status: 200, fails: ["sessions"], apply: bent((g) => ({ ...g, payment_intent: PI })) },
      {
        name: "(g) a 200 whose Charge has no refund fields",
        status: 200,
        fails: ["sessions", "intents"],
        apply: bent((g, e) => (e === "sessions" ? { ...g, payment_intent: { ...g.payment_intent, latest_charge: { id: CH, object: "charge", disputed: true } } } : { ...g, latest_charge: { id: CH, object: "charge", disputed: true } })),
      },
      { name: "(g) a 200 dispute list with no data", status: 200, fails: ["disputes"], apply: body200(() => ({ object: "list" })) },
      { name: "(g) a 200 dispute list that isn't a list", status: 200, fails: ["disputes"], apply: body200((_e, req) => ({ data: [{ id: "du_0", object: "dispute", charge: new URL(req.url).searchParams.get("charge"), status: "lost" }] })) },
      { name: "(g) a 200 dispute list that goes on past one page", status: 200, fails: ["disputes"], apply: bent((g) => ({ ...g, has_more: true })) },
    ];
    const ID2 = ID.replace("a1B2", "n3W5");
    const failLines = (event: string) => logs.filter((l) => l.includes(event)).map((l) => JSON.parse(l));
    const durable = () =>
      Object.fromEntries(
        [...env.SESSIONS.map.entries()]
          .filter(([k]) => [PRO_PREFIX, OK_PREFIX, PAID_POLL_PREFIX, IDEA_PREFIX].some((p) => k.startsWith(p)))
          .map(([k, v]) => [k, k.startsWith(PRO_PREFIX) ? { ...JSON.parse(v), v: undefined } : v]),
      );

    for (const row of rows) {
      it(row.name, async () => {
        verified();
        vi.useFakeTimers({ toFake: ["Date"] });
        // The dispute read happens only for a charge Stripe marks disputed, so a row that breaks it uses one.
        const disputesOnly = row.fails.length === 1 && row.fails[0] === "disputes";
        const charge = disputesOnly ? disputedCharge : { id: CH, object: "charge", refunded: false, amount_refunded: 0 };
        disputeAnswer = { status: 200, data: [{ status: "won" }] };
        // Before the failure: a buyer with a confirmed preorder, a vote and an idea.
        const a = await signIn();
        const fp = await fpOf("test@example.com");
        await start(a.cookie);
        sessions.set(ID, paidSession(ID, fp, { payment_intent: { id: PI, object: "payment_intent", latest_charge: charge } }));
        intents.set(PI, { id: PI, object: "payment_intent", latest_charge: charge });
        expect((await thanks(ID, a.cookie)).status).toBe(200);
        expect((await post({ session_id: ID, choice: "ical" }, a.cookie)).status).toBe(303);
        expect((await post({ session_id: ID, idea: "a poster" }, a.cookie)).status).toBe(303);
        const before = durable();
        expect(Object.keys(before).length).toBe(4);

        // The failure.
        const working = stripeHandler!;
        row.apply(working, row.fails);
        const callsBefore = stripeCalls.length;
        logs.length = 0;

        // The thanks page for a new payment (another account): the existing "couldn't confirm" page, nothing written.
        const fp2 = await fpOf("second@example.com");
        const b = await signIn("second@example.com");
        await start(b.cookie);
        sessions.set(ID2, paidSession(ID2, fp2, { payment_intent: { id: PI, object: "payment_intent", latest_charge: charge } }));
        const fresh = await thanks(ID2, b.cookie);
        const sessionsFail = row.fails.includes("sessions") || disputesOnly;
        if (sessionsFail) {
          expect(fresh.status).toBe(503);
          expect(fresh.headers.get("retry-after")).toBe("60");
          const text = await fresh.text();
          expect(text).toContain("Couldn&#39;t confirm your payment yet");
          expect(text).not.toMatch(/\bat \w+ \(|Error|stack|nope|Just a moment/);
          expect(failLines("pro.verify_unavailable")).toEqual([{ level: "warn", event: "pro.verify_unavailable", status: row.status }]);
          expect(durable()).toEqual(before);
          // A vote or an idea under it is neither taken nor refused: the same "couldn't confirm" page, one line each, and no
          // unverified claim for the browser that pressed Continue.
          logs.length = 0;
          const vote = await post({ session_id: ID2, choice: "ical" }, b.cookie);
          expect(vote.status).toBe(503);
          expect(await vote.text()).toContain("Couldn&#39;t confirm your payment yet");
          expect((await post({ session_id: ID2, idea: "x" }, b.cookie)).status).toBe(503);
          expect(failLines("pro.verify_unavailable")).toEqual([0, 1].map(() => ({ level: "warn", event: "pro.verify_unavailable", status: row.status })));
          expect((await getJson("/api/session", b.cookie)).body.pro?.done).toBeUndefined();
          expect(durable()).toEqual(before);
        } else {
          // This row doesn't touch the thanks page's read: it records as usual.
          expect(fresh.status).toBe(200);
          await removePayment(env, fp2, await sha256hex(ID2));
        }
        logs.length = 0;

        // The thanks page revisited, votes and ideas for the confirmed payment: no question to Stripe, all as before.
        const callsMid = stripeCalls.length;
        const again = await thanks(ID, a.cookie);
        expect(again.status).toBe(200);
        expect(await again.text()).toContain("Thanks for preordering Pro");
        expect((await call("/pro/thanks", { cookie: a.cookie })).status).toBe(200);
        expect((await post({ session_id: ID, choice: "ical" }, a.cookie)).status).toBe(303);
        expect((await post({ session_id: ID, idea: "a poster" }, a.cookie)).status).toBe(303);
        expect((await post({ choice: "ical" }, a.cookie)).status).toBe(303);
        expect(stripeCalls.length).toBe(callsMid);

        // The daily check, a day later: the record, the vote, the idea and the marker stay; Pro shows; the calendar works.
        const checkFails = row.fails.includes("intents") || disputesOnly;
        const event = disputesOnly ? "pro.dispute_check_unavailable" : "pro.refund_check_unavailable";
        vi.setSystemTime(Date.now() + DAY + 1000);
        expect((await getJson("/api/session", a.cookie)).body.pro.done).toBe(true);
        expect((await getJson("/api/calendars", a.cookie)).status).toBe(200);
        expect(durable()).toEqual(before);
        if (checkFails) expect(failLines(event)).toEqual([{ level: "warn", event, status: row.status }]);
        else expect(logs.join("\n")).not.toContain("_unavailable");
        // Not asked again on the next loads...
        const n = stripeCalls.length;
        expect((await getJson("/api/session", a.cookie)).body.pro.done).toBe(true);
        expect(stripeCalls.length).toBe(n);

        // The sign-in lookup of the paid record, in a new browser: Pro shows, Stripe isn't asked.
        const c = await signIn();
        expect((await getJson("/api/session", c.cookie)).body.pro.done).toBe(true);
        expect(stripeCalls.length).toBe(n);
        // A signed-in person without Pro: the offer (none while the key is missing: nothing could confirm a payment),
        // the calendar, and no question to Stripe.
        const d = await signIn("other@example.com");
        const plain = await getJson("/api/session", d.cookie);
        expect(plain.body.connected).toBe(true);
        if (row.noCalls) expect(plain.body.pro).toBeUndefined();
        else {
          expect(plain.body.pro.done).toBeUndefined();
          expect(plain.body.pro.url).toBe(OFFER.PRO_URL);
        }
        expect((await getJson("/api/calendars", d.cookie)).status).toBe(200);
        expect(stripeCalls.length).toBe(n);
        // A missing key never reaches Stripe at all.
        if (row.noCalls) expect(stripeCalls.length).toBe(callsBefore);
        expect(durable()).toEqual(before);

        // ...and asked again ten minutes later, still failing: one more line, nothing changed.
        if (checkFails) {
          vi.setSystemTime(Date.now() + 11 * 60 * 1000);
          expect((await getJson("/api/session", a.cookie)).body.pro.done).toBe(true);
          expect(failLines(event).length).toBe(2);
          expect(durable()).toEqual(before);
        }
        // No line names the key, an id, a hash, the account or anything Stripe said.
        const all = logs.join("\n");
        for (const bad of [KEY, "rk_live", ID, ID2, PI, CH, fp, fp2, await sha256hex(ID), "plink_", "nope", "ical"]) expect(all, bad).not.toContain(bad);

        // Fixed (the key put back, the permission added): within ten minutes the next check uses it, with no deploy.
        // Stripe now says the payment was refunded, or for the dispute row that the dispute was lost: the record goes.
        env.STRIPE_READ_KEY = KEY;
        stripeHandler = working;
        if (disputesOnly) disputeAnswer = { status: 200, data: [{ status: "lost" }] };
        else intents.set(PI, { id: PI, object: "payment_intent", latest_charge: { ...charge, refunded: true, amount_refunded: 1900 } });
        vi.setSystemTime(Date.now() + (checkFails ? 11 * 60 * 1000 : DAY + 1000));
        expect((await getJson("/api/session", a.cookie)).body.pro.done).toBeUndefined();
        expect(durable()).toEqual({});
      });
    }

    // The same rows at the check of a bank payment still clearing: the pending record stays as it was (apart from the
    // time of the check), nothing is recorded, the account still shows pending and can't start a second checkout.
    for (const row of rows) {
      it(`a bank payment still clearing, ${row.name}`, async () => {
        verified();
        vi.useFakeTimers({ toFake: ["Date"] });
        const disputesOnly = row.fails.length === 1 && row.fails[0] === "disputes";
        const a = await signIn();
        const fp = await fpOf("test@example.com");
        await start(a.cookie);
        sessions.set(ID, paidSession(ID, fp, { status: "complete", payment_status: "unpaid", payment_intent: { id: PI, object: "payment_intent", status: "processing", latest_charge: null } }));
        expect((await thanks(ID, a.cookie)).status).toBe(200);
        const key = `${PENDING_PREFIX}${fp}`;
        const pendingNow = () => ({ ...JSON.parse(env.SESSIONS.map.get(key)!), v: undefined });
        const before = pendingNow();
        // At Stripe it has cleared (for the dispute row, with a disputed charge), and the read fails.
        const charge = disputesOnly ? disputedCharge : { id: CH, object: "charge", refunded: false, amount_refunded: 0 };
        sessions.set(ID, paidSession(ID, fp, { status: "complete", payment_intent: { id: PI, object: "payment_intent", latest_charge: charge } }));
        intents.set(PI, { id: PI, object: "payment_intent", latest_charge: charge });
        disputeAnswer = { status: 200, data: [{ status: "won" }] };
        const working = stripeHandler!;
        row.apply(working, row.fails);
        const callsBefore = stripeCalls.length;
        logs.length = 0;
        for (let round = 1; round <= 2; round++) {
          vi.setSystemTime(Date.now() + 11 * 60 * 1000);
          expect((await getJson("/api/session", a.cookie)).body.pro.pending).toBe(true);
          expect((await getJson("/api/calendars", a.cookie)).status).toBe(200);
          expect(pendingNow()).toEqual(before);
          expect(proKeys()).toEqual([]);
          expect(okKeys()).toEqual([]);
          expect(failLines("pro.pending_check_unavailable").length).toBe(round);
          expect(failLines("pro.pending_check_unavailable")[0]).toEqual({ level: "warn", event: "pro.pending_check_unavailable", status: row.status });
          // Within the ten minutes: no second question.
          const n = stripeCalls.length;
          expect((await getJson("/api/session", a.cookie)).body.pro.pending).toBe(true);
          expect(stripeCalls.length).toBe(n);
        }
        expect(await (await start(a.cookie)).json()).toEqual({ url: "/pro/thanks" });
        if (row.noCalls) expect(stripeCalls.length).toBe(callsBefore);
        const all = logs.join("\n");
        for (const bad of [KEY, "rk_live", ID, PI, CH, fp, await sha256hex(ID), "plink_", "nope"]) expect(all, bad).not.toContain(bad);
        // Fixed: the next check after ten minutes records it, with no deploy.
        env.STRIPE_READ_KEY = KEY;
        stripeHandler = working;
        vi.setSystemTime(Date.now() + 11 * 60 * 1000);
        expect((await getJson("/api/session", a.cookie)).body.pro.done).toBe(true);
        expect(keysWith(PENDING_PREFIX)).toEqual([]);
        expect(JSON.parse(env.SESSIONS.map.get(`${PRO_PREFIX}${fp}`)!).s).toBe("paid");
      });
    }

    it("a slow Stripe never holds up the session check by more than three seconds; the check finishes in the background and writes nothing but its time", async () => {
      verified();
      const a = await signIn();
      const fp = await fpOf("test@example.com");
      await start(a.cookie);
      sessions.set(ID, paidSession(ID, fp));
      intents.set(PI, { id: PI, object: "payment_intent", latest_charge: { object: "charge", refunded: false, amount_refunded: 0 } });
      await thanks(ID, a.cookie);
      const before = durable();
      const rec = JSON.parse(env.SESSIONS.map.get(`${PRO_PREFIX}${fp}`)!);
      env.SESSIONS.map.set(`${PRO_PREFIX}${fp}`, JSON.stringify({ ...rec, v: rec.v - 2 * 24 * 3600 }));
      // Paid more than ten minutes ago, so the session's "just paid" note no longer stands in for the check.
      const [sk, sv] = [...env.SESSIONS.map.entries()].find(([k]) => k.startsWith("session:"))!;
      env.SESSIONS.map.set(sk, JSON.stringify({ ...JSON.parse(sv), paidAt: undefined }));
      let release: (r: Response) => void = () => {};
      stripeHandler = () => new Promise<Response>((res) => (release = res));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const direct = () => {
        const headers = new Headers({ cookie: a.cookie!, "cf-connecting-ip": "10.9.9.8" });
        return worker.fetch(new Request(`${ORIGIN}/api/session`, { headers }), env, ctx);
      };
      let settled = false;
      const checking = direct().then((r) => ((settled = true), r));
      for (let t = 0; t < 2000 && !settled; t++) {
        await new Promise((r) => setImmediate(r));
        await vi.advanceTimersByTimeAsync(10);
      }
      const res = await checking;
      expect(res.status).toBe(200);
      expect(((await res.json()) as { pro: { done?: boolean } }).pro.done).toBe(true);
      vi.useRealTimers();
      release(new Response("<html>late</html>", { status: 502 }));
      await Promise.all(pending.splice(0));
      expect(durable()).toEqual(before);
      expect(failLines("pro.refund_check_unavailable")).toEqual([{ level: "warn", event: "pro.refund_check_unavailable", status: 502 }]);
    });

    it("a time note never writes back a record removed while Stripe was being asked", async () => {
      verified();
      vi.useFakeTimers({ toFake: ["Date"] });
      const a = await signIn();
      const fp = await fpOf("test@example.com");
      await start(a.cookie);
      sessions.set(ID, paidSession(ID, fp));
      await thanks(ID, a.cookie);
      vi.setSystemTime(Date.now() + DAY + 1000);
      // While this check waits on Stripe, another removes the payment (a refund seen by another tab, or sync); this one then fails.
      stripeHandler = async () => {
        await removePayment(env, fp, await sha256hex(ID));
        return new Response("busy", { status: 429 });
      };
      expect((await getJson("/api/session", a.cookie)).body.pro.done).toBe(true);
      expect(proKeys()).toEqual([]);
      expect(okKeys()).toEqual([]);
    });

    it("with the key missing or empty, or the link unusable, the preorder isn't offered (no entry, Continue refused); a preorder already made still shows", async () => {
      verified();
      const buyer = await signIn();
      const fp = await fpOf("test@example.com");
      await start(buyer.cookie);
      sessions.set(ID, paidSession(ID, fp));
      expect((await thanks(ID, buyer.cookie)).status).toBe(200);
      for (const key of [undefined, "", "  ", "bad link"]) {
        if (key === undefined) delete env.STRIPE_READ_KEY;
        else if (key === "bad link") Object.assign(env, { STRIPE_READ_KEY: KEY, PRO_LINK_ID: "plink_?" });
        else env.STRIPE_READ_KEY = key;
        const a = await signIn("other@example.com");
        expect((await getJson("/api/session", a.cookie)).body.pro, String(key)).toBeUndefined();
        const res = await start(a.cookie);
        expect(res.status).toBe(404);
        expect(JSON.stringify(await res.json())).not.toContain(OFFER.PRO_URL);
        // The buyer keeps Pro, and Continue still goes to their thanks page.
        expect((await getJson("/api/session", buyer.cookie)).body.pro.done).toBe(true);
        expect(await (await start(buyer.cookie)).json()).toEqual({ url: "/pro/thanks" });
      }
    });

    it("with the key missing, no unverified claim is taken and the privacy notice still describes the checked path", async () => {
      verified();
      delete env.STRIPE_READ_KEY;
      const a = await signIn();
      await start(a.cookie);
      expect((await call("/privacy").then((r) => r.text()))).toContain("the server asks Stripe to confirm the payment");
      // A made-up id with a pressed Continue: nothing claimed.
      expect((await thanks(ID, a.cookie)).status).toBe(503);
      expect(proKeys()).toEqual([]);
      expect(stripeCalls).toEqual([]);
    });
  });

  it("the privacy notice says Stripe notifies the server, and what the server reads from a notice, only once the webhook secret is set", async () => {
    verified();
    const before = await (await call("/privacy")).text();
    expect(before).toContain("its own privacy policy</a>. Not Just Today's server never sees the card number. Stripe's answers when the server asks about a payment include some of these details, such as the email address, the billing address and the card's last four digits. The server reads from them only how the payment stands and Stripe's references. It keeps none of these details and never logs them.");
    expect(before).not.toContain("server never sees them");
    expect(before).not.toContain("notices to the server");
    expect(before).not.toContain("Stripe also tells the server");
    env.STRIPE_WEBHOOK_SECRET = "whsec_stubSigningSecret0123456789abcdef";
    const after = await (await call("/privacy")).text();
    expect(after).toContain("the server asks Stripe to confirm the payment, then writes a record under that code. Stripe also tells the server when a payment completes, clears, fails or is refunded, or when a dispute over it closes, and the server then asks Stripe about that checkout and updates the record. The record holds");
    expect(after).toContain("its own privacy policy</a>. Not Just Today's server never sees the card number. Stripe's notices to the server about a payment, and its answers when the server asks about one, include some of these details, such as the email address, the billing address and the card's last four digits. The server reads from them only how the payment stands and Stripe's references. It keeps none of these details and never logs them.");
    expect(after).not.toContain("server never sees them");
    // The pending recheck and the daily refund check are still described, and still true.
    expect(after).toContain("While you use the app, it asks Stripe at most every 10 minutes whether the payment has cleared.");
    expect(after).toContain("about once a day, the server asks Stripe whether the newest payment was refunded");
    expect(after).not.toMatch(/anonymi[sz]/i);
    expect(after).not.toContain("\u2014");
  });

  it("the privacy notice says the Worker asks Stripe, only when it does", async () => {
    verified();
    const privacy = await (await call("/privacy")).text();
    expect(privacy).toContain("the server asks Stripe to confirm the payment, then writes a record under that code");
    expect(privacy).toContain("The record holds a one-way hash of Stripe's checkout reference and Stripe's reference for the payment");
    // The 10 minutes after paying (the "just paid" note and its payment reference), then the daily check.
    expect(privacy).toContain("For 10 minutes after the page Stripe sends you back to confirms your payment, the server also keeps Stripe's reference for the payment, in an entry of its own tied to that browser's record. Disconnect usually deletes it sooner. In those minutes, from a minute after that page confirmed it and while the preorder's record doesn't show yet, the server may ask Stripe whether the payment was refunded in full or reversed when you open the app, press Continue to payment, or open the page that says your preorder is being recorded, usually no more than every 30 seconds. Once the preorder's record shows, while you use the app, about once a day, the server asks Stripe whether the newest payment was refunded in full or reversed by your bank. If it was, the server removes that payment with its vote and its idea, and the preorder too if no other payment stands.");
    expect(privacy).not.toContain("at most once a day, it asks Stripe whether the payment was refunded");
    expect(privacy).toContain("<li><strong>A preorder's record:</strong> until the preorder is refunded in full or reversed, or you ask for it to be deleted.</li>");
    expect(privacy).toContain("<li><strong>Stripe's reference for a payment just confirmed:</strong> in its own entry tied to that browser's record, at most 10 minutes. Disconnect usually removes it sooner.</li>");
    expect(privacy).toContain("<li><strong>After a deletion request:</strong> a one-way hash of Stripe's checkout reference for each of the preorder's payments is kept, with nothing else and with no end date, so the preorder isn't recorded again.</li>");
    expect(privacy).toContain("or sooner if you remove the idea, ask, or the preorder is refunded in full or reversed.</li>");
    expect(privacy).toContain("While a bank payment clears, the server keeps the code and Stripe's checkout reference for up to 14 days. While you use the app, it asks Stripe at most every 10 minutes whether the payment has cleared. Once it clears, the preorder's record takes their place. If the payment fails or the 14 days pass, they're deleted.");
    expect(privacy).toContain("<li><strong>A bank payment that hasn't cleared:</strong> the code and Stripe's checkout reference, until the payment clears or fails or you ask for them to be deleted, and at most 14 days.</li>");
    expect(privacy).not.toContain("removed after 30 days");
    expect(privacy).not.toMatch(/anonymi[sz]/i);
    expect(privacy).not.toContain("\u2014");
  });

  // The webhook (src/server/webhook.ts): Stripe's notice is a trigger only; the checkout is settled from Stripe's answer.
  describe("the Stripe webhook (POST /stripe/webhook)", () => {
    const WHSEC = "whsec_stubSigningSecret0123456789abcdef";
    const nowSec = () => Math.floor(Date.now() / 1000);
    const sign = (body: string, secret = WHSEC, t = nowSec()) => `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
    const event = (type: string, object: Record<string, unknown>, livemode = true) => ({ id: "evt_1StubEvent", object: "event", type, livemode, api_version: "2026-11-01", data: { object } });
    const checkoutEvt = (type: string, id = ID, link = LINK) => event(type, { id, object: "checkout.session", payment_link: link });
    const chargeRefunded = (pi = PI) => event("charge.refunded", { id: CH, object: "charge", payment_intent: pi, refunded: true });
    const disputeClosed = (status: string, pi = PI) => event("charge.dispute.closed", { id: "du_1Stub", object: "dispute", charge: CH, payment_intent: pi, status });
    const hook = (ev: unknown, opts: { sig?: string | null; ip?: string; raw?: string } = {}) => {
      const body = opts.raw ?? JSON.stringify(ev);
      const headers: Record<string, string> = { "content-type": "application/json" };
      const sig = opts.sig === undefined ? sign(body) : opts.sig;
      if (sig !== null) headers["stripe-signature"] = sig;
      return call("/stripe/webhook", { method: "POST", headers, body, ip: opts.ip ?? "3.18.12.63" });
    };
    const hooked = () => Object.assign(verified(), { STRIPE_WEBHOOK_SECRET: WHSEC });
    const webhookLines = () => logs.filter((l) => l.includes("stripe.webhook")).map((l) => JSON.parse(l));
    const pendKeys = () => keysWith(PENDING_PREFIX);
    /** Every preorder key with its value: what "nothing changed" compares. */
    const state = () => Object.fromEntries([...env.SESSIONS.map.entries()].filter(([k]) => [PRO_PREFIX, OK_PREFIX, PAID_POLL_PREFIX, IDEA_PREFIX, PENDING_PREFIX, "gone:"].some((p) => k.startsWith(p))));
    const bankSession = (fp: string, piStatus = "processing") =>
      paidSession(ID, fp, { status: "complete", payment_status: "unpaid", payment_intent: { id: PI, object: "payment_intent", status: piStatus, latest_charge: null } });
    /** The store refuses a second write or delete to one key within a second, as Cloudflare's does (the clock is frozen in these tests). */
    const oneWritePerSecond = () => {
      const last = new Map<string, number>();
      const kv = env.SESSIONS;
      const put = kv.put.bind(kv);
      const del = kv.delete.bind(kv);
      const refused: string[] = [];
      const gate = (k: string) => {
        const t = last.get(k);
        if (t !== undefined && Date.now() - t < 1000) {
          refused.push(k.slice(0, k.indexOf(":") + 1));
          throw new Error("KV PUT failed: 429 Too Many Requests");
        }
        last.set(k, Date.now());
      };
      kv.put = async (k: string, v: string, o?: Parameters<typeof put>[2]) => (gate(k), put(k, v, o));
      kv.delete = async (k: string) => (gate(k), del(k));
      return refused;
    };

    beforeEach(() => {
      // Stripe's list of Checkout Sessions filtered by PaymentIntent, from the same stand-in sessions.
      const base = stripeHandler!;
      stripeHandler = async (req) => {
        const u = new URL(req.url);
        if (u.pathname !== "/v1/checkout/sessions") return base(req);
        if (req.headers.get("authorization") !== `Bearer ${KEY}`) return Response.json({ error: {} }, { status: 401 });
        const pi = u.searchParams.get("payment_intent");
        const data = [...sessions.values()].filter((s) => (s.payment_intent as { id?: string } | null)?.id === pi).map((s) => ({ id: s.id, object: "checkout.session", payment_link: s.payment_link }));
        return Response.json({ object: "list", data, has_more: false });
      };
    });

    describe("the signature (checkSignature)", () => {
      const body = '{"id":"evt_1","type":"checkout.session.completed"}';
      it("accepts Stripe's own signature, and refuses a wrong secret, a changed body, a stale or future time, and malformed headers", async () => {
        const t = nowSec();
        expect(await checkSignature(WHSEC, sign(body, WHSEC, t), body, t)).toBe("ok");
        expect(await checkSignature(WHSEC, sign(body, "whsec_someoneElse0123456789abcdef", t), body, t)).toBe("mismatch");
        expect(await checkSignature(WHSEC, sign(body, WHSEC, t), body.replace("evt_1", "evt_2"), t)).toBe("mismatch");
        expect(await checkSignature(WHSEC, sign(body, WHSEC, t - 301), body, t)).toBe("stale");
        expect(await checkSignature(WHSEC, sign(body, WHSEC, t + 301), body, t)).toBe("stale");
        expect(await checkSignature(WHSEC, sign(body, WHSEC, t - 300), body, t)).toBe("ok");
        for (const bad of ["", "garbage", `t=${t}`, `v1=${"a".repeat(64)}`, `t=abc,v1=${"a".repeat(64)}`, `t=${t},v1=xyz`, `t=${t},v0=${"a".repeat(64)}`, "x".repeat(5000)]) {
          expect(await checkSignature(WHSEC, bad, body, t), bad.slice(0, 30)).toBe("malformed");
        }
        expect(await checkSignature(WHSEC, null, body, t)).toBe("malformed");
        expect(await checkSignature("", sign(body, WHSEC, t), body, t)).toBe("malformed");
      });

      it("accepts any one of several v1 entries (a rolled secret signs with both), and ignores other schemes", async () => {
        const t = nowSec();
        const good = sign(body, WHSEC, t).split(",")[1];
        const other = sign(body, "whsec_oldSecret0123456789abcdefghij", t).split(",")[1];
        expect(await checkSignature(WHSEC, `t=${t},${other},${good}`, body, t)).toBe("ok");
        expect(await checkSignature(WHSEC, `t=${t},${good},${other},v0=${"b".repeat(64)}`, body, t)).toBe("ok");
        expect(await checkSignature(WHSEC, `t=${t},${other}`, body, t)).toBe("mismatch");
      });
    });

    it("records a paid checkout within the one delivery, with no cookie, no same-origin headers and nothing set in the answer", async () => {
      hooked();
      const fp = await fpOf("test@example.com");
      sessions.set(ID, paidSession(ID, fp));
      const res = await hook(checkoutEvt("checkout.session.completed"));
      expect(res.status).toBe(200);
      expect(setCookies(res)).toEqual([]);
      const h = await sha256hex(ID);
      expect(JSON.parse(env.SESSIONS.map.get(`${PRO_PREFIX}${fp}`)!)).toMatchObject({ s: "paid", ids: [{ h, m: "live", pi: PI }] });
      expect(okKeys()).toEqual([`${OK_PREFIX}${h}`]);
      expect(webhookLines()).toEqual([{ level: "info", event: "stripe.webhook", type: "checkout.session.completed", outcome: "recorded" }]);
      // The buyer's app shows it at the next sign-in or session check, with no thanks page at all.
      const a = await signIn();
      expect((await getJson("/api/session", a.cookie)).body.pro.done).toBe(true);
    });

    it("isn't held to the per-address limits: Stripe's shared addresses can deliver many in a minute", async () => {
      hooked();
      const fp = await fpOf("test@example.com");
      sessions.set(ID, paidSession(ID, fp));
      for (let i = 0; i < 15; i++) expect((await hook(checkoutEvt("checkout.session.completed"), { ip: "3.18.12.63" })).status).toBe(200);
    });

    it("the secret missing, empty or blank: 503, nothing read or written, Stripe never asked", async () => {
      for (const secret of [undefined, "", "  \n"]) {
        hooked();
        if (secret === undefined) delete env.STRIPE_WEBHOOK_SECRET;
        else env.STRIPE_WEBHOOK_SECRET = secret;
        const fp = await fpOf("test@example.com");
        sessions.set(ID, paidSession(ID, fp));
        logs.length = 0;
        const res = await hook(checkoutEvt("checkout.session.completed"), { sig: sign(JSON.stringify(checkoutEvt("checkout.session.completed")), "") });
        expect(res.status, String(secret)).toBe(503);
        expect(res.headers.get("retry-after")).toBe("60");
        expect(state()).toEqual({});
        expect(stripeCalls).toEqual([]);
        expect(webhookLines()).toEqual([{ level: "error", event: "stripe.webhook", type: "unknown", outcome: "unconfigured" }]);
      }
    });

    it("unsigned POSTs with the secret unset: 20 of them make a bounded number of log lines, all still 503", async () => {
      hooked();
      delete env.STRIPE_WEBHOOK_SECRET;
      logs.length = 0;
      for (let i = 0; i < 20; i++) expect((await hook(checkoutEvt("checkout.session.completed"), { sig: null })).status).toBe(503);
      expect(logs.length).toBeLessThanOrEqual(6);
      expect(logs.length).toBeGreaterThan(0);
    });

    it("a bad, stale or missing signature, or an oversized body: refused before anything is parsed or asked", async () => {
      hooked();
      const fp = await fpOf("test@example.com");
      sessions.set(ID, paidSession(ID, fp));
      const ev = checkoutEvt("checkout.session.completed");
      const body = JSON.stringify(ev);
      logs.length = 0;
      expect((await hook(ev, { sig: sign(body, "whsec_wrong0123456789abcdefghijkl") })).status).toBe(400);
      expect((await hook(ev, { sig: sign(body, WHSEC, nowSec() - 3600) })).status).toBe(400);
      expect((await hook(ev, { sig: null })).status).toBe(400);
      expect((await hook(ev, { sig: "t=1,v1=nothex" })).status).toBe(400);
      // Signed, but changed on the way.
      expect((await hook(ev, { sig: sign(body), raw: body.replace(LINK, "plink_1SomeOtherLink000000") })).status).toBe(400);
      const big = JSON.stringify({ ...ev, pad: "x".repeat(300 * 1024) });
      expect((await hook(ev, { raw: big, sig: sign(big) })).status).toBe(413);
      expect(state()).toEqual({});
      expect(stripeCalls).toEqual([]);
      const refused = logs.filter((l) => l.includes("stripe.webhook_refused")).map((l) => JSON.parse(l).reason);
      expect(refused).toEqual(["mismatch", "stale", "no_signature", "malformed", "mismatch", "too_large"]);
      // Only GET is not allowed at all.
      expect((await call("/stripe/webhook")).status).toBe(405);
    });

    it("a signed body that isn't an event: 400; an event type it doesn't act on, or another mode, or another link: 200 and ignored, Stripe not asked", async () => {
      hooked();
      const fp = await fpOf("test@example.com");
      sessions.set(ID, paidSession(ID, fp));
      expect((await hook(null, { raw: "not json" })).status).toBe(400);
      expect((await hook({ type: "checkout.session.completed" })).status).toBe(400);
      logs.length = 0;
      expect((await hook(event("customer.created", { id: "cus_1", object: "customer" }))).status).toBe(200);
      expect((await hook({ ...checkoutEvt("checkout.session.completed"), livemode: false })).status).toBe(200);
      expect((await hook(checkoutEvt("checkout.session.completed", ID, "plink_1SomeOtherLink000000"))).status).toBe(200);
      expect((await hook(event("charge.refunded", { id: CH, object: "charge", payment_intent: null }))).status).toBe(200);
      expect(webhookLines().map((l) => [l.type, l.outcome])).toEqual([
        ["other", "ignored"],
        ["checkout.session.completed", "ignored"],
        ["checkout.session.completed", "ignored"],
        ["charge.refunded", "ignored"],
      ]);
      expect(stripeCalls).toEqual([]);
      expect(state()).toEqual({});
    });

    it("a refund or dispute for another product on the account (no checkout on this link): 200 and ignored, nothing written", async () => {
      hooked();
      const otherPi = "pi_3OtherProduct0000000001";
      sessions.set("cs_live_otherProduct000000000001", { ...paidSession("cs_live_otherProduct000000000001", await fpOf("test@example.com")), payment_link: "plink_1SomeOtherLink000000", payment_intent: { id: otherPi } });
      expect((await hook(chargeRefunded(otherPi))).status).toBe(200);
      expect((await hook(disputeClosed("lost", "pi_3NoSuchPayment000000001"))).status).toBe(200);
      expect(webhookLines().map((l) => l.outcome)).toEqual(["ignored", "ignored"]);
      expect(stripeCalls.every((c) => new URL(c.url).pathname === "/v1/checkout/sessions")).toBe(true);
      expect(state()).toEqual({});
    });

    it("a bank payment: completed writes the pending record; it clears (async_payment_succeeded) and is recorded; the pending record goes", async () => {
      hooked();
      const fp = await fpOf("test@example.com");
      sessions.set(ID, bankSession(fp));
      expect((await hook(checkoutEvt("checkout.session.completed"))).status).toBe(200);
      expect(pendKeys()).toEqual([`${PENDING_PREFIX}${fp}`]);
      expect(proKeys()).toEqual([]);
      const a = await signIn();
      expect((await getJson("/api/session", a.cookie)).body.pro.pending).toBe(true);
      sessions.set(ID, paidSession(ID, fp, { status: "complete" }));
      expect((await hook(checkoutEvt("checkout.session.async_payment_succeeded"))).status).toBe(200);
      expect(pendKeys()).toEqual([]);
      expect(JSON.parse(env.SESSIONS.map.get(`${PRO_PREFIX}${fp}`)!).s).toBe("paid");
      expect((await getJson("/api/session", a.cookie)).body.pro.done).toBe(true);
      expect(webhookLines().map((l) => [l.type, l.outcome])).toEqual([
        ["checkout.session.completed", "pending"],
        ["checkout.session.async_payment_succeeded", "recorded"],
      ]);
    });

    it("a bank payment that fails (async_payment_failed): the pending record goes, nothing recorded, the offer comes back", async () => {
      hooked();
      const fp = await fpOf("test@example.com");
      sessions.set(ID, bankSession(fp));
      await hook(checkoutEvt("checkout.session.completed"));
      expect(pendKeys().length).toBe(1);
      sessions.set(ID, bankSession(fp, "requires_payment_method"));
      expect((await hook(checkoutEvt("checkout.session.async_payment_failed"))).status).toBe(200);
      expect(pendKeys()).toEqual([]);
      expect(proKeys()).toEqual([]);
      expect(webhookLines().at(-1)).toEqual({ level: "info", event: "stripe.webhook", type: "checkout.session.async_payment_failed", outcome: "pending_failed" });
      const a = await signIn();
      expect((await getJson("/api/session", a.cookie)).body.pro.url).toBe(OFFER.PRO_URL);
    });

    it("charge.refunded for a partial refund: the payment, its vote and idea and Pro stay", async () => {
      hooked();
      const a = await signIn();
      const fp = await fpOf("test@example.com");
      await start(a.cookie);
      sessions.set(ID, paidSession(ID, fp));
      await hook(checkoutEvt("checkout.session.completed"));
      await post({ session_id: ID, choice: "ical" }, a.cookie);
      await post({ session_id: ID, idea: "a poster" }, a.cookie);
      const before = state();
      sessions.set(ID, paidSession(ID, fp, { payment_intent: { id: PI, object: "payment_intent", latest_charge: { object: "charge", refunded: false, amount: 1900, amount_refunded: 500 } } }));
      logs.length = 0;
      expect((await hook(event("charge.refunded", { id: CH, object: "charge", payment_intent: PI, refunded: false, amount: 1900, amount_refunded: 500 }))).status).toBe(200);
      expect(state()).toEqual(before);
      expect(webhookLines().map((l) => l.outcome)).not.toContain("removed");
      expect((await getJson("/api/session", a.cookie)).body.pro.done).toBe(true);
    });

    it("charge.refunded: found through the payment's checkout, then the payment, its vote, idea and marker are removed; another payment on the record stays", async () => {
      hooked();
      const a = await signIn();
      const fp = await fpOf("test@example.com");
      await start(a.cookie);
      const ID2 = ID.replace("a1B2", "k7Q9");
      const PI2 = "pi_3StubPaymentIntent0002";
      sessions.set(ID, paidSession(ID, fp));
      sessions.set(ID2, paidSession(ID2, fp, { payment_intent: { id: PI2, object: "payment_intent", latest_charge: { object: "charge", refunded: false, amount_refunded: 0 } } }));
      await hook(checkoutEvt("checkout.session.completed"));
      await hook(checkoutEvt("checkout.session.completed", ID2));
      await post({ session_id: ID, choice: "ical" }, a.cookie);
      await post({ session_id: ID, idea: "a poster" }, a.cookie);
      const h = await sha256hex(ID);
      sessions.set(ID, paidSession(ID, fp, { payment_intent: { id: PI, object: "payment_intent", latest_charge: { object: "charge", refunded: true, amount_refunded: 1900 } } }));
      logs.length = 0;
      expect((await hook(chargeRefunded())).status).toBe(200);
      for (const k of [`${PAID_POLL_PREFIX}${h}`, `${IDEA_PREFIX}${h}`, `${OK_PREFIX}${h}`]) expect(env.SESSIONS.map.has(k), k).toBe(false);
      const rec = JSON.parse(env.SESSIONS.map.get(`${PRO_PREFIX}${fp}`)!);
      expect(rec.ids.map((i: { pi: string }) => i.pi)).toEqual([PI2]);
      expect(webhookLines()).toEqual([{ level: "info", event: "stripe.webhook", type: "charge.refunded", outcome: "removed" }]);
      // The lookup asked for this payment's checkouts only.
      const list = stripeCalls.find((c) => new URL(c.url).pathname === "/v1/checkout/sessions")!;
      expect(new URL(list.url).searchParams.get("payment_intent")).toBe(PI);
    });

    it("charge.dispute.closed: lost removes the payment; won changes nothing", async () => {
      hooked();
      const fp = await fpOf("test@example.com");
      sessions.set(ID, paidSession(ID, fp, { payment_intent: { id: PI, object: "payment_intent", latest_charge: disputedCharge } }));
      disputeAnswer = { status: 200, data: [{ status: "won" }] };
      await hook(checkoutEvt("checkout.session.completed"));
      const before = state();
      expect(proKeys().length).toBe(1);
      expect((await hook(disputeClosed("won"))).status).toBe(200);
      expect(state()).toEqual(before);
      disputeAnswer = { status: 200, data: [{ status: "lost" }] };
      expect((await hook(disputeClosed("lost"))).status).toBe(200);
      expect(proKeys()).toEqual([]);
      expect(okKeys()).toEqual([]);
      expect(webhookLines().map((l) => l.outcome)).toEqual(["recorded", "nothing", "removed"]);
    });

    it("a refund that takes nothing off logs 'nothing', not 'removed': an unlinked payment's refund, a repeat, and a completion after its refund", async () => {
      hooked();
      const fp = await fpOf("test@example.com");
      const refundedCharge = { id: PI, object: "payment_intent", latest_charge: { object: "charge", refunded: true, amount_refunded: 1900 } };
      sessions.set(ID, paidSession(ID, "", { client_reference_id: null, payment_intent: refundedCharge }));
      logs.length = 0;
      expect((await hook(chargeRefunded())).status).toBe(200);
      sessions.set(ID, paidSession(ID, fp));
      await hook(checkoutEvt("checkout.session.completed"));
      sessions.set(ID, paidSession(ID, fp, { payment_intent: refundedCharge }));
      await hook(chargeRefunded());
      await hook(chargeRefunded());
      await hook(checkoutEvt("checkout.session.completed"));
      expect(webhookLines().map((l) => l.outcome)).toEqual(["nothing", "recorded", "removed", "nothing", "nothing"]);
      expect(proKeys()).toEqual([]);
    });

    it("the event's own fields are never trusted: a 'refunded' event for a payment Stripe says stands removes nothing", async () => {
      hooked();
      const fp = await fpOf("test@example.com");
      sessions.set(ID, paidSession(ID, fp));
      await hook(checkoutEvt("checkout.session.completed"));
      const before = state();
      expect((await hook(chargeRefunded())).status).toBe(200);
      expect((await hook(disputeClosed("lost"))).status).toBe(200);
      expect(state()).toEqual(before);
    });

    it("duplicates: the same event delivered again writes nothing", async () => {
      hooked();
      vi.useFakeTimers({ toFake: ["Date"] });
      oneWritePerSecond();
      const fp = await fpOf("test@example.com");
      sessions.set(ID, paidSession(ID, fp));
      const ev = checkoutEvt("checkout.session.completed");
      expect((await hook(ev)).status).toBe(200);
      const puts = env.SESSIONS.puts;
      const before = state();
      // Within the same second, as a retry can come: no write, so the store's one-a-second limit is never met.
      for (let i = 0; i < 3; i++) expect((await hook(ev)).status).toBe(200);
      expect(env.SESSIONS.puts).toBe(puts);
      expect(state()).toEqual(before);
      expect(webhookLines().map((l) => l.outcome)).toEqual(["recorded", "nothing", "nothing", "nothing"]);
    });

    it("out of order: a refund delivered before the completion, and a late completion after it, record nothing", async () => {
      hooked();
      const fp = await fpOf("test@example.com");
      // By the time either arrives, Stripe says refunded.
      sessions.set(ID, paidSession(ID, fp, { payment_intent: { id: PI, object: "payment_intent", latest_charge: { object: "charge", refunded: true, amount_refunded: 1900 } } }));
      expect((await hook(chargeRefunded())).status).toBe(200);
      expect((await hook(checkoutEvt("checkout.session.completed"))).status).toBe(200);
      expect(state()).toEqual({});
    });

    it("out of order: a 'failed' delivered after 'succeeded' leaves the paid record (Stripe says paid)", async () => {
      hooked();
      const fp = await fpOf("test@example.com");
      sessions.set(ID, paidSession(ID, fp, { status: "complete" }));
      await hook(checkoutEvt("checkout.session.async_payment_succeeded"));
      const before = state();
      expect((await hook(checkoutEvt("checkout.session.async_payment_failed"))).status).toBe(200);
      expect(state()).toEqual(before);
    });

    it("days late: a completion delivered after a deletion request meets the tombstone and writes nothing", async () => {
      hooked();
      vi.useFakeTimers({ toFake: ["Date"] });
      const fp = await fpOf("test@example.com");
      sessions.set(ID, paidSession(ID, fp));
      await hook(checkoutEvt("checkout.session.completed"));
      await deleteAccountData(env.SESSIONS as unknown as AdminKV, fp, [], { unlistedOk: true });
      vi.setSystemTime(Date.now() + 3 * DAY);
      expect((await hook(checkoutEvt("checkout.session.completed"))).status).toBe(200);
      expect(proKeys()).toEqual([]);
      expect(okKeys()).toEqual([]);
      expect(webhookLines().at(-1)!.outcome).toBe("tombstoned");
      // A bank payment that clears after its deletion request: no pending record comes back either.
      sessions.set(ID, bankSession(fp));
      expect((await hook(checkoutEvt("checkout.session.completed"))).status).toBe(200);
      expect(pendKeys()).toEqual([]);
    });

    it("unlinked: paid with no account reference writes nothing and logs pro.paid_unlinked, as the thanks page does", async () => {
      hooked();
      sessions.set(ID, paidSession(ID, "", { client_reference_id: null }));
      logs.length = 0;
      expect((await hook(checkoutEvt("checkout.session.completed"))).status).toBe(200);
      expect(state()).toEqual({});
      expect(logs.map((l) => JSON.parse(l))).toEqual([
        { level: "error", event: "pro.paid_unlinked", status: 200 },
        { level: "info", event: "stripe.webhook", type: "checkout.session.completed", outcome: "unlinked" },
      ]);
    });

    // Every way it can fail: nothing written or removed, 503 so Stripe delivers again, and the next delivery converges.
    const failures: [string, () => void, string][] = [
      ["the read key missing", () => void delete env.STRIPE_READ_KEY, "checkout.session.completed"],
      ["the read key without Checkout Sessions permission (403)", () => void (stripeHandler = async () => Response.json({ error: {} }, { status: 403 })), "checkout.session.completed"],
      ["Stripe down (500)", () => void (stripeHandler = async () => new Response("down", { status: 500 })), "checkout.session.completed"],
      ["a Stripe timeout", () => void (stripeHandler = async () => { throw new DOMException("timeout", "TimeoutError"); }), "charge.refunded"],
      ["the session list failing, for a refund", () => void (stripeHandler = async () => new Response("down", { status: 502 })), "charge.refunded"],
      ["the dispute unreadable (no Disputes permission)", () => void (disputeAnswer = { status: 403 }), "charge.dispute.closed"],
      ["the store refusing writes", () => void (env.SESSIONS.put = env.SESSIONS.delete = async () => { throw new Error("KV PUT failed: 429 Too Many Requests"); }), "charge.refunded"],
      ["the store failing reads", () => void (env.SESSIONS.get = async () => { throw new Error("KV GET failed: 500"); }), "checkout.session.completed"],
    ];
    for (const [name, breakIt, type] of failures) {
      it(`fails closed, answers 503 and changes nothing: ${name}`, async () => {
        hooked();
        const fp = await fpOf("test@example.com");
        // Before: one paid record (for the refund and dispute rows, Stripe now says reversed; for the others, a second checkout is new).
        const disputed = type === "charge.dispute.closed";
        sessions.set(ID, paidSession(ID, fp, disputed ? { payment_intent: { id: PI, object: "payment_intent", latest_charge: disputedCharge } } : {}));
        disputeAnswer = { status: 200, data: [{ status: "won" }] };
        await hook(checkoutEvt("checkout.session.completed"));
        const ID2 = ID.replace("a1B2", "p8R4");
        sessions.set(ID2, paidSession(ID2, fp, { payment_intent: { id: "pi_3StubPaymentIntent0003", object: "payment_intent", latest_charge: { object: "charge", refunded: false, amount_refunded: 0 } } }));
        if (type === "charge.refunded") sessions.set(ID, paidSession(ID, fp, { payment_intent: { id: PI, object: "payment_intent", latest_charge: { object: "charge", refunded: true, amount_refunded: 1900 } } }));
        if (disputed) disputeAnswer = { status: 200, data: [{ status: "lost" }] };
        const before = state();
        const kv = { get: env.SESSIONS.get, put: env.SESSIONS.put, delete: env.SESSIONS.delete };
        const working = stripeHandler;
        const ev = type === "charge.refunded" ? chargeRefunded() : disputed ? disputeClosed("lost") : checkoutEvt(type, ID2);
        breakIt();
        logs.length = 0;
        const res = await hook(ev);
        expect(res.status).toBe(503);
        expect(res.headers.get("retry-after")).toBe("60");
        Object.assign(env.SESSIONS, kv);
        expect(state()).toEqual(before);
        expect(webhookLines()).toEqual([{ level: "error", event: "stripe.webhook", type, outcome: "unavailable" }]);
        // Fixed: Stripe's next delivery converges.
        env.STRIPE_READ_KEY = KEY;
        stripeHandler = working;
        if (disputed) disputeAnswer = { status: 200, data: [{ status: "lost" }] };
        expect((await hook(ev)).status).toBe(200);
        if (type === "checkout.session.completed") expect(JSON.parse(env.SESSIONS.map.get(`${PRO_PREFIX}${fp}`)!).ids.length).toBe(2);
        else expect(proKeys()).toEqual([]);
      });
    }

    it("no webhook log line holds the secret, an id, a fingerprint, a hash, the link or the body", async () => {
      hooked();
      const fp = await fpOf("test@example.com");
      sessions.set(ID, paidSession(ID, fp));
      await hook(checkoutEvt("checkout.session.completed"));
      await hook(checkoutEvt("checkout.session.completed"), { sig: sign("x", "whsec_wrong0123456789abcdefghijkl") });
      sessions.set(ID, paidSession(ID, fp, { payment_intent: { id: PI, object: "payment_intent", latest_charge: { object: "charge", refunded: true, amount_refunded: 1900 } } }));
      await hook(chargeRefunded());
      stripeHandler = async () => new Response(`bad ${KEY} ${ID}`, { status: 500 });
      await hook(checkoutEvt("checkout.session.completed"));
      const all = logs.join("\n");
      for (const bad of [WHSEC, KEY, "rk_live", ID, PI, CH, fp, await sha256hex(ID), "plink_", "evt_", "bad "]) expect(all, bad).not.toContain(bad);
    });

    describe("racing the thanks page", () => {
      it("webhook first, then the thanks page a moment later: one record, the page shows it, no second write", async () => {
        hooked();
        vi.useFakeTimers({ toFake: ["Date"] });
        oneWritePerSecond();
        const a = await signIn();
        const fp = await fpOf("test@example.com");
        vi.setSystemTime(Date.now() + 5000);
        await start(a.cookie);
        vi.setSystemTime(Date.now() + 30_000);
        sessions.set(ID, paidSession(ID, fp));
        expect((await hook(checkoutEvt("checkout.session.completed"))).status).toBe(200);
        const before = state();
        const res = await thanks(ID, a.cookie);
        expect(res.status).toBe(200);
        expect(await res.text()).toContain("Thanks for preordering Pro");
        expect(state()).toEqual(before);
        expect((await getJson("/api/session", a.cookie)).body.pro.done).toBe(true);
        expect(logs.join("\n")).not.toContain("unhandled");
      });

      it("the thanks page first, then the webhook in the same second: the webhook writes nothing and answers 200", async () => {
        hooked();
        vi.useFakeTimers({ toFake: ["Date"] });
        oneWritePerSecond();
        const a = await signIn();
        const fp = await fpOf("test@example.com");
        vi.setSystemTime(Date.now() + 5000);
        await start(a.cookie);
        vi.setSystemTime(Date.now() + 30_000);
        sessions.set(ID, paidSession(ID, fp));
        expect((await thanks(ID, a.cookie)).status).toBe(200);
        const before = state();
        expect((await hook(checkoutEvt("checkout.session.completed"))).status).toBe(200);
        expect(state()).toEqual(before);
        expect(webhookLines().at(-1)!.outcome).toBe("nothing");
      });

      it("both at once, each seeing no record (the store refuses the second write): both converge, neither says 'Something went wrong'", async () => {
        hooked();
        vi.useFakeTimers({ toFake: ["Date"] });
        const refused = oneWritePerSecond();
        const a = await signIn();
        const fp = await fpOf("test@example.com");
        vi.setSystemTime(Date.now() + 5000);
        await start(a.cookie);
        vi.setSystemTime(Date.now() + 30_000);
        sessions.set(ID, paidSession(ID, fp));
        // Both read before either writes.
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        let reads = 0;
        const get = env.SESSIONS.get.bind(env.SESSIONS);
        env.SESSIONS.get = async (k: string) => {
          const v = await get(k);
          if (k.startsWith(PRO_PREFIX) && ++reads <= 2) {
            if (reads === 2) release();
            await gate;
          }
          return v;
        };
        // (The page without the cookie, so the only reads of the record are the two writers' own.)
        const [page, delivery] = await Promise.all([thanks(ID), hook(checkoutEvt("checkout.session.completed"))]);
        env.SESSIONS.get = get;
        // Both wrote the record, the store refused the second, and the refused one read back (the third read) the same
        // record and carried on; the same for the marker.
        expect(reads).toBe(3);
        expect(refused).toEqual(["pro:", "poll:"]);
        expect(page.status).toBe(200);
        expect(delivery.status).toBe(200);
        expect(logs.join("\n")).not.toContain("unhandled");
        expect(JSON.parse(env.SESSIONS.map.get(`${PRO_PREFIX}${fp}`)!)).toMatchObject({ s: "paid", ids: [{ pi: PI }] });
        // A second later, the reload and Stripe's retry both land on the same records.
        vi.setSystemTime(Date.now() + 2000);
        const before = state();
        expect((await thanks(ID, a.cookie)).status).toBe(200);
        expect((await hook(checkoutEvt("checkout.session.completed"))).status).toBe(200);
        expect(state()).toEqual(before);
      });

      it("a store read that still shows no record where the buyer is: the app doesn't offer the payment page again for ten minutes", async () => {
        hooked();
        vi.useFakeTimers({ toFake: ["Date"] });
        const a = await signIn();
        const fp = await fpOf("test@example.com");
        await start(a.cookie);
        sessions.set(ID, paidSession(ID, fp));
        expect((await hook(checkoutEvt("checkout.session.completed"))).status).toBe(200);
        // At the buyer's location the paid record still reads as missing (a cached absence), and every write of it is refused.
        const get = env.SESSIONS.get.bind(env.SESSIONS);
        const put = env.SESSIONS.put.bind(env.SESSIONS);
        env.SESSIONS.get = async (k: string) => (k.startsWith(PRO_PREFIX) ? null : get(k));
        env.SESSIONS.put = async (k: string, v: string, o?: Parameters<typeof put>[2]) => {
          if (k.startsWith(PRO_PREFIX)) throw new Error("KV PUT failed: 429 Too Many Requests");
          return put(k, v, o);
        };
        const res = await thanks(ID, a.cookie);
        expect(res.status).toBe(200);
        expect(typeof sessionRec().paidAt).toBe("number");
        expect((await getJson("/api/session", a.cookie)).body.pro.done).toBe(true);
        expect(await (await start(a.cookie)).json()).toEqual({ url: "/pro/thanks" });
        // Another account's session opening the same link gets no such note.
        const b = await signIn("other@example.com");
        await start(b.cookie);
        await thanks(ID, b.cookie);
        expect(((await (await start(b.cookie)).json()) as { url: string }).url).toContain("client_reference_id=");
        // After ten minutes the note no longer stands in: the store's own answer counts again.
        vi.setSystemTime(Date.now() + 11 * 60 * 1000);
        expect((await getJson("/api/session", a.cookie)).body.pro.done).toBeUndefined();
        env.SESSIONS.get = get;
        expect((await getJson("/api/session", a.cookie)).body.pro.done).toBe(true);
      });

      it("the thanks page alone, with its record write refused: 'reload in a minute' (503), the session still noted, never 'Something went wrong'", async () => {
        hooked();
        const a = await signIn();
        const fp = await fpOf("test@example.com");
        await start(a.cookie);
        sessions.set(ID, paidSession(ID, fp));
        const put = env.SESSIONS.put.bind(env.SESSIONS);
        env.SESSIONS.put = async (k: string, v: string, o?: Parameters<typeof put>[2]) => {
          if (k.startsWith(PRO_PREFIX)) throw new Error("KV PUT failed: 429 Too Many Requests");
          return put(k, v, o);
        };
        const res = await thanks(ID, a.cookie);
        expect(res.status).toBe(503);
        expect(await res.text()).toContain("Couldn&#39;t confirm your payment yet");
        expect(typeof sessionRec().paidAt).toBe("number");
        expect(await (await start(a.cookie)).json()).toEqual({ url: "/pro/thanks" });
        env.SESSIONS.put = put;
        expect((await thanks(ID, a.cookie)).status).toBe(200);
        expect(proKeys()).toEqual([`${PRO_PREFIX}${fp}`]);
      });
    });

    it("a vote or idea sent twice within a second (the store refuses the second write) is saved once, with no error page", async () => {
      hooked();
      vi.useFakeTimers({ toFake: ["Date"] });
      oneWritePerSecond();
      const a = await signIn();
      const fp = await fpOf("test@example.com");
      await start(a.cookie);
      sessions.set(ID, paidSession(ID, fp));
      await hook(checkoutEvt("checkout.session.completed"));
      const h = await sha256hex(ID);
      // The second send of the same form races the first: both read before either writes.
      for (const fields of [{ session_id: ID, choice: "ical" }, { session_id: ID, idea: "a poster" }] as Record<string, string>[]) {
        const get = env.SESSIONS.get.bind(env.SESSIONS);
        let n = 0;
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        env.SESSIONS.get = async (k: string) => {
          const v = await get(k);
          if ((k.startsWith(PAID_POLL_PREFIX) || k.startsWith(IDEA_PREFIX)) && ++n <= 2) {
            if (n === 2) release();
            await gate;
          }
          return v;
        };
        const both = await Promise.all([post(fields, a.cookie), post(fields, a.cookie)]);
        env.SESSIONS.get = get;
        expect(both.map((r) => r.status)).toEqual([303, 303]);
      }
      expect(env.SESSIONS.map.get(`${PAID_POLL_PREFIX}${h}`)).toBe("ical");
      expect(env.SESSIONS.map.get(`${IDEA_PREFIX}${h}`)).toBe("a poster");
      expect(logs.join("\n")).not.toContain("unhandled");
    });

    it("any other write the store refuses answers 'try again in a minute' (503), not 'Something went wrong'", async () => {
      hooked();
      const a = await signIn();
      env.SESSIONS.put = env.SESSIONS.delete = async () => {
        throw new Error("KV PUT failed: 429 Too Many Requests");
      };
      const res = await call("/auth/disconnect", { method: "POST", cookie: a.cookie, headers: { "x-notjust-today": "1", origin: ORIGIN, "sec-fetch-site": "same-origin" } });
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("60");
      expect(logs.map((l) => JSON.parse(l)).filter((l) => l.event === "store.write_refused")).toEqual([{ level: "error", event: "store.write_refused", route: "/auth/disconnect" }]);
      expect(logs.join("\n")).not.toContain("unhandled");
    });

    it("store.write_refused is throttled per route: one person repeating a refused write gets at most five lines a minute", async () => {
      hooked();
      const a = await signIn();
      env.SESSIONS.put = env.SESSIONS.delete = async () => {
        throw new Error("KV PUT failed: 429 Too Many Requests");
      };
      vi.setSystemTime(Date.now() + 120_000);
      logs.length = 0;
      for (let i = 0; i < 9; i++) {
        const res = await call("/auth/disconnect", { method: "POST", cookie: a.cookie, headers: { "x-notjust-today": "1", origin: ORIGIN, "sec-fetch-site": "same-origin" } });
        expect(res.status).toBe(503);
      }
      const lines = logs.map((l) => JSON.parse(l)).filter((l) => l.event === "store.write_refused");
      expect(lines).toEqual(Array(5).fill({ level: "error", event: "store.write_refused", route: "/auth/disconnect" }));
    });
  });

  it("no log line holds the key, an id, a hash, a fingerprint, a payment reference or anything Stripe said", async () => {
    verified();
    const a = await signIn();
    const fp = await fpOf("test@example.com");
    await start(a.cookie);
    sessions.set(ID, paidSession(ID, fp));
    await thanks(ID, a.cookie);
    await thanks(ID.replace("a1B2", "zzzz"), a.cookie); // 404 at Stripe
    stripeHandler = async () => new Response(JSON.stringify({ error: { message: `bad ${KEY} ${ID} ${PI}` } }), { status: 500 });
    await thanks(ID.replace("a1B2", "yyyy"), a.cookie);
    await post({ session_id: ID, choice: "ical" }, a.cookie);
    await getJson("/api/session", a.cookie);
    await call("/api/key-check", { cookie: a.cookie });
    const all = logs.join("\n");
    for (const bad of [KEY, "rk_live", ID, PI, fp, await sha256hex(ID), "plink_", "ical", "bad ", await keyCheck(ACCOUNT_KEY)]) expect(all, bad).not.toContain(bad);
  });
});

describe("a paid record is found when someone signs in", () => {
  const ID = "cs_live_a1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXyZa1B2c3D4e5F6g7H8i9J0kLmN";
  const proKeys = () => [...env.SESSIONS.map.keys()].filter((k) => k.startsWith(PRO_PREFIX));
  const sessionRecs = () => [...env.SESSIONS.map.entries()].filter(([k]) => k.startsWith("session:")).map(([, v]) => JSON.parse(v));
  const open = () => Object.assign(env, OFFER);
  const paidFor = async (email: string) => {
    const fp = await fingerprint(ACCOUNT_KEY, email);
    await env.SESSIONS.put(`${PRO_PREFIX}${fp}`, JSON.stringify({ s: "paid", ids: [{ h: await sha256hex(ID), m: "live" }] }), { metadata: { s: "paid" } });
    return fp;
  };
  const countListCalls = () => {
    const counter = { n: 0 };
    googleHook = (req) => {
      if (new URL(req.url).pathname.includes("/calendarList")) counter.n++;
      return undefined;
    };
    return counter;
  };
  const done = { url: "/pro/thanks", price: "$19", shipsBy: "February 2027", done: true };

  it("a paid record: the fingerprint is kept on the new session and the app shows it with no Continue", async () => {
    open();
    const fp = await paidFor("test@example.com");
    const a = await signIn();
    expect(a.res.status).toBe(302);
    expect(sessionRecs()[0].acct).toBe(fp);
    expect((await getJson("/api/session", a.cookie)).body.pro).toEqual(done);
    // Another account that never preordered keeps nothing.
    const b = await signIn("other@example.com");
    const none = sessionRecs().filter((r) => r.acct === undefined);
    expect(none.length).toBe(1);
    expect(typeof none[0].lkAt).toBe("number");
    expect((await getJson("/api/session", b.cookie)).body.pro.done).toBeUndefined();
  });

  it("no record: the fingerprint is kept nowhere, and the app doesn't look again", async () => {
    open();
    const calls = countListCalls();
    const a = await signIn();
    expect(calls.n).toBe(1);
    expect(sessionRecs()[0].acct).toBeUndefined();
    expect([...env.SESSIONS.map.values()].join(" ")).not.toContain(await fingerprint(ACCOUNT_KEY, "test@example.com"));
    expect(proKeys()).toEqual([]);
    for (let i = 0; i < 3; i++) await getJson("/api/session", a.cookie);
    expect(calls.n).toBe(1);
  });

  it("only while the offer is open: closed, no fingerprint is worked out and Google isn't asked", async () => {
    const calls = countListCalls();
    const a = await signIn();
    await getJson("/api/session", a.cookie);
    expect(calls.n).toBe(0);
    expect(sessionRecs()[0].lkAt).toBeUndefined();
  });

  it("a session from before the change looks once, on the session check", async () => {
    const a = await signIn("test@example.com"); // the offer isn't open yet: like a session from before this change
    const c = await signIn("third@example.com");
    const fp = await paidFor("test@example.com");
    open();
    const calls = countListCalls();
    expect((await getJson("/api/session", a.cookie)).body.pro).toEqual(done);
    expect(calls.n).toBe(1);
    expect(sessionRecs().find((r) => r.acct)!.acct).toBe(fp);
    for (let i = 0; i < 3; i++) await getJson("/api/session", a.cookie);
    expect(calls.n).toBe(1);
    // One whose account has no record looks once too.
    for (let i = 0; i < 3; i++) await getJson("/api/session", c.cookie);
    expect(calls.n).toBe(2);
  });

  it("X37: sign-in writes the new session once, so a store that takes one write a second per key never fails it", async () => {
    // Cloudflare's store refuses a second write to one key within a second; this stand-in does the same.
    const lastPut = new Map<string, number>();
    const put = env.SESSIONS.put.bind(env.SESSIONS);
    env.SESSIONS.put = async (k: string, v: string, o?: Parameters<typeof put>[2]) => {
      const last = lastPut.get(k);
      if (last !== undefined && Date.now() - last < 1000) throw new Error("KV PUT failed: 429 Too Many Requests");
      lastPut.set(k, Date.now());
      return put(k, v, o);
    };
    open();
    const fp = await paidFor("test@example.com");
    for (const user of ["test@example.com", "other@example.com"]) {
      const before = env.SESSIONS.puts;
      const a = await signIn(user);
      expect(a.res.status, user).toBe(302);
      expect(a.cookie, user).toBeTruthy();
      expect(env.SESSIONS.puts - before, user).toBe(1);
    }
    const recs = sessionRecs();
    expect(recs.map((r) => r.acct ?? null).sort()).toEqual([fp, null].sort());
    expect(recs.every((r) => typeof r.lkAt === "number")).toBe(true);
    expect(logs.join("\n")).not.toContain("unhandled");
  });

  it("a Google error never fails the sign-in, and the session check tries again", async () => {
    open();
    await paidFor("test@example.com");
    let fail = true;
    googleHook = (req) => (fail && new URL(req.url).pathname.includes("/calendarList") ? new Response("down", { status: 503 }) : undefined);
    const a = await signIn();
    expect(a.res.status).toBe(302);
    expect(a.cookie).toBeTruthy();
    expect(sessionRecs()[0].acct).toBeUndefined();
    const lines = logs.filter((l) => l.includes("pro.lookup_skipped"));
    expect(lines.map((l) => JSON.parse(l))).toEqual([{ level: "warn", event: "pro.lookup_skipped", reason: "failed" }]);
    expect(logs.join("\n")).not.toContain("test@example.com");
    fail = false;
    expect((await getJson("/api/session", a.cookie)).body.pro).toEqual(done);
  });

  it("a slow Google is let go after 3 seconds: the sign-in goes through", async () => {
    open();
    await paidFor("test@example.com");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let release: (r: Response) => void = () => {};
    googleHook = (req) => (new URL(req.url).pathname.includes("/calendarList") ? new Promise<Response>((res) => (release = res)) : undefined);
    let settled = false;
    const signing = signIn().then((r) => ((settled = true), r));
    // Real I/O (the sign-in's hashing and store) comes before the look starts its 3 second timer: wait for the timer
    // first, so a slow machine doesn't spend the ticks before the clock starts.
    for (let i = 0; i < 5000 && vi.getTimerCount() === 0; i++) await new Promise((r) => setImmediate(r));
    let ticks = 0;
    while (!logs.some((l) => l.includes("pro.lookup_skipped")) && ticks < 60) {
      await vi.advanceTimersByTimeAsync(100);
      ticks++;
    }
    // Let go after 3 seconds of waiting, not before. (The test's stand-in for waitUntil waits for the held-back request, so release it.)
    expect(ticks).toBeGreaterThanOrEqual(30);
    expect(ticks).toBeLessThan(60);
    expect(settled).toBe(false);
    release(new Response("{}", { status: 500 }));
    const a = await signing;
    expect(a.res.status).toBe(302);
    expect(a.cookie).toBeTruthy();
    expect(sessionRecs()[0].acct).toBeUndefined();
    expect(logs.some((l) => l.includes('"reason":"slow"'))).toBe(true);
  });
  it("a look let go after 3 seconds never undoes a Continue made meanwhile, nor brings back a disconnected session", async () => {
    // A session from before the lookup existed: signed in while the offer was closed.
    const a = await signIn();
    open();
    const appHeaders = { "x-notjust-today": "1", origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json" };
    const direct = (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set("cookie", a.cookie!);
      headers.set("cf-connecting-ip", "10.9.9.9");
      return worker.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers }), env, ctx);
    };
    for (const after of ["continue", "disconnect"] as const) {
      // Only the look's own calendar-list call is held back.
      let release: (r: Response) => void = () => {};
      let held = false;
      googleHook = (req) => {
        if (!new URL(req.url).pathname.includes("/calendarList") || held) return undefined;
        held = true;
        return new Promise<Response>((res) => (release = res));
      };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      // Past the ten-minute pause between looks for one session.
      if (after === "disconnect") vi.setSystemTime(Date.now() + 11 * 60_000);
      const checking = direct("/api/session");
      // Real I/O (hashing, the store) runs between the fake ticks, so yield to it as well; stop as soon as the look is let go.
      for (let t = 0; t < 2000 && !logs.some((l) => l.includes('"reason":"slow"')); t++) {
        await new Promise((r) => setImmediate(r));
        await vi.advanceTimersByTimeAsync(10);
      }
      expect((await checking).status).toBe(200);
      expect(held).toBe(true);
      expect(logs.some((l) => l.includes('"reason":"slow"'))).toBe(true);
      vi.useRealTimers();
      if (after === "continue") {
        expect((await direct("/api/pro-start", { method: "POST", headers: appHeaders, body: JSON.stringify({ accepted: true }) })).status).toBe(200);
        const fp = sessionRecs()[0].acct;
        expect(fp).toMatch(/^[A-Za-z0-9_-]{43}$/);
        // The held look now finishes with "no paid record" and writes its note: the Continue's fingerprint stays.
        release(new Response(JSON.stringify({ items: [{ id: "test@example.com", primary: true, summary: "x" }] }), { headers: { "content-type": "application/json" } }));
        await Promise.all(pending.splice(0));
        expect(sessionRecs()[0].acct).toBe(fp);
        logs.length = 0;
        // Start the second round from a session with no fingerprint and no finished look.
        const rec = sessionRecs()[0];
        delete rec.acct;
        delete rec.lkAt;
        const key = [...env.SESSIONS.map.keys()].find((k) => k.startsWith("session:"))!;
        env.SESSIONS.map.set(key, JSON.stringify(rec));
      } else {
        expect((await direct("/auth/disconnect", { method: "POST", headers: appHeaders })).status).toBeLessThan(400);
        expect(sessionRecs()).toEqual([]);
        release(new Response(JSON.stringify({ items: [{ id: "test@example.com", primary: true, summary: "x" }] }), { headers: { "content-type": "application/json" } }));
        await Promise.all(pending.splice(0));
        expect(sessionRecs()).toEqual([]);
      }
    }
  });
});

describe("the key check (GET /api/key-check)", () => {
  const expected = (key: string) => createHmac("sha256", key).update("njt-key-check:v1").digest("hex").slice(0, 8);
  const oneLiner = (key: string) =>
    execFileSync("bash", ["-c", "read -rs K; printf 'njt-key-check:v1' | openssl dgst -sha256 -hmac \"$K\" | tail -c 65 | head -c 8; unset K"], { input: `${key}\n`, encoding: "utf8" });

  it("answers eight hex characters that match an independently computed value, and the openssl one-liner in the handover", async () => {
    env.ACCOUNT_KEY = ACCOUNT_KEY;
    const a = await signIn();
    const res = await call("/api/key-check", { cookie: a.cookie });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { check: string };
    expect(body).toEqual({ check: expected(ACCOUNT_KEY) });
    expect(body.check).toMatch(/^[0-9a-f]{8}$/);
    expect(await keyCheck(ACCOUNT_KEY)).toBe(body.check);
    // The command the handover gives, with the key typed at a prompt (here, on stdin), gives the same eight characters.
    expect(oneLiner(ACCOUNT_KEY)).toBe(body.check);
    // A real key is base64 text with "+", "/" and "=" (this one is made up): it is used as the text typed, as the fingerprint code uses it.
    const key = "test+only/not+a+real/key+0123456789abcdefgh=";
    env.ACCOUNT_KEY = key;
    expect(((await (await call("/api/key-check", { cookie: a.cookie })).json()) as { check: string }).check).toBe(expected(key));
    expect(oneLiner(key)).toBe(expected(key));
  });

  it("needs a signed-in session, writes nothing, and is slowed down", async () => {
    env.ACCOUNT_KEY = ACCOUNT_KEY;
    expect((await call("/api/key-check")).status).toBe(401);
    expect((await call("/api/key-check", { method: "POST" })).status).toBe(405);
    const a = await signIn();
    const puts = env.SESSIONS.puts;
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) codes.push((await call("/api/key-check", { cookie: a.cookie })).status);
    expect(codes.slice(0, 10).every((c) => c === 200)).toBe(true);
    expect(codes.at(-1)).toBe(429);
    expect(env.SESSIONS.puts).toBe(puts);
    expect(logs.join("\n")).not.toContain(expected(ACCOUNT_KEY));
  });

  it("is not there when the key isn't set", async () => {
    const a = await signIn();
    expect((await call("/api/key-check", { cookie: a.cookie })).status).toBe(404);
  });
});

describe("the free plan's store allowance, from one address", () => {
  const madeUp = (i: number) => `__Host-njt_session=${`m${i}`.padEnd(43, "x")}`;

  it("allows 30 sign-ins a day from one address, then refuses at the start and at the return, before any write", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-12T08:00:00Z"));
    const ip = "10.7.7.1";
    // One sign-in started before the budget is spent, finished after.
    const late = await call("/auth/start", { ip });
    for (let i = 0; i < SIGNIN_WRITES_PER_DAY; i++) {
      // Spread over minutes, so the 10-a-minute limit is not what stops them (two calls per sign-in).
      if (i % 4 === 0) vi.setSystemTime(Date.now() + 61_000);
      expect((await signIn("test@example.com", { ip })).res.status).toBe(302);
    }
    vi.setSystemTime(Date.now() + 61_000);
    const refused = await call("/auth/start", { ip });
    expect(refused.status).toBe(429);
    expect(await refused.text()).toContain("Too many sign-ins today");
    // The return from Google is refused too, before the code is exchanged, so no grant is left behind and nothing is written.
    const puts = env.SESSIONS.puts;
    const state = new URL(late.headers.get("location")!).searchParams.get("state")!;
    const back = await call(`/auth/callback?code=abc&state=${state}`, { ip, cookie: cookieValue(late, "__Host-njt_signin") });
    expect(back.status).toBe(429);
    expect(env.SESSIONS.puts).toBe(puts);
    // Another address, and the next day, are not affected.
    expect((await call("/auth/start", { ip: "10.7.7.2" })).status).toBe(302);
    vi.setSystemTime(Date.parse("2026-12-13T08:00:00Z"));
    expect((await call("/auth/start", { ip })).status).toBe(302);
  });

  it("counts IPv6 by its /64, so stepping through addresses inside it doesn't reset the sign-in limit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-12T09:00:00Z"));
    const codes: number[] = [];
    for (let i = 1; i <= 11; i++) codes.push((await call("/auth/start", { ip: `2001:db8:77:1::${i.toString(16)}` })).status);
    expect(codes.slice(0, 10).every((c) => c === 302)).toBe(true);
    expect(codes[10]).toBe(429);
    // The next /64 is another address.
    expect((await call("/auth/start", { ip: "2001:db8:77:2::1" })).status).toBe(302);
  });

  it("answers 429 before the store read once one address has sent 100 cookies that name no session today", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-12T10:00:00Z"));
    const ip = "10.7.7.3";
    const a = await signIn("test@example.com", { ip: "10.7.7.4" });
    // A real session's cookie never counts, however often it is used.
    for (let i = 0; i < 5; i++) expect((await call("/api/session", { ip, cookie: a.cookie })).status).toBe(200);
    for (let i = 0; i < UNKNOWN_SESSIONS_PER_DAY; i++) {
      if (i % 50 === 0) vi.setSystemTime(Date.now() + 61_000);
      expect((await call(i % 2 ? "/api/calendars" : "/api/session", { ip, cookie: madeUp(i) })).status).toBe(i % 2 ? 401 : 200);
    }
    const get = vi.spyOn(env.SESSIONS, "get");
    const res = await call("/api/calendars", { ip, cookie: madeUp(1000) });
    expect(res.status).toBe(429);
    expect(get).not.toHaveBeenCalled();
    // A cookie that isn't a session id's shape is never looked up, and a browser with no cookie is never held up.
    expect((await call("/api/session", { ip, cookie: "__Host-njt_session=short" })).status).toBe(200);
    expect((await call("/api/session", { ip })).status).toBe(200);
    expect((await call("/", { ip, cookie: madeUp(1001) })).status).not.toBe(429);
    expect(get).not.toHaveBeenCalled();
    // Pages answer with a page, and other addresses are not affected.
    expect((await call("/pro/thanks", { ip, cookie: madeUp(1002) })).status).not.toBe(500);
    expect((await call("/api/calendars", { ip: "10.7.7.5", cookie: madeUp(1003) })).status).toBe(401);
    expect(logs.join("\n")).toContain("session.unknown_limited");
  });

  it("limits the session check per address, only when it carries a cookie", async () => {
    const a = await signIn("test@example.com", { ip: "10.7.7.6" });
    const keys: string[] = [];
    env.API_LIMITER = { limit: async ({ key }) => (keys.push(key), { success: !key.startsWith("session:") || keys.filter((k) => k.startsWith("session:")).length < 3 }) };
    expect((await call("/api/session", { ip: "10.7.7.7" })).status).toBe(200);
    expect(keys).toEqual([]);
    const codes: number[] = [];
    for (let i = 0; i < 3; i++) codes.push((await call("/api/session", { ip: "2001:db8:77:3::9", cookie: a.cookie })).status);
    expect(codes).toEqual([200, 200, 429]);
    expect(keys).toEqual(["session:2001:db8:77:3::/64", "session:2001:db8:77:3::/64", "session:2001:db8:77:3::/64"]);
  });
});

// ---------- a copy that sells Pro renders exactly as it did before PRO_PREORDER also decided what the pages say ----------

describe("the hosted settings (PRO_PREORDER on)", () => {
  // Status and a short hash of every header and the body, taken from the code before the switch existed (origin/master at 5685e00),
  // for three ways of being "on": everything set with Stripe, everything set without it, and on with no ACCOUNT_KEY (the free question stays).
  // "full" and "nokey" are unchanged. "plain" (everything set, no Stripe settings) changed on purpose when the unverified claim path was
  // removed: with nothing to confirm a payment the preorder no longer opens, so its session, start, thanks, vote, terms and privacy
  // answers are now those of a closed preorder (session, start, thanks and vote match "nokey"; terms and privacy differ from it only by the
  // extra settings that state carries). Before: the offer was open and the thanks page took any well-formed id.
  // "full.home" changed on purpose when the home page began stating the open preorder in its Pro section; the other two homes are unchanged.
  // "plain.session" and "plain.sessionOut" changed on purpose when the session check began naming SOURCE_URL (set in "plain") for the About panel.
  const GOLDEN: Record<string, string> = {
    "full.home": "200 b6ed301a93f70933",
    "full.privacy": "200 ac1a14c992be4950",
    "full.terms": "200 9729639d9c59cfee",
    "full.healthz": "200 eb838a7102681847",
    "full.robots": "200 b0c36a6a84a09da4",
    "full.manifest": "200 88b7d9e85cfae869",
    "full.session": "200 200bf75c7a1493e4",
    "full.sessionOut": "200 918334dbf7540972",
    "full.voteGet": "200 88ecc3c0e1f0b911",
    "full.votePost": "410 22358d2928e10abc",
    "full.start": "502 de3436d207d975fd",
    "full.thanks": "503 8ec331fd922037e2",
    "full.thanksNone": "400 2f529ea9eb7a9815",
    "full.thanksPost": "400 2f529ea9eb7a9815",
    "full.webhook": "400 1408b186dc20565a",
    "full.webhookGet": "405 39491c20f6fad7e4",
    "full.keycheck": "200 4ec2356eafe07e7d",
    "plain.home": "200 f1ac87bfeffed535",
    "plain.privacy": "200 e75f58dfa603bd92",
    "plain.terms": "200 b4bf0204b8d1a90b",
    "plain.healthz": "200 eb838a7102681847",
    "plain.robots": "200 b0c36a6a84a09da4",
    "plain.manifest": "200 88b7d9e85cfae869",
    "plain.session": "200 d967f19b7d2ee2b0",
    "plain.sessionOut": "200 e1f6111920e153d2",
    "plain.voteGet": "200 88ecc3c0e1f0b911",
    "plain.votePost": "200 71d614823a2f412e",
    "plain.start": "404 84ab0bff59e7a57d",
    "plain.thanks": "404 2e727d105821774f",
    "plain.thanksNone": "404 2e727d105821774f",
    "plain.thanksPost": "404 2e727d105821774f",
    "plain.webhook": "503 411835a08896ca6e",
    "plain.webhookGet": "405 39491c20f6fad7e4",
    "plain.keycheck": "200 4ec2356eafe07e7d",
    "nokey.home": "200 97e9e0b1e93bb103",
    "nokey.privacy": "200 e6697fc9d00429d8",
    "nokey.terms": "200 a8e586199d81625b",
    "nokey.healthz": "200 eb838a7102681847",
    "nokey.robots": "200 b0c36a6a84a09da4",
    "nokey.manifest": "200 88b7d9e85cfae869",
    "nokey.session": "200 73d456572bbb79e9",
    "nokey.sessionOut": "200 918334dbf7540972",
    "nokey.voteGet": "200 88ecc3c0e1f0b911",
    "nokey.votePost": "200 71d614823a2f412e",
    "nokey.start": "404 84ab0bff59e7a57d",
    "nokey.thanks": "404 2e727d105821774f",
    "nokey.thanksNone": "404 2e727d105821774f",
    "nokey.thanksPost": "404 2e727d105821774f",
    "nokey.webhook": "503 411835a08896ca6e",
    "nokey.webhookGet": "405 39491c20f6fad7e4",
    "nokey.keycheck": "404 106568ca560c8d8e",
  };
  it("serves every page and answer byte for byte as before", async () => {
    const out: Record<string, string> = {};
    const h = async (r: Response) => `${r.status} ${(await sha256hex(`${[...r.headers.entries()].filter(([k]) => k !== "set-cookie" && k !== "date").sort().map(([k, v]) => `${k}=${v}`).join("|")}\n${await r.text()}`)).slice(0, 16)}`;
    const states: Record<string, Record<string, string>> = {
      full: { ...OFFER_NO_STRIPE, PRO_LINK_ID: "plink_1StubLink0123456789", STRIPE_READ_KEY: "rk_live_stubkey0123456789", STRIPE_WEBHOOK_SECRET: "whsec_x", PRIVACY_OPERATOR: "Op", PRIVACY_CONTACT: "a@b.test" },
      plain: { ...OFFER_NO_STRIPE, PRIVACY_OPERATOR: "Op", PRIVACY_CONTACT: "a@b.test", SOURCE_URL: "https://code.example.test/x", PRIVACY_AI_HELPER: "" },
      nokey: { PRO_PREORDER: "on", PRO_URL: OFFER.PRO_URL, PRO_PRICE: "$19", PRO_SHIPS_BY: "February 2027", PRIVACY_OPERATOR: "Op", PRIVACY_CONTACT: "a@b.test" },
    };
    for (const [name, vars] of Object.entries(states)) {
      for (const k of ["PRO_PREORDER", "PRO_URL", "PRO_PRICE", "PRO_SHIPS_BY", "ACCOUNT_KEY", "PRO_LINK_ID", "STRIPE_READ_KEY", "STRIPE_WEBHOOK_SECRET", "SOURCE_URL", "PRIVACY_AI_HELPER", "PRIVACY_OPERATOR", "PRIVACY_CONTACT"]) delete env[k];
      env.SESSIONS = memoryKV();
      Object.assign(env, vars);
      const { cookie } = await signIn("u@example.com", { ip: "9.9.9.9" });
      const app = { "x-notjust-today": "1", origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json" };
      const form = { origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };
      const reqs: [string, string, RequestInit & { cookie?: string }][] = [
        ["home", "/", {}], ["privacy", "/privacy", {}], ["terms", "/terms", {}], ["healthz", "/healthz", {}],
        ["robots", "/robots.txt", {}], ["manifest", "/manifest.webmanifest", {}],
        ["session", "/api/session", { cookie }], ["sessionOut", "/api/session", {}],
        ["voteGet", "/api/pro-vote", { cookie }], ["votePost", "/api/pro-vote", { method: "POST", cookie, headers: app, body: JSON.stringify({ choice: "ical" }) }],
        ["start", "/api/pro-start", { method: "POST", cookie, headers: app, body: '{"accepted":true}' }],
        ["thanks", "/pro/thanks?session_id=cs_live_a1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXyZa1B2c3D4e5F6g7H8i9J0kLmN", {}],
        ["thanksNone", "/pro/thanks", {}], ["thanksPost", "/pro/thanks", { method: "POST", headers: form, body: "choice=ical" }],
        ["webhook", "/stripe/webhook", { method: "POST", body: "{}" }], ["webhookGet", "/stripe/webhook", {}],
        ["keycheck", "/api/key-check", { cookie }],
      ];
      for (const [k, p, init] of reqs) out[`${name}.${k}`] = await h(await call(p, init));
    }
    expect(out).toEqual(GOLDEN);
  });
});

// ---------- a copy that doesn't sell Pro (PRO_PREORDER not "on"): a self-run copy ----------

describe("a copy that doesn't sell Pro", () => {
  const app = { "x-notjust-today": "1", origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json" };
  const form = { origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };
  const ID = "cs_live_a1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXyZa1B2c3D4e5F6g7H8i9J0kLmN";
  /** The settings a self-run copy may have: none of the switch, or the switch off with every offer setting still filled in. */
  const variants: Record<string, Record<string, string>> = {
    unset: {},
    off: { PRO_PREORDER: "off" },
    "off with every setting": { ...OFFER, PRO_PREORDER: "off", PRO_LINK_ID: SYNC_LINK, STRIPE_READ_KEY: "rk_live_stubkey0123456789", STRIPE_WEBHOOK_SECRET: "whsec_x" },
    empty: { PRO_PREORDER: "" },
  };
  const settle = (v: Record<string, string>) => {
    delete (env as { PRO_PREORDER?: string }).PRO_PREORDER;
    Object.assign(env, v);
  };

  it("shows nothing about Pro, preorders, payments, votes, ideas or refunds on the home page, the privacy notice and the terms", async () => {
    for (const [name, v] of Object.entries(variants)) {
      settle(v);
      for (const p of ["/", "/privacy", "/terms"]) {
        const html = await (await call(p)).text();
        expect(html, `${name} ${p}`).not.toMatch(/\bPro\b|preorder|Stripe|payment|paid|vote|idea|refund/i);
        expect(html, `${name} ${p}`).not.toContain("buy.example.test");
      }
      // The rest of each page is still there.
      expect(await (await call("/")).text()).toContain("The year at a glance");
      const terms = await (await call("/terms")).text();
      expect(terms).toContain("<h2>No warranty</h2>");
      expect(terms).not.toContain("Paid features");
      expect(terms).toContain("Last updated November 26, 2026");
      const privacy = await (await call("/privacy")).text();
      expect(privacy).toContain("<h2>How long it's kept</h2>");
      expect(privacy).toContain("It doesn't sell your Google data, share it with anyone or use it for anything except showing you your own calendar.");
      expect(privacy).toContain("Last updated December 21, 2026");
    }
  });

  it("answers 404 on every payment, vote and idea route, and writes nothing", async () => {
    const { cookie } = await signIn();
    for (const [name, v] of Object.entries(variants)) {
      settle(v);
      const before = env.SESSIONS.puts;
      const keys = env.SESSIONS.map.size;
      for (const [method, path, headers, body] of [
        ["GET", "/api/pro-vote", {}, undefined],
        ["POST", "/api/pro-vote", app, JSON.stringify({ choice: "ical" })],
        ["POST", "/api/pro-start", app, '{"accepted":true}'],
        ["GET", "/api/key-check", {}, undefined],
        ["GET", `/pro/thanks?session_id=${ID}`, {}, undefined],
        ["GET", "/pro/thanks", {}, undefined],
        ["POST", "/pro/thanks", form, `session_id=${ID}&choice=ical`],
        ["POST", "/pro/thanks", form, `session_id=${ID}&idea=hello`],
        ["POST", "/stripe/webhook", {}, "{}"],
        ["GET", "/stripe/webhook", {}, undefined],
      ] as const) {
        const res = await call(path, { method, cookie, headers, body });
        expect(res.status, `${name} ${method} ${path}`).toBe(404);
        expect(await res.text(), `${name} ${method} ${path}`).not.toMatch(/preorder|Pro\b/i);
      }
      expect(env.SESSIONS.puts).toBe(before);
      expect(env.SESSIONS.map.size).toBe(keys);
    }
    expect(stripeCalls).toEqual([]);
  });

  it("tells the app so, so it shows no Pro entry, and sends no offer", async () => {
    const { cookie } = await signIn();
    for (const [name, v] of Object.entries(variants)) {
      settle(v);
      expect((await getJson("/api/session", cookie)).body, name).toEqual({ connected: true, noPro: true });
      expect((await getJson("/api/session")).body, name).toEqual({ connected: false, noPro: true });
    }
    // A copy that sells Pro never sends the flag.
    Object.assign(env, OFFER);
    expect((await getJson("/api/session", cookie)).body.noPro).toBeUndefined();
    env.ACCOUNT_KEY = "";
    expect((await getJson("/api/session", cookie)).body).toEqual({ connected: true });
  });

  it("the session check names this copy's source (SOURCE_URL) when set, for the About panel, and the browser keeps only an https link", async () => {
    expect((await getJson("/api/session")).body.source).toBeUndefined();
    env.SOURCE_URL = "https://git.example.test/my-copy";
    expect((await getJson("/api/session")).body.source).toBe("https://git.example.test/my-copy");
    delete env.SOURCE_URL;
    const answer = (body: unknown) => createHttpSource("", (async () => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })) as typeof fetch);
    const own = answer({ connected: true, source: "https://git.example.test/my-copy" });
    expect(own.sourceUrl()).toBeNull();
    await own.isConnected();
    expect(own.sourceUrl()).toBe("https://git.example.test/my-copy");
    const bad = answer({ connected: true, source: "javascript:alert(1)" });
    await bad.isConnected();
    expect(bad.sourceUrl()).toBeNull();
  });

  it("the browser's source reads the flag: no Pro entry until a session check from a copy that sells Pro", async () => {
    const answer = (body: unknown) => createHttpSource("", (async () => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })) as typeof fetch);
    const off = answer({ connected: true, noPro: true });
    expect(off.proOffer()).toBe(false);
    await off.isConnected();
    expect(off.proOffer()).toBe(false);
    const poll = answer({ connected: true });
    await poll.isConnected();
    expect(poll.proOffer()).toBeNull();
    const sells = answer({ connected: true, pro: { url: "https://buy.example.test/pro", price: "$19", shipsBy: "February 2027" } });
    await sells.isConnected();
    expect(sells.proOffer()).toMatchObject({ price: "$19" });
  });

  it("gives every account every feature (hasPro), while a copy that sells Pro asks for the paid record", async () => {
    for (const v of Object.values(variants)) {
      settle(v);
      expect(sellsPro(env)).toBe(false);
      expect(await hasPro(env, null)).toBe(true);
      expect(await hasPro(env, "a".repeat(43))).toBe(true);
    }
    for (const k of ["PRO_LINK_ID", "STRIPE_READ_KEY", "STRIPE_WEBHOOK_SECRET"]) delete env[k];
    Object.assign(env, OFFER);
    const fp = "a".repeat(43);
    expect(sellsPro(env)).toBe(true);
    expect(await hasPro(env, null)).toBe(false);
    expect(await hasPro(env, fp)).toBe(false);
    await writePro(env, fp, { s: "paid", ids: [{ h: "x", m: "live" }] });
    expect(await hasPro(env, fp)).toBe(true);
    expect(await hasPro(env, "b".repeat(43))).toBe(false);
    // A record an older, unverified path wrote never counts, with Stripe settings or without.
    await writePro(env, fp, { s: "claimed", ids: [{ h: "x", m: "live" }] });
    expect(await hasPro(env, fp)).toBe(false);
    Object.assign(env, { STRIPE_READ_KEY: "rk_live_stubkey0123456789", PRO_LINK_ID: SYNC_LINK });
    expect(await hasPro(env, fp)).toBe(false);
  });
});

describe("the deployed commit (COMMIT)", () => {
  const FULL = "0123456789abcdef0123456789abcdef01234567";
  const pages = ["/", "/privacy", "/terms"];

  it("shows nothing when it is unknown (local development) or is not a hash", async () => {
    for (const c of [undefined, "", "not a hash; <script>", "012345", "ABCDEF1234567", `${FULL}-DIRTY`, `${FULL}0`]) {
      if (c === undefined) delete env.COMMIT;
      else env.COMMIT = c;
      env.SOURCE_URL = "https://code.example.test/copy";
      for (const p of pages) expect(await (await call(p)).text(), `${c} ${p}`).not.toContain("Version");
    }
  });

  it("shows the short hash on the home page, the privacy notice and the terms, linked to the commit when SOURCE_URL is set", async () => {
    env.COMMIT = FULL;
    for (const p of pages) expect(await (await call(p)).text()).toContain(`<span aria-hidden="true">·</span> Version 0123456`);
    env.SOURCE_URL = "https://code.example.test/copy/";
    for (const p of pages) {
      const html = await (await call(p)).text();
      expect(html).toContain(`<a href="https://code.example.test/copy/">Source</a> <span aria-hidden="true">·</span> <a href="https://code.example.test/copy/commit/${FULL}">Version 0123456</a>`);
    }
    // A short hash (an older deploy script) is shown but can't be linked.
    env.COMMIT = "0123456789ab";
    expect(await (await call("/")).text()).toContain("Version 0123456");
    expect(await (await call("/")).text()).not.toContain("/commit/");
  });

  it("marks a build from an unclean tree and never links it", async () => {
    env.COMMIT = `${FULL}-dirty`;
    env.SOURCE_URL = "https://code.example.test/copy";
    for (const p of pages) {
      const html = await (await call(p)).text();
      expect(html).toContain("Version 0123456-dirty");
      expect(html).not.toContain("/commit/");
      expect(html).not.toContain("verify it yourself");
    }
  });

  it("escapes the link, and keeps the content security policy as it was", async () => {
    env.COMMIT = FULL;
    env.SOURCE_URL = "https://code.example.test/a?x=1&y=\"2\"";
    const res = await call("/");
    expect(await res.text()).toContain(`href="https://code.example.test/a?x=1&amp;y=%222%22/commit/${FULL}"`);
    const csp = res.headers.get("content-security-policy")!;
    delete env.COMMIT;
    expect((await call("/")).headers.get("content-security-policy")).toBe(csp);
  });

  it("adds \"verify it yourself\", linked to the README section, when SOURCE_URL is set, and nothing else changes", async () => {
    env.SOURCE_URL = "https://code.example.test/copy/";
    const verify = `, <a href="https://code.example.test/copy#verify-the-hosted-copy">verify it yourself</a>`;
    for (const p of pages) {
      delete env.COMMIT;
      const without = await (await call(p)).text();
      env.COMMIT = FULL;
      const html = await (await call(p)).text();
      expect(html).toContain(`Version 0123456</a>${verify}`);
      // The label is the only difference from a copy that shows no version.
      expect(html.replace(` <span aria-hidden="true">·</span> <a href="https://code.example.test/copy/commit/${FULL}">Version 0123456</a>${verify}`, "")).toBe(without);
    }
    delete env.SOURCE_URL;
    expect(await (await call("/")).text()).not.toContain("verify it yourself");
  });

  it("/version answers the full commit as plain text, and nothing when none is set", async () => {
    env.COMMIT = FULL;
    const res = await call("/version");
    expect(await res.text()).toBe(`${FULL}\n`);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    env.COMMIT = `${FULL}-dirty`;
    expect(await (await call("/version")).text()).toBe(`${FULL}-dirty\n`);
    delete env.COMMIT;
    expect((await call("/version")).status).toBe(404);
  });

  it("/healthz shows the first 12 characters of a full hash, with -dirty after it", async () => {
    env.COMMIT = FULL;
    expect(await (await call("/healthz")).text()).toBe(`${APP_NAME} ok 0123456789ab\n`);
    env.COMMIT = `${FULL}-dirty`;
    expect(await (await call("/healthz")).text()).toBe(`${APP_NAME} ok 0123456789ab-dirty\n`);
  });
});

describe("the stand-in Stripe address (STRIPE_TEST_BASE)", () => {
  it("is used only for a local address; anything else leaves the real Stripe", () => {
    const base = { STRIPE_READ_KEY: "rk_test_stubkey0123456789", PRO_LINK_ID: SYNC_LINK };
    expect(stripeSettings({ ...env, ...base, STRIPE_TEST_BASE: "http://localhost:8791" })?.base).toBe("http://localhost:8791/v1");
    expect(stripeSettings({ ...env, ...base, STRIPE_TEST_BASE: "http://127.0.0.1:8791" })?.base).toBe("http://127.0.0.1:8791/v1");
    for (const bad of ["", "https://localhost:8791", "http://evil.example", "http://localhost.evil.example", "http://localhost:8791/x", "http://user@localhost:8791"]) {
      expect(stripeSettings({ ...env, ...base, STRIPE_TEST_BASE: bad })?.base, bad).toBeUndefined();
    }
    expect(stripeSettings({ ...env, ...base })?.base).toBeUndefined();
  });
});
