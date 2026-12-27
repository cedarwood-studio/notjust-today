// Found in testing (2026-11-26): sign-in failed inside the app installed on an Android
// phone's home screen, and worked after signing in in Chrome itself. This installs the app
// with Chrome's own install command, opens it in its own standalone window, and signs in from there,
// through the stand-in Google on another origin (outside the app's scope) and back. It shows the
// app's side of the round trip in a standalone window on desktop Chrome; an Android phone hands the
// out-of-scope pages to its own browser UI, which only a phone can show (docs/handover.md).
import { chromium, expect, test } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetGoogle } from "./helpers";

test.beforeEach(resetGoogle);

const ORIGIN = "http://localhost:8787";

test("installed as an app: sign-in from the standalone window comes back into it, signed in", async () => {
  const dir = mkdtempSync(join(tmpdir(), "njt-app-"));
  const ctx = await chromium.launchPersistentContext(dir, {
    // Full Chromium in its new headless mode: the lighter headless shell has no app windows.
    ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: "chromium" }),
    headless: !process.env.HEADFUL,
    // A desktop session on Wayland (as on some Linux machines): Chrome needs to be told.
    args: process.env.HEADFUL && process.env.WAYLAND_DISPLAY ? ["--ozone-platform=wayland"] : [],
    viewport: { width: 1440, height: 900 },
  });
  try {
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto("/".replace(/^/, ORIGIN));
    await expect(page.getByRole("link", { name: "Connect Google Calendar" })).toBeVisible();
    const cdp = await ctx.browser()!.newBrowserCDPSession();
    const manifestId = `${ORIGIN}/`;
    try {
      await cdp.send("PWA.install" as never, { manifestId, installUrlOrBundleUrl: `${ORIGIN}/` } as never);
    } catch (err) {
      test.skip(true, `this Chrome cannot install apps here: ${String(err)}`);
    }
    // Open it in its own window, as an app added to a home screen or a desktop opens.
    await cdp.send("PWA.changeAppUserSettings" as never, { manifestId, displayMode: "standalone" } as never).catch(() => {});
    const opened = ctx.waitForEvent("page");
    await cdp.send("PWA.launch" as never, { manifestId } as never);
    const app = await opened;
    await app.waitForLoadState();
    expect(await app.evaluate(() => matchMedia("(display-mode: standalone)").matches)).toBe(true);

    // Sign in from inside the app window. The stand-in Google is another origin, outside the app's scope.
    await app.getByRole("link", { name: "Connect Google Calendar" }).click();
    await expect(app).toHaveURL(/127\.0\.0\.1:8790\/o\/oauth2\/v2\/auth/);
    await app.getByRole("button", { name: "Allow as test@example.com" }).click();
    await expect(app).toHaveURL(`${ORIGIN}/`);
    await expect(app.locator(".row").first()).toBeVisible();
    await expect(app.getByRole("link", { name: "Connect Google Calendar" })).toHaveCount(0);
    expect(await app.evaluate(() => matchMedia("(display-mode: standalone)").matches)).toBe(true);
  } finally {
    await ctx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
