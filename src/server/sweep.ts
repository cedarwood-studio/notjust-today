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
// (the newest 1,000 checkouts; past that the run still repairs those, counts nothing as extra, and fails), MAX_REPAIRS repairs (each one Stripe read, two for a disputed charge), each prefix listed in at most
// MAX_LIST_CALLS calls, repairs at least REPAIR_GAP_MS apart (the store takes one write a second per key, and two repairs
// can touch one account's record), and no repair started after RUN_DEADLINE_MS. A run that hits a bound says so loudly
// and the next day's run carries on (every repair converges, so what was done stays done).
//
// A deletion request holds it (`sweep:hold`, reconcile.ts): read at the start and before every repair; while it shows,
// nothing is repaired.
//
// Logs, one line per run, counts only (never an id, a fingerprint, an amount or an address):
//   sweep.clean     info   Stripe and the store agree
//   sweep.mismatch  error  it found something the webhook and the Worker missed (repaired or not), or a finding that
//                          needs a person: `missing`, `extra`, `repaired`, `needsSync`, `unlinked` (not yet refunded or
//                          linked by hand), `refundUnread`, `disputeUnread`
//   sweep.failed    error  it could not run or could not finish: `stage` (config, store, list, bounds, repair,
//                          internal) and `status` (Stripe's HTTP status where there was one, else 0)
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
}

export type SweepOutcome = "off" | "held" | "clean" | "mismatch" | "failed";
export type SweepStage = "config" | "store" | "list" | "bounds" | "repair" | "internal";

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

const zero = (): SweepCounts => ({ sessions: 0, pages: 0, paid: 0, recorded: 0, missing: 0, extra: 0, settled: 0, repaired: 0, unrepaired: 0, needsSync: 0, deferred: 0, unlinked: 0, deleted: 0, recent: 0, clearing: 0, disputeUnread: 0, refundUnread: 0 });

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

async function sweepOnce(env: Env, f: Fetch, sleep: (ms: number) => Promise<void>, now: () => number): Promise<Omit<SweepResult, "heartbeat">> {
  const started = now();
  const s = stripeSettings(env);
  const kv = env.SESSIONS as KV & Partial<KVListing>;
  if (!s || !s.key || !s.link || typeof kv.list !== "function") throw new Stop("config");
  const link = s.link;
  if (await held(kv)) return { outcome: "held", counts: zero() };

  // Every completed checkout on the link, a page of 100 at a time.
  const sessions: StripeCheckout[] = [];
  let after: string | null = null;
  let pages = 0;
  // More than MAX_PAGES: the newest are still compared and repaired (each checkout on its own), the run fails at
  // "bounds", and nothing is counted as extra, since an older checkout not read may be what a record holds.
  let truncated = false;
  for (;;) {
    if (pages >= MAX_PAGES) {
      truncated = true;
      break;
    }
    const page = await listCheckouts(s, after, f);
    pages++;
    if (page.kind === "unavailable") throw new Stop("list", page.status);
    for (const d of page.data) {
      const c = d as unknown as StripeCheckout;
      // Stripe filtered by the link and the status: anything else is an answer not to act on.
      if (refusal(c, link, s.test) || c.status !== "complete") throw new Stop("list", 200);
      sessions.push(c);
    }
    if (!page.hasMore) break;
    after = sessions.at(-1)!.id;
  }
  const nowS = Math.floor(now() / 1000);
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
  const before = truncated ? { ...cmp, extra: 0 } : cmp;
  const counts: SweepCounts = { ...zero(), ...factCounts(facts, view), sessions: facts.length, pages, paid: before.paid, recorded: before.recorded, missing: before.missing, extra: before.extra, disputeUnread: 0 };

  // What to hand to settle(), and what only the admin command can repair. Disputed checkouts go last: a charge stays
  // marked disputed after its dispute is won, so they would otherwise take the repair budget every day.
  const todo: Fact[] = [];
  const disputed: Fact[] = [];
  for (const x of facts) {
    if (x.clearing || x.undecided) continue;
    // Disputed, outcome not in the listing: settle() reads the dispute itself.
    if (x.unread) {
      if (x.fp !== null) disputed.push(x);
      continue;
    }
    if (!differs(x, view)) continue;
    if (wanted(x, view) && x.recent && !heldElsewhere(x, view)) continue; // the webhook's, seconds behind; the next run counts it
    if (x.fp === null || heldElsewhere(x, view)) counts.needsSync++;
    if (x.fp !== null && ownDiffers(x, view)) todo.push(x);
  }
  todo.push(...disputed);

  let lastStatus = 0;
  let stoppedBy: "bounds" | "hold" | null = null;
  for (const [i, x] of todo.entries()) {
    if (i < MAX_REPAIRS && i > 0) await sleep(REPAIR_GAP_MS);
    // The deadline is checked right before the repair starts, after the wait.
    if (i >= MAX_REPAIRS || now() - started > RUN_DEADLINE_MS) {
      stoppedBy = "bounds";
      counts.deferred = todo.length - i;
      break;
    }
    if (await held(kv)) {
      stoppedBy = "hold";
      counts.deferred = todo.length - i;
      break;
    }
    counts.settled++;
    try {
      const r = await settle(env, s, x.s.id, f);
      if (r.outcome === "unavailable") {
        counts.unrepaired++;
        if (r.verdict.kind === "unavailable") lastStatus = r.verdict.status;
        if (x.unread) counts.disputeUnread++;
      } else if (r.outcome === "recorded" || r.outcome === "removed" || r.outcome === "tombstoned" || r.outcome === "pending_failed") counts.repaired++;
    } catch {
      // A store read that failed inside settle(): nothing more was written for this checkout.
      counts.unrepaired++;
      lastStatus = 0;
    }
  }

  if (stoppedBy === "hold") return { outcome: "held", counts };
  if (stoppedBy === "bounds" || truncated) return { outcome: "failed", stage: "bounds", status: 0, counts };
  if (counts.unrepaired) return { outcome: "failed", stage: "repair", status: lastStatus, counts };
  // A payment with no account reference is a finding until someone acts: a refund, or a link by hand to the buyer's paid
  // record (which every pass keeps, so it no longer counts here).
  const unlinkedOpen = facts.filter((x) => x.standing && x.fp === null && !view.records.some((r) => r.paid && r.hs.includes(x.h16))).length;
  const found = counts.missing + counts.extra + counts.repaired + counts.needsSync + unlinkedOpen + counts.refundUnread + counts.disputeUnread;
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
  if (r.outcome === "failed") log("error", "sweep.failed", { stage: r.stage, status: r.status ?? 0, ...counts });
  else if (r.outcome === "mismatch") log("error", "sweep.mismatch", counts);
  else if (r.outcome === "held") log("info", "sweep.held", counts);
  else log("info", "sweep.clean", counts);
  return { ...r, heartbeat: await heartbeat(env, r.outcome === "failed", f) };
}
