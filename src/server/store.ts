// The store's one-write-a-second-per-key limit, handled in one place. Cloudflare's KV refuses a second write (or
// delete) to the same key within a second with a 429, and can fail a write for other passing reasons. Two things here:
//   - converged(): a writer that may race another (the webhook and the thanks page, two tabs, a double submit) reads the
//     key back after a failed write and carries on when the store already shows what it meant to write;
//   - guardStore(): every other failed write becomes a StoreWriteError, which the Worker answers with "try again in a
//     minute" (503), never "Something went wrong". Every writer converges when it runs again, so nothing is half-done.

import type { KV, KVListing } from "./env";

/** A write or delete the store refused or failed. Carries no key and no value. */
export class StoreWriteError extends Error {
  override name = "StoreWriteError";
  constructor() {
    super("The store refused or failed a write.");
  }
}

/**
 * Runs a store write; on any failure reads back and counts the write as done when `holds` says the store already shows
 * what it meant to write. Otherwise the error goes on.
 */
export async function converged(write: () => Promise<void>, holds: () => Promise<boolean>): Promise<void> {
  try {
    await write();
  } catch (err) {
    if (!(await holds())) throw err;
  }
}

/** The store, with every failed write or delete turned into a StoreWriteError. Reads and listings are passed through as they are. */
export function guardStore(kv: KV): KV & Partial<KVListing> {
  return {
    get: (key) => kv.get(key),
    // The binding's listing, when it has one (the sweep's), passed through as it is. Looked up only when asked for.
    get list() {
      const l = (kv as KV & Partial<KVListing>).list;
      return typeof l === "function" ? (opts: Parameters<KVListing["list"]>[0]) => l.call(kv, opts) : undefined;
    },
    async put(key, value, opts) {
      try {
        await kv.put(key, value, opts);
      } catch {
        throw new StoreWriteError();
      }
    },
    async delete(key) {
      try {
        await kv.delete(key);
      } catch {
        throw new StoreWriteError();
      }
    },
  };
}
