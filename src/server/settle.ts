// One preorder checkout, brought in line with what Stripe says about it now. Every writer of the preorder's records that
// works from Stripe calls this: the webhook (src/server/webhook.ts), the thanks page and the check of a bank payment still
// clearing (src/server/index.ts). It never applies what an event or a browser says: it reads the Checkout Session from
// Stripe (verifyCheckout, with every rule there: this app's Payment Link, payment mode, the key's mode, refunds and lost
// disputes, a fingerprint as `client_reference_id`) and writes only what that answer calls for, so running it twice, late,
// or out of order with another caller ends in the same records. Writes that change nothing are skipped (pro-account.ts).
//
//   paid           the account's `pro:` record holds the payment, its marker exists, a pending record for it is gone;
//                  for a checkout deleted on request (its tombstone, `gone:`) nothing is written, and the payment comes
//                  off a record that holds it anyway, with its vote, idea and marker ("tombstoned")
//   pending        the account's `pend:` record names this checkout (not for a tombstoned one, nor with no account reference)
//   failed         a pending record for this checkout is gone (the bank payment failed, or the checkout expired)
//   reversed       refunded or its dispute lost: the payment comes off the account's record with its vote, idea and marker,
//                  and a pending record for it is gone ("removed"; "nothing" when there was nothing to take off)
//   unlinked       paid with no account reference: nothing is written, one log line (pro.paid_unlinked)
//   not a preorder another link, another mode, not paid, no such checkout: nothing is written
//   unavailable    Stripe couldn't be asked or didn't say: nothing is written or removed
//
// A write the store refuses or fails (src/server/store.ts) ends it with "unavailable" and Stripe's verdict, whatever was
// done before being right on its own: the caller answers "try again", and a caller that only shows a page can still act on
// what Stripe said. A failed read throws.
// A record is only ever under the fingerprint Stripe holds for the checkout, which never changes after checkout, so there
// is no other account's record to look through here. (An old unverified claim under another account, written by a copy that
// ran without a Stripe key, is the admin command's `sync` to clear.)

import type { Env } from "./env";
import { logThrottled } from "./http";
import { dropPending, recordPayment, removePayment, writePending, type ProRecord } from "./pro-account";
import { StoreWriteError } from "./store";
import { verifyCheckout, type Fetch, type StripeSettings, type Verdict } from "./stripe";

export type Outcome = "recorded" | "removed" | "pending" | "pending_failed" | "unlinked" | "tombstoned" | "nothing" | "unavailable";

export interface Settlement {
  outcome: Outcome;
  /** What Stripe said, for a caller that shows a page. */
  verdict: Verdict;
  /** For a paid checkout, the account's record as it now stands; otherwise null. */
  record: ProRecord | null;
}

export async function settle(env: Env, s: StripeSettings, checkoutId: string, f: Fetch = fetch): Promise<Settlement> {
  const verdict = await verifyCheckout(s, checkoutId, f);
  try {
    return await apply(env, verdict, checkoutId);
  } catch (err) {
    if (err instanceof StoreWriteError) return { outcome: "unavailable", verdict, record: null };
    throw err;
  }
}

async function apply(env: Env, verdict: Verdict, checkoutId: string): Promise<Settlement> {
  const nowS = Math.floor(Date.now() / 1000);
  const done = (outcome: Outcome, record: ProRecord | null = null): Settlement => ({ outcome, verdict, record });
  switch (verdict.kind) {
    case "paid": {
      const r = await recordPayment(env, verdict, nowS);
      // Deleted on request: a record that holds it anyway (written back by a writer whose read of the tombstone was
      // stale, "Known races" in docs/handover.md) loses it here, with its vote, idea and marker, as a refund would.
      if (!r) await removePayment(env, verdict.fp, verdict.h);
      // Cleared, so a pending record for it is done with, recorded or not.
      await dropPending(env, verdict.fp, checkoutId);
      if (!r) return done("tombstoned");
      return done(r.wrote ? "recorded" : "nothing", r.record);
    }
    case "pending": {
      if (!verdict.fp) return done("nothing");
      const w = await writePending(env, verdict.fp, checkoutId, verdict.m, nowS);
      return done(w === "gone" ? "tombstoned" : "pending");
    }
    case "failed":
      if (verdict.fp) await dropPending(env, verdict.fp, checkoutId);
      return done("pending_failed");
    case "reversed": {
      // "removed" only when something was: a refund of an unlinked payment, or a completion arriving after its refund, is "nothing".
      if (!verdict.fp) return done("nothing");
      const took = await removePayment(env, verdict.fp, verdict.h);
      const dropped = await dropPending(env, verdict.fp, checkoutId);
      return done(took || dropped ? "removed" : "nothing");
    }
    case "unlinked":
      // Real money linked to no account: each one is a buyer to refund and to buy again from inside the app.
      // Error level, so Cloudflare's error detection (Workers Issues) raises it: a person has to act on each one.
      // Throttled per checkout (the key stays in memory, never in the line), so a buyer reloading the page can't repeat
      // it without end and one checkout can't hide another's.
      logThrottled(`pro.paid_unlinked ${checkoutId}`, "error", "pro.paid_unlinked", { status: 200 });
      return done("unlinked");
    case "not_a_preorder":
      return done("nothing");
    case "unavailable":
      return done("unavailable");
  }
}
