// Acceptance checks 4 and 9: the year keeps up with changes made in Google Calendar,
// on its own every five minutes and when you come back to the window.
import { expect, test } from "@playwright/test";
import { block, control, pieces, resetGoogle, signIn, VIEWPORTS } from "./helpers";

test.beforeEach(resetGoogle);
test.use({ viewport: VIEWPORTS.laptop });

test("check 4: a Friday 6 pm to Monday 9 am trip appears as one block, moves and disappears within five minutes", async ({ page }) => {
  await signIn(page);
  const updated = page.locator(".updated");
  const title = "Check 4 trip";
  await expect(block(page, title)).toHaveCount(0);

  // Entered in Google Calendar while the app is open: Friday Dec 11, 6 pm, to Monday Dec 14, 9 am.
  await control("add", { calendar: "travel", title, start: "2026-12-11T18:00", end: "2026-12-14T09:00" });
  await page.clock.fastForward("04:00");
  await expect(updated).toHaveText("Updated 4 min ago");
  await expect(block(page, title)).toHaveCount(0);
  await page.clock.fastForward("01:05");
  await expect(block(page, title)).toHaveCount(1);
  await expect(updated).toHaveText("Updated just now");
  expect(await pieces(page, title)).toEqual([{ first: "2026-12-11", last: "2026-12-14", calendar: expect.stringMatching(/^travel/) }]);
  // One block that starts on Friday's cell and ends on Monday's.
  const b = await block(page, title).boundingBox();
  const fri = await page.locator('.cell[data-date="2026-12-11"]').boundingBox();
  const mon = await page.locator('.cell[data-date="2026-12-14"]').boundingBox();
  expect(b!.x).toBeGreaterThanOrEqual(fri!.x - 1);
  expect(b!.x).toBeLessThan(fri!.x + fri!.width / 2);
  expect(b!.x + b!.width).toBeLessThanOrEqual(mon!.x + mon!.width + 1);
  expect(b!.x + b!.width).toBeGreaterThan(mon!.x + mon!.width / 2);

  // Moved a week later in Google Calendar.
  await control("move", { title, days: 7 });
  await page.clock.fastForward("05:05");
  await expect.poll(() => pieces(page, title)).toEqual([{ first: "2026-12-18", last: "2026-12-21", calendar: expect.stringMatching(/^travel/) }]);

  // Deleted in Google Calendar.
  await control("delete", { title });
  await page.clock.fastForward("05:05");
  await expect(block(page, title)).toHaveCount(0);
  await expect(updated).toHaveText("Updated just now");
});

test("check 9: a change shows within a few seconds of coming back to the window", async ({ page }) => {
  await signIn(page);
  const title = "Check 9 weekend";
  await control("add", { calendar: "family", title, start: "2027-01-08T18:00", end: "2027-01-11T09:00" });
  await page.getByRole("button", { name: "Next year" }).click();
  await expect(block(page, title)).toHaveCount(0);
  await page.clock.fastForward("00:30");
  // Switch away from the app, then back.
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(block(page, title)).toHaveCount(1, { timeout: 3000 });
});

test("check 9: focusing the window also refreshes", async ({ page }) => {
  await signIn(page);
  const title = "Check 9 focus trip";
  await control("add", { calendar: "travel", title, start: "2026-12-04T18:00", end: "2026-12-07T09:00" });
  await page.clock.fastForward("00:30");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(block(page, title)).toHaveCount(1, { timeout: 3000 });
});
