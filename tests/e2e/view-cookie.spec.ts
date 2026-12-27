// The year view (calendar year or next 12 months) survives a reload through a small cookie.
import { expect, test } from "@playwright/test";
import { resetGoogle, signIn, VIEWPORTS } from "./helpers";

test.beforeEach(resetGoogle);
test.use({ viewport: VIEWPORTS.large });

const NAME = "__Host-njt_view";
const viewCookie = async (page: import("@playwright/test").Page) => (await page.context().cookies()).find((c) => c.name === NAME);

test("view cookie: defaults to the calendar year with no cookie", async ({ page }) => {
  await signIn(page);
  await expect(page.locator("h1.year")).toHaveText("2026");
  expect(await viewCookie(page)).toBeUndefined();
});

test("view cookie: next 12 months and calendar year each survive a reload", async ({ page }) => {
  await signIn(page);
  await page.getByRole("button", { name: "Next 12 months" }).click();
  await expect(page.locator("h1.year")).toHaveText("Nov 2026 to Oct 2027");
  const c = await viewCookie(page);
  expect(c).toMatchObject({ value: "next12", path: "/", secure: true, httpOnly: false, sameSite: "Lax" });
  expect(c!.expires - Date.now() / 1000).toBeGreaterThan(364 * 86400);
  await page.reload();
  await expect(page.locator("h1.year")).toHaveText("Nov 2026 to Oct 2027");
  await page.getByRole("button", { name: "Calendar year" }).click();
  await expect(page.locator("h1.year")).toHaveText("2026");
  expect((await viewCookie(page))?.value).toBe("year");
  await page.reload();
  await expect(page.locator("h1.year")).toHaveText("2026");
});

test("view cookie: a garbage value falls back to the calendar year", async ({ page }) => {
  await signIn(page);
  await page.context().addCookies([{ name: NAME, value: "garbage", domain: "localhost", path: "/", secure: true }]);
  await page.reload();
  await expect(page.locator("h1.year")).toHaveText("2026");
});
