// The admin command that writes payment state (scripts/pro-records.ts), run against a fake wrangler: no network.
import { describe, expect, it } from "vitest";
import { failureLine, HOSTED_LINK, HOSTED_WORKER, isKeyNotFound, MISMATCH_EXIT, namespaceId, PRODUCTION_NAMESPACE_ID, RECENT_S, runCommand, StoreReadError, type Io } from "./pro-records-lib.ts";
import { HOLD_KEY, HOLD_TTL_S, HOLD_WAIT_S } from "../src/server/reconcile.ts";
import { sha256hex } from "../src/server/crypto.ts";
import { GONE_PREFIX, OK_PREFIX, PENDING_PREFIX, PRO_PREFIX, fingerprint, recordPayment, syncCheckout, type AdminKV, type ProRecord } from "../src/server/pro-account.ts";
import { fileLock, lockPath } from "./pro-records-lock.ts";
import type { Env } from "../src/server/env.ts";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDEA_PREFIX } from "../src/server/idea.ts";
import { PAID_POLL_PREFIX } from "../src/server/poll.ts";

const NS = "ns-test";
const SANDBOX_NS = "ns-sandbox";
// Ids a scheduled reconcile run passes: the live store (the hosted copy's, pinned in wrangler.jsonc) and a rehearsal copy's store (made up).
const LIVE_STORE = "d96860973a954873b7fed52571e11e9e";
const SANDBOX_STORE = "0123456789abcdef0123456789abcdef";
const LINK = "plink_1StubLink0123456789";
const ID_A = "cs_live_" + "a".repeat(40);
const ID_B = "cs_live_" + "b".repeat(40);
const wranglerError = (stderr: string) => Object.assign(new Error("Command failed"), { stderr });
const NOT_FOUND = "\u001b[31m✘ [ERROR] Failed to fetch https://api.cloudflare.com/client/v4/accounts/x/storage/kv/namespaces/ns-test/values/pro%3Azzz - 404: Not Found\u001b[0m";

/** A fake wrangler over a Map, with the same observable behavior: a missing key is a 404, and the log of every write. */
function fakeWrangler() {
  const data = new Map<string, string>();
  const meta = new Map<string, unknown>();
  const calls: string[][] = [];
  const writes: string[] = [];
  let failReads: string | null = null;
  const run = (args: string[]): string => {
    calls.push(args);
    const [, sub, op] = args;
    if (args[0] === "kv" && sub === "namespace") return JSON.stringify([{ id: NS, title: "notjust-today-selfrun-sessions" }, { id: SANDBOX_NS, title: "my-copy-sandbox-sessions" }, { id: SANDBOX_STORE, title: "my-copy-sandbox-sessions" }, { id: PRODUCTION_NAMESPACE_ID, title: "renamed-in-cloudflare-sessions" }]);
    if (op === "get") {
      if (failReads) throw wranglerError(failReads);
      const v = data.get(args[3]);
      if (v === undefined) throw wranglerError(NOT_FOUND);
      // As `wrangler kv key get --text` prints it: the value, then a newline.
      return `${v}\n`;
    }
    if (op === "put") {
      writes.push(`put ${args[3]}`);
      data.set(args[3], args[4]);
      const m = args.indexOf("--metadata");
      meta.set(args[3], m >= 0 ? JSON.parse(args[m + 1]) : undefined);
      return "";
    }
    if (op === "delete") {
      writes.push(`delete ${args[3]}`);
      data.delete(args[3]);
      meta.delete(args[3]);
      return "";
    }
    if (op === "list") {
      const prefix = args[args.indexOf("--prefix") + 1];
      return JSON.stringify([...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name, metadata: meta.get(name) })));
    }
    throw new Error(`unexpected wrangler call ${args.join(" ")}`);
  };
  return { run, data, meta, calls, writes, failReads: (stderr: string | null) => void (failReads = stderr) };
}

/** The lock in memory: counts takes and releases, keeps the last deletion's time. */
function fakeLock(lastDelete: number | null = null) {
  const l = {
    held: false,
    taken: 0,
    last: lastDelete,
    acquire() {
      if (l.held) throw new Error("another pro-records run holds the lock");
      l.held = true;
      l.taken++;
    },
    release() {
      l.held = false;
    },
    notes: [] as number[],
    lastDeleteS: (_now: number) => l.last,
    noteDelete(n: number) {
      l.last = n;
      l.notes.push(n);
    },
  };
  return l;
}

/**
 * A deletion request's Stripe input for the tests about the store's side of it: an empty listing, on a test namespace (the
 * live one takes only its own link), with the record's payments allowed to be missing from it. The listing's own rules
 * have their tests below.
 */
const NO_SESSIONS = ["--sessions", "none.json", "--link", LINK, "--namespace-id", NS, "--unlisted-ok", (await Promise.all([ID_A, ID_B].map(sha256hex))).map((h) => h.slice(0, 16)).join(",")];

function setup(files: Record<string, string> = {}) {
  const w = fakeWrangler();
  const out: string[] = [];
  const written = new Map<string, string>();
  const io: Io = {
    run: w.run,
    files: { readText: (p) => files[p] ?? (p === "none.json" ? '{"data":[],"has_more":false}' : ""), mkdir: () => {}, writePrivate: (p, t) => void written.set(p, t), join: (d, n) => `${d}/${n}` },
    say: (l) => void out.push(l),
    lock: fakeLock(),
    // A deletion's wait after holding the Worker's sweep, taken at once here (its own test counts it).
    sleep: async () => {},
    // Stripe read again: by default the same answer the file holds for that id.
    refetch: (id) => {
      const p = JSON.parse(files["s.json"] ?? "null") as unknown;
      const all = (Array.isArray(p) ? p : ((p as { data?: unknown[] } | null)?.data ?? [p])) as { id?: string }[];
      return JSON.stringify(all.find((x) => x?.id === id) ?? null);
    },
  };
  return { w, io, out, written };
}

const stripe = (id: string, o: { ref?: string; paid?: boolean; refunded?: boolean } = {}) =>
  JSON.stringify({
    id,
    mode: "payment",
    livemode: true,
    payment_link: LINK,
    payment_status: o.paid === false ? "unpaid" : "paid",
    client_reference_id: o.ref ?? null,
    payment_intent: { latest_charge: { refunded: !!o.refunded, amount_refunded: o.refunded ? 1900 : 0 } },
  });

const seed = (w: ReturnType<typeof fakeWrangler>, fp: string, r: ProRecord) => {
  w.data.set(PRO_PREFIX + fp, JSON.stringify(r));
  w.meta.set(PRO_PREFIX + fp, { s: r.s, h: r.ids.map((i) => i.h.slice(0, 16)).join(",") });
};

const testSession = (id: string, o: { ref?: string; livemode?: boolean } = {}) =>
  JSON.stringify({ id, mode: "payment", livemode: o.livemode ?? false, payment_link: LINK, payment_status: "paid", client_reference_id: o.ref ?? null, payment_intent: { latest_charge: { refunded: false, amount_refunded: 0 } } });

describe("sync --test-mode (the sandbox copy's sweep)", () => {
  const TEST_ID = "cs_test_" + "a".repeat(40);
  it("records a test payment into an explicit sandbox namespace, and a rerun writes nothing", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const { w, io } = setup({ "s.json": testSession(TEST_ID, { ref: fp }) });
    expect(await runCommand(["sync", "s.json", "--link", LINK, "--test-mode", "--namespace-id", SANDBOX_NS], io)).toBe(0);
    const r = JSON.parse(w.data.get(PRO_PREFIX + fp)!) as ProRecord;
    expect(r.ids).toEqual([{ h: await sha256hex(TEST_ID), m: "test" }]);
    const before = w.writes.length;
    await runCommand(["sync", "s.json", "--link", LINK, "--test-mode", "--namespace-id", SANDBOX_NS], io);
    expect(w.writes.length).toBe(before);
  });
  it("accepts --worker my-copy-sandbox, which finds the sandbox namespace by title", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const { w, io } = setup({ "s.json": testSession(TEST_ID, { ref: fp }) });
    expect(await runCommand(["sync", "s.json", "--link", LINK, "--test-mode", "--worker", "my-copy-sandbox"], io)).toBe(0);
    expect(w.data.has(PRO_PREFIX + fp)).toBe(true);
    expect(w.calls.every((c) => c[0] !== "kv" || c[1] === "namespace" || c[c.indexOf("--namespace-id") + 1] === SANDBOX_NS)).toBe(true);
  });
  it.each([
    ["no namespace and no worker", ["--test-mode"], /explicit --namespace-id/],
    ["the production namespace id", ["--test-mode", "--namespace-id", PRODUCTION_NAMESPACE_ID], /production namespace/],
    ["a namespace that does not name the sandbox", ["--test-mode", "--namespace-id", NS], /names the sandbox/],
    ["an unknown namespace id", ["--test-mode", "--namespace-id", "nope"], /names the sandbox/],
    ["the production Worker", ["--test-mode", "--worker", "notjust-today"], /refuses the Worker notjust-today/],
    ["a Worker named for the old title", ["--test-mode", "--worker", "renamed-in-cloudflare"], /refuses the Worker/],
    ["a Worker whose name does not end in -sandbox", ["--test-mode", "--worker", "sandbox-copy"], /refuses the Worker/],
    ["the production Worker beside a sandbox namespace", ["--test-mode", "--namespace-id", SANDBOX_NS, "--worker", "notjust-today"], /refuses the Worker/],
  ])("refuses %s, before anything is read or written", async (_n, flags, why) => {
    const { w, io } = setup({ "s.json": testSession(TEST_ID) });
    await expect(runCommand(["sync", "s.json", "--link", LINK, ...flags], io)).rejects.toThrow(why);
    expect(w.writes).toEqual([]);
    expect(w.calls.every((c) => c[1] === "namespace")).toBe(true);
  });
  it("is only for sync and reconcile", async () => {
    const { io } = setup();
    await expect(runCommand(["list", "--test-mode", "--namespace-id", SANDBOX_NS], io)).rejects.toThrow(/only for sync/);
  });
  it("takes no live session, and without the flag takes no test session", async () => {
    const live = setup({ "s.json": stripe(ID_A) });
    await expect(runCommand(["sync", "s.json", "--link", LINK, "--test-mode", "--namespace-id", SANDBOX_NS], live.io)).rejects.toThrow(/live-mode session/);
    expect(live.w.writes).toEqual([]);
    const t = setup({ "s.json": testSession(TEST_ID) });
    await expect(runCommand(["sync", "s.json", "--link", LINK], t.io)).rejects.toThrow(/test-mode session/);
    expect(t.w.writes).toEqual([]);
  });
});

describe("which store a command works on", () => {
  const none = () => {
    throw new Error("no namespace listing was needed");
  };
  it("pins the hosted copy's store to the id in wrangler.jsonc's demo block, equal to the live id the daily run passes", () => {
    expect(PRODUCTION_NAMESPACE_ID).toBe(LIVE_STORE);
    expect(HOSTED_WORKER).toBe("notjust-today");
  });
  it("uses the pinned id with no --worker, with the hosted Worker's name, and lists nothing to find it", () => {
    expect(namespaceId([], none)).toBe(PRODUCTION_NAMESPACE_ID);
    expect(namespaceId(["--worker", HOSTED_WORKER], none)).toBe(PRODUCTION_NAMESPACE_ID);
  });
  it("takes --namespace-id as given, and finds any other Worker's store by its title", () => {
    expect(namespaceId(["--namespace-id", "abc"], none)).toBe("abc");
    expect(namespaceId(["--worker", "mine"], () => [{ id: "m1", title: "mine-sessions" }])).toBe("m1");
    expect(() => namespaceId(["--worker", "mine"], () => [])).toThrow(/titled mine-sessions/);
  });
  it("does not depend on the hosted store's title: a renamed title changes nothing", async () => {
    const { w, io } = setup();
    await runCommand(["list"], io);
    expect(w.calls.some((c) => c[1] === "namespace")).toBe(false);
    expect(w.calls.every((c) => c[c.indexOf("--namespace-id") + 1] === PRODUCTION_NAMESPACE_ID)).toBe(true);
  });
});

describe("scripts/pro-records.ts", () => {
  it("tells Cloudflare's 404 for a missing key from every other failure", () => {
    expect(isKeyNotFound(NOT_FOUND)).toBe(true);
    for (const bad of ["... /values/pro%3Azzz - 401: Unauthorized", "... /values/pro%3Azzz - 500: Internal Server Error", "ENOTFOUND api.cloudflare.com", "Command failed", ""]) expect(isKeyNotFound(bad)).toBe(false);
  });

  it("sync of a paid session confirms the account's record, keeping its other checkout ids", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hB = await sha256hex(ID_B);
    const { w, io, out } = setup({ "s.json": stripe(ID_A, { ref: fp }) });
    seed(w, fp, { s: "paid", ids: [{ h: hB, m: "live" }] });
    expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
    const r = JSON.parse(w.data.get(PRO_PREFIX + fp)!) as ProRecord;
    expect(r.s).toBe("paid");
    expect(r.ids.map((i) => i.h)).toEqual([hB, await sha256hex(ID_A)]);
    expect(out[0]).toBe("confirmed: paid; taken off 0 other record(s)");
    expect(w.meta.get(PRO_PREFIX + fp)).toMatchObject({ s: "paid" });
  });

  it("sync of a paid session for an account with no record yet creates a paid one", async () => {
    const fp = await fingerprint("k", "new@example.com");
    const { w, io } = setup({ "s.json": stripe(ID_A, { ref: fp }) });
    await runCommand(["sync", "s.json", "--link", LINK], io);
    expect(JSON.parse(w.data.get(PRO_PREFIX + fp)!)).toMatchObject({ s: "paid", ids: [{ m: "live" }] });
  });

  it("sync writes nothing for a record that already matches, read as wrangler prints it (with a newline after it)", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const { w, io, out } = setup({ "s.json": stripe(ID_A, { ref: fp }) });
    seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live" }], v: 1796967139 });
    expect(await runCommand(["sync", "s.json", "--link", LINK, "--dry-run"], io)).toBe(0);
    expect(out.join("\n")).not.toContain("would write");
    expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
    expect(w.writes).toEqual([]);
    // The comparison itself reads the record as data, not as text: the same record, newline and all, is no change.
    const kv: AdminKV = {
      get: async (k) => (w.data.has(k) ? `${w.data.get(k)}\n` : null),
      put: async (k) => void w.writes.push(`put ${k}`),
      delete: async (k) => void w.writes.push(`delete ${k}`),
      list: async (p) => [...w.data.keys()].filter((k) => k.startsWith(p)).map((name) => ({ name, metadata: w.meta.get(name) })),
    };
    expect((await syncCheckout(kv, JSON.parse(stripe(ID_A, { ref: fp })), LINK)).action).toBe("confirmed");
    expect(w.writes).toEqual([]);
  });

  it("a record sync writes carries `v`, the time it was written, as the Worker's own does", async () => {
    const fp = await fingerprint("k", "new@example.com");
    const { w, io } = setup({ "s.json": stripe(ID_A, { ref: fp }) });
    const t = Math.floor(Date.now() / 1000);
    await runCommand(["sync", "s.json", "--link", LINK], io);
    const v = (JSON.parse(w.data.get(PRO_PREFIX + fp)!) as ProRecord).v!;
    expect(v).toBeGreaterThanOrEqual(t);
    expect(v).toBeLessThan(t + 60);
  });

  it("a stale read of a record deleted on request never carries its tombstoned payments back with a new one", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const { w, io } = setup({ "s.json": stripe(ID_B, { ref: fp }) });
    // The deletion request left its tombstone; the read of the record is still the old copy (the store's cache).
    seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live", pi: "pi_3OldPayment00000001" }], v: 1796967139 });
    w.data.set(`gone:${hA}`, "1");
    expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
    expect((JSON.parse(w.data.get(PRO_PREFIX + fp)!) as ProRecord).ids.map((i) => i.h)).toEqual([await sha256hex(ID_B)]);
  });

  it("sync of a refunded session takes the id off the record and deletes its vote and idea", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const hB = await sha256hex(ID_B);
    const { w, io, out } = setup({ "s.json": stripe(ID_A, { ref: fp, refunded: true }) });
    seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live" }, { h: hB, m: "live", pi: "pi_3OtherPayment00000002" }] });
    w.data.set(PAID_POLL_PREFIX + hA, "ical");
    w.data.set(IDEA_PREFIX + hA, "an idea");
    expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
    const r = JSON.parse(w.data.get(PRO_PREFIX + fp)!) as ProRecord;
    expect(r.ids.map((i) => i.h)).toEqual([hB]);
    expect(r.s).toBe("paid");
    expect(w.data.has(PAID_POLL_PREFIX + hA)).toBe(false);
    expect(w.data.has(IDEA_PREFIX + hA)).toBe(false);
    expect(out[0]).toBe("removed: refunded; taken off 1 other record(s)");
  });

  it("sync of a refunded session leaves no record when the ids still on it were never confirmed by Stripe (nothing writes a 'claimed' one)", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const hB = await sha256hex(ID_B);
    const { w, io } = setup({ "s.json": stripe(ID_A, { ref: fp, refunded: true }) });
    seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live" }, { h: hB, m: "live" }] });
    expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
    expect(w.data.has(PRO_PREFIX + fp)).toBe(false);
    expect([...w.data.values()].some((v) => v.includes('"claimed"'))).toBe(false);
  });

  it("sync of a partly refunded session keeps the record, its vote and its idea; partials that add up to the whole remove them", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const charge = (n: number) => JSON.stringify({ ...JSON.parse(stripe(ID_A, { ref: fp })), payment_intent: { latest_charge: { refunded: n >= 1900, amount: 1900, amount_refunded: n } } });
    const { w, io, out } = setup({ "s.json": charge(500) });
    seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live" }] });
    w.data.set(PAID_POLL_PREFIX + hA, "ical");
    w.data.set(IDEA_PREFIX + hA, "an idea");
    expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
    expect(out[0]).not.toContain("removed");
    for (const k of [PRO_PREFIX + fp, PAID_POLL_PREFIX + hA, IDEA_PREFIX + hA]) expect(w.data.has(k), k).toBe(true);
    const { w: w2, io: io2 } = setup({ "s.json": charge(1900) });
    seed(w2, fp, { s: "paid", ids: [{ h: hA, m: "live" }] });
    await runCommand(["sync", "s.json", "--link", LINK], io2);
    expect(w2.data.has(PRO_PREFIX + fp)).toBe(false);
  });

  it("sync of a refunded session on the only id deletes the record", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const { w, io } = setup({ "s.json": stripe(ID_A, { ref: fp, refunded: true }) });
    seed(w, fp, { s: "paid", ids: [{ h: await sha256hex(ID_A), m: "live" }] });
    await runCommand(["sync", "s.json", "--link", LINK], io);
    expect(w.data.has(PRO_PREFIX + fp)).toBe(false);
  });

  it("a read failure during sync aborts with nothing written, and never turns into 'no record'", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const other = await fingerprint("k", "borrower@example.com");
    const hA = await sha256hex(ID_A);
    const hB = await sha256hex(ID_B);
    for (const failure of ["Failed to fetch .../values/pro%3Aabc - 500: Internal Server Error", "ENOTFOUND api.cloudflare.com", "Failed to fetch .../values/pro%3Aabc - 401: Unauthorized"]) {
      const { w, io } = setup({ "s.json": stripe(ID_A, { ref: fp }) });
      // The buyer's record holds another checkout id; a borrower also claimed this one, so a clearing write is queued.
      seed(w, fp, { s: "paid", ids: [{ h: hB, m: "live" }] });
      seed(w, other, { s: "claimed", ids: [{ h: hA, m: "live" }] });
      const before = new Map(w.data);
      w.failReads(failure);
      await expect(runCommand(["sync", "s.json", "--link", LINK], io), failure).rejects.toThrow(/Nothing was written/);
      expect(w.writes, failure).toEqual([]);
      expect(w.data, failure).toEqual(before);
    }
  });

  it("a read failure on the last read (the buyer's own record) still writes nothing, even with clearing queued", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const other = await fingerprint("k", "borrower@example.com");
    const hA = await sha256hex(ID_A);
    const { w, io } = setup({ "s.json": stripe(ID_A, { ref: fp }) });
    seed(w, other, { s: "claimed", ids: [{ h: hA, m: "live" }] });
    seed(w, fp, { s: "paid", ids: [{ h: await sha256hex(ID_B), m: "live" }] });
    const get = w.run;
    let reads = 0;
    io.run = (args) => {
      if (args[2] === "get" && args[3] === PRO_PREFIX + fp) {
        reads++;
        throw wranglerError("Failed to fetch .../values/x - 503: Service Unavailable");
      }
      return get(args);
    };
    await expect(runCommand(["sync", "s.json", "--link", LINK], io)).rejects.toThrow(/Nothing was written/);
    expect(reads).toBe(1);
    expect(w.writes).toEqual([]);
    expect(JSON.parse(w.data.get(PRO_PREFIX + other)!).ids).toHaveLength(1);
  });

  it("--dry-run reads, prints what would change, and writes nothing", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const { w, io, out } = setup({ "s.json": stripe(ID_A, { ref: fp }) });
    await runCommand(["sync", "s.json", "--link", LINK, "--dry-run"], io);
    expect(w.writes).toEqual([]);
    expect(out.join("\n")).toContain("would write pro:");
  });

  it("sync refuses a file that is not a Checkout Session, before reaching the store", async () => {
    const { w, io } = setup({ "s.json": JSON.stringify({ id: "pi_1" }) });
    await expect(runCommand(["sync", "s.json", "--link", LINK], io)).rejects.toThrow(/isn't a Checkout Session/);
    expect(w.writes).toEqual([]);
  });

  describe("the unattended sweep: many sessions in one file", () => {
    const sess = (id: string, o: Record<string, unknown>) => ({ id, mode: "payment", livemode: true, payment_status: "paid", payment_link: LINK, payment_intent: { latest_charge: { refunded: false, amount_refunded: 0 } }, ...o });

    it("handles a whole list, prints one line of counts and no address or code, and is idempotent", async () => {
      const fp = await fingerprint("k", "buyer@example.com");
      const other = await fingerprint("k", "other@example.com");
      const file = JSON.stringify({
        has_more: false,
        data: [
          sess(ID_A, { client_reference_id: fp }),
          sess(ID_B, { client_reference_id: null }),
          sess("cs_live_" + "c".repeat(40), { payment_status: "unpaid", client_reference_id: other }),
        ],
      });
      const { w, io, out } = setup({ "s.json": file });
      expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
      expect(out).toEqual(["sync: 3 session(s): 1 confirmed, 0 removed, 2 nothing to do, 1 paid with no account reference"]);
      for (const bad of [fp, other, "cs_live_", "@"]) expect(out.join("\n")).not.toContain(bad);
      expect(w.data.has(PRO_PREFIX + fp)).toBe(true);
      expect(w.data.has(PRO_PREFIX + other)).toBe(false);
      const before = JSON.stringify([...w.data.entries()]);
      expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
      expect(JSON.stringify([...w.data.entries()])).toBe(before);
    });

    it("X5: a rerun with nothing changed writes nothing, deletes nothing, and lists each prefix once per run", async () => {
      const fp = await fingerprint("k", "buyer@example.com");
      const two = await fingerprint("k", "two@example.com");
      const ID_C = "cs_live_" + "c".repeat(40);
      const file = JSON.stringify([
        sess(ID_A, { client_reference_id: fp, payment_intent: { id: "pi_1StubPaymentIntentA", latest_charge: { refunded: false, amount_refunded: 0 } } }),
        sess(ID_B, { client_reference_id: two, payment_intent: { id: "pi_1StubPaymentIntentB", latest_charge: { refunded: true, amount_refunded: 1900 } } }),
        sess(ID_C, { client_reference_id: two, payment_intent: { id: "pi_1StubPaymentIntentC", latest_charge: { refunded: false, amount_refunded: 0 } } }),
      ]);
      const { w, io } = setup({ "s.json": file });
      seed(w, two, { s: "paid", ids: [{ h: await sha256hex(ID_B), m: "live", pi: "pi_1StubPaymentIntentB" }] });
      w.data.set(PAID_POLL_PREFIX + (await sha256hex(ID_B)), "ical");
      expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
      expect(w.writes.length).toBeGreaterThan(0);
      for (let run = 0; run < 3; run++) {
        w.writes.length = 0;
        w.calls.length = 0;
        expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
        expect(w.writes, `run ${run}`).toEqual([]);
        const lists = w.calls.filter((c) => c[2] === "list").map((c) => c[c.indexOf("--prefix") + 1]);
        expect(new Set(lists).size, `run ${run}`).toBe(lists.length);
      }
    });

    it("X6: one page of a longer list is refused before anything is written", async () => {
      const fp = await fingerprint("k", "buyer@example.com");
      for (const more of [true, undefined]) {
        const { w, io } = setup({ "s.json": JSON.stringify({ ...(more === undefined ? {} : { has_more: more }), data: [sess(ID_A, { client_reference_id: fp })] }) });
        await expect(runCommand(["sync", "s.json", "--link", LINK], io)).rejects.toThrow(/past this page/);
        expect(w.writes).toEqual([]);
      }
    });

    it("X24: --link is required, and a session from another link, another mode or test mode stops the run before any write", async () => {
      const fp = await fingerprint("k", "buyer@example.com");
      const good = sess(ID_A, { client_reference_id: fp });
      const { w, io } = setup({ "s.json": JSON.stringify([good]) });
      await expect(runCommand(["sync", "s.json"], io)).rejects.toThrow(/needs --link/);
      for (const bad of [
        sess(ID_B, { client_reference_id: fp, payment_link: "plink_1OtherProduct999999" }),
        sess(ID_B, { client_reference_id: fp, mode: "subscription" }),
        sess("cs_test_" + "b".repeat(40), { client_reference_id: fp, livemode: false }),
        sess(ID_B, { client_reference_id: fp, livemode: false }),
      ]) {
        const t = setup({ "s.json": JSON.stringify([good, bad]) });
        await expect(runCommand(["sync", "s.json", "--link", LINK], t.io)).rejects.toThrow(/sync refuses/);
        expect(t.w.writes).toEqual([]);
      }
      expect(w.writes).toEqual([]);
    });

    it("records a bank payment that has cleared since the last run, for the account that paid", async () => {
      const fp = await fingerprint("k", "bank@example.com");
      const pending = JSON.stringify([sess(ID_A, { payment_status: "unpaid", client_reference_id: fp, payment_intent: { id: "pi_1" } })]);
      const cleared = JSON.stringify([sess(ID_A, { client_reference_id: fp })]);
      const files: Record<string, string> = { "s.json": pending };
      const { w, io } = setup(files);
      await runCommand(["sync", "s.json", "--link", LINK], io);
      expect(w.data.has(PRO_PREFIX + fp)).toBe(false);
      files["s.json"] = cleared;
      await runCommand(["sync", "s.json", "--link", LINK], io);
      expect(JSON.parse(w.data.get(PRO_PREFIX + fp)!)).toMatchObject({ s: "paid" });
    });

    it("a read failure stops the run before any write for that session, and the caller gets a fixed line with no code in it", async () => {
      const fp = await fingerprint("k", "buyer@example.com");
      const { w, io } = setup({ "s.json": JSON.stringify([sess(ID_A, { client_reference_id: fp })]) });
      w.failReads("... /values/pro%3Aabc - 500: Internal Server Error");
      const err = await runCommand(["sync", "s.json", "--link", LINK], io).catch((e) => e);
      expect(err).toBeInstanceOf(StoreReadError);
      expect(w.writes).toEqual([]);
      expect(failureLine(err)).toBe("sync failed: the store could not be read. Nothing more was written.");
      expect(failureLine(new Error(`bad ${fp}`))).not.toContain(fp);
    });

    it("an unusable --link or a non-session inside the array is refused before anything is written", async () => {
      const { w, io } = setup({ "s.json": JSON.stringify([sess(ID_A, {}), { id: "pi_1" }]) });
      await expect(runCommand(["sync", "s.json", "--link", LINK], io)).rejects.toThrow(/isn't a Checkout Session/);
      await expect(runCommand(["sync", "s.json", "--link", "nope"], io)).rejects.toThrow(/Payment Link id/);
      expect(w.writes).toEqual([]);
    });
  });

  describe("disputes in sync", () => {
    const withCharge = (id: string, fp: string, charge: Record<string, unknown>) =>
      JSON.stringify({ id, mode: "payment", livemode: true, payment_link: LINK, payment_status: "paid", client_reference_id: fp, payment_intent: { latest_charge: { refunded: false, amount_refunded: 0, ...charge } } });

    it("a lost dispute attached to the charge is handled like a refund: id off the record, vote and idea deleted", async () => {
      const fp = await fingerprint("k", "buyer@example.com");
      const hA = await sha256hex(ID_A);
      const hB = await sha256hex(ID_B);
      for (const charge of [{ disputed: true, dispute: { status: "lost" } }, { disputed: true, disputes: [{ status: "won" }, { status: "lost" }] }]) {
        const { w, io, out } = setup({ "s.json": withCharge(ID_A, fp, charge) });
        seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live" }, { h: hB, m: "live", pi: "pi_3OtherPayment00000002" }] });
        w.data.set(`${PAID_POLL_PREFIX}${hA}`, "ical");
        w.data.set(`${IDEA_PREFIX}${hA}`, "an idea");
        expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
        expect(out[0]).toBe("removed: dispute lost; taken off 1 other record(s)");
        expect((JSON.parse(w.data.get(PRO_PREFIX + fp)!) as ProRecord).ids.map((i) => i.h)).toEqual([hB]);
        expect(w.data.has(`${PAID_POLL_PREFIX}${hA}`)).toBe(false);
        expect(w.data.has(`${IDEA_PREFIX}${hA}`)).toBe(false);
      }
    });

    it.each(["won", "needs_response", "under_review", "warning_closed"])("a %s dispute attached to the charge changes nothing: the payment is confirmed", async (status) => {
      const fp = await fingerprint("k", "buyer@example.com");
      const { w, io, out } = setup({ "s.json": withCharge(ID_A, fp, { disputed: true, dispute: { status } }) });
      await runCommand(["sync", "s.json", "--link", LINK], io);
      expect(out[0]).toMatch(/^confirmed: paid/);
      expect(w.data.has(PRO_PREFIX + fp)).toBe(true);
    });

    it("a disputed charge with no outcome in the input is left exactly as it is (a scheduled run never writes back a removed record), and counted", async () => {
      const fp = await fingerprint("k", "buyer@example.com");
      const { w, io, out } = setup({ "s.json": `[${withCharge(ID_A, fp, { disputed: true, dispute: "du_123" })}]` });
      expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
      expect(w.writes).toEqual([]);
      expect(out).toEqual(["sync: 1 session(s): 0 confirmed, 0 removed, 1 nothing to do, 1 disputed and not read"]);
    });

    it("an attached dispute with no status is no answer: the disputed charge is left as it is", async () => {
      const fp = await fingerprint("k", "buyer@example.com");
      for (const charge of [{ disputed: true, dispute: {} }, { disputed: true, disputes: [{}] }, { disputed: true, disputes: [] }]) {
        const { w, io, out } = setup({ "s.json": `[${withCharge(ID_A, fp, charge)}]` });
        expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
        expect(w.writes).toEqual([]);
        expect(out[0]).toContain("1 disputed and not read");
      }
    });
  });

  describe("a bank payment still clearing (the Worker's pending record)", () => {
    const pend = (w: ReturnType<typeof fakeWrangler>, fp: string, cs: string, hash: string) => {
      w.data.set(PENDING_PREFIX + fp, JSON.stringify({ cs, m: "live", exp: 2_000_000_000, v: 1 }));
      w.meta.set(PENDING_PREFIX + fp, { h: hash.slice(0, 16) });
    };
    const bankSess = (id: string, fp: string, o: Record<string, unknown> = {}) =>
      JSON.stringify({ id, mode: "payment", livemode: true, payment_link: LINK, status: "complete", payment_status: "unpaid", client_reference_id: fp, payment_intent: { id: "pi_1StubPaymentIntentA", status: "processing", latest_charge: null }, ...o });

    for (const [name, o] of [
      ["still processing", {}],
      ["the PaymentIntent isn't expanded", { payment_intent: "pi_1StubPaymentIntentA" }],
      ["no status in the input", { status: undefined, payment_intent: { id: "pi_1StubPaymentIntentA" } }],
    ] as const) {
      it(`a payment still clearing (${name}) keeps its pending record, and nothing is written`, async () => {
        const fp = await fingerprint("k", "bank@example.com");
        const { w, io } = setup({ "s.json": bankSess(ID_A, fp, o) });
        pend(w, fp, ID_A, await sha256hex(ID_A));
        expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
        expect(w.writes).toEqual([]);
        expect(w.data.has(PENDING_PREFIX + fp)).toBe(true);
        expect(w.data.has(PRO_PREFIX + fp)).toBe(false);
      });
    }

    it("once it has cleared: the paid record is written first, then the pending record removed", async () => {
      const fp = await fingerprint("k", "bank@example.com");
      const { w, io, out } = setup({ "s.json": stripe(ID_A, { ref: fp }) });
      pend(w, fp, ID_A, await sha256hex(ID_A));
      expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
      expect(JSON.parse(w.data.get(PRO_PREFIX + fp)!)).toMatchObject({ s: "paid" });
      expect(w.data.has(PENDING_PREFIX + fp)).toBe(false);
      expect(w.writes).toEqual([`put ${PRO_PREFIX}${fp}`, `delete ${PENDING_PREFIX}${fp}`]);
      expect(out[0]).toBe("confirmed: paid; taken off 0 other record(s)");
    });

    for (const [name, make] of [
      ["the payment failed", (fp: string) => bankSess(ID_A, fp, { payment_intent: { id: "pi_1StubPaymentIntentA", status: "requires_payment_method" } })],
      ["the payment was cancelled", (fp: string) => bankSess(ID_A, fp, { payment_intent: { id: "pi_1StubPaymentIntentA", status: "canceled" } })],
      ["the checkout expired", (fp: string) => bankSess(ID_A, fp, { status: "expired" })],
      ["refunded", (fp: string) => stripe(ID_A, { ref: fp, refunded: true })],
    ] as const) {
      it(`${name}: the pending record is removed and nothing is recorded`, async () => {
        const fp = await fingerprint("k", "bank@example.com");
        const { w, io } = setup({ "s.json": make(fp) });
        pend(w, fp, ID_A, await sha256hex(ID_A));
        expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
        expect(w.data.has(PENDING_PREFIX + fp)).toBe(false);
        expect(w.data.has(PRO_PREFIX + fp)).toBe(false);
        // A rerun has nothing left to do.
        w.writes.length = 0;
        expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
        expect(w.writes).toEqual([]);
      });
    }

    it("only the pending record for that checkout goes: another checkout's stays", async () => {
      const fp = await fingerprint("k", "bank@example.com");
      const other = await fingerprint("k", "other@example.com");
      const { w, io } = setup({ "s.json": bankSess(ID_A, fp, { payment_intent: { id: "pi_1StubPaymentIntentA", status: "requires_payment_method" } }) });
      pend(w, fp, ID_A, await sha256hex(ID_A));
      pend(w, other, ID_B, await sha256hex(ID_B));
      // A record whose metadata matches but which holds another checkout id isn't touched either.
      w.data.set(PENDING_PREFIX + "x".repeat(43), JSON.stringify({ cs: ID_B, m: "live", exp: 2_000_000_000 }));
      w.meta.set(PENDING_PREFIX + "x".repeat(43), { h: (await sha256hex(ID_A)).slice(0, 16) });
      await runCommand(["sync", "s.json", "--link", LINK], io);
      expect([...w.data.keys()].filter((k) => k.startsWith(PENDING_PREFIX)).sort()).toEqual([PENDING_PREFIX + other, PENDING_PREFIX + "x".repeat(43)].sort());
    });

    it("a read failure leaves the pending record as it was", async () => {
      const fp = await fingerprint("k", "bank@example.com");
      const { w, io } = setup({ "s.json": stripe(ID_A, { ref: fp }) });
      pend(w, fp, ID_A, await sha256hex(ID_A));
      w.failReads("... /values/pend%3Aabc - 500: Internal Server Error");
      expect(await runCommand(["sync", "s.json", "--link", LINK], io).catch((e) => e)).toBeInstanceOf(StoreReadError);
      expect(w.writes).toEqual([]);
      expect(w.data.has(PENDING_PREFIX + fp)).toBe(true);
    });

    it("delete by fingerprint removes the pending record and leaves a tombstone, so sync never records it once it clears", async () => {
      const fp = await fingerprint("k", "bank@example.com");
      const hA = await sha256hex(ID_A);
      const files: Record<string, string> = {};
      const { w, io, out } = setup(files);
      pend(w, fp, ID_A, hA);
      expect(await runCommand(["delete", fp, ...NO_SESSIONS], io)).toBe(0);
      io.nowS = () => Math.floor(Date.now() / 1000) + 300; // past the two minutes after a delete
      expect([...w.data.entries()]).toEqual([[HOLD_KEY, "1"], [`gone:${hA}`, "1"]]);
      expect(out).toContain("deleted, with the vote and idea under 1 checkout id(s)");
      files["s.json"] = stripe(ID_A, { ref: fp });
      w.writes.length = 0;
      expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
      expect(w.writes).toEqual([]);
      expect(w.data.has(PRO_PREFIX + fp)).toBe(false);
    });

    it("delete by fingerprint with both a paid record and a pending one removes both, one tombstone per checkout id", async () => {
      const fp = await fingerprint("k", "bank@example.com");
      const hA = await sha256hex(ID_A);
      const hB = await sha256hex(ID_B);
      const { w, io } = setup();
      seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live" }] });
      pend(w, fp, ID_B, hB);
      expect(await runCommand(["delete", fp, ...NO_SESSIONS], io)).toBe(0);
      io.nowS = () => Math.floor(Date.now() / 1000) + 300; // past the two minutes after a delete
      expect([...w.data.keys()].sort()).toEqual([HOLD_KEY, `gone:${hA}`, `gone:${hB}`].sort());
    });

    it("delete by checkout id removes the pending record that holds it", async () => {
      const fp = await fingerprint("k", "bank@example.com");
      const other = await fingerprint("k", "other@example.com");
      const { w, io } = setup();
      pend(w, fp, ID_A, await sha256hex(ID_A));
      pend(w, other, ID_B, await sha256hex(ID_B));
      expect(await runCommand(["delete", ID_A], io)).toBe(0);
      io.nowS = () => Math.floor(Date.now() / 1000) + 300; // past the two minutes after a delete
      expect([...w.data.keys()].sort()).toEqual([HOLD_KEY, `gone:${await sha256hex(ID_A)}`, PENDING_PREFIX + other].sort());
    });
  });

  it("delete by fingerprint removes the record and the vote and idea under each id; by checkout id, only those", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const hB = await sha256hex(ID_B);
    const { w, io, out } = setup();
    seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live" }, { h: hB, m: "live" }] });
    for (const h of [hA, hB]) {
      w.data.set(PAID_POLL_PREFIX + h, "ical");
      w.data.set(IDEA_PREFIX + h, "x");
    }
    expect(await runCommand(["delete", fp, ...NO_SESSIONS], io)).toBe(0);
    io.nowS = () => Math.floor(Date.now() / 1000) + 300; // past the two minutes after a delete
    // Only the tombstones are left: the bare hash, nothing else.
    expect([...w.data.entries()].sort()).toEqual([[HOLD_KEY, "1"], [`gone:${hA}`, "1"], [`gone:${hB}`, "1"]].sort());
    expect(out).toContain("deleted, with the vote and idea under 2 checkout id(s)");
    w.data.clear();
    w.data.set(PAID_POLL_PREFIX + hA, "ical");
    w.data.set(IDEA_PREFIX + hA, "x");
    w.data.set(PAID_POLL_PREFIX + hB, "ical");
    expect(await runCommand(["delete", ID_A], io)).toBe(0);
    io.nowS = () => Math.floor(Date.now() / 1000) + 300; // past the two minutes after a delete
    expect([...w.data.keys()].sort()).toEqual([HOLD_KEY, `gone:${hA}`, PAID_POLL_PREFIX + hB].sort());
  });

  describe("delete by fingerprint against Stripe's listing", () => {
    const [idC, idD, idE, idF, idG] = ["c", "d", "e", "f", "g"].map((x) => "cs_live_" + x.repeat(40));
    /** One checkout as Stripe's listing gives it, on the hosted copy's link. */
    const listed = (id: string, ref: string | null, o: { status?: string; paid?: boolean; pi?: string; created?: number } = {}) => ({
      ...JSON.parse(stripe(id, { ...(ref ? { ref } : {}), paid: o.paid ?? true })),
      payment_link: HOSTED_LINK,
      status: o.status ?? "complete",
      created: o.created ?? 1_766_000_000,
      ...(o.pi ? { payment_intent: { status: o.pi, latest_charge: null } } : {}),
    });
    const listingOf = (...data: unknown[]) => JSON.stringify({ has_more: false, data });
    const args = (fp: string, ...more: string[]) => ["delete", fp, "--sessions", "listing.json", "--link", HOSTED_LINK, ...more];

    it("tombstones every payment of the account, and nothing that isn't one, nor another account's checkout on an old claim", async () => {
      const fp = await fingerprint("k", "buyer@example.com");
      const other = await fingerprint("k", "other@example.com");
      const hA = await sha256hex(ID_A);
      const hG = await sha256hex(idG);
      // A: paid, on the record. B: paid and recorded after the request's read of the record. C: a bank payment still
      // clearing. D: another account's checkout, open. E: expired. F: a bank debit that failed. G: another account's
      // payment, carried on this account's record from an old unverified claim.
      const files: Record<string, string> = {
        "listing.json": listingOf(
          listed(ID_A, fp),
          listed(ID_B, fp, { created: 1_766_000_500 }),
          listed(idC, fp, { paid: false, pi: "processing" }),
          listed(idD, other, { status: "open", paid: false }),
          listed(idE, fp, { status: "expired", paid: false }),
          listed(idF, fp, { paid: false, pi: "requires_payment_method" }),
          listed(idG, other),
        ),
      };
      const { w, io, out } = setup(files);
      // F is on the record too (a hand fix, say): the listing says it was never a payment, so it gets no tombstone either.
      seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live" }, { h: hG, m: "live" }, { h: await sha256hex(idF), m: "live" }] });
      expect(await runCommand(args(fp), io)).toBe(0);
      io.nowS = () => Math.floor(Date.now() / 1000) + 300; // past the two minutes after a delete
      expect([...w.data.keys()].sort()).toEqual([HOLD_KEY, `gone:${hA}`, `gone:${await sha256hex(ID_B)}`, `gone:${await sha256hex(idC)}`].sort());
      expect(out[0]).toBe("Stripe's listing: 7 checkout(s), the newest opened 2025-12-17T19:41:40.000Z. It must have been read just now.");
      expect(out).toContain("deleted, with the vote and idea under 3 checkout id(s)");
      expect(out).toContain(`a bank payment still clearing got a tombstone, so it will never be recorded: refund it in Stripe if it clears: ${idC}`);
      // A webhook-shaped sync of B afterwards records nothing.
      files["s.json"] = stripe(ID_B, { ref: fp });
      w.writes.length = 0;
      expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
      expect(w.writes).toEqual([]);
      expect(w.data.has(PRO_PREFIX + fp)).toBe(false);
    });

    it("refuses, with nothing written, while a checkout naming the account is still open, and says which", async () => {
      const fp = await fingerprint("k", "buyer@example.com");
      const { w, io, out } = setup({ "listing.json": listingOf(listed(ID_A, fp), listed(idC, fp, { status: "open", paid: false })) });
      seed(w, fp, { s: "paid", ids: [{ h: await sha256hex(ID_A), m: "live" }] });
      const err = await runCommand(args(fp), io).catch((e) => e);
      expect(failureLine(err, "delete")).toBe("delete refused: a checkout naming the account is still open in Stripe. Nothing was written.");
      expect(out).toContain(`still open in Stripe: ${idC}`);
      expect(w.writes).toEqual([]);
    });

    it("refuses when the account's record holds a payment the listing doesn't have, unless that very one is named as coming from outside the link", async () => {
      const fp = await fingerprint("k", "buyer@example.com");
      const hA = await sha256hex(ID_A);
      const hC = await sha256hex(idC);
      const { w, io, out } = setup({ "listing.json": listingOf(listed(ID_B, "x".repeat(43))) });
      seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live" }, { h: hC, m: "live" }] });
      const err = await runCommand(args(fp), io).catch((e) => e);
      expect(failureLine(err, "delete")).toBe("delete refused: the account's record holds a payment the listing doesn't have. Nothing was written.");
      expect(out).toContain(`on the account's records, not in the listing: id hash ${hA.slice(0, 16)}...`);
      expect(out.join("\n")).toContain(`--unlisted-ok ${hA.slice(0, 16)},${hC.slice(0, 16)}`);
      expect(out.join("\n")).toMatch(/usually means the listing is old/);
      // Naming one of the two still refuses, for the other only.
      out.length = 0;
      await expect(runCommand(args(fp, "--unlisted-ok", hA.slice(0, 16)), io)).rejects.toThrow(/listing doesn't have/);
      expect(out).toContain(`on the account's records, not in the listing: id hash ${hC.slice(0, 16)}...`);
      expect(out).not.toContain(`on the account's records, not in the listing: id hash ${hA.slice(0, 16)}...`);
      // A value that isn't a list of 16-character hash prefixes is refused.
      await expect(runCommand(args(fp, "--unlisted-ok", "yes"), io)).rejects.toThrow(/hash prefixes/);
      expect(w.writes).toEqual([]);
      expect(await runCommand(args(fp, "--unlisted-ok", `${hA.slice(0, 16)},${hC.slice(0, 16)}`), io)).toBe(0);
      expect([...w.data.keys()].sort()).toEqual([HOLD_KEY, `gone:${hA}`, `gone:${hC}`].sort());
    });

    it("a refused delete isn't noted as a deletion, so sync and reconcile aren't held back by it", async () => {
      const fp = await fingerprint("k", "buyer@example.com");
      const { io } = setup({ "listing.json": listingOf(listed(idC, fp, { status: "open", paid: false })) });
      await expect(runCommand(args(fp), io)).rejects.toThrow();
      expect((io.lock as ReturnType<typeof fakeLock>).notes).toEqual([]);
    });

    it("refuses a listing whose unpaid, complete checkout has no expanded PaymentIntent: still clearing or failed is never guessed", async () => {
      const fp = await fingerprint("k", "buyer@example.com");
      const { w, io, out } = setup({ "listing.json": listingOf(listed(ID_A, fp), listed(idC, fp, { paid: false })) });
      seed(w, fp, { s: "paid", ids: [{ h: await sha256hex(ID_A), m: "live" }] });
      await expect(runCommand(args(fp), io)).rejects.toThrow(/PaymentIntent/);
      expect(out.join("\n")).toContain("--expand data.payment_intent");
      expect(w.writes).toEqual([]);
      expect((io.lock as ReturnType<typeof fakeLock>).notes).toEqual([]);
    });

    it("refuses, on the live store, a link that isn't the hosted copy's, and a listing without each checkout's status", async () => {
      const fp = await fingerprint("k", "buyer@example.com");
      const { w, io } = setup({
        "stub.json": listingOf({ ...listed(ID_A, fp), payment_link: LINK }),
        "listing.json": listingOf({ ...listed(ID_A, fp), status: undefined }),
      });
      seed(w, fp, { s: "paid", ids: [{ h: await sha256hex(ID_A), m: "live" }] });
      await expect(runCommand(["delete", fp, "--sessions", "stub.json", "--link", LINK], io)).rejects.toThrow(/PRO_LINK_ID/);
      await expect(runCommand(args(fp), io)).rejects.toThrow(/its status/);
      expect(w.writes).toEqual([]);
    });
  });

  it("delete by fingerprint without Stripe's listing, or with a listing from another link, stops before anything is read or written", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const { w, io } = setup({
      "other.json": JSON.stringify({ has_more: false, data: [{ ...JSON.parse(stripe(ID_A, { ref: fp })), payment_link: "plink_1OtherLink0123456789" }] }),
      "one.json": stripe(ID_A, { ref: fp }),
      "array.json": JSON.stringify([JSON.parse(stripe(ID_A, { ref: fp }))]),
    });
    seed(w, fp, { s: "paid", ids: [{ h: await sha256hex(ID_A), m: "live" }] });
    await expect(runCommand(["delete", fp], io)).rejects.toThrow(/needs --sessions/);
    await expect(runCommand(["delete", fp, "--sessions", "other.json", "--link", LINK], io)).rejects.toThrow(/another Payment Link/);
    // One session, or a bare array, may be part of the listing: refused.
    for (const f of ["one.json", "array.json"]) await expect(runCommand(["delete", fp, "--sessions", f, "--link", LINK], io)).rejects.toThrow(/whole listing/);
    expect(w.writes).toEqual([]);
    expect(w.data.has(PRO_PREFIX + fp)).toBe(true);
  });

  it("X7: after a deletion request, sync never writes the record back, and a refund on it writes nothing either", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const files: Record<string, string> = { "s.json": stripe(ID_A, { ref: fp }) };
    const { w, io, out } = setup(files);
    expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
    expect(w.data.has(PRO_PREFIX + fp)).toBe(true);
    expect(await runCommand(["delete", fp, ...NO_SESSIONS], io)).toBe(0);
    io.nowS = () => Math.floor(Date.now() / 1000) + 300; // past the two minutes after a delete
    w.writes.length = 0;
    for (const f of [stripe(ID_A, { ref: fp }), JSON.stringify([JSON.parse(stripe(ID_A, { ref: fp }))]), stripe(ID_A, { ref: fp, refunded: true })]) {
      files["s.json"] = f;
      expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
    }
    expect(w.writes).toEqual([]);
    expect([...w.data.keys()]).toEqual([HOLD_KEY, `gone:${hA}`]);
    expect(out).toContain("nothing: deleted on request; taken off 0 other record(s)");
  });

  it("X34: a failed delete exits non-zero, keeps the record so the request can run again, and the rerun finishes it", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const { w, io } = setup();
    seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live" }] });
    w.data.set(IDEA_PREFIX + hA, "x");
    const run = w.run;
    let fail = true;
    io.run = (args) => {
      if (fail && args[2] === "delete" && args[3] === IDEA_PREFIX + hA) throw wranglerError("Failed to fetch ... - 500: Internal Server Error");
      return run(args);
    };
    const err = await runCommand(["delete", fp, ...NO_SESSIONS], io).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(failureLine(err, "delete")).toBe("delete failed: the input was not usable, or a command failed. Nothing more was written.");
    expect(w.data.has(PRO_PREFIX + fp)).toBe(true);
    expect(w.data.has(`gone:${hA}`)).toBe(true);
    fail = false;
    expect(await runCommand(["delete", fp, ...NO_SESSIONS], io)).toBe(0);
    io.nowS = () => Math.floor(Date.now() / 1000) + 300; // past the two minutes after a delete
    expect([...w.data.keys()]).toEqual([HOLD_KEY, `gone:${hA}`]);
  });

  it("X1: a refund of one of two payments keeps the record paid while the other confirmed payment stands", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const hB = await sha256hex(ID_B);
    const { w, io } = setup({ "s.json": stripe(ID_A, { ref: fp, refunded: true }) });
    seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live", pi: "pi_1StubPaymentIntentA" }, { h: hB, m: "live", pi: "pi_1StubPaymentIntentB" }] });
    expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
    const r = JSON.parse(w.data.get(PRO_PREFIX + fp)!) as ProRecord;
    expect(r).toMatchObject({ s: "paid", ids: [{ h: hB }] });
    expect(w.meta.get(PRO_PREFIX + fp)).toMatchObject({ s: "paid" });
    // No expiry on it: it stays a purchase.
    const put = w.calls.filter((c) => c[2] === "put" && c[3] === PRO_PREFIX + fp).at(-1)!;
    expect(put).not.toContain("--ttl");
  });

  it("a tombstone stops the recording and takes the id off a record that still holds it (delete <cs_id> on a recorded payment)", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const files: Record<string, string> = { "s.json": stripe(ID_A, { ref: fp }) };
    const { w, io, out } = setup(files);
    seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live", pi: "pi_1StubPaymentIntentA" }] });
    expect(await runCommand(["delete", ID_A], io)).toBe(0);
    io.nowS = () => Math.floor(Date.now() / 1000) + 300; // past the two minutes after a delete
    expect(w.data.has(`gone:${hA}`)).toBe(true);
    // A vote and idea written back with it (a thanks page whose read of the tombstone was stale).
    w.data.set(PAID_POLL_PREFIX + hA, "ical");
    w.data.set(IDEA_PREFIX + hA, "x");
    // Paid: never written again, and taken off the record that still holds it, with its vote and idea.
    expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
    expect(out.at(-1)).toBe("removed: deleted on request; taken off 1 other record(s)");
    expect(w.data.has(PRO_PREFIX + fp)).toBe(false);
    expect(w.data.has(PAID_POLL_PREFIX + hA) || w.data.has(IDEA_PREFIX + hA)).toBe(false);
    // Refunded later: nothing is left to take off, and nothing is written.
    w.writes.length = 0;
    files["s.json"] = stripe(ID_A, { ref: fp, refunded: true });
    expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
    expect(out.at(-1)).toBe("nothing: refunded; taken off 0 other record(s)");
    expect(w.writes).toEqual([]);
  });

  it("a paid payment with no account reference, linked by hand with its own PaymentIntent, stays through every sync; a refund still removes it", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const other = await fingerprint("k", "other@example.com");
    const hA = await sha256hex(ID_A);
    const PI = "pi_1StubPaymentIntentA";
    const bare = (refunded = false) => JSON.stringify({ ...JSON.parse(stripe(ID_A, { refunded })), payment_intent: { id: PI, latest_charge: { refunded, amount_refunded: refunded ? 1900 : 0 } } });
    const files: Record<string, string> = { "s.json": bare() };
    const { w, io } = setup(files);
    seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live", pi: PI }] });
    w.data.set("poll:pro-ok:" + hA, "1");
    // A claim without the PaymentIntent, or an unconfirmed one, is still taken off.
    seed(w, other, { s: "claimed", ids: [{ h: hA, m: "live", pi: PI }] });
    for (let run = 0; run < 2; run++) {
      expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
      expect(JSON.parse(w.data.get(PRO_PREFIX + fp)!)).toMatchObject({ s: "paid", ids: [{ h: hA, pi: PI }] });
      expect(w.data.has("poll:pro-ok:" + hA)).toBe(true);
      expect(w.data.has(PRO_PREFIX + other)).toBe(false);
    }
    files["s.json"] = bare(true);
    expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
    expect([...w.data.keys()]).toEqual([]);
  });

  it("a half-finished refund (a delete failed after the record changed) is finished by the rerun", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const { w, io } = setup({ "s.json": stripe(ID_A, { ref: fp, refunded: true }) });
    seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live", pi: "pi_1StubPaymentIntentA" }] });
    for (const k of [PAID_POLL_PREFIX + hA, IDEA_PREFIX + hA, "poll:pro-ok:" + hA]) w.data.set(k, "1");
    const run = w.run;
    let fail = true;
    io.run = (args) => {
      if (fail && args[2] === "delete" && args[3] === IDEA_PREFIX + hA) throw wranglerError("Failed to fetch ... - 500: Internal Server Error");
      return run(args);
    };
    await expect(runCommand(["sync", "s.json", "--link", LINK], io)).rejects.toThrow();
    // The record is changed last, so it still stands while the marker and idea are there.
    expect(w.data.has(PRO_PREFIX + fp)).toBe(true);
    fail = false;
    expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
    expect([...w.data.keys()]).toEqual([]);
  });

  it("delete does not run when the record's read fails", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const { w, io } = setup();
    seed(w, fp, { s: "paid", ids: [{ h: await sha256hex(ID_A), m: "live" }] });
    w.failReads("Failed to fetch .../values/x - 500: Internal Server Error");
    await expect(runCommand(["delete", fp, ...NO_SESSIONS], io)).rejects.toThrow(/Nothing was written/);
    expect(w.writes).toEqual([]);
    expect(w.data.has(PRO_PREFIX + fp)).toBe(true);
  });

  it("list counts records by state and prints no fingerprint", async () => {
    const a = await fingerprint("k", "a@example.com");
    const b = await fingerprint("k", "b@example.com");
    const { w, io, out } = setup();
    seed(w, a, { s: "paid", ids: [] });
    seed(w, b, { s: "claimed", ids: [] });
    w.data.set(PENDING_PREFIX + a, "{}");
    expect(await runCommand(["list"], io)).toBe(0);
    expect(out).toEqual(["Pro records: 2 (paid 1, old unconfirmed claims 1); bank payments still clearing: 1"]);
    expect(out.join("")).not.toContain(a);
  });

  it("ideas writes each idea marked paid or not, and prints no text", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const hB = await sha256hex(ID_B);
    const { w, io, out, written } = setup();
    seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live" }] });
    w.data.set(IDEA_PREFIX + hA, "secret words one");
    w.data.set(IDEA_PREFIX + hB, "secret words two");
    w.meta.set(IDEA_PREFIX + hA, { m: "live" });
    expect(await runCommand(["ideas", "--out", "/o"], io)).toBe(0);
    const files = [...written.values()].map((t) => JSON.parse(t));
    expect(files.map((f) => f.paid).sort()).toEqual([false, true]);
    expect(out.join("\n")).not.toContain("secret");
    expect(out[0]).toBe("2 idea(s) written to /o, 1 matched to a confirmed payment");
  });

  it("an unknown command prints usage and exits 2; a missing namespace is an error", async () => {
    const { io } = setup();
    expect(await runCommand(["frobnicate"], io)).toBe(2);
    io.run = () => "[]";
    await expect(runCommand(["list", "--worker", "nowhere"], io)).rejects.toThrow(/No KV namespace titled nowhere-sessions/);
  });
});

describe("reconcile (the scheduled pass: Stripe's whole listing against the store, sync only where they differ)", () => {
  const OLD = 1_700_000_000;
  const ID_C = "cs_live_" + "c".repeat(40);
  const sess = (id: string, o: Record<string, unknown> = {}, charge: Record<string, unknown> = {}) => ({
    id,
    mode: "payment",
    livemode: true,
    status: "complete",
    payment_status: "paid",
    payment_link: LINK,
    created: OLD,
    client_reference_id: null,
    payment_intent: { id: "pi_" + id.slice(-24), status: "succeeded", latest_charge: { refunded: false, amount_refunded: 0, disputed: false, dispute: null, ...charge } },
    ...o,
  });
  const listing = (...data: unknown[]) => JSON.stringify({ object: "list", has_more: false, data });
  const run = async (io: Io, ...flags: string[]) => {
    const out: string[] = [];
    const say = io.say;
    io.say = (l) => void out.push(l);
    // RECENT_S is measured from the clock; the sessions above are two days old.
    const code = await runCommand(["reconcile", "s.json", "--link", LINK, ...flags], io);
    io.say = say;
    return { code, r: JSON.parse(out[0]) as Record<string, number | boolean>, line: out[0] };
  };
  const now = () => Math.floor(Date.now() / 1000);

  it("when Stripe and the store agree it reads only the four listings: no record read, nothing written, every count in step", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const { w, io } = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp })) });
    seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live", pi: "pi_" + ID_A.slice(-24) }] });
    w.data.set(OK_PREFIX + hA, "1");
    const { code, r } = await run(io);
    expect(code).toBe(0);
    expect(r).toMatchObject({ sessions: 1, paid: 1, recorded: 1, missingBefore: 0, extraBefore: 0, missing: 0, extra: 0, checked: 0, repaired: 0, full: false });
    expect(w.writes).toEqual([]);
    expect(w.calls.filter((c) => c[2] === "get")).toEqual([]);
    expect(w.calls.filter((c) => c[1] === "key" && c[2] === "list").length).toBe(4);
  });

  it("a paid preorder the store has no record of (the webhook and the thanks page both missed it) is counted, recorded, and gone on the next run", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const { w, io } = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp })) });
    const first = await run(io);
    expect(first.r).toMatchObject({ paid: 1, missingBefore: 1, missing: 0, recorded: 1, checked: 1, repaired: 1 });
    expect((JSON.parse(w.data.get(PRO_PREFIX + fp)!) as ProRecord).ids[0].h).toBe(await sha256hex(ID_A));
    const second = await run(io);
    expect(second.r).toMatchObject({ missingBefore: 0, missing: 0, checked: 0, repaired: 0 });
  });

  it("a checkout paid within the last hour is not counted as missing (the webhook may be seconds behind), but is still recorded", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const { w, io } = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp, created: now() - RECENT_S + 60 })) });
    const { r } = await run(io);
    expect(r).toMatchObject({ missingBefore: 0, recent: 1, repaired: 1 });
    expect(w.data.has(PRO_PREFIX + fp)).toBe(true);
  });

  it("a refunded payment still on a record is counted as extra and taken off, with its marker, vote and idea", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const { w, io } = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp }, { refunded: true, amount_refunded: 1900 })) });
    seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live" }] });
    for (const k of [OK_PREFIX + hA, PAID_POLL_PREFIX + hA, IDEA_PREFIX + hA]) w.data.set(k, "x");
    const { r } = await run(io);
    expect(r).toMatchObject({ paid: 0, extraBefore: 1, extra: 0, recorded: 0, repaired: 1 });
    for (const k of [PRO_PREFIX + fp, OK_PREFIX + hA, PAID_POLL_PREFIX + hA, IDEA_PREFIX + hA]) expect(w.data.has(k)).toBe(false);
  });

  it("a partly refunded payment on a record counts as paid and stays: no mismatch, nothing written", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const { w, io } = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp }, { refunded: false, amount: 1900, amount_refunded: 500 })) });
    seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live", pi: "pi_" + ID_A.slice(-24) }] });
    for (const k of [OK_PREFIX + hA, PAID_POLL_PREFIX + hA, IDEA_PREFIX + hA]) w.data.set(k, "x");
    const { r } = await run(io);
    expect(r).toMatchObject({ paid: 1, recorded: 1, missingBefore: 0, extraBefore: 0, repaired: 0 });
    for (const k of [PRO_PREFIX + fp, OK_PREFIX + hA, PAID_POLL_PREFIX + hA, IDEA_PREFIX + hA]) expect(w.data.has(k)).toBe(true);
  });

  it("a partly refunded payment the store has no record of is recorded; one whose partials add up to the whole is not", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const a = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp }, { refunded: false, amount: 1900, amount_refunded: 500 })) });
    expect((await run(a.io)).r).toMatchObject({ paid: 1, missingBefore: 1, recorded: 1, repaired: 1 });
    expect(a.w.data.has(PRO_PREFIX + fp)).toBe(true);
    const b = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp }, { refunded: true, amount: 1900, amount_refunded: 1900 })) });
    expect((await run(b.io)).r).toMatchObject({ paid: 0, recorded: 0 });
    expect(b.w.data.has(PRO_PREFIX + fp)).toBe(false);
  });

  it("a contradictory refund answer (refunded: false, amount_refunded at the whole amount) changes nothing in sync, and reconcile counts it", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const odd = { refunded: false, amount: 1900, amount_refunded: 1900 };
    const a = setup({ "s.json": JSON.stringify({ ...JSON.parse(stripe(ID_A, { ref: fp })), payment_intent: { latest_charge: odd } }) });
    seed(a.w, fp, { s: "paid", ids: [{ h: hA, m: "live" }] });
    for (const k of [OK_PREFIX + hA, PAID_POLL_PREFIX + hA, IDEA_PREFIX + hA]) a.w.data.set(k, "x");
    expect(await runCommand(["sync", "s.json", "--link", LINK], a.io)).toBe(0);
    expect(a.out[0]).toContain("refund answer unclear");
    for (const k of [PRO_PREFIX + fp, OK_PREFIX + hA, PAID_POLL_PREFIX + hA, IDEA_PREFIX + hA]) expect(a.w.data.has(k), k).toBe(true);
    const b = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp }, odd)) });
    seed(b.w, fp, { s: "paid", ids: [{ h: hA, m: "live", pi: "pi_" + ID_A.slice(-24) }] });
    expect((await run(b.io)).r).toMatchObject({ refundUnread: 1, repaired: 0, missingBefore: 0 });
    expect(b.w.data.has(PRO_PREFIX + fp)).toBe(true);
  });

  it("a refunded payment whose record is already gone but whose marker stayed is handed to sync, which deletes the marker", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const { w, io } = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp }, { refunded: true, amount_refunded: 1900 })) });
    w.data.set(OK_PREFIX + hA, "1");
    const { r } = await run(io);
    expect(r).toMatchObject({ checked: 1, repaired: 1, extraBefore: 0 });
    expect(w.data.has(OK_PREFIX + hA)).toBe(false);
  });

  it("a lost dispute, which Stripe's listing carries expanded on the charge, comes off the record like a refund", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const { w, io } = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp }, { disputed: true, dispute: { id: "du_1", status: "lost" } })) });
    seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live" }] });
    const { r } = await run(io);
    expect(r).toMatchObject({ paid: 0, extraBefore: 1, extra: 0, repaired: 1, disputeUnread: 0 });
    expect(w.data.has(PRO_PREFIX + fp)).toBe(false);
  });

  it("a won dispute stands: recorded, nothing removed", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const { w, io } = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp }, { disputed: true, dispute: { id: "du_1", status: "won" } })) });
    const { r } = await run(io);
    expect(r).toMatchObject({ paid: 1, missingBefore: 1, missing: 0 });
    expect(w.data.has(PRO_PREFIX + fp)).toBe(true);
  });

  it("a disputed charge with no dispute outcome in the input is left exactly as it is and counted", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const { w, io } = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp }, { disputed: true, dispute: "du_1" })) });
    seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live" }] });
    const { r } = await run(io, "--full");
    expect(r).toMatchObject({ disputeUnread: 1, paid: 0, extra: 0, missing: 0, repaired: 0 });
    expect(w.writes).toEqual([]);
  });

  it("a record holding a payment Stripe didn't list is counted as extra and left alone: nothing is removed on an absence", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const { w, io } = setup({ "s.json": listing() });
    seed(w, fp, { s: "paid", ids: [{ h: await sha256hex(ID_C), m: "live" }] });
    const { r } = await run(io, "--full");
    expect(r).toMatchObject({ sessions: 0, paid: 0, recorded: 1, extraBefore: 1, extra: 1, checked: 0, repaired: 0 });
    expect(w.writes).toEqual([]);
  });

  it("a payment deleted on request is never recorded again, even by the full pass; a record still holding it loses it", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const other = await fingerprint("k", "other@example.com");
    const hA = await sha256hex(ID_A);
    const hB = await sha256hex(ID_B);
    const { w, io } = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp }), sess(ID_B, { client_reference_id: other })) });
    w.data.set(GONE_PREFIX + hA, "1");
    w.data.set(GONE_PREFIX + hB, "1");
    seed(w, other, { s: "paid", ids: [{ h: hB, m: "live" }] });
    // B was written back onto `other`'s record after its deletion (a stale read of its tombstone): the pass takes it off.
    expect((await run(io)).r).toMatchObject({ paid: 0, deleted: 2, missing: 0, extraBefore: 1, extra: 0, repaired: 1 });
    expect(w.writes).toEqual([`delete ${PRO_PREFIX + other}`]);
    w.writes.length = 0;
    expect((await run(io, "--full")).r).toMatchObject({ paid: 0, deleted: 2, missing: 0, extraBefore: 0, extra: 0, repaired: 0 });
    expect(w.data.has(PRO_PREFIX + fp)).toBe(false);
    expect(w.writes).toEqual([]);
  });

  it("a payment recorded under another account is moved to the payer's, and both sides were counted", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const other = await fingerprint("k", "other@example.com");
    const hA = await sha256hex(ID_A);
    const { w, io } = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp })) });
    seed(w, other, { s: "paid", ids: [{ h: hA, m: "live" }] });
    const { r } = await run(io);
    expect(r).toMatchObject({ missingBefore: 1, extraBefore: 1, missing: 0, extra: 0, repaired: 1 });
    expect(w.data.has(PRO_PREFIX + other)).toBe(false);
    expect(w.data.has(PRO_PREFIX + fp)).toBe(true);
  });

  it("a paid payment with no account reference is counted as unlinked, not missing, and a hand link on a paid record is not extra", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const { w, io } = setup({ "s.json": listing(sess(ID_A), sess(ID_B)) });
    seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live", pi: "pi_" + ID_A.slice(-24) }] });
    const { r } = await run(io, "--full");
    expect(r).toMatchObject({ unlinked: 2, paid: 0, missing: 0, extra: 0, repaired: 0 });
    expect(w.data.has(PRO_PREFIX + fp)).toBe(true);
  });

  it("a bank payment still clearing is left alone; once it failed its pending record is dropped", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const h16 = (await sha256hex(ID_A)).slice(0, 16);
    const pend = () => {
      w.data.set(PENDING_PREFIX + fp, JSON.stringify({ cs: ID_A, m: "live" }));
      w.meta.set(PENDING_PREFIX + fp, { h: h16 });
    };
    const clearing = sess(ID_A, { client_reference_id: fp, payment_status: "unpaid" });
    const files: Record<string, string> = { "s.json": listing(clearing) };
    const { w, io } = setup(files);
    io.files.readText = (p) => files[p];
    pend();
    expect((await run(io)).r).toMatchObject({ checked: 0, paid: 0, missing: 0 });
    expect(w.data.has(PENDING_PREFIX + fp)).toBe(true);
    files["s.json"] = listing({ ...clearing, payment_intent: { id: "pi_x", status: "requires_payment_method", latest_charge: null } });
    expect((await run(io)).r).toMatchObject({ checked: 1, repaired: 1 });
    expect(w.data.has(PENDING_PREFIX + fp)).toBe(false);
  });

  it("--full hands every checkout to sync, and writes nothing when everything already agrees", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const { w, io } = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp }), sess(ID_B, {}, { refunded: true, amount_refunded: 1900 })) });
    seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live", pi: "pi_" + ID_A.slice(-24) }] });
    const { r } = await run(io, "--full");
    expect(r).toMatchObject({ checked: 2, repaired: 0, full: true, missing: 0, extra: 0 });
    expect(w.writes).toEqual([]);
  });

  it("prints one line of counts and never an id, a fingerprint, a hash or an amount", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const { io } = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp }), sess(ID_B, { client_reference_id: fp }, { refunded: true, amount_refunded: 1900 })) });
    const { line, r } = await run(io);
    for (const bad of [fp, fp.slice(0, 6), hA.slice(0, 16), "cs_live_", "pi_", "1900", "plink_"]) expect(line).not.toContain(bad);
    expect(Object.values(r).every((v) => typeof v === "number" || typeof v === "boolean")).toBe(true);
  });

  it("--dry-run writes nothing and says so", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const { w, io } = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp })) });
    const out: string[] = [];
    io.say = (l) => void out.push(l);
    expect(await runCommand(["reconcile", "s.json", "--link", LINK, "--dry-run"], io)).toBe(MISMATCH_EXIT);
    expect(w.writes).toEqual([]);
    expect(JSON.parse(out.at(-1)!)).toMatchObject({ dryRun: true, missingBefore: 1 });
  });

  it("a store read that fails stops the run with nothing written and one fixed line, never taken for 'no record'", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const other = await fingerprint("k", "other@example.com");
    const hA = await sha256hex(ID_A);
    const { w, io } = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp })) });
    seed(w, other, { s: "paid", ids: [{ h: hA, m: "live" }] });
    w.failReads("✘ [ERROR] A request to the Cloudflare API failed. 500: Internal Server Error");
    const err = await runCommand(["reconcile", "s.json", "--link", LINK], io).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreReadError);
    expect(failureLine(err, "reconcile")).toBe("reconcile failed: the store could not be read. Nothing more was written.");
    expect(w.writes).toEqual([]);
  });

  it("a store listing that fails stops the run before anything is read or written", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const { w, io } = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp })) });
    const inner = io.run;
    io.run = (a) => (a[2] === "list" ? (() => { throw wranglerError("500"); })() : inner(a));
    await expect(runCommand(["reconcile", "s.json", "--link", LINK], io)).rejects.toThrow();
    expect(w.writes).toEqual([]);
  });

  it.each([
    ["one page of a longer list", () => JSON.stringify({ has_more: true, data: [] }), [], /goes on past this page/],
    ["a list whose has_more is missing", () => JSON.stringify({ data: [] }), [], /goes on past this page/],
    ["a paid session without its charge", () => listing({ ...sess(ID_A), payment_intent: "pi_x" }), [], /Expand payment_intent.latest_charge/],
    ["a session from another link", () => listing(sess(ID_A, { payment_link: "plink_1OtherLink0123456789" })), [], /another Payment Link/],
    ["a test session in a live run", () => listing(sess("cs_test_" + "a".repeat(40), { livemode: false })), [], /test-mode session/],
    ["no --link", () => listing(), ["--no-link"], /needs --link/],
  ])("refuses %s before anything is written", async (_n, file, flags, why) => {
    const { w, io } = setup({ "s.json": file() });
    const args = flags.includes("--no-link") ? ["reconcile", "s.json"] : ["reconcile", "s.json", "--link", LINK];
    await expect(runCommand(args, io)).rejects.toThrow(why);
    expect(w.writes).toEqual([]);
  });

  it("--test-mode works for reconcile against the sandbox store only", async () => {
    const TEST_ID = "cs_test_" + "a".repeat(40);
    const fp = await fingerprint("k", "buyer@example.com");
    const { w, io } = setup({ "s.json": listing(sess(TEST_ID, { client_reference_id: fp, livemode: false })) });
    expect((await run(io, "--test-mode", "--namespace-id", SANDBOX_NS)).r).toMatchObject({ paid: 1, repaired: 1 });
    expect(w.calls.every((c) => c[0] !== "kv" || c[1] === "namespace" || c[c.indexOf("--namespace-id") + 1] === SANDBOX_NS)).toBe(true);
    await expect(runCommand(["reconcile", "s.json", "--link", LINK, "--test-mode", "--namespace-id", PRODUCTION_NAMESPACE_ID], io)).rejects.toThrow(/production namespace/);
    await expect(runCommand(["reconcile", "s.json", "--link", LINK, "--test-mode", "--worker", "notjust-today"], io)).rejects.toThrow(/refuses the Worker/);
  });

  it("a scheduled run's two invocations: the live store by --namespace-id, the sandbox store by --test-mode --namespace-id", async () => {
    const TEST_ID = "cs_test_" + "a".repeat(40);
    const fp = await fingerprint("k", "buyer@example.com");
    const live = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp })) });
    expect((await run(live.io, "--namespace-id", LIVE_STORE, "--refetch", "stripe-get")).code).toBe(MISMATCH_EXIT);
    expect(live.w.calls.filter((c) => c[1] !== "namespace").every((c) => c[c.indexOf("--namespace-id") + 1] === LIVE_STORE)).toBe(true);
    const rehearsal = setup({ "s.json": listing(sess(TEST_ID, { client_reference_id: fp, livemode: false })) });
    expect((await run(rehearsal.io, "--test-mode", "--namespace-id", SANDBOX_STORE, "--refetch", "stripe-get")).code).toBe(MISMATCH_EXIT);
    expect(rehearsal.w.calls.filter((c) => c[1] !== "namespace").every((c) => c[c.indexOf("--namespace-id") + 1] === SANDBOX_STORE)).toBe(true);
    // The optional flags the run adds: --full, and --dry-run (which writes nothing).
    const dry = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp })) });
    expect((await run(dry.io, "--namespace-id", LIVE_STORE, "--refetch", "stripe-get", "--full", "--dry-run")).code).toBe(MISMATCH_EXIT);
    expect(dry.w.writes).toEqual([]);
  });
});

describe("deletion requests and concurrent runs (review finding 1)", () => {
  const paid = (id: string, fp: string, charge: Record<string, unknown> = {}) =>
    ({ id, mode: "payment", livemode: true, status: "complete", payment_status: "paid", payment_link: LINK, client_reference_id: fp, created: 1, payment_intent: { id: "pi_" + id.slice(-24), status: "succeeded", latest_charge: { refunded: false, amount_refunded: 0, created: 1, ...charge } } });

  it("every writing verb holds the lock for the whole run; list and ideas don't take it", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const { io } = setup({ "s.json": JSON.stringify(paid(ID_A, fp)) });
    const lock = io.lock as ReturnType<typeof fakeLock>;
    await runCommand(["sync", "s.json", "--link", LINK], io);
    await runCommand(["reconcile", "s.json", "--link", LINK], io);
    await runCommand(["delete", fp, ...NO_SESSIONS], io);
    expect(lock.taken).toBe(3);
    await runCommand(["list"], io);
    await runCommand(["ideas", "--out", "/o"], io);
    expect(lock.taken).toBe(3);
    expect(lock.held).toBe(false);
  });

  it.each([["sync"], ["reconcile"], ["delete"]])("%s refuses while another run holds the lock, before reading or writing anything", async (verb) => {
    const fp = await fingerprint("k", "buyer@example.com");
    const { w, io } = setup({ "s.json": JSON.stringify(paid(ID_A, fp)) });
    (io.lock as ReturnType<typeof fakeLock>).held = true;
    const args = verb === "delete" ? ["delete", fp, ...NO_SESSIONS] : [verb, "s.json", "--link", LINK];
    await expect(runCommand(args, io)).rejects.toThrow(/holds the lock/);
    expect(w.calls).toEqual([]);
  });

  it("the lock's refusals print their own fixed lines", () => {
    expect(failureLine(new Error("another pro-records run holds the lock"), "delete")).toBe("delete refused: another pro-records run holds the lock. Nothing was read or written.");
    expect(failureLine(new Error("A deletion request finished under 120 seconds ago; run again after that."), "reconcile")).toMatch(/^reconcile refused: a deletion request finished under 120 seconds ago/);
  });

  it("the lock is released after a failed run", async () => {
    const { io } = setup({ "s.json": "not json" });
    await expect(runCommand(["sync", "s.json", "--link", LINK], io)).rejects.toThrow();
    expect((io.lock as ReturnType<typeof fakeLock>).held).toBe(false);
  });

  it("sync and reconcile refuse to write for two minutes after a deletion request; a dry run may look", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const { w, io } = setup({ "s.json": JSON.stringify(paid(ID_A, fp)) });
    const t = Math.floor(Date.now() / 1000);
    io.nowS = () => t;
    await runCommand(["delete", fp, ...NO_SESSIONS], io);
    expect((io.lock as ReturnType<typeof fakeLock>).last).toBe(t);
    const n = w.writes.length;
    for (const verb of ["sync", "reconcile"]) await expect(runCommand([verb, "s.json", "--link", LINK], io)).rejects.toThrow(/deletion request finished under 120 seconds/);
    expect(await runCommand(["reconcile", "s.json", "--link", LINK, "--dry-run"], io)).toBe(MISMATCH_EXIT);
    expect(w.writes.length).toBe(n);
    io.nowS = () => t + 121;
    expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
  });

  it("a deletion request that lands mid-run (after the listings were read) is not written back: the tombstone is read on its own key before the write", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const { w, io } = setup({ "s.json": JSON.stringify({ has_more: false, data: [paid(ID_A, fp)] }) });
    const inner = io.run;
    // The deletion lands the moment the run reads the buyer's record: its listings are already taken.
    io.run = (a) => {
      if (a[2] === "get" && a[3] === PRO_PREFIX + fp) w.data.set(GONE_PREFIX + hA, "1");
      return inner(a);
    };
    const out: string[] = [];
    io.say = (l) => void out.push(l);
    expect(await runCommand(["reconcile", "s.json", "--link", LINK], io)).toBe(MISMATCH_EXIT);
    expect(w.data.has(PRO_PREFIX + fp)).toBe(false);
    expect(w.writes.filter((x) => x.startsWith("put pro:"))).toEqual([]);
  });

  it("a stale tombstone listing next to a fresh record listing: the point read wins, nothing recorded, and a deleted payment is not carried back with another", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const hB = await sha256hex(ID_B);
    const { w, io } = setup({ "s.json": JSON.stringify(paid(ID_B, fp)) });
    // The record still holds A (a stale read of a record deleted on request); the listing of gone: hasn't caught up.
    seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live" }] });
    w.data.set(GONE_PREFIX + hA, "1");
    const inner = io.run;
    io.run = (a) => (a[2] === "list" && a[a.indexOf("--prefix") + 1] === GONE_PREFIX ? "[]" : inner(a));
    expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
    const r = JSON.parse(w.data.get(PRO_PREFIX + fp)!) as ProRecord;
    expect(r.ids.map((i) => i.h)).toEqual([hB]);
    // And the payment itself deleted, only the point read knowing: nothing written for it.
    w.data.set(GONE_PREFIX + hB, "1");
    w.data.delete(PRO_PREFIX + fp);
    const n = w.writes.length;
    expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
    expect(w.writes.slice(n)).toEqual([]);
  });

  it("taking a refunded payment off a record never rewrites a record whose other payment was deleted on request meanwhile", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const other = await fingerprint("k", "other@example.com");
    const hA = await sha256hex(ID_A);
    const hB = await sha256hex(ID_B);
    const { w, io } = setup({ "s.json": JSON.stringify(paid(ID_A, other, { refunded: true, amount_refunded: 1900 })) });
    seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live" }, { h: hB, m: "live", pi: "pi_x" + "1".repeat(20) }] });
    w.data.set(GONE_PREFIX + hB, "1");
    expect(await runCommand(["sync", "s.json", "--link", LINK], io)).toBe(0);
    expect(w.data.has(PRO_PREFIX + fp)).toBe(false);
  });

  it("the Worker's recordPayment doesn't carry a payment deleted on request back onto the record with a new one", async () => {
    const map = new Map<string, string>();
    const kv = {
      get: async (k: string) => map.get(k) ?? null,
      put: async (k: string, v: string) => void map.set(k, v),
      delete: async (k: string) => void map.delete(k),
      list: async () => ({ keys: [], list_complete: true }),
    };
    const env = { SESSIONS: kv } as unknown as Env;
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const hB = await sha256hex(ID_B);
    map.set(PRO_PREFIX + fp, JSON.stringify({ s: "paid", ids: [{ h: hA, m: "live" }] }));
    map.set(GONE_PREFIX + hA, "1");
    await recordPayment(env, { fp, h: hB, m: "live", pi: "pi_" + "2".repeat(24) } as Parameters<typeof recordPayment>[1], 100);
    expect((JSON.parse(map.get(PRO_PREFIX + fp)!) as ProRecord).ids.map((i) => i.h)).toEqual([hB]);
  });

  it("the file lock is the kernel's: one holder at a time, released when its holder dies, whatever the file holds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pro-lock-"));
    const path = join(dir, "sub", "pro-records.lock");
    const a = fileLock(path);
    a.acquire();
    expect(readFileSync(path, "utf8")).toBe(`${process.pid}\n`);
    // Another open of the same file, even in this process, is refused while it is held.
    expect(() => fileLock(path).acquire()).toThrow(/holds the lock/);
    expect(() => a.acquire()).toThrow(/holds the lock/);
    a.release();
    // The file's content decides nothing: empty, garbage, or a process id that is running or was reused.
    for (const content of ["", "garbage", String(process.pid), "1 999"]) {
      writeFileSync(path, content);
      const b = fileLock(path);
      b.acquire();
      b.release();
    }
    // Another process holds it: refused; that process killed outright: the kernel releases it and the next run takes it.
    const child = spawn("flock", ["-n", path, "sh", "-c", "echo held; exec sleep 60"], { stdio: ["ignore", "pipe", "ignore"], detached: true });
    await new Promise<void>((ok) => child.stdout!.once("data", () => ok()));
    expect(() => fileLock(path).acquire()).toThrow(/holds the lock/);
    const gone = new Promise<void>((ok) => child.once("exit", () => ok()));
    process.kill(-child.pid!, "SIGKILL");
    await gone;
    const c = fileLock(path);
    c.acquire();
    c.release();
    expect(lockPath({ PRO_RECORDS_LOCK: "/x/y.lock" })).toBe("/x/y.lock");
    expect(lockPath({ XDG_STATE_HOME: "/s" })).toBe("/s/notjust-today/pro-records.lock");
  });

  it("the last deletion's time: kept whole, and one more than a minute in the future is ignored with a warning", () => {
    const dir = mkdtempSync(join(tmpdir(), "pro-lock-"));
    const path = join(dir, "pro-records.lock");
    const warned: string[] = [];
    const l = fileLock(path, (w) => void warned.push(w));
    expect(l.lastDeleteS(1000)).toBeNull();
    l.noteDelete(1000);
    expect(fileLock(path).lastDeleteS(1000)).toBe(1000);
    expect(l.lastDeleteS(1000 - 59)).toBe(1000);
    expect(warned).toEqual([]);
    expect(l.lastDeleteS(1000 - 61)).toBeNull();
    expect(warned.length).toBe(1);
  });

  it("a delete notes its time before it starts as well as after it ends", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const { io } = setup();
    let t = 5000;
    io.nowS = () => t++;
    expect(await runCommand(["delete", fp, ...NO_SESSIONS], io)).toBe(0);
    const notes = (io.lock as ReturnType<typeof fakeLock>).notes;
    expect(notes.length).toBe(2);
    expect(notes[0]).toBeLessThan(notes[1]);
  });
});

describe("reconcile acts only on what Stripe says now (review findings 3, 6, 8)", () => {
  const OLD = 1_700_000_000;
  const sess = (id: string, o: Record<string, unknown> = {}, charge: Record<string, unknown> = {}) => ({
    id,
    mode: "payment",
    livemode: true,
    status: "complete",
    payment_status: "paid",
    payment_link: LINK,
    created: OLD,
    client_reference_id: null,
    payment_intent: { id: "pi_" + id.slice(-24), status: "succeeded", latest_charge: { refunded: false, amount_refunded: 0, disputed: false, created: OLD, ...charge } },
    ...o,
  });
  const listing = (...data: unknown[]) => JSON.stringify({ has_more: false, data });
  const go = async (io: Io, ...flags: string[]) => {
    const out: string[] = [];
    io.say = (l) => void out.push(l);
    await runCommand(["reconcile", "s.json", "--link", LINK, ...flags], io);
    return JSON.parse(out.at(-1)!) as Record<string, number>;
  };

  it("a refund after the listing: the checkout is read again before the write, and nothing is recorded", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const { w, io } = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp })) });
    io.refetch = () => JSON.stringify(sess(ID_A, { client_reference_id: fp }, { refunded: true, amount_refunded: 1900 }));
    const r = await go(io);
    expect(r).toMatchObject({ refetched: 1, repaired: 0, paid: 0, missing: 0 });
    expect(w.data.has(PRO_PREFIX + fp)).toBe(false);
  });

  it("a bank payment that cleared after the listing (which showed it failed): recorded from the fresh answer, not dropped", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const h16 = (await sha256hex(ID_A)).slice(0, 16);
    const failed = sess(ID_A, { client_reference_id: fp, payment_status: "unpaid", payment_intent: { id: "pi_y", status: "requires_payment_method", latest_charge: null } });
    const { w, io } = setup({ "s.json": listing(failed) });
    w.data.set(PENDING_PREFIX + fp, JSON.stringify({ cs: ID_A, m: "live" }));
    w.meta.set(PENDING_PREFIX + fp, { h: h16 });
    io.refetch = () => JSON.stringify(sess(ID_A, { client_reference_id: fp }));
    const r = await go(io);
    expect(r).toMatchObject({ refetched: 1, repaired: 1, paid: 1, missing: 0 });
    expect(w.data.has(PRO_PREFIX + fp)).toBe(true);
    expect(w.data.has(PENDING_PREFIX + fp)).toBe(false);
  });

  it("a bank payment still clearing is never acted on, even by the full pass, and is not read again", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const h16 = (await sha256hex(ID_A)).slice(0, 16);
    const { w, io } = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp, payment_status: "unpaid" })) });
    w.data.set(PENDING_PREFIX + fp, JSON.stringify({ cs: ID_A, m: "live" }));
    w.meta.set(PENDING_PREFIX + fp, { h: h16 });
    let asked = 0;
    io.refetch = () => (asked++, "null");
    const r = await go(io, "--full");
    expect(r).toMatchObject({ clearing: 1, checked: 0, refetched: 0 });
    expect(asked).toBe(0);
    expect(w.writes).toEqual([]);
  });

  it("a fresh answer that is still clearing is left alone too", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const { w, io } = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp })) });
    io.refetch = () => JSON.stringify(sess(ID_A, { client_reference_id: fp, payment_status: "unpaid" }));
    expect(await go(io)).toMatchObject({ refetched: 1, repaired: 0 });
    expect(w.writes).toEqual([]);
  });

  it("the full pass reads again only the checkouts it would write for", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const other = await fingerprint("k", "other@example.com");
    const hA = await sha256hex(ID_A);
    const files = { "s.json": listing(sess(ID_A, { client_reference_id: fp }), sess(ID_B, { client_reference_id: other }), sess("cs_live_" + "d".repeat(40), {}, { refunded: true, amount_refunded: 1900 })) };
    const { w, io } = setup(files);
    seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live", pi: "pi_" + ID_A.slice(-24) }] });
    const inner = io.refetch!;
    const asked: string[] = [];
    io.refetch = (id) => (asked.push(id), inner(id));
    expect(await go(io, "--full")).toMatchObject({ checked: 3, refetched: 1, repaired: 1 });
    expect(asked).toEqual([ID_B]);
  });

  it("a write is followed by a fresh listing of the records for the after counts", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const { w, io } = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp })) });
    const r = await go(io);
    expect(r).toMatchObject({ repaired: 1, missing: 0 });
    expect(w.calls.filter((c) => c[2] === "list" && c[c.indexOf("--prefix") + 1] === PRO_PREFIX).length).toBe(2);
  });

  it("refuses an answer for another checkout, and a failed read again stops the run with that checkout unwritten", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const { w, io } = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp })) });
    io.refetch = () => JSON.stringify(sess(ID_B, { client_reference_id: fp }));
    await expect(runCommand(["reconcile", "s.json", "--link", LINK], io)).rejects.toThrow(/not that checkout/);
    io.refetch = () => {
      throw new Error("stripe exit 3");
    };
    await expect(runCommand(["reconcile", "s.json", "--link", LINK], io)).rejects.toThrow();
    expect(w.writes).toEqual([]);
  });

  it("without --refetch it refuses to run except as a dry run", async () => {
    const { io } = setup({ "s.json": listing() });
    delete io.refetch;
    await expect(runCommand(["reconcile", "s.json", "--link", LINK], io)).rejects.toThrow(/needs --refetch/);
    expect(await runCommand(["reconcile", "s.json", "--link", LINK, "--dry-run"], io)).toBe(0);
  });

  it("'recent' is measured from the payment (the charge), not from when the checkout was opened", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const { io } = setup({ "s.json": listing(sess(ID_A, { client_reference_id: fp }, { created: Math.floor(Date.now() / 1000) - 60 })) });
    io.refetch = () => "null";
    expect(await go(io, "--dry-run")).toMatchObject({ recent: 1, missingBefore: 0 });
  });

  it("a hand-linked payment (no account reference) on a paid record is kept by the daily and the full pass alike, with or without its PaymentIntent", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const hA = await sha256hex(ID_A);
    const hB = await sha256hex(ID_B);
    const { w, io } = setup({ "s.json": listing(sess(ID_A), sess(ID_B)) });
    seed(w, fp, { s: "paid", ids: [{ h: hA, m: "live" }, { h: hB, m: "live", pi: "pi_" + ID_B.slice(-24) }] });
    for (const flags of [[], ["--full"]]) expect(await go(io, ...flags)).toMatchObject({ extra: 0, repaired: 0, unlinked: 2 });
    expect(w.writes).toEqual([]);
  });
});

describe("the Worker's daily sweep: the deletion hold and reconcile's exit code", () => {
  const listingOf = (...data: unknown[]) => JSON.stringify({ object: "list", has_more: false, data });
  const sessionOf = (id: string, ref: string, status = "complete") => ({
    id,
    mode: "payment",
    livemode: true,
    status,
    payment_status: status === "complete" ? "paid" : "unpaid",
    payment_link: LINK,
    created: 1_700_000_000,
    client_reference_id: ref,
    payment_intent: { id: "pi_" + id.slice(-24), status: "succeeded", latest_charge: { refunded: false, amount_refunded: 0, disputed: false } },
  });

  it("delete <fingerprint> holds the sweep (sweep:hold, 15 minutes) and waits 90 seconds after its checks and before its first tombstone", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const { w, io } = setup({ "l.json": listingOf(sessionOf(ID_A, fp)) });
    const waits: number[] = [];
    const notes = (io.lock as ReturnType<typeof fakeLock>).notes;
    io.sleep = async (ms) => {
      waits.push(ms);
      expect(w.writes).toEqual([`put ${HOLD_KEY}`]);
      // The deletion's time is noted after the wait, as delete <cs_id> does.
      expect(notes).toEqual([]);
    };
    expect(await runCommand(["delete", fp, "--sessions", "l.json", "--link", LINK, "--namespace-id", NS], io)).toBe(0);
    expect(waits).toEqual([HOLD_WAIT_S * 1000]);
    expect(notes.length).toBe(2);
    expect(w.writes[0]).toBe(`put ${HOLD_KEY}`);
    expect(w.writes[1]).toBe(`put gone:${await sha256hex(ID_A)}`);
    // Written again at the end, so the hold lasts its full time after the deletion's last write.
    expect(w.writes.at(-1)).toBe(`put ${HOLD_KEY}`);
    const put = w.calls.find((c) => c[2] === "put" && c[3] === HOLD_KEY)!;
    expect(put[put.indexOf("--ttl") + 1]).toBe(String(HOLD_TTL_S));
  });

  it("delete <cs_id> holds the sweep too; a dry run and a refused delete hold nothing and don't wait", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const a = setup();
    let waited = 0;
    a.io.sleep = async () => void waited++;
    expect(await runCommand(["delete", ID_A], a.io)).toBe(0);
    expect(a.w.writes[0]).toBe(`put ${HOLD_KEY}`);
    expect(waited).toBe(1);

    const b = setup({ "l.json": listingOf(sessionOf(ID_A, fp, "open")) });
    b.io.sleep = async () => void waited++;
    await expect(runCommand(["delete", fp, "--sessions", "l.json", "--link", LINK, "--namespace-id", NS], b.io)).rejects.toThrow();
    expect(await runCommand(["delete", ID_A, "--dry-run"], b.io)).toBe(0);
    expect(b.w.writes).toEqual([]);
    expect(waited).toBe(1);
  });

  it("reconcile exits 0 when Stripe and the store agree, and 3 when it found anything missing or extra, repaired or not", async () => {
    const fp = await fingerprint("k", "buyer@example.com");
    const { io } = setup({ "s.json": listingOf(sessionOf(ID_A, fp)) });
    io.say = () => {};
    expect(await runCommand(["reconcile", "s.json", "--link", LINK], io)).toBe(MISMATCH_EXIT);
    // The run above recorded it: the next one finds them in step.
    expect(await runCommand(["reconcile", "s.json", "--link", LINK], io)).toBe(0);
    expect(MISMATCH_EXIT).toBe(3);
  });
});
