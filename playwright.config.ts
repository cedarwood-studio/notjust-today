// Browser tests: one or more per acceptance check (tests/e2e/checkNN-*.spec.ts), run in Chromium
// against the real Worker under `wrangler dev`, with the stand-in Google from
// src/sources/google/fake.ts. `npm run test:e2e` builds and runs everything.
import { defineConfig, devices } from "@playwright/test";

const executablePath = process.env.CHROME || undefined;

export default defineConfig({
  testDir: "tests/e2e",
  globalSetup: "./tests/e2e/global-setup.ts",
  // One at a time: the tests share one stand-in Google, and a small machine runs them slowly.
  workers: 1,
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  timeout: 90_000,
  // Generous waits: small or shared machines run slowly, and CI machines vary.
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : [["list"]],
  use: {
    baseURL: "http://localhost:8787",
    timezoneId: "America/Los_Angeles",
    locale: "en-US",
    trace: "retain-on-failure",
    launchOptions: executablePath ? { executablePath } : {},
  },
  // Chromium by default; ENGINE=firefox runs the same tests in Firefox (npx playwright install firefox once first).
  projects: [
    process.env.ENGINE === "firefox"
      ? { name: "firefox", use: { ...devices["Desktop Firefox"], viewport: { width: 1440, height: 900 } } }
      : { name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
  ],
  webServer: [
    {
      // A fresh store and a fresh random key on every run.
      command:
        "npx vite build --logLevel warn && npx wrangler dev -c wrangler.test.jsonc --port 8787 --ip localhost --persist-to \"$(mktemp -d)\" --show-interactive-dev-session=false --var TOKEN_KEY:$(node -e \"process.stdout.write(require('crypto').randomBytes(32).toString('base64url'))\")",
      url: "http://localhost:8787/robots.txt",
      reuseExistingServer: false,
      timeout: 120_000,
      stdout: "ignore",
      stderr: "pipe",
    },
    {
      // The same Worker with the Pro preorder open (tests/e2e/pro-preorder.spec.ts). It serves the build the first
      // server makes, so it waits for that server before starting.
      command:
        "until curl -sf http://localhost:8787/robots.txt >/dev/null; do sleep 1; done; npx wrangler dev -c wrangler.test.jsonc --port 8788 --inspector-port 9230 --ip localhost --persist-to \"$(mktemp -d)\" --show-interactive-dev-session=false --var PRO_URL:https://buy.stripe.example/test_preorder --var PRO_LINK_ID:plink_E2eStandIn0123456789 --var STRIPE_READ_KEY:rk_test_e2eStandIn0123456789 --var STRIPE_TEST_BASE:http://localhost:8791 --var PRO_PRICE:\\$19 --var 'PRO_SHIPS_BY:February 2027' --var PRO_PREORDER:on --var ACCOUNT_KEY:$(node -e \"process.stdout.write(require('crypto').randomBytes(32).toString('base64url'))\") --var TOKEN_KEY:$(node -e \"process.stdout.write(require('crypto').randomBytes(32).toString('base64url'))\")",
      url: "http://localhost:8788/robots.txt",
      reuseExistingServer: false,
      timeout: 240_000,
      stdout: "ignore",
      stderr: "pipe",
    },
  ],
});
