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
import { COVERAGE_DAYS, CURSOR_KEY, MAX_DISPUTE_CHECKS, MAX_PAGES, MAX_REPAIRS, REPAIR_GAP_MS, runSweep, WALKS_KEY } from "./sweep";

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

/**
 * A stand-in Stripe over a list of sessions (newest first, as Stripe lists them), and the heartbeat service. Like Stripe,
 * the list honors `payment_link`, `status`, `created[lte]`, `starting_after` and the expansion: without
 * `expand[]=data.payment_intent.latest_charge` (or `expand[]=payment_intent.latest_charge` on a single read) the
 * PaymentIntent comes back as its id only. So a request with a wrong filter or expansion gets a wrong answer here too.
 */
function stand(sessions: Session[], o: { listStatus?: number; disputes?: { status: number; body?: unknown }; endlessPages?: boolean } = {}) {
  const calls: { url: string; headers: Headers; method: string }[] = [];
  const unexpanded = (x: Session): Session => ({ ...x, payment_intent: (x.payment_intent as { id?: string } | null)?.id ?? null });
  const f = async (input: string, init: RequestInit) => {
    const url = new URL(input);
    calls.push({ url: input, headers: new Headers(init.headers), method: init.method ?? "GET" });
    if (input.startsWith(BEAT)) return new Response("OK");
    if (url.host !== "api.stripe.com") throw new Error(`unexpected fetch to ${url.host}`);
    const q = url.searchParams;
    if (url.pathname === "/v1/checkout/sessions") {
      if (o.listStatus) return Response.json({ error: { message: "no" } }, { status: o.listStatus });
      if (o.endlessPages) return Response.json({ object: "list", has_more: true, data: [session(Math.floor(Math.random() * 1e6), null)] });
      const lte = q.get("created[lte]");
      const all = sessions.filter(
        (x) =>
          (!q.has("payment_link") || x.payment_link === q.get("payment_link")) &&
          (!q.has("status") || x.status === q.get("status")) &&
          (lte === null || (x.created as number) <= Number(lte)),
      );
      const after = q.get("starting_after");
      const from = after ? all.findIndex((x) => x.id === after) + 1 : 0;
      const limit = Number(q.get("limit") ?? 10);
      const page = all.slice(from, from + limit);
      const expanded = q.getAll("expand[]").includes("data.payment_intent.latest_charge");
      return Response.json({ object: "list", url: "/v1/checkout/sessions", has_more: from + limit < all.length, data: expanded ? page : page.map(unexpanded) });
    }
    const one = /^\/v1\/checkout\/sessions\/(.+)$/.exec(url.pathname);
    if (one) {
      const x = sessions.find((y) => y.id === decodeURIComponent(one[1]));
      if (!x) return Response.json({ error: { code: "resource_missing" } }, { status: 404 });
      return Response.json(q.getAll("expand[]").includes("payment_intent.latest_charge") ? x : unexpanded(x));
    }
    if (url.pathname === "/v1/disputes") return Response.json(o.disputes?.body ?? { error: {} }, { status: o.disputes?.status ?? 403 });
    throw new Error(`unexpected Stripe path ${url.pathname}`);
  };
  return { f, calls, stripeCalls: () => calls.filter((c) => c.url.startsWith("https://api.stripe.com/")), beats: () => calls.filter((c) => c.url.startsWith(BEAT)).map((c) => c.url) };
}

/** A completed checkout whose bank payment failed: costs nothing to compare, writes nothing. */
const failedBank = (n: number, created: number): Session =>
  session(n, null, { created }, { created, payment_status: "unpaid", payment_intent: { id: pi(n), object: "payment_intent", status: "requires_payment_method", latest_charge: null } });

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

  it("asks Stripe for this link's completed checkouts only, expanded, 100 at a time; another link's or an open checkout is never read", async () => {
    const ss: Session[] = [];
    for (let i = 0; i < 150; i++) ss.push(failedBank(i, OLD + 1000 - i));
    ss.push(session(900, null, {}, { payment_link: "plink_1OtherLink000000000" }), session(901, null, {}, { status: "open", payment_status: "unpaid" }));
    const s = stand(ss);
    expect(await runSweep(env, { fetch: s.f, ...noSleep })).toMatchObject({ outcome: "clean", counts: { sessions: 150, pages: 2, covered: 1 } });
    const q = new URL(s.stripeCalls()[1].url).searchParams;
    expect([q.get("payment_link"), q.get("status"), q.get("limit"), q.getAll("expand[]"), q.get("starting_after")]).toEqual([LINK, "complete", "100", ["data.payment_intent.latest_charge"], id(99)]);
  });

  it("more than MAX_PAGES of checkouts are walked over several days from a stored time (never an id), quietly, and the walk starts again from the newest", async () => {
    const n = MAX_PAGES * 100 + 50;
    const base = OLD + 100_000;
    const fp = await fpOf("old@example.com");
    const ss: Session[] = [];
    for (let i = 0; i < n; i++) ss.push(i === n - 10 ? session(i, fp, { created: base - i }, { created: base - i }) : failedBank(i, base - i));
    // A record of a payment no listed checkout has: counted as extra only by a run that reads everything.
    await record(await fpOf("x@example.com"), 99_999);
    const first = await runSweep(env, { fetch: stand(ss).f, ...noSleep });
    expect(first).toMatchObject({ outcome: "clean", heartbeat: "sent", counts: { pages: MAX_PAGES, sessions: MAX_PAGES * 100, covered: 0, extra: 0, walkDays: 0 } });
    expect(sweepLines().map((l) => [l.level, l.event])).toEqual([["info", "sweep.clean"]]);
    expect(JSON.parse(env.SESSIONS.map.get(CURSOR_KEY)!)).toEqual({ before: base - (MAX_PAGES * 100 - 1), started: expect.any(Number) });
    expect(env.SESSIONS.map.get(CURSOR_KEY)).not.toContain("cs_");

    lines.length = 0;
    const s2 = stand(ss);
    const second = await runSweep(env, { fetch: s2.f, ...noSleep });
    expect(new URL(s2.stripeCalls()[0].url).searchParams.get("created[lte]")).toBe(String(base - (MAX_PAGES * 100 - 1)));
    // The old payment the first run didn't reach is repaired now; the walk is through, so its note goes.
    expect(second).toMatchObject({ outcome: "mismatch", counts: { sessions: 51, missing: 1, repaired: 1, covered: 0, extra: 0 } });
    expect(env.SESSIONS.map.has(PRO_PREFIX + fp)).toBe(true);
    expect(env.SESSIONS.map.has(CURSOR_KEY)).toBe(false);

    const s3 = stand(ss);
    await runSweep(env, { fetch: s3.f, ...noSleep });
    expect(new URL(s3.stripeCalls()[0].url).searchParams.has("created[lte]")).toBe(false);
  });

  it("a walk that hasn't reached the oldest checkout in COVERAGE_DAYS is an error, with the heartbeat's /fail", async () => {
    const ss: Session[] = [];
    for (let i = 0; i < MAX_PAGES * 100 + 5; i++) ss.push(failedBank(i, OLD + 100_000 - i));
    const nowMs = Date.now();
    env.SESSIONS.map.set(CURSOR_KEY, JSON.stringify({ before: OLD + 100_000, started: Math.floor(nowMs / 1000) - COVERAGE_DAYS * 86400 - 60 }));
    const s = stand(ss);
    expect(await runSweep(env, { fetch: s.f, now: () => nowMs, ...noSleep })).toMatchObject({ outcome: "failed", stage: "coverage", counts: { walkDays: COVERAGE_DAYS } });
    expect(sweepLines()).toEqual([expect.objectContaining({ level: "error", event: "sweep.failed", stage: "coverage" })]);
    expect(s.beats()).toEqual([`${BEAT}/fail`]);
  });

  it("20 disputed charges whose disputes were won: no repair budget used, a clean run, ten read a run so all are read in two", async () => {
    const ss: Session[] = [];
    for (let i = 0; i < 20; i++) {
      const fp = await fpOf(`w${i}@example.com`);
      await record(fp, i);
      ss.push(session(i, fp, { disputed: true }));
    }
    const won = { disputes: { status: 200, body: { object: "list", has_more: false, data: [{ object: "dispute", charge: "x", status: "won" }] } } };
    const day = 86_400_000;
    const t0 = Math.floor(Date.now() / day) * day + 3_600_000;
    const seen = new Set<string>();
    for (const t of [t0, t0 + day]) {
      lines.length = 0;
      const s = stand(ss, won);
      const r = await runSweep(env, { fetch: s.f, now: () => t, ...noSleep });
      expect(r).toMatchObject({ outcome: "clean", counts: { disputesChecked: MAX_DISPUTE_CHECKS, disputesDeferred: 20 - MAX_DISPUTE_CHECKS, settled: 0, repaired: 0, deferred: 0 } });
      for (const c of s.stripeCalls()) if (/\/v1\/checkout\/sessions\/cs_/.test(c.url)) seen.add(new URL(c.url).pathname);
      expect(byConsole.filter((c) => c.method === "error")).toEqual([]);
    }
    expect(seen.size).toBe(20);
    // The only writes: the count of finished walks, which moves the checks on to the next ten.
    expect(env.SESSIONS.writes).toEqual([`put ${WALKS_KEY}`, `put ${WALKS_KEY}`]);
  });

  it("a walk over several runs with more disputed charges per run than the budget: every one is read within a few walks", async () => {
    const n = MAX_PAGES * 100 + 50;
    const base = OLD + 100_000;
    // 20 disputed charges in each run's share of the walk (the first run's pages, and the second run's 51 checkouts).
    const disputedAt = new Set([...Array.from({ length: 20 }, (_, k) => k), ...Array.from({ length: 20 }, (_, k) => MAX_PAGES * 100 + 10 + k)]);
    const ss: Session[] = [];
    for (let i = 0; i < n; i++) {
      if (!disputedAt.has(i)) {
        ss.push(failedBank(i, base - i));
        continue;
      }
      const fp = await fpOf(`w${i}@example.com`);
      await record(fp, i);
      ss.push(session(i, fp, { disputed: true, created: base - i }, { created: base - i }));
    }
    const won = { disputes: { status: 200, body: { object: "list", has_more: false, data: [{ object: "dispute", charge: "x", status: "won" }] } } };
    // One run a day: a walk takes two, so a slice chosen by the date would give each run's share the same ten every walk.
    const day = 86_400_000;
    const t0 = Math.floor(Date.now() / day) * day + 3_600_000;
    const seen = new Set<string>();
    const walks = Math.ceil(20 / MAX_DISPUTE_CHECKS);
    for (let run = 0; run < walks * 2; run++) {
      const s = stand(ss, won);
      const r = await runSweep(env, { fetch: s.f, now: () => t0 + run * day, ...noSleep });
      expect(r).toMatchObject({ outcome: "clean", counts: { disputesChecked: MAX_DISPUTE_CHECKS, disputesDeferred: 20 - MAX_DISPUTE_CHECKS, covered: 0 } });
      for (const c of s.stripeCalls()) if (/\/v1\/checkout\/sessions\/cs_/.test(c.url)) seen.add(new URL(c.url).pathname);
      expect(env.SESSIONS.map.has(CURSOR_KEY)).toBe(run % 2 === 0);
    }
    expect(seen.size).toBe(disputedAt.size);
    expect(env.SESSIONS.map.get(WALKS_KEY)).toBe(String(walks));
  });

  it("disputed charges never take the repair budget: a missing payment behind 15 of them is repaired", async () => {
    const ss: Session[] = [];
    for (let i = 0; i < 15; i++) {
      const fp = await fpOf(`d${i}@example.com`);
      await record(fp, i);
      ss.push(session(i, fp, { disputed: true }));
    }
    const missing = await fpOf("m@example.com");
    ss.push(session(500, missing));
    const r = await runSweep(env, { fetch: stand(ss, { disputes: { status: 200, body: { object: "list", has_more: false, data: [] } } }).f, ...noSleep });
    expect(env.SESSIONS.map.has(PRO_PREFIX + missing)).toBe(true);
    expect(r).toMatchObject({ outcome: "mismatch", counts: { repaired: 1, settled: 1, deferred: 0, disputesChecked: MAX_DISPUTE_CHECKS } });
  });

  it("a key without Disputes read: one line of its own (sweep.disputes_unreadable), the checks stop, nothing removed, not a failed run", async () => {
    const ss: Session[] = [];
    for (let i = 0; i < 3; i++) {
      const fp = await fpOf(`u${i}@example.com`);
      await record(fp, i);
      ss.push(session(i, fp, { disputed: true }));
    }
    const s = stand(ss, { disputes: { status: 403 } });
    const r = await runSweep(env, { fetch: s.f, ...noSleep });
    expect(r).toMatchObject({ outcome: "clean", heartbeat: "sent", counts: { disputesForbidden: 1, disputeUnread: 3, disputesChecked: 1 } });
    expect(s.stripeCalls().filter((c) => c.url.includes("/v1/disputes")).length).toBe(1);
    expect(sweepLines().map((l) => [l.level, l.event])).toEqual([
      ["error", "sweep.disputes_unreadable"],
      ["info", "sweep.clean"],
    ]);
    expect(lines.find((l) => l.event === "sweep.disputes_unreadable")).toEqual({ level: "error", event: "sweep.disputes_unreadable", status: 403, disputed: 3 });
    expect(env.SESSIONS.writes).toEqual([]);
    expect(s.beats()).toEqual([BEAT]);
  });

  it("the deadline is checked right before each repair, after the wait", async () => {
    let t = Date.now();
    const ss = [session(1, await fpOf("a@example.com")), session(2, await fpOf("b@example.com"))];
    const r = await runSweep(env, { fetch: stand(ss).f, now: () => t, sleep: async () => void (t += 121_000) });
    expect(r).toMatchObject({ outcome: "failed", stage: "deadline", counts: { settled: 1, deferred: 1 } });
  });

  it("the deadline reached during the dispute checks fails the run too; leaving disputes for the budget alone does not", async () => {
    const ss: Session[] = [];
    for (let i = 0; i < MAX_DISPUTE_CHECKS + 2; i++) {
      const fp = await fpOf(`d${i}@example.com`);
      await record(fp, i);
      ss.push(session(i, fp, { disputed: true }));
    }
    const won = { disputes: { status: 200, body: { object: "list", has_more: false, data: [{ object: "dispute", charge: "x", status: "won" }] } } };
    const budget = await runSweep(env, { fetch: stand(ss, won).f, ...noSleep });
    expect(budget).toMatchObject({ outcome: "clean", counts: { disputesChecked: MAX_DISPUTE_CHECKS, disputesDeferred: 2 } });

    let t = Date.now();
    const s = stand(ss, won);
    const late = await runSweep(env, { fetch: s.f, now: () => t, sleep: async () => void (t += 121_000) });
    expect(late).toMatchObject({ outcome: "failed", stage: "deadline", counts: { disputesChecked: 1, disputesDeferred: MAX_DISPUTE_CHECKS + 1 } });
    expect(s.beats()).toEqual([`${BEAT}/fail`]);
    // The count of finished walks still moves on.
    expect(env.SESSIONS.map.get(WALKS_KEY)).toBe("2");
  });

  it("a deletion whose hold reads as absent (a cached 'not found') while the sweep repairs: the worst case, a deleted payment written back, is taken off by the next run", async () => {
    const a = await fpOf("deleted@example.com");
    const b = await fpOf("other@example.com");
    const hA = await sha256hex(id(2));
    const inner = env.SESSIONS;
    // The sweep's location keeps serving "not found" for the hold and the new tombstone (KV caches a miss too).
    let stale = true;
    env.SESSIONS = Object.assign(Object.create(inner), {
      get: async (k: string) => (stale && (k === HOLD_KEY || k.startsWith(GONE_PREFIX)) ? null : inner.get(k)),
    });
    const ss = [session(1, b), session(2, a)];
    // Between the two repairs, the deletion request for A runs: the hold, then the tombstone (its record isn't there yet).
    const deletion = async () => {
      inner.map.set(HOLD_KEY, "1");
      inner.map.set(GONE_PREFIX + hA, "1");
    };
    await runSweep(env, { fetch: stand(ss).f, sleep: deletion });
    // The worst case happened: A was recorded after its deletion.
    expect(inner.map.has(PRO_PREFIX + a)).toBe(true);

    // The caches catch up (the hold's 15 minutes have passed too): the next run finds it deleted on request and takes it off.
    stale = false;
    inner.map.delete(HOLD_KEY);
    lines.length = 0;
    const r = await runSweep(env, { fetch: stand(ss).f, ...noSleep });
    expect(r).toMatchObject({ outcome: "mismatch", counts: { deleted: 1, repaired: 1 } });
    expect(inner.map.has(PRO_PREFIX + a)).toBe(false);
    expect(inner.map.has(OK_PREFIX + hA)).toBe(false);
    expect(inner.map.has(PRO_PREFIX + b)).toBe(true);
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

  it("a disputed charge is settled so its dispute is read: a lost one comes off", async () => {
    const fp = await fpOf("a@example.com");
    await record(fp, 1);
    const lost = stand([session(1, fp, { disputed: true })], { disputes: { status: 200, body: { object: "list", has_more: false, data: [{ object: "dispute", charge: `ch_Stub${"1".padStart(12, "0")}`, status: "lost" }] } } });
    expect(await runSweep(env, { fetch: lost.f, ...noSleep })).toMatchObject({ outcome: "mismatch", counts: { disputesChecked: 1, repaired: 1 } });
    expect(env.SESSIONS.map.has(PRO_PREFIX + fp)).toBe(false);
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
