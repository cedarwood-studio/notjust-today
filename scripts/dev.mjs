// Runs the app on this machine with no accounts: the real Worker under `wrangler dev`, signed in against the
// stand-in Google the browser tests use (src/sources/google/fake.ts), with its made-up calendars.
// Usage: npm run dev, then open http://localhost:8787 and press "Connect Google Calendar".
// Ctrl+C stops both. Nothing is sent to Google, Cloudflare or Stripe.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createVite } from "vite";

const PORT = Number(process.env.PORT ?? 8787);
if (PORT !== 8787) throw new Error("The stand-in Google accepts only http://localhost:8787/auth/callback; leave PORT unset.");

// Load the stand-in Google's TypeScript through Vite, without a build step.
const vite = await createVite({ configFile: false, logLevel: "error", server: { middlewareMode: true, hmr: false }, appType: "custom" });
const { createFakeGoogle } = await vite.ssrLoadModule("/src/sources/google/fake.ts");
const { serve } = await vite.ssrLoadModule("/tests/support/serve.ts");
const fake = createFakeGoogle({ redirectUris: [`http://localhost:${PORT}/auth/callback`] });
const google = await serve(fake.handle, 8790);
await vite.close();

const run = (cmd, args) => spawn(cmd, args, { stdio: "inherit" });
const build = run("npx", ["vite", "build", "--logLevel", "warn"]);
const built = await new Promise((ok) => build.on("exit", ok));
if (built !== 0) {
  google.close();
  process.exit(built ?? 1);
}

const worker = run("npx", [
  "wrangler", "dev", "-c", "wrangler.test.jsonc", "--port", String(PORT), "--ip", "localhost",
  "--persist-to", mkdtempSync(join(tmpdir(), "notjust-today-dev-")),
  "--show-interactive-dev-session=false",
  "--var", `TOKEN_KEY:${randomBytes(32).toString("base64url")}`,
]);
console.log(`\nNot Just Today: http://localhost:${PORT} (stand-in Google on http://127.0.0.1:8790). Ctrl+C stops it.\n`);

const stop = () => {
  worker.kill("SIGTERM");
  google.close();
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
worker.on("exit", (code) => {
  google.close();
  process.exit(code ?? 0);
});
