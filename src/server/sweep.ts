// The daily sweep: the Worker's own safety net behind the Stripe webhook. Once a day (a cron trigger, the `scheduled`
// handler in index.ts) it asks Stripe for every completed checkout on the preorder's Payment Link, compares them with the
// store's listings (the comparison in reconcile.ts, the same one the admin command's `reconcile` uses), and hands each
// checkout where the two disagree to `settle()` (settle.ts), the function the webhook and the thanks page already use.
// `settle` reads that checkout from Stripe again and writes only what Stripe's answer calls for, so the sweep has no
// write rules of its own: a wrong comparison costs one Stripe read, never a wrong record.
//
// What it does not repair, because `settle` only ever touches the account Stripe names: a payment held by another
// account's record, and a record of a payment with no account reference. It counts those (`needsSync`) for the admin
// command's `sync`. A bank payment still clearing, a payment made in the last hour (the webhook's), and a refund answer
// that contradicts itself are left alone and counted, as `reconcile` does.
//
// Bounds per run, so a run fits the Workers Free plan's 50 subrequests as well as Paid: at most MAX_PAGES Stripe pages
// (a link with more is walked over several days from a stored time, `sweep:cursor`), MAX_REPAIRS repairs (one Stripe
// read each), MAX_DISPUTE_CHECKS dispute checks on their own budget (two reads each; a different slice each walk, from a
// count of finished walks, `sweep:walks`), each
// prefix listed in at most MAX_LIST_CALLS calls, repairs at least REPAIR_GAP_MS apart (the store takes one write a second per key, and two repairs
// can touch one account's record), and no repair started after RUN_DEADLINE_MS. A run that hits a bound says so loudly
// and the next day's run carries on (every repair converges, so what was done stays done).
//
// A deletion request holds it (`sweep:hold`, reconcile.ts): read at the start and before every repair; while it shows,
// nothing is repaired. It is a timing margin, not a guarantee (the store can serve a cached "not found" for it); a
// deleted payment written back anyway is taken off by the next run, through its tombstone.
//
// Logs, one line per run, counts only (never an id, a fingerprint, an amount or an address):
//   sweep.clean     info   Stripe and the store agree
//   sweep.mismatch  error  it found something the webhook and the Worker missed (repaired or not), or a finding that
//                          needs a person: `missing`, `extra`, `repaired`, `needsSync`, `unlinked` (not yet refunded or
//                          linked by hand), `refundUnread`, `disputeUnread`
//   sweep.failed    error  it could not run or could not finish: `stage` (config, store, list, bounds, deadline,
//                          repair, coverage, internal) and `status` (Stripe's HTTP status where there was one, else 0)
//   sweep.disputes_unreadable  error  the key can't read disputes (403): said once a run, the run goes on
//   sweep.held      info   a deletion request's hold was there: nothing repaired
//   sweep.off       info   the copy doesn't sell Pro: nothing asked, nothing read
// Then, when the setting SWEEP_HEARTBEAT_URL is set, one GET to it (with `/fail` appended after a failed run), in the
// form healthchecks.io and similar dead-man services take. It carries no data of anyone's.

import type { Env, KV, KVListing } from "./env";
import { log } from "./http";
import { sellsPro } from "./pro";
import { GONE_PREFIX, OK_PREFIX, PENDING_PREFIX, PRO_PREFIX, refusal, type StripeCheckout } from "./pro-account";
import { classify, compare, differs, factCounts, heldElsewhere, HOLD_KEY, storeView, wanted, type Fact, type StoreView } from "./reconcile";
import { settle } from "./settle";
import { listCheckouts, stripeSettings, type Fetch } from "./stripe";

export const MAX_PAGES = 10;
export const MAX_REPAIRS = 15;
/** Disputed checkouts re-read a run, on their own budget (most find the store already right). */
export const MAX_DISPUTE_CHECKS = 10;
/** A walk over more than MAX_PAGES of checkouts that hasn't reached the oldest within this many days is an error. */
export const COVERAGE_DAYS = 7;
/** Where a walk over several days stands: a time, never a checkout id. */
export const CURSOR_KEY = "sweep:cursor";
/** How many walks over the link have finished: which slice of the disputed checkouts a run reads. A number, nothing else. */
export const WALKS_KEY = "sweep:walks";
export const MAX_LIST_CALLS = 20;
export const REPAIR_GAP_MS = 1100;
export const RUN_DEADLINE_MS = 120_000;
export const HEARTBEAT_TIMEOUT_MS = 5000;

export interface SweepCounts {
  /** Completed checkouts on the link that Stripe listed. */
  sessions: number;
  /** Stripe pages read. */
  pages: number;
  /** Paid, standing, referenced and not deleted on request, per Stripe. */
  paid: number;
  /** Payments held by `paid` records, as listed at the start. */
  recorded: number;
  /** Paid per Stripe, more than an hour old, and not on its account's paid record: before this run repaired it. */
  missing: number;
  /** On a paid record but not a standing payment of that account per Stripe: before this run repaired it. */
  extra: number;
  /** Checkouts handed to settle(). */
  settled: number;
  /** Of those, how many settle() wrote or removed for. */
  repaired: number;
  /** Of those, how many settle() couldn't do (Stripe or the store failed): tried again tomorrow. */
  unrepaired: number;
  /** Disagreements settle() can't repair (another account holds the payment, or it has no account reference): the admin command's `sync`. */
  needsSync: number;
  /** Disagreements left for the next run (a bound was reached, or a deletion's hold appeared). */
  deferred: number;
  unlinked: number;
  deleted: number;
  recent: number;
  clearing: number;
  /** Disputed, and the dispute couldn't be read (settle() came back without an answer). */
  disputeUnread: number;
  refundUnread: number;
  /** 1 when this run read every completed checkout on the link (only then is `extra` counted), else 0. */
  covered: number;
  /** Days since a walk over more than one run's worth of checkouts began; 0 when there is none. */
  walkDays: number;
  /** Disputed checkouts read again this run, and those left for another day. */
  disputesChecked: number;
  disputesDeferred: number;
  /** 1 when Stripe refused the dispute read (403: the key lacks Disputes read). */
  disputesForbidden: number;
}

export type SweepOutcome = "off" | "held" | "clean" | "mismatch" | "failed";
export type SweepStage = "config" | "store" | "list" | "bounds" | "deadline" | "repair" | "coverage" | "internal";

export interface SweepResult {
  outcome: SweepOutcome;
  stage?: SweepStage;
  status?: number;
  counts?: SweepCounts;
  heartbeat: "unset" | "sent" | "failed" | "none";
}

export interface SweepOptions {
  fetch?: Fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Milliseconds since the epoch. */
  now?: () => number;
}

class Stop extends Error {
  readonly stage: SweepStage;
  readonly status: number;
  constructor(stage: SweepStage, status = 0) {
    super(`sweep stopped at ${stage}`);
    this.stage = stage;
    this.status = status;
  }
}

const zero = (): SweepCounts => ({ sessions: 0, pages: 0, paid: 0, recorded: 0, missing: 0, extra: 0, settled: 0, repaired: 0, unrepaired: 0, needsSync: 0, deferred: 0, unlinked: 0, deleted: 0, recent: 0, clearing: 0, disputeUnread: 0, refundUnread: 0, covered: 0, walkDays: 0, disputesChecked: 0, disputesDeferred: 0, disputesForbidden: 0 });

/** Every key under a prefix, with its metadata, through Cloudflare's paged listing. */
async function listAll(kv: KV & KVListing, prefix: string): Promise<{ name: string; metadata?: unknown }[]> {
  const out: { name: string; metadata?: unknown }[] = [];
  let cursor: string | undefined;
  for (let calls = 0; calls < MAX_LIST_CALLS; calls++) {
    let page: Awaited<ReturnType<KVListing["list"]>>;
    try {
      page = await kv.list({ prefix, ...(cursor ? { cursor } : {}) });
    } catch {
      throw new Stop("store");
    }
    out.push(...page.keys.map((k) => ({ name: k.name, metadata: k.metadata })));
    if (page.list_complete) return out;
    if (!page.cursor) throw new Stop("store");
    cursor = page.cursor;
  }
  throw new Stop("bounds");
}

async function held(kv: KV): Promise<boolean> {
  try {
    return (await kv.get(HOLD_KEY)) !== null;
  } catch {
    throw new Stop("store");
  }
}

/**
 * Whether settle() would change anything on the account Stripe names: the payment missing from that account's paid
 * record, or (not standing) still on it, its marker, or a pending record for it.
 */
function ownDiffers(f: Fact, v: StoreView): boolean {
  const own = v.records.filter((r) => r.fp === f.fp && r.hs.includes(f.h16));
  const pendingDone = v.pending.has(f.h16);
  if (wanted(f, v)) return !own.some((r) => r.paid) || pendingDone;
  return own.length > 0 || v.marked.has(f.h) || pendingDone;
}

/** Where a walk through more than MAX_PAGES of checkouts stands: `before` (epoch seconds) is where the next run starts, `started` when the walk began. */
interface Cursor {
  before: number;
  started: number;
}

async function readCursor(kv: KV): Promise<Cursor | null> {
  let raw: string | null;
  try {
    raw = await kv.get(CURSOR_KEY);
  } catch {
    throw new Stop("store");
  }
  if (raw === null) return null;
  try {
    const c = JSON.parse(raw) as Cursor;
    return Number.isInteger(c?.before) && Number.isInteger(c?.started) ? c : null;
  } catch {
    return null;
  }
}

async function readWalks(kv: KV): Promise<number> {
  let raw: string | null;
  try {
    raw = await kv.get(WALKS_KEY);
  } catch {
    throw new Stop("store");
  }
  const n = raw === null ? 0 : Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

async function sweepOnce(env: Env, f: Fetch, sleep: (ms: number) => Promise<void>, now: () => number): Promise<Omit<SweepResult, "heartbeat">> {
  const started = now();
  const nowS = Math.floor(started / 1000);
  const s = stripeSettings(env);
  const kv = env.SESSIONS as KV & Partial<KVListing>;
  if (!s || !s.key || !s.link || typeof kv.list !== "function") throw new Stop("config");
  const link = s.link;
  if (await held(kv)) return { outcome: "held", counts: zero() };

  // The completed checkouts on the link, newest first, a page of 100 at a time, at most MAX_PAGES a run. A link with more
  // is walked over several days: the run reads MAX_PAGES from where the last one stopped (`sweep:cursor`, a time, never a
  // checkout id) and the walk starts again from the newest once it reaches the oldest.
  const cursor = await readCursor(kv);
  const sessions: StripeCheckout[] = [];
  let after: string | null = null;
  let pages = 0;
  let truncated = false;
  for (;;) {
    if (pages >= MAX_PAGES) {
      truncated = true;
      break;
    }
    const page = await listCheckouts(s, after, f, cursor?.before ?? null);
    pages++;
    if (page.kind === "unavailable") throw new Stop("list", page.status);
    for (const d of page.data) {
      const c = d as unknown as StripeCheckout;
      // Stripe filtered by the link and the status: anything else is an answer not to act on.
      if (refusal(c, link, s.test) || c.status !== "complete" || typeof c.created !== "number") throw new Stop("list", 200);
      sessions.push(c);
    }
    if (!page.hasMore) break;
    after = sessions.at(-1)!.id;
  }
  // The whole set was read in this one run: only then can a record holding a payment no listed checkout has be counted as extra.
  const covered = !truncated && cursor === null;
  const facts: Fact[] = [];
  for (const c of sessions) {
    try {
      facts.push(await classify(c, nowS));
    } catch {
      throw new Stop("list", 200);
    }
  }

  const lk = kv as KV & KVListing;
  const view = storeView({ gone: await listAll(lk, GONE_PREFIX), ok: await listAll(lk, OK_PREFIX), pend: await listAll(lk, PENDING_PREFIX), pro: await listAll(lk, PRO_PREFIX) });
  const cmp = compare(facts, view);
  const counts: SweepCounts = { ...zero(), ...factCounts(facts, view), sessions: facts.length, pages, paid: cmp.paid, recorded: cmp.recorded, missing: cmp.missing, extra: covered ? cmp.extra : 0, disputeUnread: 0, covered: covered ? 1 : 0 };

  // What to hand to settle(), and what only the admin command can repair.
  const todo: Fact[] = [];
  const disputed: Fact[] = [];
  for (const x of facts) {
    if (x.clearing || x.undecided) continue;
    // Disputed, outcome not in the listing: settle() reads the dispute itself, on a budget of its own (below).
    if (x.unread) {
      if (x.fp !== null) disputed.push(x);
      continue;
    }
    if (!differs(x, view)) continue;
    if (wanted(x, view) && x.recent && !heldElsewhere(x, view)) continue; // the webhook's, seconds behind; the next run counts it
    if (x.fp === null || heldElsewhere(x, view)) counts.needsSync++;
    if (x.fp !== null && ownDiffers(x, view)) todo.push(x);
  }

  let lastStatus = 0;
  let deadline = false;
  let first = true;
  /** One settle(), spaced from the one before; false when the run must stop (the deadline, or a deletion's hold). */
  const settleOne = async (x: Fact): Promise<{ stop: "deadline" | "hold" } | { outcome: string; status: number }> => {
    if (!first) await sleep(REPAIR_GAP_MS);
    first = false;
    if (now() - started > RUN_DEADLINE_MS) return { stop: "deadline" };
    if (await held(kv)) return { stop: "hold" };
    try {
      const r = await settle(env, s, x.s.id, f);
      return { outcome: r.outcome, status: r.verdict.kind === "unavailable" ? r.verdict.status : 0 };
    } catch {
      // A store read that failed inside settle(): nothing more was written for this checkout.
      return { outcome: "unavailable", status: 0 };
    }
  };
  const wrote = (o: string) => o === "recorded" || o === "removed" || o === "tombstoned" || o === "pending_failed";

  // The repairs: what the comparison found.
  let stoppedBy: "bounds" | "hold" | null = null;
  for (const [i, x] of todo.entries()) {
    if (i >= MAX_REPAIRS) {
      stoppedBy = "bounds";
      counts.deferred = todo.length - i;
      break;
    }
    const r = await settleOne(x);
    if ("stop" in r) {
      stoppedBy = r.stop === "hold" ? "hold" : "bounds";
      deadline = r.stop === "deadline";
      counts.deferred = todo.length - i;
      break;
    }
    counts.settled++;
    if (r.outcome === "unavailable") {
      counts.unrepaired++;
      lastStatus = r.status;
    } else if (wrote(r.outcome)) counts.repaired++;
  }

  // The dispute checks: a charge stays marked disputed after its dispute is won, so most of these find the store already
  // right. They don't count against the repair budget, and past MAX_DISPUTE_CHECKS the next slice is read each walk
  // (`sweep:walks`, the finished walks), so every one is read within a few walks, however many runs a walk takes. A key
  // without Disputes read answers 403: the checks stop there, and the run says so once (`sweep.disputes_unreadable`)
  // instead of failing.
  let walks: number | null = null;
  if (stoppedBy === null && disputed.length) {
    const n = Math.min(MAX_DISPUTE_CHECKS, disputed.length);
    if (disputed.length > n) walks = await readWalks(kv);
    const from = ((walks ?? 0) * MAX_DISPUTE_CHECKS) % disputed.length;
    const slice = Array.from({ length: n }, (_, k) => disputed[(from + k) % disputed.length]);
    counts.disputesDeferred = disputed.length - n;
    for (const [i, x] of slice.entries()) {
      const r = await settleOne(x);
      if ("stop" in r) {
        stoppedBy = r.stop === "hold" ? "hold" : "bounds";
        deadline = r.stop === "deadline";
        counts.disputesDeferred += n - i;
        break;
      }
      counts.disputesChecked++;
      if (r.outcome === "unavailable" && r.status === 403) {
        counts.disputeUnread = disputed.length;
        counts.disputesForbidden = 1;
        break;
      }
      if (r.outcome === "unavailable") {
        counts.unrepaired++;
        lastStatus = r.status;
      } else if (wrote(r.outcome)) counts.repaired++;
    }
  }

  // Where the next run starts: on from the oldest checkout read when the run stopped short of the end; from the newest
  // once the walk is through. One write a run only while a walk is under way; none for a link that fits one run.
  let walkDays = 0;
  if (truncated) {
    const oldest = sessions.at(-1)!.created as number;
    // `created[lte]` reads the oldest second again; if a whole run's pages shared it, step past it.
    const next: Cursor = { before: oldest === cursor?.before ? oldest - 1 : oldest, started: cursor?.started ?? nowS };
    walkDays = Math.floor((nowS - next.started) / 86400);
    try {
      await kv.put(CURSOR_KEY, JSON.stringify(next));
    } catch {
      throw new Stop("store");
    }
  } else if (cursor) {
    try {
      await kv.delete(CURSOR_KEY);
    } catch {
      throw new Stop("store");
    }
  }
  counts.walkDays = walkDays;
  // A finished walk moves the dispute checks on to the next slice: one write when the walk took several runs or this run
  // left disputes unread; none for a link that fits one run with every dispute read.
  if (!truncated && (cursor || counts.disputesDeferred)) {
    const next = (walks ?? (await readWalks(kv))) + 1;
    try {
      await kv.put(WALKS_KEY, String(next));
    } catch {
      throw new Stop("store");
    }
  }

  if (stoppedBy === "hold") return { outcome: "held", counts };
  if (stoppedBy === "bounds") return { outcome: "failed", stage: deadline ? "deadline" : "bounds", status: 0, counts };
  if (counts.unrepaired) return { outcome: "failed", stage: "repair", status: lastStatus, counts };
  // A walk across days is ordinary; one that hasn't reached the oldest checkout in COVERAGE_DAYS is not.
  if (walkDays >= COVERAGE_DAYS) return { outcome: "failed", stage: "coverage", status: 0, counts };
  // A payment with no account reference is a finding until someone acts: a refund, or a link by hand to the buyer's paid
  // record (which every pass keeps, so it no longer counts here).
  const unlinkedOpen = facts.filter((x) => x.standing && x.fp === null && !view.records.some((r) => r.paid && r.hs.includes(x.h16))).length;
  const found = counts.missing + counts.extra + counts.repaired + counts.needsSync + unlinkedOpen + counts.refundUnread + (counts.disputesForbidden ? 0 : counts.disputeUnread);
  return { outcome: found ? "mismatch" : "clean", counts };
}

/**
 * The dead-man hook: one GET to SWEEP_HEARTBEAT_URL after a run, with `/fail` appended when the run failed
 * (healthchecks.io's form). No body, no header of ours, nothing about anyone. Unset: nothing is sent.
 */
export async function heartbeat(env: Env, failed: boolean, f: Fetch): Promise<"unset" | "sent" | "failed"> {
  const raw = typeof env.SWEEP_HEARTBEAT_URL === "string" ? env.SWEEP_HEARTBEAT_URL.trim() : "";
  if (!raw) return "unset";
  let u: URL | null = null;
  try {
    u = new URL(raw);
  } catch {
    u = null;
  }
  // Only a plain https address: no query, fragment or user name, so `/fail` lands where the service expects it.
  if (!u || u.protocol !== "https:" || u.search || u.hash || u.username || u.password) {
    log("error", "sweep.heartbeat_failed", { reason: "setting" });
    return "failed";
  }
  const url = failed ? `${u.origin}${u.pathname.replace(/\/+$/, "")}/fail` : u.href;
  try {
    const res = await f(url, { method: "GET", signal: AbortSignal.timeout(HEARTBEAT_TIMEOUT_MS) });
    if (res.ok) return "sent";
    log("warn", "sweep.heartbeat_failed", { status: res.status });
  } catch {
    log("warn", "sweep.heartbeat_failed", { status: 0 });
  }
  return "failed";
}

/** One scheduled run: the sweep, its one log line, then the heartbeat. Never throws. */
export async function runSweep(env: Env, o: SweepOptions = {}): Promise<SweepResult> {
  const f = o.fetch ?? fetch;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  if (!sellsPro(env)) {
    log("info", "sweep.off");
    return { outcome: "off", heartbeat: "none" };
  }
  let r: Omit<SweepResult, "heartbeat">;
  try {
    r = await sweepOnce(env, f, sleep, now);
  } catch (err) {
    r = err instanceof Stop ? { outcome: "failed", stage: err.stage, status: err.status } : { outcome: "failed", stage: "internal", status: 0 };
  }
  const counts = r.counts ? { ...r.counts } : {};
  // A key that can't read disputes: one line of its own, whatever else the run found.
  if (r.counts?.disputesForbidden) log("error", "sweep.disputes_unreadable", { status: 403, disputed: r.counts.disputeUnread });
  if (r.outcome === "failed") log("error", "sweep.failed", { stage: r.stage, status: r.status ?? 0, ...counts });
  else if (r.outcome === "mismatch") log("error", "sweep.mismatch", counts);
  else if (r.outcome === "held") log("info", "sweep.held", counts);
  else log("info", "sweep.clean", counts);
  return { ...r, heartbeat: await heartbeat(env, r.outcome === "failed", f) };
}
