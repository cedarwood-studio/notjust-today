// Moving between years, from a report in testing (2026-11-26): a year change re-asked every calendar and
// flashed blank for seconds; Google's holiday calendar answered 410 on the same cursor over and over.
import { expect, test, type Page } from "@playwright/test";
import { block, control, resetGoogle, signIn, VIEWPORTS } from "./helpers";

test.beforeEach(resetGoogle);
test.use({ viewport: VIEWPORTS.laptop });

interface Api {
  path: string;
  calendar: string | null;
  from: string | null;
  cursor: string | null;
}

/** Every /api request the page makes from now on, with the calendar id decoded the way the server reads it. */
function watchApi(page: Page): Api[] {
  const seen: Api[] = [];
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith("/api/")) seen.push({ path: u.pathname, calendar: u.searchParams.get("calendar"), from: u.searchParams.get("from"), cursor: u.searchParams.get("cursor") });
  });
  return seen;
}

test("a year change inside what is loaded asks nothing and never shows a blank year", async ({ page }) => {
  await signIn(page);
  await expect(block(page, "Tahoe ski weekend")).toHaveCount(0);
  const api = watchApi(page);
  // Counts the drawn blocks at every change to the page, from now on.
  await page.evaluate(() => {
    const w = window as unknown as { __counts: number[] };
    w.__counts = [];
    new MutationObserver(() => w.__counts.push(document.querySelectorAll(".block").length)).observe(document.body, { childList: true, subtree: true });
  });
  await page.getByRole("button", { name: "Next year" }).click();
  await expect(page.locator(".year")).toHaveText("2027");
  await expect(block(page, "Tahoe ski weekend")).toHaveCount(1);
  await page.waitForTimeout(1500);
  const counts = await page.evaluate(() => (window as unknown as { __counts: number[] }).__counts);
  expect(counts.length).toBeGreaterThan(0);
  expect(Math.min(...counts)).toBeGreaterThan(0);
  // And back, which is inside the window too.
  await page.getByRole("button", { name: "Previous year" }).click();
  await expect(page.locator(".year")).toHaveText("2026");
  await page.waitForTimeout(1000);
  expect(api).toEqual([]);
});

test("a year outside what is loaded draws the year at once with a quiet note, then fetches only the missing range", async ({ page }) => {
  await signIn(page);
  await page.getByRole("button", { name: "Next year" }).click();
  await expect(page.locator(".year")).toHaveText("2027");
  const api = watchApi(page);
  await control("delay", { ms: 2500 });
  await page.getByRole("button", { name: "Next year" }).click();
  await expect(page.locator(".year")).toHaveText("2028");
  // The grid is there straight away: twelve months, with their days.
  await expect(page.locator(".row")).toHaveCount(12);
  expect(await page.locator(".cell").count()).toBeGreaterThan(300);
  await page.clock.fastForward(400);
  await expect(page.locator(".updated")).toHaveText("Loading events");
  await expect(page.locator(".updated")).toHaveText("Updated just now", { timeout: 20_000 });
  expect(api.filter((a) => a.path === "/api/changes")).toEqual([]);
  expect(api.filter((a) => a.path === "/api/calendars")).toEqual([]);
  const loads = api.filter((a) => a.path === "/api/events");
  expect(new Set(loads.map((a) => a.calendar)).size).toBe(7);
  // Only the range after what was held: nothing is read again from before 2028.
  for (const l of loads) expect(l.from! >= "2028-01-01").toBe(true);
});

test("Google's holiday calendar, which refuses every cursor, is not asked again and again", async ({ page }) => {
  const api = watchApi(page);
  await signIn(page);
  const holiday = "en.usa#holiday@group.v.calendar.google.com";
  for (let i = 0; i < 3; i++) {
    await page.clock.fastForward("05:05");
    await expect(page.locator(".updated")).toHaveText("Updated just now");
  }
  const mine = api.filter((a) => a.calendar === holiday);
  // One refused ask to learn it, and a full read each time after; never the same cursor twice.
  const asks = mine.filter((a) => a.path === "/api/changes");
  expect(asks).toHaveLength(1);
  expect(new Set(asks.map((a) => a.cursor)).size).toBe(1);
  expect(mine.filter((a) => a.path === "/api/events").length).toBeLessThanOrEqual(4);
  // The calendar still shows: its all-day holidays appear with the single-day switch.
  await page.getByRole("button", { name: "Calendars" }).click();
  await expect(page.getByText("Holidays in United States")).toBeVisible();
  await expect(page.locator(".updated")).not.toHaveText(/Couldn't/);
});

test("the page's HTML loads scripts from this address only", async ({ request }) => {
  // The app's page goes to a browser that holds a session cookie; without one, "/" is the home page, which has no script.
  const home = await (await request.get("/")).text();
  expect(home).not.toMatch(/cloudflareinsights|beacon\.min\.js/);
  expect([...home.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)].map((m) => m[1])).toEqual(["/home.js"]);
  const html = await (await request.get("/", { headers: { cookie: "__Host-njt_session=any" } })).text();
  const srcs = [...html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)].map((m) => m[1]);
  expect(srcs.length).toBeGreaterThan(0);
  for (const s of srcs) expect(s.startsWith("/")).toBe(true);
  expect(html).not.toMatch(/cloudflareinsights|beacon\.min\.js/);
});
