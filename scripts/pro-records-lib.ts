// The logic of the admin command scripts/pro-records.ts, with every outside call passed in so a test can run it
// without the network: `run` calls wrangler, `files` reads and writes local files, `say` prints.
// The one rule that matters here: a read that fails is never "no record". Only Cloudflare's own 404 for the key means
// the key does not exist; every other failure throws, and the command stops before it writes anything.
import { readFileSync } from "node:fs";
import { ideaRecords } from "../src/server/idea.ts";
import { DELETE_SETTLE_S, type Lock } from "./pro-records-lock.ts";
import { isCheckoutId } from "../src/server/poll.ts";
import { HOLD_KEY, HOLD_TTL_S, HOLD_WAIT_S, reconcile } from "../src/server/reconcile.ts";
import { deleteAccountData, deleteByCheckoutId, DeletionRefused, isFingerprint, listedOnce, paidHashes, PENDING_PREFIX, PRO_PREFIX, refusal, stillClearing, syncCheckout, type AdminKV, type StripeCheckout } from "../src/server/pro-account.ts";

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
  /** Waits this many milliseconds: a deletion's wait after it holds the Worker's sweep (HOLD_WAIT_S). Real time when not given. */
  sleep?: (ms: number) => Promise<void>;
}

/** reconcile's exit code when it found the store and Stripe disagreeing (repaired or not): not a failure, a finding to look at. */
export const MISMATCH_EXIT = 3;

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

/**
 * Holds the Worker's scheduled sweep (src/server/sweep.ts) for a deletion request: writes `sweep:hold`, then waits
 * HOLD_WAIT_S so that a sweep repair that read the hold as absent (the store's caches) has finished before the deletion
 * reads or writes anything. A sweep that sees the hold repairs nothing, so it can't write a deleted payment back.
 */
async function holdSweep(kv: AdminKV, io: Io): Promise<void> {
  await kv.put(HOLD_KEY, "1", { expirationTtl: HOLD_TTL_S });
  io.say(`Holding the Worker's sweep, then waiting ${HOLD_WAIT_S} seconds before deleting.`);
  await (io.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(HOLD_WAIT_S * 1000);
}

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
    // Anything missing or extra, before or after, is something the webhook and the Worker missed: a scheduler that runs
    // this treats the exit code as the alarm (1 a failure, 3 a finding).
    if (r.missingBefore || r.extraBefore || r.missing || r.extra) return MISMATCH_EXIT;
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
        // Noted after the hold's wait, before the first deletion, as well as after the last write: a run that starts while
        // this one deletes also waits. A request refused before it wrote anything isn't noted, and doesn't hold the sweep.
        beforeWrite: async () => {
          if (dry) return;
          await holdSweep(kv, io);
          io.lock.noteDelete(nowS());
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
    if (!dry) {
      io.lock.noteDelete(nowS());
      // The hold again, so it lasts its full time after the last write however long the deletion took.
      await kv.put(HOLD_KEY, "1", { expirationTtl: HOLD_TTL_S });
    }
    io.say(dry ? "dry run, nothing deleted" : `deleted, with the vote and idea under ${n} checkout id(s)`);
    for (const id of clearing) io.say(`a bank payment still clearing got a tombstone, so it will never be recorded: refund it in Stripe if it clears: ${id}`);
    if (!dry) io.say("Run delete again with a fresh listing after two minutes: it catches a payment written back meanwhile.");
  } else if (verb === "delete" && isCheckoutId(target)) {
    if (!dry) await holdSweep(kv, io);
    if (!dry) io.lock.noteDelete(nowS());
    await deleteByCheckoutId(kv, target);
    if (!dry) {
      io.lock.noteDelete(nowS());
      await kv.put(HOLD_KEY, "1", { expirationTtl: HOLD_TTL_S });
    }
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

// The comparison and the reconciler live in src/server/reconcile.ts, shared with the Worker's scheduled sweep.
export { RECENT_S, reconcile, type Reconciliation } from "../src/server/reconcile.ts";
