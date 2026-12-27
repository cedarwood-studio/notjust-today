// Acceptance checks 5 to 8: which events show, calendars and colors, moving through years.
import { expect, test } from "@playwright/test";
import { block, pieces, resetGoogle, signIn, VIEWPORTS } from "./helpers";

test.beforeEach(resetGoogle);
test.use({ viewport: VIEWPORTS.large });

test("check 5: a one-hour meeting and 7 pm to 1 am stay off; exactly 24 hours shows", async ({ page }) => {
  await signIn(page);
  await expect(block(page, "Dentist")).toHaveCount(0); // Dec 3, 2 pm to 3 pm
  await expect(block(page, "Dinner with Alex")).toHaveCount(0); // Dec 4, 7 pm to Dec 5, 1 am
  await expect(block(page, "Hackathon")).toHaveCount(0); // 23 hours 59 minutes
  await expect(block(page, "Weekly planning")).toHaveCount(0); // a recurring one-hour meeting
  // Tuesday Dec 8, 9 am to Wednesday Dec 9, 9 am: exactly 24 hours.
  expect(await pieces(page, "On call")).toEqual([{ first: "2026-12-08", last: "2026-12-09", calendar: expect.stringMatching(/^work/) }]);
});

test("check 6: December 24 to 26 spans three days; a single all-day event needs the switch", async ({ page }) => {
  await signIn(page);
  expect(await pieces(page, "Christmas at Grandma's")).toEqual([{ first: "2026-12-24", last: "2026-12-26", calendar: expect.stringMatching(/^family/) }]);
  await expect(block(page, "Sam's birthday")).toHaveCount(0);
  await page.getByRole("switch", { name: "Single-day events" }).check({ force: true });
  expect(await pieces(page, "Sam's birthday")).toEqual([{ first: "2026-12-12", last: "2026-12-12", calendar: expect.stringMatching(/^family/) }]);
  await page.getByRole("switch", { name: "Single-day events" }).uncheck({ force: true });
  await expect(block(page, "Sam's birthday")).toHaveCount(0);
});

test("declined events are hidden", async ({ page }) => {
  await signIn(page);
  await page.getByRole("button", { name: "Next year" }).click();
  await expect(block(page, "Tahoe ski weekend")).toHaveCount(1);
  await expect(block(page, "Sales kickoff, Phoenix")).toHaveCount(0);
});

test("check 7: blocks are in their calendar's color; a calendar switches off and back on", async ({ page }) => {
  await signIn(page);
  const colors = { travel: "rgb(244, 81, 30)", family: "rgb(51, 182, 121)", school: "rgb(246, 191, 38)", work: "rgb(142, 36, 170)" };
  for (const [cal, rgb] of Object.entries(colors)) {
    const first = page.locator(`.block[data-calendar^="${cal}"]`).first();
    await expect(first).toHaveCSS("background-color", rgb);
  }
  const travel = page.locator('.block[data-calendar^="travel"]');
  const n = await travel.count();
  expect(n).toBeGreaterThan(2);
  await page.getByRole("button", { name: "Calendars" }).click();
  const menu = page.getByRole("dialog", { name: "Calendars" });
  const travelSwitch = menu.getByRole("switch", { name: "NJT test: Travel" });
  await menu.getByText("NJT test: Travel", { exact: true }).click();
  await expect(travelSwitch).not.toBeChecked();
  await expect(travel).toHaveCount(0);
  await expect(page.locator('.block[data-calendar^="family"]').first()).toBeVisible();
  // Kept on this device.
  await page.reload();
  await expect(page.locator(".block").first()).toBeVisible();
  await expect(travel).toHaveCount(0);
  await page.getByRole("button", { name: "Calendars" }).click();
  await page.getByRole("dialog", { name: "Calendars" }).getByText("NJT test: Travel", { exact: true }).click();
  await expect(travel).toHaveCount(n);
});

test("check 7 on the laptop: the Calendars menu switches calendars", async ({ browser }) => {
  const page = await (await browser.newContext({ viewport: VIEWPORTS.laptop })).newPage();
  await signIn(page);
  const school = page.locator('.block[data-calendar^="school"]');
  await expect(school.first()).toBeVisible();
  await page.getByRole("button", { name: "Calendars" }).click();
  await page.getByRole("dialog", { name: "Calendars" }).getByText("NJT test: Kids' school").click();
  await expect(school).toHaveCount(0);
  await page.getByRole("dialog", { name: "Calendars" }).getByText("NJT test: Kids' school").click();
  await expect(school.first()).toBeVisible();
});

test("check 8: arrows move a year; next twelve months starts this month; Dec 30 to Jan 2 shows on both years", async ({ page }) => {
  await signIn(page);
  const year = page.locator("h1.year");
  await expect(year).toHaveText("2026");
  expect(await pieces(page, "New Year's at the cabin")).toEqual([{ first: "2026-12-30", last: "2026-12-31", calendar: expect.stringMatching(/^travel/) }]);
  await page.getByRole("button", { name: "Next year" }).click();
  await expect(year).toHaveText("2027");
  await expect.poll(() => pieces(page, "New Year's at the cabin")).toContainEqual({ first: "2027-01-01", last: "2027-01-02", calendar: expect.stringMatching(/^travel/) });
  await page.getByRole("button", { name: "Previous year" }).click();
  await page.getByRole("button", { name: "Previous year" }).click();
  await expect(year).toHaveText("2025");
  await page.getByRole("button", { name: "Next 12 months" }).click();
  await expect(year).toHaveText("Nov 2026 to Oct 2027");
  const rows = await page.locator(".row").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")));
  expect(rows[0]).toBe("Nov 2026");
  expect(rows[11]).toBe("Oct 2027");
  // The cabin trip shows whole across the turn of the year here.
  await expect.poll(() => pieces(page, "New Year's at the cabin")).toEqual([
    { first: "2026-12-30", last: "2026-12-31", calendar: expect.stringMatching(/^travel/) },
    { first: "2027-01-01", last: "2027-01-02", calendar: expect.stringMatching(/^travel/) },
  ]);
});
