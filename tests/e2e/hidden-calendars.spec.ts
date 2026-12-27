// Found in testing (2026-11-26): a calendar switched off was still synced. The holiday
// calendar, which needs a full read every time, was the one it showed on. Switched-off calendars are now not
// asked anything; switching one back on shows what is held at once and catches it up in the background.
import { expect, test, type Page } from "@playwright/test";
import { HOLIDAY_CALENDAR_ID } from "../fixtures/calendar";
import { block, control, openToolbarMore, resetGoogle, signIn, VIEWPORTS } from "./helpers";

test.beforeEach(resetGoogle);
test.use({ viewport: VIEWPORTS.laptop });

function apiCalendars(page: Page): (string | null)[] {
  const seen: (string | null)[] = [];
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.pathname === "/api/events" || u.pathname === "/api/changes") seen.push(u.searchParams.get("calendar"));
  });
  return seen;
}

test("a calendar switched off gets no requests on refresh, on coming back, or on a year change; on again, it shows at once", async ({ page }) => {
  await signIn(page);
  await openToolbarMore(page);
  await page.locator(".inline-switch", { hasText: "Single-day events" }).click(); // single-day events on: the holidays are single all-day events
  await expect(block(page, "Thanksgiving Day")).toHaveCount(1);
  const menu = page.getByRole("dialog", { name: "Calendars" });
  await page.getByRole("button", { name: "Calendars" }).click();
  await menu.getByText("Holidays in United States").click();
  await expect(block(page, "Thanksgiving Day")).toHaveCount(0);
  await page.keyboard.press("Escape");

  const asked = apiCalendars(page);
  // Three timer refreshes, a return to the window, and a year change inside and beyond what is held.
  for (let i = 0; i < 3; i++) {
    const n = asked.length;
    await page.clock.fastForward("05:05");
    await expect.poll(() => asked.length).toBeGreaterThan(n);
    await expect(page.locator(".updated")).toHaveText("Updated just now");
    await page.waitForTimeout(300); // the rest of this refresh's calendars
  }
  await page.clock.fastForward("00:30");
  const n = asked.length;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => asked.length).toBeGreaterThan(n);
  for (const y of ["2027", "2028", "2029"]) {
    await page.getByRole("button", { name: "Next year" }).click();
    await expect(page.locator(".year")).toHaveText(y);
  }
  await expect(page.locator(".updated")).toHaveText(/Updated/);
  for (let i = 0; i < 3; i++) await page.getByRole("button", { name: "Previous year" }).click();
  await expect(page.locator(".year")).toHaveText("2026");
  await page.waitForTimeout(500);
  expect(asked.length).toBeGreaterThan(0);
  expect(asked.filter((c) => c === HOLIDAY_CALENDAR_ID)).toEqual([]);

  // Back on: what was held draws at once, before any answer arrives, and only this calendar is asked.
  await control("delay", { ms: 3000 });
  const before = asked.length;
  await page.getByRole("button", { name: "Calendars" }).click();
  await menu.getByText("Holidays in United States").click();
  await expect(block(page, "Thanksgiving Day")).toHaveCount(1, { timeout: 1000 });
  await expect.poll(() => asked.length).toBeGreaterThan(before);
  await expect(page.locator(".updated")).toHaveText(/Updated/, { timeout: 15_000 });
  expect(new Set(asked.slice(before))).toEqual(new Set([HOLIDAY_CALENDAR_ID]));
  await control("delay", { ms: 0 });
});

test("the connect screen notices a sign-in finished in another window of the same browser", async ({ browser }) => {
  // An app on the home screen can hand Google's pages to a browser tab; the sign-in then finishes there, and the
  // session cookie it sets belongs to this app too. Coming back to the app must show the year without a reload.
  const ctx = await browser.newContext({ viewport: VIEWPORTS.laptop });
  const app = await ctx.newPage();
  await app.goto("/");
  await expect(app.getByRole("link", { name: "Connect Google Calendar" })).toBeVisible();
  const tab = await ctx.newPage();
  await signIn(tab);
  await tab.close();
  await app.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(app.locator(".row").first()).toBeVisible({ timeout: 5000 });
  await expect(app.getByRole("link", { name: "Connect Google Calendar" })).toHaveCount(0);
  await ctx.close();
});
