// POST /stripe/webhook: Stripe tells the Worker that a preorder's payment completed, cleared, failed, was refunded or that
// a dispute on it closed, within seconds and whether or not the buyer's browser comes back to the thanks page.
//
// The event is only a trigger. Its signature is checked before anything is parsed (checkSignature in stripe.ts, under the
// secret STRIPE_WEBHOOK_SECRET); then only its type, its mode and an id are read from it, and the one checkout it names
// is settled from Stripe's current answer (settle.ts). So a duplicate, a retry, an event days late or out of order writes
// the same thing as the first delivery, or nothing: there is no list of events already seen.
//
// Answers: 200 when the checkout is settled or the event isn't one to act on; 503 when the secret is missing, or Stripe or
// the store failed, so Stripe delivers it again later (for up to three days); 400 for a bad signature or body. No cookie
// is read or set, there is no same-origin check (Stripe isn't a browser), and the per-address limits don't apply: Stripe
// sends from shared addresses, and an unsigned request costs one HMAC and no store or Stripe call.
//
// Logs: `stripe.webhook` with the event type and an outcome word, nothing else (at error level when the answer is a 503,
// unconfigured included); a refused signature logs
// `stripe.webhook_refused` with a reason word, at most five lines a minute per Worker instance. Never an id, a
// fingerprint, an address or a body.

import type { Env } from "./env";
import { json, log, logThrottled, readBodyCapped } from "./http";
import { settle, type Outcome } from "./settle";
import { checkoutOfPayment, checkSignature, stripeSettings, type Fetch } from "./stripe";
import { isPaymentIntentId } from "./pro-account";
import { isCheckoutId } from "./poll";

/** A Checkout Session or Charge event is a few kilobytes. */
export const WEBHOOK_BODY_MAX = 256 * 1024;
/** The whole answer stays under this: Stripe holds the buyer's redirect while it waits on checkout.session.completed. */
export const WEBHOOK_DEADLINE_MS = 8000;

export const WEBHOOK_EVENTS = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "charge.refunded",
  "charge.dispute.closed",
] as const;
type EventType = (typeof WEBHOOK_EVENTS)[number];
const isEventType = (v: unknown): v is EventType => typeof v === "string" && (WEBHOOK_EVENTS as readonly string[]).includes(v);

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null);

const answer = (status: number, type: string, outcome: Outcome | "ignored" | "unconfigured" | "malformed") => {
  // A 503 is an error (Cloudflare's error detection, Workers Issues, sees only error lines): Stripe will retry, and if it
  // keeps failing a payment goes unrecorded until the sweep. A 400 is a stranger's or a bad body: info, as before.
  log(status >= 500 ? "error" : "info", "stripe.webhook", { type, outcome });
  return json({ received: status < 300 }, status, status === 503 ? { "retry-after": "60" } : {});
};

/** A refused delivery: one throttled line with a reason word (logThrottled in http.ts). */
const logRefused = (reason: string) => logThrottled(`stripe.webhook_refused ${reason}`, "warn", "stripe.webhook_refused", { reason });

export async function stripeWebhook(req: Request, env: Env, f: Fetch = fetch): Promise<Response> {
  if (req.method !== "POST") return json({ error: "bad_request", message: "Only POST is allowed here." }, 405, { allow: "POST" });
  const secret = typeof env.STRIPE_WEBHOOK_SECRET === "string" ? env.STRIPE_WEBHOOK_SECRET.trim() : "";
  // Fail closed: nothing can be trusted without the secret, and Stripe retries until it is set.
  if (!secret) {
    logThrottled("stripe.webhook unconfigured", "error", "stripe.webhook", { type: "unknown", outcome: "unconfigured" });
    return json({ received: false }, 503, { "retry-after": "60" });
  }
  const header = req.headers.get("stripe-signature");
  if (!header) {
    logRefused("no_signature");
    return json({ error: "bad_request", message: "No signature." }, 400);
  }
  const raw = await readBodyCapped(req, WEBHOOK_BODY_MAX);
  if (raw === null) {
    logRefused("too_large");
    return json({ error: "bad_request", message: "Too large." }, 413);
  }
  const check = await checkSignature(secret, header, raw, Math.floor(Date.now() / 1000));
  if (check !== "ok") {
    logRefused(check);
    return json({ error: "bad_request", message: "Bad signature." }, 400);
  }
  let event: Json | null;
  try {
    event = obj(JSON.parse(raw));
  } catch {
    event = null;
  }
  const data = obj(obj(event?.data)?.object);
  if (!event || typeof event.type !== "string" || typeof event.livemode !== "boolean" || !data) return answer(400, "unknown", "malformed");
  const type = event.type;
  if (!isEventType(type)) return answer(200, "other", "ignored");

  const stripe = stripeSettings(env);
  // Without the read key or the link nothing can be settled: Stripe tries again, and the event is acted on once they're set.
  if (!stripe || !stripe.key || !stripe.link) return answer(503, type, "unavailable");
  // A live key never acts on a test event, and a test key can't read a live one.
  if (event.livemode === stripe.test) return answer(200, type, "ignored");

  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), WEBHOOK_DEADLINE_MS);
  });
  const work = (async (): Promise<Outcome | "ignored"> => {
    let checkoutId: string;
    if (type.startsWith("checkout.session.")) {
      // Another product's checkout on the same Stripe account isn't this app's to settle.
      if (!isCheckoutId(data.id) || data.payment_link !== stripe.link) return "ignored";
      checkoutId = data.id;
    } else {
      // A Charge (refunded) or a Dispute (closed) names the payment; its Checkout Session is looked up from Stripe.
      const pi = data.payment_intent;
      if (!isPaymentIntentId(pi)) return "ignored";
      const found = await checkoutOfPayment(stripe, pi, f);
      if (found.kind === "unavailable") return "unavailable";
      if (found.kind === "none") return "ignored";
      checkoutId = found.id;
    }
    return (await settle(env, stripe, checkoutId, f)).outcome;
  })().catch(() => "unavailable" as const);
  const outcome = await Promise.race([work, late]);
  clearTimeout(timer);
  if (outcome === "late" || outcome === "unavailable") return answer(503, type, "unavailable");
  return answer(200, type, outcome);
}
