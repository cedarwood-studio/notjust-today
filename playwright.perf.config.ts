// The performance and memory tests (tests/perf, docs/performance.md): the same Worker and stand-in
// Google as the browser tests, one worker, no retries (a retry would hide a leak).
import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

export default defineConfig({
  ...base,
  testDir: "tests/perf",
  testMatch: /.*\.perf\.ts$/,
  retries: 0,
  timeout: 45 * 60_000,
  reporter: [["list"]],
});
