// Acceptance checks 10 to 14: staying signed in, Disconnect, read only, home screen, other calendars.
import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { APP_NAME, APP_SHORT_NAME } from "../../src/brand";
import { control, googleState, openToolbarMore, resetGoogle, signIn, TODAY, VIEWPORTS, waitForYear } from "./helpers";

test.beforeEach(resetGoogle);
test.use({ viewport: VIEWPORTS.laptop });

test("check 10 (closest automated stand-in): after the browser closes, a week later the year shows with no sign-in", async ({ browser }) => {
  const first = await browser.newContext();
  const page = await first.newPage();
  await signIn(page);
  const session = (await first.cookies()).find((c) => c.name === "__Host-njt_session")!;
  expect(session.httpOnly).toBe(true);
  expect(session.secure).toBe(true);
  expect(session.sameSite).toBe("Lax");
  // The cookie outlives a week by far (about 400 days, renewed while in use).
  expect(session.expires * 1000 - Date.now()).toBeGreaterThan(300 * 86_400_000);
  expect(await page.evaluate(() => document.cookie)).not.toContain("njt_session");
  const saved = await first.storageState();
  await first.close();

  // "Close the browser and come back a week later": a new browser context with only what the browser kept.
  const later = await browser.newContext({ storageState: saved });
  const again = await later.newPage();
  await again.clock.install({ time: new Date(TODAY.getTime() + 8 * 86_400_000) });
  await again.goto("/");
  await waitForYear(again);
  await expect(again.getByRole("link", { name: "Connect Google Calendar" })).toHaveCount(0);
  await expect(again.locator(".block").first()).toBeVisible();
  await later.close();
});

test("a new sign-in on a device another account left signed in never draws that account's cached year", async ({ page, context }) => {
  await signIn(page, "test@example.com");
  await expect(page.locator(".block").first()).toBeVisible();
  // The first person leaves without Disconnect, and the cookie goes (it expired, or was cleared): the cache stays.
  await context.clearCookies({ name: "__Host-njt_session" });
  // Hold every calendar request, so whatever shows after sign-in can only come from the device's cache.
  await page.route(/\/api\/(calendars|events|changes)/, () => {});
  await page.goto("/");
  await page.getByRole("link", { name: "Connect Google Calendar" }).click();
  await page.getByRole("button", { name: "Allow as other@example.com" }).click();
  await expect(page.locator(".row, .ph-month").first()).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(page.locator(".block")).toHaveCount(0);
  // The marker that asked for the empty start has left the address.
  await expect(page).toHaveURL(/^http:\/\/localhost:8787\/$/);
});

test("check 11: Disconnect revokes at Google, forgets the key and asks to connect again", async ({ page }) => {
  await signIn(page);
  await openToolbarMore(page);
  await page.getByRole("button", { name: "Disconnect" }).click();
  await page.getByRole("alertdialog", { name: "Disconnect" }).getByRole("button", { name: "Disconnect" }).click();
  await expect(page.getByRole("link", { name: "Connect Google Calendar" })).toBeVisible();
  const state = await googleState();
  expect(state.revocations).toBe(1);
  expect(state.grants.every((g: { revoked: boolean }) => g.revoked)).toBe(true);
  // The server no longer knows this browser, and this device's cache is empty.
  expect(await (await page.request.get("/api/session")).json()).toEqual({ connected: false });
  const cached = await page.evaluate(
    () =>
      new Promise<number>((ok) => {
        const r = indexedDB.open("notjust-today", 1);
        r.onsuccess = () => {
          const tx = r.result.transaction("calendars", "readonly").objectStore("calendars").count();
          tx.onsuccess = () => ok(tx.result);
        };
        r.onerror = () => ok(-1);
      }),
  );
  expect(cached).toBe(0);
  await page.reload();
  await expect(page.getByRole("link", { name: "Connect Google Calendar" })).toBeVisible();
});

test("check 11: if Google ends the connection, the app asks to connect again", async ({ page }) => {
  await signIn(page);
  await resetGoogle(); // as if access were removed in the Google account
  await page.clock.fastForward("05:05");
  await expect(page.getByText("The connection to Google Calendar has ended.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Connect Google Calendar" })).toBeVisible();
});

test("check 11: a key from another Google client ends the connection once, with no endless retry", async ({ page }) => {
  await signIn(page);
  await control("other-client", { status: 401, error: "unauthorized_client" });
  await page.clock.fastForward("05:05");
  await expect(page.getByText("The connection to Google Calendar has ended.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Connect Google Calendar" })).toBeVisible();
  await expect(page.getByText("Couldn't update")).toHaveCount(0);
  // Later refreshes find no session, so Google is not asked again.
  const asked = (await googleState()).refusedRefreshes;
  expect(asked).toBe(1);
  await page.clock.fastForward("30:00");
  await page.clock.fastForward("30:00");
  expect((await googleState()).refusedRefreshes).toBe(asked);
  expect(await (await page.request.get("/api/session")).json()).toEqual({ connected: false });
});

test("check 12: Google's permission screen lists only the two read-only permissions, and the app only reads", async ({ page }) => {
  await page.clock.install({ time: TODAY });
  await page.goto("/");
  await page.getByRole("link", { name: "Connect Google Calendar" }).click();
  const asked = (await googleState()).lastAuthRequest;
  expect(asked.scope.split(" ").sort()).toEqual([
    "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
    "https://www.googleapis.com/auth/calendar.events.readonly",
  ]);
  const listed = await page.locator("label").allTextContents();
  expect(listed.map((s) => s.trim())).toEqual(["See the list of Google calendars you're subscribed to", "View events on all your calendars"]);
  await page.getByRole("button", { name: "Allow as test@example.com" }).click();
  await waitForYear(page);
  await page.getByRole("button", { name: "Next year" }).click();
  await page.clock.fastForward("05:05");
  // Every call the app made to the Calendar API was a read.
  const calls = (await googleState()).apiCalls as { path: string }[];
  expect(calls.length).toBeGreaterThan(5);
  expect(calls.every((c) => /\/calendarList$|\/events$/.test(c.path))).toBe(true);
});

test("check 13 (closest automated stand-in): the app is installable to the home screen and opens standalone", async ({ page }) => {
  await signIn(page);
  const manifest = await (await page.request.get("/manifest.webmanifest")).json();
  expect(manifest).toMatchObject({ name: APP_NAME, short_name: APP_SHORT_NAME, display: "standalone", start_url: "/", scope: "/" });
  for (const icon of manifest.icons) {
    const res = await page.request.get(icon.src);
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toContain("image/png");
  }
  expect(manifest.icons.map((i: { sizes: string }) => i.sizes)).toEqual(expect.arrayContaining(["192x192", "512x512"]));
  await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute("href", "/icons/apple-touch-icon.png");
  await expect(page.locator('meta[name="apple-mobile-web-app-capable"]')).toHaveAttribute("content", "yes");
  // Chrome's own installability check.
  const cdp = await page.context().newCDPSession(page);
  const { installabilityErrors } = await cdp.send("Page.getInstallabilityErrors");
  expect(installabilityErrors).toEqual([]);
});

test("check 14: the page talks only to Year View's own server; the Google connection is one folder, and the handover shows where a new calendar plugs in", async ({ page }) => {
  const hosts = new Set<string>();
  page.on("request", (r) => {
    if (r.resourceType() !== "document") hosts.add(new URL(r.url()).host);
  });
  await signIn(page);
  await page.getByRole("button", { name: "Next year" }).click();
  await page.clock.fastForward("05:05");
  // Everything the page itself fetched came from Year View; only the sign-in page (a navigation) is Google's.
  expect([...hosts]).toEqual(["localhost:8787"]);
  const handover = readFileSync("docs/handover.md", "utf8");
  expect(handover).toMatch(/## Adding another calendar service/);
  expect(handover).toContain("src/server/providers.ts");
  expect(handover).toContain("src/sources/google/");
});
