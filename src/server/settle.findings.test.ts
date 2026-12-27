// Findings of the formal-model experiment (formal/README.md), written as tests of the behavior the docs promise. Both
// were `it.fails` while the code behaved as found; they pass since the fix.
import { describe, expect, it } from "vitest";
import type { Env, KV } from "./env";
import { settle } from "./settle";
import type { StripeSettings } from "./stripe";
import { sha256hex } from "./crypto";
import { deleteAccountData, GONE_PREFIX, OK_PREFIX, PRO_PREFIX, type AdminKV, type StripeCheckout } from "./pro-account";

const LINK = "plink_1StubLink0123456789";
const SETTINGS: StripeSettings = { key: "rk_live_stubkey0123456789abcdef", link: LINK, test: false };
const C1 = "cs_live_a1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXyZa1B2c3D4e5F6g7H8i9J0kLmN";
const C2 = "cs_live_a1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXyZa1B2c3D4e5F6g7H8i9J0kLmQ";
const FP = "A".repeat(43);

/** Stripe says the checkout is paid, standing, for account FP. */
const paid = (id: string, pi: string) => async (input: string) => {
  if (new URL(input).pathname !== `/v1/checkout/sessions/${id}`) throw new Error("unexpected Stripe call");
  return Response.json({
    id,
    object: "checkout.session",
    livemode: true,
    mode: "payment",
    payment_link: LINK,
    status: "complete",
    payment_status: "paid",
    client_reference_id: FP,
    payment_intent: { id: pi, object: "payment_intent", latest_charge: { object: "charge", refunded: false, amount_refunded: 0, amount: 1900 } },
  });
};

/** Stripe's listing for a deletion request: these checkouts, paid, naming account FP. */
const listing = (...ids: string[]): StripeCheckout[] => ids.map((id) => ({ id, status: "complete", payment_status: "paid", client_reference_id: FP, mode: "payment", livemode: true, payment_link: LINK }));

function store() {
  const map = new Map<string, string>();
  const kv: KV & AdminKV = {
    get: async (k) => map.get(k) ?? null,
    put: async (k, v) => void map.set(k, v),
    delete: async (k) => void map.delete(k),
    list: async (prefix) => [...map.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
  };
  return { map, kv };
}
const ids = (map: Map<string, string>) => (JSON.parse(map.get(PRO_PREFIX + FP) ?? '{"ids":[]}') as { ids: { h: string }[] }).ids.map((i) => i.h);

describe("findings of the formal model (formal/README.md)", () => {
  // The handover's fifth known race: a webhook retry or a thanks view within a minute of a deletion request can write the
  // deleted preorder back (its tombstone read stale). The model showed that write-back was permanent: settle() on a
  // tombstoned checkout wrote nothing and removed nothing, and `sync` skipped it. Now both take it off, as for a refund.
  it("a tombstoned payment written back onto a record is taken off by the next settle", async () => {
    const { map, kv } = store();
    const h1 = await sha256hex(C1);
    // The state the race leaves: the tombstone, and the record written back with the deleted payment on it.
    map.set(GONE_PREFIX + h1, "1");
    map.set(PRO_PREFIX + FP, JSON.stringify({ s: "paid", ids: [{ h: h1, m: "live", pi: "pi_3StubPaymentIntent0001" }] }));
    const s = await settle({ SESSIONS: kv } as unknown as Env, SETTINGS, C1, paid(C1, "pi_3StubPaymentIntent0001"));
    expect(s.outcome).toBe("tombstoned");
    expect(ids(map)).not.toContain(h1);
    expect(map.has(PRO_PREFIX + FP)).toBe(false);
    expect(map.has(OK_PREFIX + h1)).toBe(false);
  });

  // The removal above must not itself write a deletion back: a webhook retry for a deleted payment, seconds after the
  // request, can read the deleted record from the edge cache with the request's other payment on it.
  it("taking a tombstoned payment off a stale read of a deleted record doesn't write the record's other deleted payments back", async () => {
    const { map, kv } = store();
    const h0 = await sha256hex(C2);
    const h1 = await sha256hex(C1);
    map.set(PRO_PREFIX + FP, JSON.stringify({ s: "paid", ids: [{ h: h0, m: "live", pi: "pi_3StubPaymentIntent0002" }, { h: h1, m: "live", pi: "pi_3StubPaymentIntent0001" }] }));
    const before = map.get(PRO_PREFIX + FP)!;
    expect(await deleteAccountData(kv, FP, listing(C1, C2))).toBe(2);
    expect(map.has(PRO_PREFIX + FP)).toBe(false);
    // The record as it was before the request (the store's staleness); the tombstones read fresh.
    const stale = { ...kv, get: async (k: string) => (k === PRO_PREFIX + FP ? before : kv.get(k)) };
    const s = await settle({ SESSIONS: stale } as unknown as Env, SETTINGS, C1, paid(C1, "pi_3StubPaymentIntent0001"));
    expect(s.outcome).toBe("tombstoned");
    expect(map.has(PRO_PREFIX + FP)).toBe(false);
  });

  // Not in the docs' list: a deletion request read the account's record once to learn which checkouts to tombstone. If
  // that read was stale and missed a payment recorded seconds earlier, the record was deleted with that payment on it and
  // no tombstone for it, so every later writer (a webhook retry, the thanks link, `sync`, the planned sweep) recorded it
  // again, for good. The request now also tombstones every checkout Stripe holds for the account.
  it("a deletion request that read the record before a new payment landed still keeps that payment from coming back", async () => {
    const { map, kv } = store();
    const h1 = await sha256hex(C1);
    const h2 = await sha256hex(C2);
    const e = { SESSIONS: kv } as unknown as Env;
    // Payment C1 is on the record; payment C2 has just been recorded (the webhook, seconds ago).
    map.set(PRO_PREFIX + FP, JSON.stringify({ s: "paid", ids: [{ h: h1, m: "live", pi: "pi_3StubPaymentIntent0001" }] }));
    const before = map.get(PRO_PREFIX + FP)!;
    await settle(e, SETTINGS, C2, paid(C2, "pi_3StubPaymentIntent0002"));
    expect(ids(map)).toEqual([h1, h2]);
    // The deletion's read of the record comes from the edge cache: the record as it was before C2 (the store's documented
    // staleness, up to a minute). Every other read is fresh.
    let staleOnce = true;
    const stale: AdminKV = { ...kv, get: async (k) => (k === PRO_PREFIX + FP && staleOnce ? ((staleOnce = false), before) : kv.get(k)) };
    // Stripe's checkouts naming the account, read for the request: both.
    expect(await deleteAccountData(stale, FP, listing(C1, C2))).toBe(2);
    expect(map.has(PRO_PREFIX + FP)).toBe(false);
    // A webhook retry for C2, a day later, with every read fresh.
    await settle(e, SETTINGS, C2, paid(C2, "pi_3StubPaymentIntent0002"));
    expect(map.has(PRO_PREFIX + FP)).toBe(false);
  });
});
