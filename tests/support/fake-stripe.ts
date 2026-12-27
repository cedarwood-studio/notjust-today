// A stand-in for the few Stripe reads the Pro preorder makes (src/server/stripe.ts), for the browser tests. The Worker
// is pointed at it with STRIPE_TEST_BASE (a local address only). Any checkout reference answers as a paid preorder from
// the stand-in Payment Link, for the account code registered for it with POST /register, or for a fixed one.
export const FAKE_LINK = "plink_E2eStandIn0123456789";
export const FAKE_KEY = "rk_test_e2eStandIn0123456789";
/** The account code a reference answers with when none was registered for it (43 base64url characters). */
export const FAKE_REF = "A".repeat(43);
const PI = "pi_E2eStandIn000000001";

export function createFakeStripe() {
  const refs = new Map<string, string>();
  const charge = { id: "ch_E2eStandIn000000001", object: "charge", refunded: false, amount: 1900, amount_refunded: 0, disputed: false };
  async function handle(req: Request): Promise<Response> {
    const u = new URL(req.url);
    if (req.method === "POST" && u.pathname === "/register") {
      const { id, ref } = (await req.json()) as { id: string; ref: string };
      refs.set(id, ref);
      return Response.json({ ok: true });
    }
    if (req.headers.get("authorization") !== `Bearer ${FAKE_KEY}`) return Response.json({ error: { message: "Invalid API Key provided" } }, { status: 401 });
    const s = /^\/v1\/checkout\/sessions\/(.+)$/.exec(u.pathname);
    if (s) {
      const id = decodeURIComponent(s[1]);
      return Response.json({
        id,
        object: "checkout.session",
        livemode: id.startsWith("cs_live_"),
        mode: "payment",
        status: "complete",
        payment_status: "paid",
        payment_link: FAKE_LINK,
        client_reference_id: refs.get(id) ?? FAKE_REF,
        payment_intent: { id: PI, object: "payment_intent", status: "succeeded", latest_charge: charge },
      });
    }
    if (u.pathname === `/v1/payment_intents/${PI}`) return Response.json({ id: PI, object: "payment_intent", status: "succeeded", latest_charge: charge });
    return Response.json({ error: { code: "resource_missing" } }, { status: 404 });
  }
  return { handle };
}
