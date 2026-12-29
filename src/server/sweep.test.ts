// The daily sweep (sweep.ts) and the `scheduled` handler, against a stand-in Stripe (the injected fetch) and a store with
// Cloudflare's paged listing. Also: every Stripe call names the pinned API version (stripe.ts), and the error-level lines.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "./index";
import type { Env } from "./env";
import { sha256hex } from "./crypto";
import { log } from "./http";
import { fingerprint, GONE_PREFIX, OK_PREFIX, PENDING_PREFIX, PRO_PREFIX, writePro } from "./pro-account";
import { HOLD_KEY } from "./reconcile";
import { checkoutOfPayment, checkRefund, listCheckouts, STRIPE_API_VERSION, stripeSettings, verifyCheckout } from "./stripe";
import { MAX_PAGES, MAX_REPAIRS, REPAIR_GAP_MS, runSweep } from "./sweep";

const LINK = "plink_1StubLink0123456789";
const KEY = "rk_live_stubkey0123456789abcdef";
const BEAT = "https://hc-ping.example/0b1c2d3e-aaaa-bbbb-cccc-0123456789ab";
const OLD = 1_700_000_000;
const id = (n: number) => `cs_live_${String(n).padStart(4, "0")}${"x".repeat(36)}`;
const pi = (n: number) => `pi_Stub${String(n).padStart(12, "0")}`;

/** The store, with Cloudflare's listing shape: `pageSize` names a call, then a cursor. */
function memoryKV(pageSize = 1000) {
  const map = new Map<string, string>();
  const meta = new Map<string, unknown>();
  const kv = {
    map,
    meta,
    writes: [] as string[],
    failPuts: false,
    lists: 0,
    async get(k: string) {
      return map.get(k) ?? null;
    },
    async put(k: string, v: string, o?: { metadata?: unknown }) {
      if (kv.failPuts) throw new Error("KV PUT failed: 429 Too Many Requests");
      kv.writes.push(`put ${k}`);
      map.set(k, v);
      meta.set(k, o?.metadata);
    },
    async delete(k: string) {
      if (kv.failPuts) throw new Error("KV DELETE failed: 429 Too Many Requests");
      kv.writes.push(`delete ${k}`);
      map.delete(k);
      meta.delete(k);
    },
    async list({ prefix, cursor }: { prefix: string; cursor?: string }) {
      kv.lists++;
      const names = [...map.keys()].filter((k) => k.startsWith(prefix)).sort();
      const from = cursor ? Number(cursor) : 0;
      const keys = names.slice(from, from + pageSize).map((name) => ({ name, metadata: meta.get(name) }));
      const done = from + pageSize >= names.length;
      return { keys, list_complete: done, ...(done ? {} : { cursor: String(from + pageSize) }) };
    },
  };
  return kv;
}

type Session = Record<string, unknown>;
/** A completed, paid preorder checkout on the link, as Stripe gives it with the charge expanded. */
function session(n: number, fp: string | null, charge: Record<string, unknown> = {}, over: Record<string, unknown> = {}): Session {
  return {
    id: id(n),
    object: "checkout.session",
    livemode: true,
    mode: "payment",
    status: "complete",
    payment_status: "paid",
    payment_link: LINK,
    client_reference_id: fp,
    created: OLD,
    payment_intent: { id: pi(n), object: "payment_intent", status: "succeeded", latest_charge: { id: `ch_Stub${String(n).padStart(12, "0")}`, object: "charge", created: OLD, refunded: false, amount: 1900, amount_refunded: 0, disputed: false, ...charge } },
    ...over,
  };
}

/** A stand-in Stripe over a list of sessions (newest first, as Stripe lists them), and the heartbeat service. */
function stand(sessions: Session[], o: { listStatus?: number; disputes?: { status: number; body?: unknown }; endlessPages?: boolean } = {}) {
  const calls: { url: string; headers: Headers; method: string }[] = [];
  const f = async (input: string, init: RequestInit) => {
    const url = new URL(input);
    calls.push({ url: input, headers: new Headers(init.headers), method: init.method ?? "GET" });
    if (input.startsWith(BEAT)) return new Response("OK");
    if (url.host !== "api.stripe.com") throw new Error(`unexpected fetch to ${url.host}`);
    if (url.pathname === "/v1/checkout/sessions") {
      if (o.listStatus) return Response.json({ error: { message: "no" } }, { status: o.listStatus });
      if (o.endlessPages) return Response.json({ object: "list", has_more: true, data: [session(Math.floor(Math.random() * 1e6), null)] });
      const after = url.searchParams.get("starting_after");
      const from = after ? sessions.findIndex((x) => x.id === after) + 1 : 0;
      const page = sessions.slice(from, from + 100);
      return Response.json({ object: "list", url: "/v1/checkout/sessions", has_more: from + 100 < sessions.length, data: page });
    }
    const one = /^\/v1\/checkout\/sessions\/(.+)$/.exec(url.pathname);
    if (one) {
      const s = sessions.find((x) => x.id === decodeURIComponent(one[1]));
      return s ? Response.json(s) : Response.json({ error: { code: "resource_missing" } }, { status: 404 });
    }
    if (url.pathname === "/v1/disputes") return Response.json(o.disputes?.body ?? { error: {} }, { status: o.disputes?.status ?? 403 });
    throw new Error(`unexpected Stripe path ${url.pathname}`);
  };
  return { f, calls, stripeCalls: () => calls.filter((c) => c.url.startsWith("https://api.stripe.com/")), beats: () => calls.filter((c) => c.url.startsWith(BEAT)).map((c) => c.url) };
}

let env: Env & { SESSIONS: ReturnType<typeof memoryKV> };
let lines: { level: string; event: string; [k: string]: unknown }[];
let byConsole: { method: string; line: string }[];
const noSleep = { sleep: async () => {} };

beforeEach(() => {
  env = { SESSIONS: memoryKV(), ASSETS: { fetch: async () => new Response("") }, TOKEN_KEY: "x", PRO_PREORDER: "on", PRO_LINK_ID: LINK, STRIPE_READ_KEY: KEY, SWEEP_HEARTBEAT_URL: BEAT };
  lines = [];
  byConsole = [];
  for (const m of ["log", "warn", "error"] as const)
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
      const line = a.join(" ");
      byConsole.push({ method: m, line });
      lines.push(JSON.parse(line));
    });
});
afterEach(() => vi.restoreAllMocks());

const fpOf = (who: string) => fingerprint("test-account-key-0123456789abcdefghijklmnop", who);
async function record(fp: string, ...ns: number[]) {
  await writePro({ SESSIONS: env.SESSIONS } as unknown as Env, fp, { s: "paid", ids: await Promise.all(ns.map(async (n) => ({ h: await sha256hex(id(n)), m: "live" as const, pi: pi(n) }))), v: OLD });
  for (const n of ns) env.SESSIONS.map.set(OK_PREFIX + (await sha256hex(id(n))), "1");
  env.SESSIONS.writes.length = 0;
}
const sweepLines = () => lines.filter((l) => l.event.startsWith("sweep."));

describe("the daily sweep", () => {
  it("clean: one Stripe read for the page, the four listings, nothing written, one quiet info line, the heartbeat", async () => {
    const fp = await fpOf("a@example.com");
    await record(fp, 1);
    const s = stand([session(1, fp)]);
    const r = await runSweep(env, { fetch: s.f, ...noSleep });
    expect(r).toMatchObject({ outcome: "clean", heartbeat: "sent" });
    expect(s.stripeCalls().map((c) => c.url)).toEqual([
      `https://api.stripe.com/v1/checkout/sessions?payment_link=${LINK}&status=complete&limit=100&expand[]=data.payment_intent.latest_charge`,
    ]);
    expect(env.SESSIONS.writes).toEqual([]);
    expect(env.SESSIONS.lists).toBe(4);
    expect(sweepLines()).toEqual([expect.objectContaining({ level: "info", event: "sweep.clean", sessions: 1, paid: 1, recorded: 1, missing: 0, extra: 0, repaired: 0 })]);
    expect(byConsole.filter((c) => c.method === "error")).toEqual([]);
    expect(s.beats()).toEqual([BEAT]);
  });

  it("repairs a missing record through settle() (Stripe read again first), says so at error level, and the next run is clean", async () => {
    const fp = await fpOf("a@example.com");
    const s = stand([session(1, fp)]);
    const r = await runSweep(env, { fetch: s.f, ...noSleep });
    expect(r).toMatchObject({ outcome: "mismatch", heartbeat: "sent", counts: { missing: 1, settled: 1, repaired: 1, unrepaired: 0 } });
    expect(s.stripeCalls().map((c) => new URL(c.url).pathname)).toEqual(["/v1/checkout/sessions", `/v1/checkout/sessions/${id(1)}`]);
    expect(JSON.parse(env.SESSIONS.map.get(PRO_PREFIX + fp)!)).toMatchObject({ s: "paid", ids: [{ h: await sha256hex(id(1)), pi: pi(1) }] });
    expect(sweepLines()).toEqual([expect.objectContaining({ level: "error", event: "sweep.mismatch", missing: 1, repaired: 1 })]);
    expect(byConsole.find((c) => c.line.includes("sweep.mismatch"))!.method).toBe("error");
    expect(s.beats()).toEqual([BEAT]);
    lines.length = 0;
    expect(await runSweep(env, { fetch: stand([session(1, fp)]).f, ...noSleep })).toMatchObject({ outcome: "clean" });
  });

  it("removes an extra: a payment refunded in Stripe still on its record comes off, with its marker", async () => {
    const fp = await fpOf("a@example.com");
    await record(fp, 1, 2);
    const s = stand([session(2, fp), session(1, fp, { refunded: true, amount_refunded: 1900 })]);
    const r = await runSweep(env, { fetch: s.f, ...noSleep });
    expect(r).toMatchObject({ outcome: "mismatch", counts: { extra: 1, repaired: 1, paid: 1 } });
    const left = JSON.parse(env.SESSIONS.map.get(PRO_PREFIX + fp)!) as { ids: { h: string }[] };
    expect(left.ids.map((i) => i.h)).toEqual([await sha256hex(id(2))]);
    expect(env.SESSIONS.map.has(OK_PREFIX + (await sha256hex(id(1))))).toBe(false);
  });

  it("Stripe unavailable: nothing written, an error line with the stage and Stripe's status, the heartbeat's /fail", async () => {
    const fp = await fpOf("a@example.com");
    await record(fp, 1);
    const s = stand([], { listStatus: 500 });
    const r = await runSweep(env, { fetch: s.f, ...noSleep });
    expect(r).toMatchObject({ outcome: "failed", stage: "list", status: 500, heartbeat: "sent" });
    expect(env.SESSIONS.writes).toEqual([]);
    expect(sweepLines()).toEqual([{ level: "error", event: "sweep.failed", stage: "list", status: 500 }]);
    expect(s.beats()).toEqual([`${BEAT}/fail`]);
  });

  it("a key that can't list (401, 403) or a missing key fails the same way, before any store read", async () => {
    for (const st of [401, 403]) {
      lines.length = 0;
      expect(await runSweep(env, { fetch: stand([], { listStatus: st }).f, ...noSleep })).toMatchObject({ outcome: "failed", stage: "list", status: st });
    }
    delete env.STRIPE_READ_KEY;
    const s = stand([session(1, null)]);
    expect(await runSweep(env, { fetch: s.f, ...noSleep })).toMatchObject({ outcome: "failed", stage: "config" });
    expect(s.stripeCalls()).toEqual([]);
    expect(env.SESSIONS.lists).toBe(0);
  });

  it("the scheduled handler: the store refusing writes leaves the repair undone, fails at 'repair' with an error line, and pings /fail", async () => {
    const fp = await fpOf("a@example.com");
    const s = stand([session(1, fp)]);
    vi.stubGlobal("fetch", s.f);
    env.SESSIONS.failPuts = true;
    await worker.scheduled({ scheduledTime: Date.now(), cron: "17 4 * * *" }, env, { waitUntil: () => {} });
    vi.unstubAllGlobals();
    expect(env.SESSIONS.map.has(PRO_PREFIX + fp)).toBe(false);
    expect(sweepLines()).toEqual([expect.objectContaining({ level: "error", event: "sweep.failed", stage: "repair", settled: 1, unrepaired: 1, repaired: 0 })]);
    expect(s.beats()).toEqual([`${BEAT}/fail`]);
  });

  it("bounded: at most MAX_REPAIRS repairs a run, a store write per key a second apart, the rest left for tomorrow and said loudly", async () => {
    const n = MAX_REPAIRS + 5;
    const ss: Session[] = [];
    for (let i = 0; i < n; i++) ss.push(session(i, await fpOf(`b${i}@example.com`)));
    const s = stand(ss);
    const waits: number[] = [];
    const r = await runSweep(env, { fetch: s.f, sleep: async (ms) => void waits.push(ms) });
    expect(r).toMatchObject({ outcome: "failed", stage: "bounds", counts: { missing: n, settled: MAX_REPAIRS, repaired: MAX_REPAIRS, deferred: 5 } });
    expect(waits).toEqual(Array(MAX_REPAIRS - 1).fill(REPAIR_GAP_MS));
    expect(s.beats()).toEqual([`${BEAT}/fail`]);
    // The next run finishes the rest.
    lines.length = 0;
    expect(await runSweep(env, { fetch: stand(ss).f, ...noSleep })).toMatchObject({ outcome: "mismatch", counts: { missing: 5, repaired: 5, deferred: 0 } });
  });

  it("bounded: Stripe's pages are read 100 at a time, at most MAX_PAGES of them", async () => {
    const ss: Session[] = [];
    for (let i = 0; i < 150; i++) ss.push(session(i, null, {}, { payment_status: "unpaid", payment_intent: { id: pi(i), object: "payment_intent", status: "requires_payment_method", latest_charge: null } }));
    const s = stand(ss);
    expect(await runSweep(env, { fetch: s.f, ...noSleep })).toMatchObject({ outcome: "clean", counts: { sessions: 150, pages: 2 } });
    expect(new URL(s.stripeCalls()[1].url).searchParams.get("starting_after")).toBe(id(99));
    const endless = stand([], { endlessPages: true });
    expect(await runSweep(env, { fetch: endless.f, ...noSleep })).toMatchObject({ outcome: "failed", stage: "bounds" });
    expect(endless.stripeCalls().length).toBe(MAX_PAGES);
  });

  it("past MAX_PAGES the newest checkouts are still repaired, nothing is counted as extra, and the run fails at 'bounds'", async () => {
    const fp = await fpOf("a@example.com");
    const ss: Session[] = [session(0, fp)];
    for (let i = 1; i < MAX_PAGES * 100 + 5; i++) ss.push(session(i, null, {}, { payment_status: "unpaid", payment_intent: { id: pi(i), object: "payment_intent", status: "requires_payment_method", latest_charge: null } }));
    await record(await fpOf("old@example.com"), 9999);
    const s = stand(ss);
    expect(await runSweep(env, { fetch: s.f, ...noSleep })).toMatchObject({ outcome: "failed", stage: "bounds", counts: { pages: MAX_PAGES, missing: 1, repaired: 1, extra: 0 } });
    expect(env.SESSIONS.map.has(PRO_PREFIX + fp)).toBe(true);
  });

  it("disputed checkouts are re-read after the real repairs, so they never take the day's budget from them", async () => {
    const ss: Session[] = [];
    for (let i = 0; i < MAX_REPAIRS; i++) {
      const fp = await fpOf(`d${i}@example.com`);
      await record(fp, i);
      ss.push(session(i, fp, { disputed: true }));
    }
    const missing = await fpOf("m@example.com");
    ss.push(session(500, missing));
    const s = stand(ss, { disputes: { status: 200, body: { object: "list", has_more: false, data: [] } } });
    const r = await runSweep(env, { fetch: s.f, ...noSleep });
    expect(env.SESSIONS.map.has(PRO_PREFIX + missing)).toBe(true);
    expect(r).toMatchObject({ outcome: "failed", stage: "bounds", counts: { repaired: 1, settled: MAX_REPAIRS, deferred: 1 } });
  });

  it("the deadline is checked right before each repair, after the wait", async () => {
    let t = Date.now();
    const ss = [session(1, await fpOf("a@example.com")), session(2, await fpOf("b@example.com"))];
    const r = await runSweep(env, { fetch: stand(ss).f, now: () => t, sleep: async () => void (t += 121_000) });
    expect(r).toMatchObject({ outcome: "failed", stage: "bounds", counts: { settled: 1, deferred: 1 } });
  });

  it("the store's listing is paged with its cursor", async () => {
    env.SESSIONS = memoryKV(2);
    const fps: string[] = [];
    for (let i = 0; i < 5; i++) {
      fps.push(await fpOf(`c${i}@example.com`));
      await record(fps[i], i);
    }
    const r = await runSweep(env, { fetch: stand(fps.map((fp, i) => session(i, fp))).f, ...noSleep });
    expect(r).toMatchObject({ outcome: "clean", counts: { recorded: 5, paid: 5 } });
  });

  it("a payment another account holds is left for the admin command's sync, and counted (settle never touches another account)", async () => {
    const fp = await fpOf("a@example.com");
    const other = await fpOf("o@example.com");
    await record(fp, 1);
    await record(other, 1);
    const s = stand([session(1, fp)]);
    const r = await runSweep(env, { fetch: s.f, ...noSleep });
    expect(r).toMatchObject({ outcome: "mismatch", counts: { needsSync: 1, settled: 0 } });
    expect(env.SESSIONS.writes).toEqual([]);
  });

  it("a paid payment with no account reference is a finding until it is linked by hand to a paid record, which the sweep then keeps", async () => {
    const fp = await fpOf("a@example.com");
    const s = stand([session(1, null)]);
    expect(await runSweep(env, { fetch: s.f, ...noSleep })).toMatchObject({ outcome: "mismatch", counts: { unlinked: 1, needsSync: 0, settled: 0 } });
    await record(fp, 1);
    lines.length = 0;
    expect(await runSweep(env, { fetch: stand([session(1, null)]).f, ...noSleep })).toMatchObject({ outcome: "clean", counts: { unlinked: 1, extra: 0, settled: 0 } });
    expect(env.SESSIONS.writes).toEqual([]);
  });

  it("a bank payment still clearing and a payment from the last hour are left to the webhook; a deleted one stays deleted", async () => {
    const fp = await fpOf("a@example.com");
    const now = Math.floor(Date.now() / 1000);
    env.SESSIONS.map.set(GONE_PREFIX + (await sha256hex(id(3))), "1");
    const s = stand([
      session(1, fp, {}, { payment_status: "unpaid", payment_intent: { id: pi(1), object: "payment_intent", status: "processing", latest_charge: null } }),
      session(2, fp, { created: now - 60 }),
      session(3, fp),
    ]);
    const r = await runSweep(env, { fetch: s.f, ...noSleep });
    expect(r).toMatchObject({ outcome: "clean", counts: { clearing: 1, recent: 1, deleted: 1, settled: 0 } });
    expect(env.SESSIONS.writes).toEqual([]);
    expect(env.SESSIONS.map.has(PENDING_PREFIX + fp)).toBe(false);
  });

  it("a disputed charge is settled so its dispute is read: a lost one comes off; one the key can't read is a failure to look at", async () => {
    const fp = await fpOf("a@example.com");
    await record(fp, 1);
    const lost = stand([session(1, fp, { disputed: true })], { disputes: { status: 200, body: { object: "list", has_more: false, data: [{ object: "dispute", charge: `ch_Stub${"1".padStart(12, "0")}`, status: "lost" }] } } });
    expect(await runSweep(env, { fetch: lost.f, ...noSleep })).toMatchObject({ outcome: "mismatch", counts: { settled: 1, repaired: 1 } });
    expect(env.SESSIONS.map.has(PRO_PREFIX + fp)).toBe(false);

    await record(fp, 1);
    lines.length = 0;
    const unreadable = stand([session(1, fp, { disputed: true })], { disputes: { status: 403 } });
    expect(await runSweep(env, { fetch: unreadable.f, ...noSleep })).toMatchObject({ outcome: "failed", stage: "repair", status: 403, counts: { disputeUnread: 1, unrepaired: 1 } });
    expect(env.SESSIONS.map.has(PRO_PREFIX + fp)).toBe(true);
  });

  it("a deletion's hold: nothing asked, nothing written; a hold that appears mid-run stops the repairs", async () => {
    const fp = await fpOf("a@example.com");
    env.SESSIONS.map.set(HOLD_KEY, "1");
    const s = stand([session(1, fp)]);
    expect(await runSweep(env, { fetch: s.f, ...noSleep })).toMatchObject({ outcome: "held", heartbeat: "sent" });
    expect(s.stripeCalls()).toEqual([]);
    expect(sweepLines()).toEqual([expect.objectContaining({ level: "info", event: "sweep.held" })]);

    env.SESSIONS.map.delete(HOLD_KEY);
    const two = stand([session(1, fp), session(2, await fpOf("b@example.com"))]);
    const r = await runSweep(env, { fetch: two.f, sleep: async () => void env.SESSIONS.map.set(HOLD_KEY, "1") });
    expect(r).toMatchObject({ outcome: "held", counts: { settled: 1, deferred: 1 } });
  });

  it("a copy that doesn't sell Pro: no Stripe call, no store read, no heartbeat", async () => {
    env.PRO_PREORDER = "off";
    const s = stand([session(1, null)]);
    expect(await runSweep(env, { fetch: s.f, ...noSleep })).toMatchObject({ outcome: "off", heartbeat: "none" });
    expect(s.calls).toEqual([]);
    expect(env.SESSIONS.lists).toBe(0);
  });

  it("no line holds an id, a fingerprint, a hash, an amount or the heartbeat's address", async () => {
    const fp = await fpOf("a@example.com");
    await record(fp, 2);
    await runSweep(env, { fetch: stand([session(1, fp), session(2, fp, { refunded: true, amount_refunded: 1900 })]).f, ...noSleep });
    const all = byConsole.map((c) => c.line).join("\n");
    for (const bad of [fp, "cs_live_", "pi_", "ch_", "plink_", (await sha256hex(id(1))).slice(0, 16), "1900", "hc-ping"]) expect(all).not.toContain(bad);
  });
});

describe("the dead-man hook (SWEEP_HEARTBEAT_URL)", () => {
  it("unset: no request at all", async () => {
    delete env.SWEEP_HEARTBEAT_URL;
    const s = stand([]);
    expect(await runSweep(env, { fetch: s.f, ...noSleep })).toMatchObject({ outcome: "clean", heartbeat: "unset" });
    expect(s.calls.filter((c) => !c.url.startsWith("https://api.stripe.com/"))).toEqual([]);
  });

  it("success: one plain GET to the address as set; failure: the same with /fail; no body, no key, no Stripe header", async () => {
    env.SWEEP_HEARTBEAT_URL = `${BEAT}/`;
    const ok = stand([]);
    await runSweep(env, { fetch: ok.f, ...noSleep });
    const failed = stand([], { listStatus: 500 });
    await runSweep(env, { fetch: failed.f, ...noSleep });
    const beats = [...ok.calls, ...failed.calls].filter((c) => c.url.startsWith(BEAT));
    expect(beats.map((c) => [c.method, c.url])).toEqual([
      ["GET", `${BEAT}/`],
      ["GET", `${BEAT}/fail`],
    ]);
    for (const b of beats) expect([...b.headers.keys()]).toEqual([]);
  });

  it("a setting that isn't a plain https address is refused with an error line and no request; a failed ping is a warning and changes nothing else", async () => {
    for (const bad of ["http://hc-ping.example/x", "https://hc-ping.example/x?y=1", "not a url"]) {
      env.SWEEP_HEARTBEAT_URL = bad;
      lines.length = 0;
      const s = stand([]);
      expect(await runSweep(env, { fetch: s.f, ...noSleep })).toMatchObject({ outcome: "clean", heartbeat: "failed" });
      expect(s.calls.filter((c) => !c.url.startsWith("https://api.stripe.com/"))).toEqual([]);
      expect(lines.find((l) => l.event === "sweep.heartbeat_failed")).toEqual({ level: "error", event: "sweep.heartbeat_failed", reason: "setting" });
    }
    env.SWEEP_HEARTBEAT_URL = BEAT;
    lines.length = 0;
    const s = stand([]);
    const down = async (u: string, i: RequestInit) => (u.startsWith(BEAT) ? new Response("", { status: 503 }) : s.f(u, i));
    expect(await runSweep(env, { fetch: down, ...noSleep })).toMatchObject({ outcome: "clean", heartbeat: "failed" });
    expect(lines.find((l) => l.event === "sweep.heartbeat_failed")).toEqual({ level: "warn", event: "sweep.heartbeat_failed", status: 503 });
  });
});

describe("the Stripe API version (stripe.ts)", () => {
  it("every Stripe read names the pinned version in Stripe-Version", async () => {
    expect(STRIPE_API_VERSION).toMatch(/^20\d{2}-\d{2}-\d{2}\.[a-z]+$/);
    const fp = await fpOf("a@example.com");
    const s = stand([session(1, fp, { disputed: true })], { disputes: { status: 200, body: { object: "list", has_more: false, data: [] } } });
    const f = async (u: string, i: RequestInit) => (new URL(u).pathname.startsWith("/v1/payment_intents/") ? Response.json({ id: pi(1), object: "payment_intent", latest_charge: { object: "charge", refunded: false } }) : s.f(u, i));
    const calls: Headers[] = [];
    const spy = async (u: string, i: RequestInit) => {
      calls.push(new Headers(i.headers));
      return f(u, i);
    };
    const settings = stripeSettings(env)!;
    await verifyCheckout(settings, id(1), spy);
    await checkoutOfPayment(settings, pi(1), spy);
    await checkRefund(settings, pi(1), spy);
    await listCheckouts(settings, null, spy);
    expect(calls.length).toBeGreaterThanOrEqual(5);
    for (const h of calls) expect(h.get("stripe-version")).toBe(STRIPE_API_VERSION);
  });
});

describe("error-level lines (console.error: what Cloudflare's error detection reads)", () => {
  it("log('error') writes through console.error, warn through console.warn, info through console.log", () => {
    log("error", "x.e");
    log("warn", "x.w");
    log("info", "x.i");
    expect(byConsole.map((c) => [c.method, JSON.parse(c.line).event])).toEqual([
      ["error", "x.e"],
      ["warn", "x.w"],
      ["log", "x.i"],
    ]);
  });
});
