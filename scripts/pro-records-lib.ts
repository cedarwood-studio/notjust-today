// The logic of the admin command scripts/pro-records.ts, with every outside call passed in so a test can run it
// without the network: `run` calls wrangler, `files` reads and writes local files, `say` prints.
// The one rule that matters here: a read that fails is never "no record". Only Cloudflare's own 404 for the key means
// the key does not exist; every other failure throws, and the command stops before it writes anything.
import { readFileSync } from "node:fs";
import { ideaRecords } from "../src/server/idea.ts";
import { DELETE_SETTLE_S, type Lock } from "./pro-records-lock.ts";
import { isCheckoutId } from "../src/server/poll.ts";
import { sha256hex } from "../src/server/crypto.ts";
import { deleteAccountData, deleteByCheckoutId, DeletionRefused, disputeOutcome, GONE_PREFIX, isFingerprint, listedOnce, OK_PREFIX, paidHashes, PENDING_PREFIX, PRO_PREFIX, refundState, refusal, stillClearing, syncCheckout, type AdminKV, type StripeCheckout } from "../src/server/pro-account.ts";

/** Runs `wrangler <args>` and returns its output. On failure it throws an error that may carry the command's stderr. */
export type Run = (args: string[]) => string;

export interface Files {
  readText(path: string): string;
  mkdir(path: string): void;
  /** Writes a private (0600) file. */
  writePrivate(path: string, text: string): void;
  join(dir: string, name: string): string;
}

export interface Io {
  run: Run;
  files: Files;
  say(line: string): void;
  /** Held for the whole of every writing verb (sync, reconcile, delete): see scripts/pro-records-lock.ts. */
  lock: Lock;
  /** Reads one Checkout Session from Stripe now, as `session get --expand payment_intent.latest_charge` prints it (reconcile's --refetch). */
  refetch?: (checkoutId: string) => string;
  nowS?: () => number;
}

export class StoreReadError extends Error {
  constructor(key: string, detail: string) {
    super(`Could not read ${key.slice(0, PRO_PREFIX.length + 6)}... from the store (${detail}). Nothing was written.`);
  }
}

const stderrOf = (err: unknown): string => {
  const e = err as { stderr?: unknown; message?: unknown } | null;
  return String(e?.stderr ?? e?.message ?? err);
};

/** Wrangler prints Cloudflare's answer for a key that does not exist as "... /values/<key> - 404: Not Found". */
export const isKeyNotFound = (stderr: string): boolean => /\/values\/\S+ - 404: Not Found/.test(stderr.replace(/\u001b\[[0-9;]*m/g, ""));

export function wranglerStore(run: Run, namespaceId: string, dry: boolean, say: (line: string) => void): AdminKV {
  const on = ["--namespace-id", namespaceId, "--remote"];
  const short = (key: string) => key.slice(0, PRO_PREFIX.length + 6);
  return {
    async get(key) {
      try {
        // `--text` prints the value with a newline after it; no stored value ends with one.
        return run(["kv", "key", "get", key, ...on, "--text"]).replace(/\n$/, "");
      } catch (err) {
        if (isKeyNotFound(stderrOf(err))) return null;
        throw new StoreReadError(key, "the read failed, which is not the same as no record");
      }
    },
    async put(key, value, opts) {
      if (dry) return void say(`would write ${short(key)}...${key.startsWith(PRO_PREFIX) ? ` (${JSON.parse(value).s})` : ""}`);
      run(["kv", "key", "put", key, value, ...on, ...(opts?.expirationTtl ? ["--ttl", String(opts.expirationTtl)] : []), ...(opts?.metadata ? ["--metadata", JSON.stringify(opts.metadata)] : [])]);
    },
    async delete(key) {
      if (dry) return void say(`would delete ${short(key)}...`);
      run(["kv", "key", "delete", key, ...on]);
    },
    async list(prefix) {
      return JSON.parse(run(["kv", "key", "list", ...on, "--prefix", prefix])) as { name: string; metadata?: unknown }[];
    },
  };
}

/**
 * What an unattended run may print when it fails: a fixed sentence, never the error's own text (which can carry a
 * shortened account code from the store, or Cloudflare's or Stripe's words).
 */
export function failureLine(err: unknown, verb = "sync"): string {
  const what = ["sync", "reconcile", "list", "delete", "ideas"].includes(verb) ? verb : "pro-records";
  if (err instanceof StoreReadError) return `${what} failed: the store could not be read. Nothing more was written.`;
  // The lock's two refusals are fixed sentences of our own, said before anything is read or written.
  const m = err instanceof Error ? err.message : "";
  if (m === "another pro-records run holds the lock") return `${what} refused: another pro-records run holds the lock. Nothing was read or written.`;
  if (err instanceof DeletionRefused) return `delete refused: ${m}. Nothing was written.`;
  if (m.startsWith("A deletion request finished under")) return `${what} refused: a deletion request finished under ${DELETE_SETTLE_S} seconds ago. Nothing was written; run again after that.`;
  return `${what} failed: the input was not usable, or a command failed. Nothing more was written.`;
}

/** The live store's namespace id (the `demo` env in wrangler.jsonc) and the Workers whose stores `--test-mode` never touches. */
const demo = (JSON.parse(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "")) as { env: { demo: { name: string; kv_namespaces: { id: string }[]; vars: { PRO_LINK_ID: string } } } }).env.demo;
export const PRODUCTION_NAMESPACE_ID = demo.kv_namespaces[0]!.id;
/** The hosted copy's Worker name; its store is found by the id above, never by a title. */
export const HOSTED_WORKER = demo.name;
/** The hosted copy's Payment Link (PRO_LINK_ID in wrangler.jsonc's demo block): the only --link a deletion on the live store takes. */
export const HOSTED_LINK = demo.vars.PRO_LINK_ID;
/** A rehearsal copy's Worker name ends with this (for example `my-copy-sandbox`); `--test-mode --worker` takes no other. */
export const SANDBOX_SUFFIX = "-sandbox";

/** Why `--test-mode` may not run with these arguments, or null. It is only for the sandbox copy: never the live store or Worker. */
export function testModeRefusal(args: string[], listNamespaces: () => { id: string; title: string }[]): string | null {
  const arg = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const ns = arg("--namespace-id");
  const worker = arg("--worker");
  if (!args.includes("sync") && !args.includes("reconcile")) return "--test-mode is only for sync and reconcile.";
  if (!ns && worker === undefined) return `--test-mode needs an explicit --namespace-id or --worker <name>${SANDBOX_SUFFIX}.`;
  if (worker !== undefined && (!worker.endsWith(SANDBOX_SUFFIX) || worker === SANDBOX_SUFFIX || worker === HOSTED_WORKER)) return `--test-mode refuses the Worker ${worker}; it takes only a rehearsal copy's, named <name>${SANDBOX_SUFFIX}.`;
  if (ns) {
    if (ns === PRODUCTION_NAMESPACE_ID) return "--test-mode refuses the production namespace.";
    const title = listNamespaces().find((s) => s.id === ns)?.title;
    if (title === undefined || !title.includes("sandbox")) return "--test-mode takes only a namespace whose title names the sandbox.";
  }
  return null;
}

/**
 * The store to work on: --namespace-id as given; otherwise the hosted copy's pinned id (no --worker, or its own name);
 * otherwise another Worker's `<name>-sessions` namespace, found by title.
 */
export function namespaceId(args: string[], listNamespaces: () => { id: string; title: string }[]): string {
  const arg = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const given = arg("--namespace-id");
  if (given) return given;
  const worker = arg("--worker") ?? HOSTED_WORKER;
  if (worker === HOSTED_WORKER) return PRODUCTION_NAMESPACE_ID;
  const title = `${worker}-sessions`;
  const id = listNamespaces().find((s) => s.title === title)?.id;
  if (!id) throw new Error(`No KV namespace titled ${title}. Pass --namespace-id.`);
  return id;
}

export const USAGE = "Usage: node scripts/pro-records.ts sync <session.json> --link plink_... [--test-mode] | reconcile <sessions.json> --link plink_... --refetch \"<command>\" [--full] [--test-mode] | list | delete <fingerprint> --sessions <listing.json> --link plink_... [--unlisted-ok <h16>[,<h16>...]] | delete <cs_id> | ideas --out DIR [--dry-run]";

/** Returns the process exit code. */
export async function runCommand(args: string[], io: Io): Promise<number> {
  const [verb, target] = args.filter((a, i) => !a.startsWith("--") && !args[i - 1]?.match(/^--(worker|namespace-id|out|link|refetch|sessions|unlisted-ok)$/));
  if (!["sync", "reconcile", "list", "delete", "ideas"].includes(verb ?? "")) {
    console.error(USAGE);
    return 2;
  }

  const writing = verb === "sync" || verb === "reconcile" || verb === "delete";
  if (!writing) return await runVerb(verb!, target, args, io);
  io.lock.acquire();
  try {
    return await runVerb(verb!, target, args, io);
  } finally {
    io.lock.release();
  }
}

async function runVerb(verb: string, target: string | undefined, args: string[], io: Io): Promise<number> {
  const arg = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const dry = args.includes("--dry-run");
  const nowS = io.nowS ?? (() => Math.floor(Date.now() / 1000));
  // A deletion request that just finished can still read as not there for up to a minute (the store's caches): a run
  // that writes waits until that has passed, so it can't take a stale read for the truth and write a record back.
  const last = io.lock.lastDeleteS(nowS());
  if ((verb === "sync" || verb === "reconcile") && !dry && last !== null && nowS() - last < DELETE_SETTLE_S) {
    throw new Error(`A deletion request finished under ${DELETE_SETTLE_S} seconds ago; run again after that.`);
  }
  const testMode = args.includes("--test-mode");
  if (testMode) {
    const why = testModeRefusal(args, () => JSON.parse(io.run(["kv", "namespace", "list"])) as { id: string; title: string }[]);
    if (why) throw new Error(why);
  }
  const ns = namespaceId(args, () => JSON.parse(io.run(["kv", "namespace", "list"])) as { id: string; title: string }[]);
  if (testMode && ns === PRODUCTION_NAMESPACE_ID) throw new Error("--test-mode refuses the production namespace.");
  const kv = wranglerStore(io.run, ns, dry, io.say);

  // The file holds one Checkout Session, a JSON array of them, or Stripe's list shape ({ data: [...] }).
  const readSessions = (file: string) => {
    const parsed = JSON.parse(io.files.readText(file)) as unknown;
    const listShape = !Array.isArray(parsed) && Array.isArray((parsed as { data?: unknown })?.data);
    // One page of a longer list would leave the rest unswept: the sweep pages through all of them first (docs/handover.md).
    if (listShape && (parsed as { has_more?: unknown }).has_more !== false) throw new Error("That list goes on past this page. Page through it and pass every session.");
    const many = Array.isArray(parsed) || listShape;
    const sessions = (Array.isArray(parsed) ? parsed : listShape ? (parsed as { data: unknown[] }).data : [parsed]) as StripeCheckout[];
    const link = arg("--link");
    if (link === undefined || !/^plink_[A-Za-z0-9]{10,100}$/.test(link)) throw new Error(`${verb} needs --link with the preorder's Payment Link id (plink_...).`);
    for (const s of sessions) if (typeof s?.id !== "string" || !s.id.startsWith("cs_")) throw new Error("That file isn't a Checkout Session.");
    // A session from another link, another mode or test mode stops the run before anything is written.
    for (const s of sessions) if (refusal(s, link, testMode)) throw new Error(`${verb} refuses ${refusal(s, link, testMode)}.`);
    return { sessions, many, link, listShape };
  };

  if (verb === "reconcile" && target) {
    const { sessions, link } = readSessions(target);
    // Before it writes or removes anything for a checkout, reconcile reads that checkout from Stripe again: the listing
    // may be minutes old, and a refund or a bank payment clearing since must not be undone by it.
    if (!dry && !io.refetch) throw new Error("reconcile needs --refetch: a command that prints one Checkout Session, read now, expanded like the listing.");
    const refetch = io.refetch;
    const r = await reconcile(kv, sessions, link, {
      testMode,
      full: args.includes("--full"),
      nowS: nowS(),
      ...(refetch && !dry ? { refetch: async (id: string) => JSON.parse(refetch(id)) as StripeCheckout } : {}),
    });
    io.say(JSON.stringify({ ...r, ...(dry ? { dryRun: true } : {}) }));
  } else if (verb === "sync" && target) {
    const { sessions, many, link } = readSessions(target);
    // Sessions are handled one at a time, each reading before it writes. A failure stops the run (and the process exits
    // non-zero); what was written before it is right on its own, and running it again does the rest. Each prefix is
    // listed once per run (listedOnce), and nothing is written that is already so.
    const store = listedOnce(kv);
    const counts = { confirmed: 0, removed: 0, nothing: 0, disputeUnread: 0, refundUnread: 0, unlinked: 0 };
    for (const s of sessions) {
      const r = await syncCheckout(store, s, link, testMode);
      counts[r.action]++;
      if (r.disputeUnread) counts.disputeUnread++;
      if (r.refundUnread) counts.refundUnread++;
      if (r.unlinked) counts.unlinked++;
      if (!many) io.say(`${r.action}: ${r.reason}; taken off ${r.cleared} other record(s)${dry ? " (dry run, nothing written)" : ""}`);
    }
    if (many) {
      io.say(`sync: ${sessions.length} session(s): ${counts.confirmed} confirmed, ${counts.removed} removed, ${counts.nothing} nothing to do${counts.disputeUnread ? `, ${counts.disputeUnread} disputed and not read` : ""}${counts.refundUnread ? `, ${counts.refundUnread} with an unclear refund answer` : ""}${counts.unlinked ? `, ${counts.unlinked} paid with no account reference` : ""}${dry ? " (dry run, nothing written)" : ""}`);
    }
  } else if (verb === "list") {
    const keys = await kv.list(PRO_PREFIX);
    const by = (st: string) => keys.filter((k) => (k.metadata as { s?: string } | undefined)?.s === st).length;
    const pending = (await kv.list(PENDING_PREFIX)).length;
    io.say(`Pro records: ${keys.length} (paid ${by("paid")}, old unconfirmed claims ${by("claimed")}); bank payments still clearing: ${pending}`);
  } else if (verb === "delete" && isFingerprint(target)) {
    // Every checkout Stripe holds on the preorder's link, of any status (docs/handover.md): the ones naming this account
    // get a tombstone too, so a payment recorded while the request runs, after its read of the record, can't come back.
    const file = arg("--sessions");
    if (!file) throw new Error("delete <fingerprint> needs --sessions with every Checkout Session on the preorder's link, of any status.");
    const { sessions, listShape, link } = readSessions(file);
    // Only Stripe's own list shape says it is the whole list (`has_more: false`, checked above); one session or a bare
    // array can be part of it, and a checkout left out would get no tombstone.
    if (!listShape) throw new Error("delete <fingerprint> needs Stripe's whole listing as Stripe gives it ({ \"data\": [...], \"has_more\": false }).");
    // Stripe gives every checkout its status; without one, an open checkout couldn't be told from a payment.
    if (sessions.some((s) => !["open", "complete", "expired"].includes(String(s.status)))) throw new Error("delete needs Stripe's listing as Stripe gives it, each checkout with its status.");
    // The live store's deletion against another link's listing would tombstone nothing it should.
    if (ns === PRODUCTION_NAMESPACE_ID && link !== HOSTED_LINK) {
      io.say(`--link is not the hosted copy's Payment Link (PRO_LINK_ID in wrangler.jsonc, ${HOSTED_LINK}). Nothing was written.`);
      throw new Error("delete refuses a --link that isn't the hosted copy's PRO_LINK_ID.");
    }
    // Stripe's list carries no time of its own: the newest checkout in it says how fresh it can be at best.
    const newest = Math.max(0, ...sessions.map((s) => (typeof s.created === "number" ? s.created : 0)));
    io.say(`Stripe's listing: ${sessions.length} checkout(s), the newest opened ${newest ? new Date(newest * 1000).toISOString() : "at no time given"}. It must have been read just now.`);
    // A complete checkout that isn't paid is a bank payment still clearing or one that failed, and only its PaymentIntent
    // says which: never guessed.
    const unexpanded = sessions.filter((s) => s.status === "complete" && s.payment_status !== "paid" && !(s.payment_intent && typeof s.payment_intent === "object" && typeof s.payment_intent.status === "string"));
    if (unexpanded.length) {
      for (const s of unexpanded) io.say(`unpaid and complete, with no PaymentIntent status in the listing: ${s.id}`);
      io.say("Read the listing again with each PaymentIntent expanded (Stripe's list with --expand data.payment_intent, or the sweep's --expand data.payment_intent.latest_charge) and run delete again. Nothing was written.");
      throw new Error("delete needs each unpaid checkout's PaymentIntent expanded in the listing.");
    }
    const allowed = arg("--unlisted-ok");
    if (args.includes("--unlisted-ok") && !/^[0-9a-f]{16}(,[0-9a-f]{16})*$/.test(allowed ?? "")) throw new Error("--unlisted-ok takes the hash prefixes delete printed, 16 hex characters each, comma-separated.");
    const mine = sessions.filter((s) => s.client_reference_id === target);
    const clearing = mine.filter((s) => s.status === "complete" && s.payment_status !== "paid" && stillClearing(s)).map((s) => s.id);
    let n: number;
    try {
      n = await deleteAccountData(kv, target, sessions, {
        ...(allowed ? { unlistedOk: new Set(allowed.split(",")) } : {}),
        // Noted before the first write as well as after the last: a run that starts while this one deletes also waits. A
        // request refused before it wrote anything isn't noted.
        beforeWrite: () => {
          if (!dry) io.lock.noteDelete(nowS());
        },
      });
    } catch (err) {
      if (err instanceof DeletionRefused) {
        for (const id of err.open) io.say(`still open in Stripe: ${id}`);
        if (err.open.length) io.say("Expire each one in Stripe (stripe checkout sessions expire <cs_id>), take a fresh listing and run delete again. Nothing was written.");
        for (const h of err.unlisted) io.say(`on the account's records, not in the listing: id hash ${h}...`);
        if (err.unlisted.length) {
          io.say("A payment on the record that the listing lacks usually means the listing is old or partial: take a fresh listing (every status, has_more false) and run delete again first. Nothing was written.");
          io.say(`Only if each one is known to come from outside this link (put on the record by hand), add: --unlisted-ok ${err.unlisted.join(",")}`);
        }
      }
      throw err;
    }
    if (!dry) io.lock.noteDelete(nowS());
    io.say(dry ? "dry run, nothing deleted" : `deleted, with the vote and idea under ${n} checkout id(s)`);
    for (const id of clearing) io.say(`a bank payment still clearing got a tombstone, so it will never be recorded: refund it in Stripe if it clears: ${id}`);
    if (!dry) io.say("Run delete again with a fresh listing after two minutes: it catches a payment written back meanwhile.");
  } else if (verb === "delete" && isCheckoutId(target)) {
    if (!dry) io.lock.noteDelete(nowS());
    await deleteByCheckoutId(kv, target);
    if (!dry) io.lock.noteDelete(nowS());
    io.say(dry ? "dry run, nothing deleted" : "deleted the vote and idea under that checkout id");
  } else if (verb === "ideas") {
    const dir = arg("--out");
    if (!dir) throw new Error("ideas needs --out DIR.");
    const ideas = await ideaRecords(kv, await paidHashes(kv));
    io.files.mkdir(dir);
    const names: string[] = [];
    for (const i of ideas) {
      const name = `${i.ref.replace("njt-idea:", "idea-")}.json`;
      io.files.writePrivate(io.files.join(dir, name), JSON.stringify(i));
      names.push(name);
    }
    io.say(`${ideas.length} idea(s) written to ${dir}, ${ideas.filter((i) => i.paid).length} matched to a confirmed payment`);
    for (const n of names) io.say(n);
  } else {
    console.error(USAGE);
    return 2;
  }
  return 0;
}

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
   * Disputed, the outcome not in the input: left exactly as it is. A key without Disputes Read (the studio's live key
   * today) can't expand the dispute, so every disputed live charge is counted here; one of these may be a lost dispute
   * still on a record.
   */
  disputeUnread: number;
  /** Paid, with a refund answer that contradicts itself or can't be read: left exactly as it is. Look at the checkout in Stripe. */
  refundUnread: number;
  full: boolean;
}

interface Fact {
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

async function classify(s: StripeCheckout, nowS: number): Promise<Fact> {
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

/**
 * The scheduled reconciler. `sessions` is every completed Checkout Session on the preorder's link, as Stripe's list gives
 * them with `expand[]=data.payment_intent.latest_charge` (one read per 100; add `.dispute` where the key may read disputes).
 * It compares them with the store's listings (the records' metadata carries their state and each payment's hash prefix,
 * so no record is read for this) and looks with sync's rules only at the checkouts where the two disagree: paid and not
 * held by its account's paid record, held by another account, or not standing and still on a record, a marker or a
 * pending record. With `full` it looks at every checkout (the weekly pass). A bank payment still clearing is never acted
 * on here, full or not: the webhook and the Worker settle it when it clears.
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
  const records = (list: { name: string; metadata?: unknown }[]) =>
    list.map((k) => {
      const m = (k.metadata ?? {}) as { s?: unknown; h?: unknown };
      return { fp: k.name.slice(PRO_PREFIX.length), paid: m.s === "paid", hs: String(m.h ?? "").split(",").filter(Boolean) };
    });
  const gone = new Set((await store.list(GONE_PREFIX)).map((k) => k.name.slice(GONE_PREFIX.length)));
  const marked = new Set((await store.list(OK_PREFIX)).map((k) => k.name.slice(OK_PREFIX.length)));
  const pending = new Set((await store.list(PENDING_PREFIX)).map((k) => String((k.metadata as { h?: unknown } | undefined)?.h ?? "")));
  const before = records(await store.list(PRO_PREFIX));
  const wanted = (f: Fact) => f.standing && !f.unread && f.fp !== null && !gone.has(f.h);

  let checked = 0;
  let refetched = 0;
  let repaired = 0;
  for (const [i, f] of facts.entries()) {
    if (f.clearing) continue;
    const holders = before.filter((r) => r.hs.includes(f.h16));
    const pendingDone = pending.has(f.h16);
    let differs: boolean;
    if (f.unread) differs = false; // sync would leave it as it is
    else if (wanted(f)) differs = !holders.some((r) => r.fp === f.fp && r.paid) || holders.some((r) => r.fp !== f.fp) || pendingDone;
    else if (f.standing && f.fp === null) differs = holders.some((r) => !r.paid) || pendingDone; // unlinked: a hand link on a paid record stays
    else if (f.standing) differs = holders.length > 0 || marked.has(f.h) || pendingDone; // deleted on request: sync takes it off what still holds it
    else differs = holders.length > 0 || marked.has(f.h) || pendingDone;
    if (!o.full && !differs) continue;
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

  // A hand-linked unlinked payment, or one whose dispute wasn't read, may stand on any paid record.
  const expected = new Set(facts.filter(wanted).map((f) => `${f.fp}:${f.h16}`));
  const anyAccount = new Set(facts.filter((f) => (f.standing && f.fp === null) || f.unread).map((f) => f.h16));
  const compare = (rs: ReturnType<typeof records>) => {
    const held = new Set(rs.filter((r) => r.paid).flatMap((r) => r.hs.map((h) => `${r.fp}:${h}`)));
    return {
      recorded: held.size,
      missing: facts.filter((f) => wanted(f) && !f.recent && !held.has(`${f.fp}:${f.h16}`)).length,
      extra: [...held].filter((p) => !expected.has(p) && !anyAccount.has(p.slice(p.indexOf(":") + 1))).length,
    };
  };
  const was = compare(before);
  // After a run that wrote, the store is listed again rather than trusting this run's own picture of it.
  const now = writes > 0 ? compare(records(await kv.list(PRO_PREFIX))) : was;
  return {
    sessions: facts.length,
    paid: expected.size,
    recorded: now.recorded,
    missingBefore: was.missing,
    extraBefore: was.extra,
    missing: now.missing,
    extra: now.extra,
    checked,
    refetched,
    repaired,
    unlinked: facts.filter((f) => f.standing && f.fp === null).length,
    deleted: facts.filter((f) => f.standing && !f.unread && f.fp !== null && gone.has(f.h)).length,
    recent: facts.filter((f) => wanted(f) && f.recent).length,
    clearing: facts.filter((f) => f.clearing).length,
    disputeUnread: facts.filter((f) => f.unread && !f.undecided).length,
    refundUnread: facts.filter((f) => f.undecided).length,
    full: !!o.full,
  };
}
