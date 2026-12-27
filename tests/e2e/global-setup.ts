// Starts the stand-in Google for the browser tests, on localhost:8790, and the stand-in Stripe, on localhost:8791.
// Port 8789 is the switchable pass-through to the test Worker that offline.spec.ts starts (tests/support/proxy.ts).
import { createFakeGoogle } from "../../src/sources/google/fake";
import { createFakeStripe } from "../support/fake-stripe";
import { serve } from "../support/serve";

export default async function globalSetup() {
  const fake = createFakeGoogle({ redirectUris: ["http://localhost:8787/auth/callback", "http://localhost:8788/auth/callback", "http://localhost:8789/auth/callback"] });
  const server = await serve(fake.handle, 8790);
  const stripe = await serve(createFakeStripe().handle, 8791);
  return async () => {
    await new Promise((ok) => server.close(ok));
    await new Promise((ok) => stripe.close(ok));
  };
}
