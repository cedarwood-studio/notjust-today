// Conformance: the real settle() against the machine-checked model of it (formal/lean/Settle.lean).
//
// The cases are generated from the model (formal/lean/Gen.lean, `lake exe gen`) into settle.conformance.json and
// committed, so this test needs no Lean. Every Stripe answer in the model's finite domain is checked for the verdict the
// code reaches, and every store in the domain for the outcome and the store after, for each verdict. A change to the code
// that the model doesn't share fails here; a change to the model that the code doesn't share fails here once the fixture
// is regenerated (formal/README.md). Neither can move alone.
//
// The adapter, and what it assumes:
//   - Stripe is a stand-in fetch that answers one Checkout Session (and its dispute list) built from the model's
//     abstract answer below. The JSON shapes are the ones the server tests use for the same states.
//   - The store is an in-memory map, every read fresh and every write accepted: the model has no stale reads or refused
//     writes (those are formal/tla/). The abstraction reads back `pro:A`, C1's marker, vote and idea, both tombstones and
//     `pend:A`; it ignores a record's `v`, the pending record's times, and key metadata.
//   - Keys outside the abstraction (another account's record and pending record, C2's marker and vote, the refund
//     check's note) are seeded on every case and must be exactly as they were afterwards.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { Env, KV } from "./env";
import { settle } from "./settle";
import type { StripeSettings } from "./stripe";
import { sha256hex } from "./crypto";
import { IDEA_PREFIX } from "./idea";
import { PAID_POLL_PREFIX } from "./poll";
import { CHECKED_PREFIX, GONE_PREFIX, OK_PREFIX, PENDING_PREFIX, PRO_PREFIX } from "./pro-account";

const LINK = "plink_1StubLink0123456789";
const SETTINGS: StripeSettings = { key: "rk_live_stubkey0123456789abcdef", link: LINK, test: false };
const C1 = "cs_live_a1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXyZa1B2c3D4e5F6g7H8i9J0kLmN";
const C2 = "cs_live_a1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXyZa1B2c3D4e5F6g7H8i9J0kLmQ";
const PI1 = "pi_3StubPaymentIntent0001";
const PI2 = "pi_3StubPaymentIntent0002";
const CH = "ch_3StubCharge0000000001";
const FP_A = "A".repeat(43);
const FP_B = "B".repeat(43);

type Fixture = { verdicts: [string, string][]; via: [string, string | null][]; stores: [string, [string, string][]][] };
const F = JSON.parse(readFileSync(new URL("./settle.conformance.json", import.meta.url), "utf8")) as Fixture;

/** The model's Stripe answer (`paid partial lost acct`, `clearing none`, ...) as Stripe's JSON, and the dispute list's answer. */
function stripeAnswer(code: string): { status: number; session?: Record<string, unknown>; disputes?: { status: number; data?: { status: string }[] } } {
  const [kind, ...rest] = code.split(" ");
  const ref = (r: string | undefined) => (r === "acct" ? FP_A : null);
  const base = { id: C1, object: "checkout.session", livemode: true, mode: "payment", payment_link: LINK, status: "complete" };
  switch (kind) {
    case "notFound":
      return { status: 404 };
    case "down":
      return { status: 500 };
    case "otherLink":
      return { status: 200, session: { ...base, payment_link: "plink_1OtherLink987654321", payment_status: "paid", client_reference_id: FP_A } };
    case "expired":
      return { status: 200, session: { ...base, status: "expired", payment_status: "unpaid", client_reference_id: ref(rest[0]) } };
    case "clearing":
    case "bankFailed": {
      const pi = { id: PI1, object: "payment_intent", status: kind === "clearing" ? "processing" : "requires_payment_method" };
      return { status: 200, session: { ...base, payment_status: "unpaid", client_reference_id: ref(rest[0]), payment_intent: pi } };
    }
    case "paid": {
      const [refund, dispute, r] = rest;
      const amountRefunded = { none: 0, partial: 500, full: 1900, unclear: 1900 }[refund!];
      const charge = { id: CH, object: "charge", amount: 1900, refunded: refund === "full", amount_refunded: amountRefunded, disputed: dispute !== "none" };
      const disputes =
        dispute === "unread" ? { status: 403 } : dispute === "lost" ? { status: 200, data: [{ status: "lost" }] } : { status: 200, data: dispute === "open" ? [{ status: "needs_response" }] : [] };
      return { status: 200, session: { ...base, payment_status: "paid", client_reference_id: ref(r), payment_intent: { id: PI1, object: "payment_intent", status: "succeeded", latest_charge: charge } }, disputes };
    }
  }
  throw new Error(`unknown Stripe answer in the fixture: ${code}`);
}

function stripeFetch(code: string) {
  const a = stripeAnswer(code);
  return async (input: string): Promise<Response> => {
    const u = new URL(input);
    if (u.pathname === `/v1/checkout/sessions/${C1}`) return a.status === 200 ? Response.json(a.session) : Response.json({ error: {} }, { status: a.status });
    if (u.pathname === "/v1/disputes" && u.searchParams.get("charge") === CH && a.disputes) {
      const d = a.disputes;
      return d.status === 200 ? Response.json({ object: "list", data: (d.data ?? []).map((x, i) => ({ id: `du_${i}`, object: "dispute", charge: CH, ...x })), has_more: false }) : Response.json({ error: {} }, { status: d.status });
    }
    throw new Error(`unexpected Stripe call ${u.pathname}`);
  };
}

/** The model's verdict code for what settle() returned. */
function verdictCode(v: { kind: string; fp?: string | null }): string {
  if (v.kind === "pending" || v.kind === "failed" || v.kind === "reversed") return `${v.kind} ${v.fp === FP_A ? "acct" : v.fp === null ? "none" : "other"}`;
  if (v.kind === "paid" && v.fp !== FP_A) return "paid other";
  return v.kind;
}

function memoryKV(): KV & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    async get(k) {
      return map.get(k) ?? null;
    },
    async put(k, v) {
      map.set(k, v);
    },
    async delete(k) {
      map.delete(k);
    },
  };
}

let H1 = "";
let H2 = "";
const NOW = Math.floor(Date.now() / 1000);
const entryOf = (code: string) => (code === "c1" ? { h: H1, m: "live", pi: PI1 } : code === "c1~" ? { h: H1, m: "live" } : code === "c2" ? { h: H2, m: "live", pi: PI2 } : null);

/** Seeds the store from the model's code `pro|ok1|vote1|gone1|gone2|pend`, plus the keys the model leaves out. */
function seed(code: string): Map<string, string> {
  const [pro, ok1, vote1, gone1, gone2, pend] = code.split("|");
  const m = new Map<string, string>();
  if (pro !== "-") {
    const [s, list] = pro!.split(":");
    m.set(PRO_PREFIX + FP_A, JSON.stringify({ s, ids: list ? list.split(",").map(entryOf) : [], v: NOW - 1000 }));
  }
  if (ok1 === "1") m.set(OK_PREFIX + H1, "1");
  if (vote1 === "1") {
    m.set(PAID_POLL_PREFIX + H1, JSON.stringify({ choice: "accounts" }));
    m.set(IDEA_PREFIX + H1, "an idea");
  }
  if (gone1 === "1") m.set(GONE_PREFIX + H1, "1");
  if (gone2 === "1") m.set(GONE_PREFIX + H2, "1");
  if (pend !== "-") m.set(PENDING_PREFIX + FP_A, JSON.stringify({ cs: pend === "c1" ? C1 : C2, m: "live", exp: NOW + 14 * 24 * 3600, v: NOW - 1000 }));
  // Outside the model: never touched by settling C1 for A.
  m.set(PRO_PREFIX + FP_B, JSON.stringify({ s: "claimed", ids: [{ h: H1, m: "live" }, { h: H2, m: "live" }] }));
  m.set(PENDING_PREFIX + FP_B, JSON.stringify({ cs: C1, m: "live", exp: NOW + 3600, v: NOW - 1000 }));
  m.set(OK_PREFIX + H2, "1");
  m.set(PAID_POLL_PREFIX + H2, JSON.stringify({ choice: "ical" }));
  m.set(IDEA_PREFIX + H2, "another idea");
  m.set(CHECKED_PREFIX + FP_A, "1");
  return m;
}

const modeled = () => new Set([PRO_PREFIX + FP_A, OK_PREFIX + H1, PAID_POLL_PREFIX + H1, IDEA_PREFIX + H1, GONE_PREFIX + H1, GONE_PREFIX + H2, PENDING_PREFIX + FP_A]);

/** Reads the store back into the model's code; a store the model can't express is reported as such. */
function abstractOf(m: Map<string, string>): string {
  let pro = "-";
  const raw = m.get(PRO_PREFIX + FP_A);
  if (raw !== undefined) {
    const r = JSON.parse(raw) as { s: string; ids: { h: string; m: string; pi?: string }[] };
    const ids = r.ids.map((i) => {
      if (i.m !== "live") return `?mode:${i.m}`;
      if (i.h === H1) return i.pi === PI1 ? "c1" : i.pi === undefined ? "c1~" : "?c1pi";
      if (i.h === H2) return i.pi === PI2 ? "c2" : "?c2pi";
      return "?id";
    });
    pro = `${r.s}:${ids.join(",")}`;
  }
  const has = (k: string) => (m.has(k) ? "1" : "0");
  const vote = m.has(PAID_POLL_PREFIX + H1);
  const idea = m.has(IDEA_PREFIX + H1);
  const pendRaw = m.get(PENDING_PREFIX + FP_A);
  const cs = pendRaw === undefined ? null : (JSON.parse(pendRaw) as { cs: string }).cs;
  const pend = cs === null ? "-" : cs === C1 ? "c1" : cs === C2 ? "c2" : "?";
  return `${pro}|${has(OK_PREFIX + H1)}|${vote === idea ? (vote ? "1" : "0") : "?split"}|${has(GONE_PREFIX + H1)}|${has(GONE_PREFIX + H2)}|${pend}`;
}

const outside = (m: Map<string, string>) => {
  const keep = modeled();
  return [...m].filter(([k]) => !keep.has(k)).sort(([a], [b]) => a.localeCompare(b));
};

async function run(stripeCode: string, storeCode: string) {
  const kv = memoryKV();
  for (const [k, v] of seed(storeCode)) kv.map.set(k, v);
  const before = outside(kv.map);
  const s = await settle({ SESSIONS: kv } as unknown as Env, SETTINGS, C1, stripeFetch(stripeCode));
  return { outcome: s.outcome, verdict: verdictCode(s.verdict), store: abstractOf(kv.map), outsideChanged: JSON.stringify(outside(kv.map)) !== JSON.stringify(before) };
}

describe("settle() conforms to the model (formal/lean)", () => {
  it("covers the model's whole domain", () => {
    expect(F.verdicts.length).toBe(41);
    expect(F.via.every(([, x]) => x !== null)).toBe(true);
    expect(F.stores.length).toBe(816);
    expect(F.stores.every(([, outs]) => outs.length === F.via.length)).toBe(true);
  });

  it("reaches the model's verdict for every Stripe answer", async () => {
    H1 = await sha256hex(C1);
    H2 = await sha256hex(C2);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const wrong: string[] = [];
    for (const [stripeCode, want] of F.verdicts) {
      const got = (await run(stripeCode, "-|0|0|0|0|-")).verdict;
      if (got !== want) wrong.push(`${stripeCode}: model ${want}, code ${got}`);
    }
    vi.restoreAllMocks();
    expect(wrong).toEqual([]);
  });

  it("writes what the model writes, for every verdict on every store", async () => {
    H1 = await sha256hex(C1);
    H2 = await sha256hex(C2);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const wrong: string[] = [];
    for (const [storeCode, outs] of F.stores) {
      for (let i = 0; i < F.via.length; i++) {
        const [verdict, via] = F.via[i]!;
        const [wantOutcome, wantStore] = outs[i]!;
        const got = await run(via!, storeCode);
        if (got.verdict !== verdict) wrong.push(`${verdict} via ${via}: the code's verdict is ${got.verdict}`);
        if (got.outcome !== wantOutcome || got.store !== wantStore || got.outsideChanged)
          wrong.push(`${verdict} on ${storeCode}: model ${wantOutcome} ${wantStore}, code ${got.outcome} ${got.store}${got.outsideChanged ? " (and a key outside the model changed)" : ""}`);
      }
    }
    vi.restoreAllMocks();
    // At most the first 20, so a broad drift stays readable.
    expect(wrong.slice(0, 20)).toEqual([]);
    expect(wrong.length).toBe(0);
  });
});
