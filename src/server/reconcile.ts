// The comparison of Stripe's checkouts with the store's records, in one place for both of its users: the admin command's
// `reconcile` (scripts/pro-records.ts, which repairs through `syncCheckout`) and the Worker's scheduled sweep
// (src/server/sweep.ts, which repairs through `settle`). Neither user has rules of its own for what counts as missing
// or extra: they come from here.
//
// The comparison reads only the store's listings (each `pro:` record's metadata carries its state and its payments' hash
// prefixes, writePro in pro-account.ts), so no record is read for it. Nothing here writes, except `reconcile` through
// `syncCheckout`.
//
// Imported by the admin command under Node too, so imports carry their `.ts` extension.

import { sha256hex } from "./crypto.ts";
import { disputeOutcome, GONE_PREFIX, isFingerprint, listedOnce, OK_PREFIX, PENDING_PREFIX, PRO_PREFIX, refundState, refusal, stillClearing, syncCheckout, type AdminKV, type StripeCheckout } from "./pro-account.ts";

/**
 * A deletion request's hold on the scheduled sweep: `sweep:hold`, value "1", no metadata. The admin command's `delete`
 * writes it, waits HOLD_WAIT_S, then deletes; while the store shows it, the sweep repairs nothing. HOLD_WAIT_S is the
 * store's staleness window (about a minute) plus the longest one repair can take, so a sweep repair that read the hold
 * as absent has finished before the deletion writes anything. HOLD_TTL_S covers the deletion itself, its tombstones
 * becoming visible everywhere, and the second `delete` run the handover asks for.
 */
export const HOLD_KEY = "sweep:hold";
export const HOLD_WAIT_S = 90;
export const HOLD_TTL_S = 900;

/**
 * A checkout paid within this many seconds of a run (by its charge's time, or the session's when it has none) may not be
 * in the store's listing yet: the webhook writes it within seconds, and a listing can be up to a minute old. It is not
 * counted as missing; the next run counts it.
 */
export const RECENT_S = 3600;

/** What `reconcile` prints: counts only, never an id, a fingerprint or an amount. */
export interface Reconciliation {
  /** Completed checkouts on the link that Stripe listed. */
  sessions: number;
  /** Paid, not refunded, dispute not lost, with an account reference, and not deleted on request: what should be recorded. */
  paid: number;
  /** Payments held by `paid` records after the run. */
  recorded: number;
  /** Paid per Stripe (and more than RECENT_S old) with no record holding it under its account, before this run repaired it. */
  missingBefore: number;
  /** Held by a `paid` record but not a standing payment of that account per Stripe (refunded, lost, deleted on request, unknown), before the run. */
  extraBefore: number;
  /** The same two after the run, from listings read again when the run wrote anything: what it could not fix. */
  missing: number;
  extra: number;
  /** Checkouts this run looked at with sync's rules. */
  checked: number;
  /** Checkouts read again from Stripe because a write or removal was due for them. */
  refetched: number;
  /** Of those, how many it wrote or deleted for: the webhook and the Worker missed them. */
  repaired: number;
  /** Paid with no account reference: real money linked to no account (the buyer has to write in). */
  unlinked: number;
  /** Paid and standing, but deleted on request (a tombstone): never recorded again. */
  deleted: number;
  /** Paid within RECENT_S: not counted as missing yet. */
  recent: number;
  /** Bank payments still clearing: left to the webhook and the Worker, never acted on from a listing. */
  clearing: number;
  /**
   * Disputed, the outcome not in the input: left exactly as it is. A key without Disputes Read can't expand the dispute,
   * so every disputed live charge is counted here; one of these may be a lost dispute still on a record.
   */
  disputeUnread: number;
  /** Paid, with a refund answer that contradicts itself or can't be read: left exactly as it is. Look at the checkout in Stripe. */
  refundUnread: number;
  full: boolean;
}

/** One checkout as the comparison sees it. */
export interface Fact {
  s: StripeCheckout;
  h: string;
  h16: string;
  fp: string | null;
  standing: boolean;
  unread: boolean;
  /** The refund answer contradicts itself or can't be read: left as it is, and counted. */
  undecided: boolean;
  recent: boolean;
  clearing: boolean;
}

export async function classify(s: StripeCheckout, nowS: number): Promise<Fact> {
  const h = await sha256hex(s.id);
  const charge = s.payment_intent && typeof s.payment_intent === "object" ? s.payment_intent.latest_charge : null;
  const c = charge && typeof charge === "object" ? charge : null;
  if (s.payment_status === "paid" && !c) throw new Error("Expand payment_intent.latest_charge so a refund can be seen.");
  const state = c ? refundState(c) : "standing";
  const outcome = c ? disputeOutcome(c) : "none";
  const standing = s.payment_status === "paid" && state !== "full" && outcome !== "lost";
  // Paid, not lost, and the refund answer contradicts itself or can't be read: sync leaves it as it is.
  const undecided = standing && state === "unknown";
  // When the payment was made: the charge's time (a bank payment's charge is made when it is started); else the session's.
  const at = Math.max(typeof s.created === "number" ? s.created : 0, typeof c?.created === "number" ? c.created : 0);
  return {
    s,
    h,
    h16: h.slice(0, 16),
    fp: isFingerprint(s.client_reference_id) ? s.client_reference_id : null,
    standing,
    unread: standing && (outcome === "unread" || undecided),
    undecided,
    recent: at > 0 && nowS - at < RECENT_S,
    clearing: stillClearing(s),
  };
}

/** One `pro:` record as its listing shows it. */
export interface Holder {
  fp: string;
  paid: boolean;
  hs: string[];
}

export const holders = (list: { name: string; metadata?: unknown }[]): Holder[] =>
  list.map((k) => {
    const m = (k.metadata ?? {}) as { s?: unknown; h?: unknown };
    return { fp: k.name.slice(PRO_PREFIX.length), paid: m.s === "paid", hs: String(m.h ?? "").split(",").filter(Boolean) };
  });

/** The store as the comparison needs it, from the four listings. */
export interface StoreView {
  records: Holder[];
  /** Tombstoned checkout id hashes (full). */
  gone: Set<string>;
  /** Checkout id hashes (full) with a confirmation marker. */
  marked: Set<string>;
  /** Hash prefixes (16 hex) of the checkouts pending records hold. */
  pending: Set<string>;
}

type Listing = { name: string; metadata?: unknown }[];

export function storeView(l: { pro: Listing; pend: Listing; gone: Listing; ok: Listing }): StoreView {
  return {
    records: holders(l.pro),
    gone: new Set(l.gone.map((k) => k.name.slice(GONE_PREFIX.length))),
    marked: new Set(l.ok.map((k) => k.name.slice(OK_PREFIX.length))),
    pending: new Set(l.pend.map((k) => String((k.metadata as { h?: unknown } | undefined)?.h ?? ""))),
  };
}

/** Paid, standing, with an account reference, its dispute read, and not deleted on request: should be on its account's paid record. */
export const wanted = (f: Fact, v: StoreView) => f.standing && !f.unread && f.fp !== null && !v.gone.has(f.h);

/**
 * Whether the store disagrees with Stripe about this checkout: paid and not held by its account's paid record, held by
 * another account, or not standing and still on a record, a marker or a pending record. A disputed checkout whose outcome
 * isn't in the listing never differs here (its caller decides); a bank payment still clearing is the caller's to skip.
 */
export function differs(f: Fact, v: StoreView): boolean {
  const held = v.records.filter((r) => r.hs.includes(f.h16));
  const pendingDone = v.pending.has(f.h16);
  if (f.unread) return false; // sync would leave it as it is
  if (wanted(f, v)) return !held.some((r) => r.fp === f.fp && r.paid) || held.some((r) => r.fp !== f.fp) || pendingDone;
  if (f.standing && f.fp === null) return held.some((r) => !r.paid) || pendingDone; // unlinked: a hand link on a paid record stays
  if (f.standing) return held.length > 0 || v.marked.has(f.h) || pendingDone; // deleted on request: sync takes it off what still holds it
  return held.length > 0 || v.marked.has(f.h) || pendingDone;
}

/** True when a record other than the one Stripe names holds this checkout: only `sync` takes it off (settle never looks at another account). */
export const heldElsewhere = (f: Fact, v: StoreView) => v.records.some((r) => r.hs.includes(f.h16) && r.fp !== f.fp);

/** Paid per Stripe against held by the records: what is recorded, what is missing, what is extra. */
export function compare(facts: Fact[], v: StoreView, records: Holder[] = v.records): { paid: number; recorded: number; missing: number; extra: number } {
  const expected = new Set(facts.filter((f) => wanted(f, v)).map((f) => `${f.fp}:${f.h16}`));
  // A hand-linked unlinked payment, or one whose dispute wasn't read, may stand on any paid record.
  const anyAccount = new Set(facts.filter((f) => (f.standing && f.fp === null) || f.unread).map((f) => f.h16));
  const held = new Set(records.filter((r) => r.paid).flatMap((r) => r.hs.map((h) => `${r.fp}:${h}`)));
  return {
    paid: expected.size,
    recorded: held.size,
    missing: facts.filter((f) => wanted(f, v) && !f.recent && !held.has(`${f.fp}:${f.h16}`)).length,
    extra: [...held].filter((p) => !expected.has(p) && !anyAccount.has(p.slice(p.indexOf(":") + 1))).length,
  };
}

/** The counts every report shares, from the facts and the store as listed. */
export const factCounts = (facts: Fact[], v: StoreView) => ({
  unlinked: facts.filter((f) => f.standing && f.fp === null).length,
  deleted: facts.filter((f) => f.standing && !f.unread && f.fp !== null && v.gone.has(f.h)).length,
  recent: facts.filter((f) => wanted(f, v) && f.recent).length,
  clearing: facts.filter((f) => f.clearing).length,
  disputeUnread: facts.filter((f) => f.unread && !f.undecided).length,
  refundUnread: facts.filter((f) => f.undecided).length,
});

/**
 * The admin command's reconciler. `sessions` is every completed Checkout Session on the preorder's link, as Stripe's list
 * gives them with `expand[]=data.payment_intent.latest_charge` (one read per 100; add `.dispute` where the key may read
 * disputes). It compares them with the store's listings and looks with sync's rules only at the checkouts where the two
 * disagree (`differs`). With `full` it looks at every checkout (the weekly pass). A bank payment still clearing is never
 * acted on here, full or not: the webhook and the Worker settle it when it clears.
 *
 * Where sync would write or remove anything, the checkout is first read again from Stripe (`refetch`) and sync runs on
 * that answer, so a refund or a clearing that happened after the listing is never undone. Without `refetch` (a dry run)
 * the listing is used and nothing is written. After a run that wrote, the store is listed again for the "after" counts.
 *
 * It takes nothing from a session's absence: a record holding a payment Stripe didn't list is counted as `extra` and left
 * alone. Every write is sync's, so the same rules hold, including the tombstone read on its own key just before a write.
 */
export async function reconcile(
  kv: AdminKV,
  sessions: StripeCheckout[],
  link: string,
  o: { testMode?: boolean; full?: boolean; nowS?: number; refetch?: (id: string) => Promise<StripeCheckout> } = {},
): Promise<Reconciliation> {
  const nowS = o.nowS ?? Math.floor(Date.now() / 1000);
  const testMode = o.testMode ?? false;
  let writes = 0;
  const store = listedOnce({
    get: (k) => kv.get(k),
    list: (p) => kv.list(p),
    put: async (k, v, opts) => {
      await kv.put(k, v, opts);
      writes++;
    },
    delete: async (k) => {
      await kv.delete(k);
      writes++;
    },
  });
  // The same store with every write held back: what sync would do, before anything is read again or written.
  let would = false;
  const dryStore: AdminKV = {
    get: (k) => kv.get(k),
    list: (p) => store.list(p),
    put: async () => void (would = true),
    delete: async () => void (would = true),
  };
  const facts: Fact[] = [];
  for (const s of sessions) facts.push(await classify(s, nowS));
  const gone = await store.list(GONE_PREFIX);
  const ok = await store.list(OK_PREFIX);
  const pend = await store.list(PENDING_PREFIX);
  const view = storeView({ pro: await store.list(PRO_PREFIX), pend, gone, ok });

  let checked = 0;
  let refetched = 0;
  let repaired = 0;
  for (const [i, f] of facts.entries()) {
    if (f.clearing) continue;
    if (!o.full && !differs(f, view)) continue;
    checked++;
    would = false;
    await syncCheckout(dryStore, f.s, link, testMode, nowS);
    if (!would || !o.refetch) continue;
    refetched++;
    const fresh = await o.refetch(f.s.id);
    if (fresh?.id !== f.s.id) throw new Error("Stripe's answer for a checkout was not that checkout.");
    const why = refusal(fresh, link, testMode);
    if (why) throw new Error(`reconcile refuses ${why}.`);
    facts[i] = await classify(fresh, nowS);
    if (facts[i].clearing) continue;
    const n = writes;
    await syncCheckout(store, fresh, link, testMode, nowS);
    if (writes > n) repaired++;
  }

  const was = compare(facts, view);
  // After a run that wrote, the store is listed again rather than trusting this run's own picture of it.
  const now = writes > 0 ? compare(facts, view, holders(await kv.list(PRO_PREFIX))) : was;
  return {
    sessions: facts.length,
    paid: was.paid,
    recorded: now.recorded,
    missingBefore: was.missing,
    extraBefore: was.extra,
    missing: now.missing,
    extra: now.extra,
    checked,
    refetched,
    repaired,
    ...factCounts(facts, view),
    full: !!o.full,
  };
}
