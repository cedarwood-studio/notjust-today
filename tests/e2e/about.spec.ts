// The About panel and the studio's wordmark. About opens from the More menu on a computer (a modal) and from the More
// sheet on the phone (a sheet): focus moves into it and stays there, Escape or Done closes it, and focus goes back to the
// More button. The wordmark sits in the computer toolbar's free space and hides where that space is too narrow for it,
// so it never puts the toolbar on two lines; the phone shows it only in About.
import { expect, test, type Page } from "@playwright/test";
import { resetGoogle, signIn, VIEWPORTS } from "./helpers";

test.beforeEach(resetGoogle);

const more = (page: Page) => page.getByRole("button", { name: "More", exact: true });
const about = (page: Page) => page.getByRole("dialog", { name: "About Not Just Today" });

/** A link that opens the studio's site or the source in a new tab, without handing that tab this page. */
async function outLink(scope: ReturnType<Page["locator"]>, name: string, href: string) {
  const link = scope.getByRole("link", { name, exact: true });
  await expect(link).toHaveAttribute("href", href);
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", "noopener");
}

/** The wordmark image has loaded (a same-origin file) and is drawn at a real size. */
async function drawn(scope: ReturnType<Page["locator"]>) {
  const img = scope.getByRole("img", { name: "Cedarwood Studio" });
  await expect(img).toBeVisible();
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);
  const box = await img.boundingBox();
  expect(box!.height).toBeGreaterThan(8);
}

test("computer: the wordmark is in the toolbar, links to the studio, and the toolbar stays on one line", async ({ page }) => {
  await signIn(page);
  await page.setViewportSize(VIEWPORTS.laptop);
  const credit = page.locator(".bar .credit");
  await drawn(credit);
  await outLink(credit, "Cedarwood Studio", "https://cedarwood.studio");
  const r = await page.evaluate(() => {
    const mid = (sel: string) => { const b = document.querySelector(sel)!.getBoundingClientRect(); return (b.top + b.bottom) / 2; };
    return { mark: mid(".bar .credit img"), cal: mid(".calmenu-btn"), year: mid(".bar .year") };
  });
  expect(Math.abs(r.mark - r.cal)).toBeLessThan(3);
  expect(Math.abs(r.mark - r.year)).toBeLessThan(3);
});

test("computer: where the toolbar is crowded the wordmark hides instead of wrapping, and shows again with room", async ({ page }) => {
  await signIn(page);
  await page.setViewportSize({ width: 700, height: 800 });
  await page.getByRole("button", { name: "Next 12 months" }).click(); // the longest title: "Dec 2026 to Nov 2027"
  await expect(page.locator(".bar .credit img")).toBeHidden();
  const lines = await page.evaluate(() => {
    const bar = document.querySelector(".bar")!.getBoundingClientRect();
    const left = document.querySelector(".bar-left")!.getBoundingClientRect();
    return { bar: bar.height, left: left.height };
  });
  expect(lines.bar).toBeLessThan(lines.left * 2);
  await page.setViewportSize(VIEWPORTS.laptop);
  await expect(page.locator(".bar .credit img")).toBeVisible();
});

test("computer: About opens from the More menu, keeps focus inside, and Escape or Done closes it with focus back on More", async ({ page }) => {
  await signIn(page);
  await page.setViewportSize(VIEWPORTS.laptop);
  await more(page).click();
  await page.locator(".more-menu").getByRole("button", { name: "About" }).click();
  const panel = about(page);
  await expect(panel).toBeVisible();
  await expect(panel).toHaveAttribute("aria-modal", "true");
  await expect(more(page)).toHaveAttribute("aria-expanded", "false");
  await expect(panel).toBeFocused();
  await expect(panel).toContainText("Made by");
  await drawn(panel);
  await outLink(panel, "Cedarwood Studio", "https://cedarwood.studio");
  // This local copy sets no SOURCE_URL, so the link goes to the original project's source (server.test.ts covers a copy that sets one).
  await outLink(panel, "Source code", "https://github.com/cedarwood-studio/notjust-today");
  await outLink(panel, "AGPL-3.0 license", "https://github.com/cedarwood-studio/notjust-today/blob/master/LICENSE");
  await expect(panel.getByRole("link", { name: "Privacy notice" })).toHaveAttribute("href", "/privacy");
  await expect(panel.getByRole("link", { name: "Terms" })).toHaveAttribute("href", "/terms");
  // This local copy has no COMMIT, so /version doesn't answer and no version shows.
  await expect(panel).not.toContainText("Version");

  // Tab goes round the panel and never leaves it, either way.
  const inside = () => page.evaluate(() => !!document.activeElement?.closest(".about"));
  for (let i = 0; i < 7; i++) {
    await page.keyboard.press("Tab");
    expect(await inside()).toBe(true);
  }
  await panel.getByRole("button", { name: "Done" }).focus();
  await page.keyboard.press("Tab");
  await expect(panel.getByRole("link", { name: "Cedarwood Studio" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(panel.getByRole("button", { name: "Done" })).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(more(page)).toBeFocused();

  await more(page).click();
  await page.locator(".more-menu").getByRole("button", { name: "About" }).click();
  await about(page).getByRole("button", { name: "Done" }).click();
  await expect(about(page)).toHaveCount(0);
  await expect(more(page)).toBeFocused();
});

test("phone: no wordmark in the header; About opens from the More sheet with the wordmark, and closes back to More", async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: VIEWPORTS.phone, hasTouch: true });
  const page = await ctx.newPage();
  await resetGoogle();
  await signIn(page);
  await expect(page.locator(".ph-top img")).toHaveCount(0);
  await more(page).click();
  await page.getByRole("dialog", { name: "More" }).getByRole("button", { name: "About" }).click();
  const panel = about(page);
  await expect(panel).toBeVisible();
  await expect(page.getByRole("dialog", { name: "More" })).toHaveCount(0);
  await drawn(panel);
  await outLink(panel, "Source code", "https://github.com/cedarwood-studio/notjust-today");
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(more(page)).toBeFocused();
  await ctx.close();
});

test("a year opened from the cache before the session check answers asks again when the connection is back, and About then links this copy's source", async ({ page }) => {
  await signIn(page);
  await page.setViewportSize(VIEWPORTS.laptop);
  // The next opening's session check finds no connection; the year this device holds is drawn anyway.
  let up = false;
  await page.route("**/api/session", async (route) => {
    if (!up) return route.abort("internetdisconnected");
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), source: "https://git.example.test/my-copy" } });
  });
  await page.reload();
  await expect(page.locator(".row").first()).toBeVisible();
  await more(page).click();
  await page.locator(".more-menu").getByRole("button", { name: "About" }).click();
  await outLink(about(page), "Source code", "https://github.com/cedarwood-studio/notjust-today");
  await page.keyboard.press("Escape");

  up = true;
  const asked = page.waitForResponse("**/api/session");
  await page.evaluate(() => dispatchEvent(new Event("online")));
  await asked;
  await more(page).click();
  await page.locator(".more-menu").getByRole("button", { name: "About" }).click();
  await outLink(about(page), "Source code", "https://git.example.test/my-copy");
});
