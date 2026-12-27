// Acceptance checks 1, 2 and 3: the year on a big monitor, a laptop and a phone.
import { expect, test } from "@playwright/test";
import { boxesInViewport, noPageScroll, resetGoogle, signIn, VIEWPORTS, layoutButton, setLayout } from "./helpers";

test.beforeEach(resetGoogle);

for (const [name, viewport] of [["3840x2160", VIEWPORTS.large4k], ["2560x1440", VIEWPORTS.large]] as const) {
  test(`check 1: all twelve months and every day fit on the big monitor at ${name}, no scrolling`, async ({ browser }) => {
    const page = await (await browser.newContext({ viewport })).newPage();
    await signIn(page);
    await expect(page.locator(".desk.large")).toBeVisible();
    for (const columns of ["Weekdays", "Dates"]) {
      await setLayout(page, columns);
      expect(await boxesInViewport(page, ".row")).toEqual({ total: 12, inside: 12 });
      // 2026 has 365 days; every one of them is a visible cell.
      expect(await boxesInViewport(page, ".row .cell[data-date]")).toEqual({ total: 365, inside: 365 });
      await noPageScroll(page);
    }
  });
}

for (const [name, viewport] of [["1440x900", VIEWPORTS.laptop], ["1280x720", VIEWPORTS.laptopSmall], ["1376x964", VIEWPORTS.laptopTall]] as const) {
  test(`check 2: the laptop layout shows every month without zooming at ${name}`, async ({ browser }) => {
    const page = await (await browser.newContext({ viewport })).newPage();
    await signIn(page);
    await expect(page.locator(".desk.laptop")).toBeVisible();
    // As refined at the mockup stage: columns by weekday by default, the whole year on one screen.
    await expect(layoutButton(page, "Weekdays")).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".colhead")).toBeVisible();
    expect(await boxesInViewport(page, ".row")).toEqual({ total: 12, inside: 12 });
    expect(await boxesInViewport(page, ".row .cell[data-date]")).toEqual({ total: 365, inside: 365 });
    await noPageScroll(page);
    expect(await page.evaluate(() => devicePixelRatio)).toBe(1);
  });
}

test("check 2: columns by date are a setting the app remembers", async ({ browser }) => {
  const page = await (await browser.newContext({ viewport: VIEWPORTS.laptop })).newPage();
  await signIn(page);
  await setLayout(page, "Dates");
  await expect(page.locator(".colhead")).toHaveCount(0);
  await expect(page.locator('.row[aria-label="Mar 2026"] .cell[data-date="2026-03-01"]')).toHaveCSS("grid-column-start", "1");
  await page.reload();
  await expect(layoutButton(page, "Dates")).toHaveAttribute("aria-pressed", "true");
  await setLayout(page, "Weekdays");
  // March 1, 2026 is a Sunday: the seventh column when weeks start on Monday.
  await expect(page.locator('.row[aria-label="Mar 2026"] .cell[data-date="2026-03-01"]')).toHaveCSS("grid-column-start", "7");
});

for (const [name, viewport] of [["390x844", VIEWPORTS.phone], ["360x740", VIEWPORTS.phoneSmall]] as const) {
  test(`check 3: the phone shows three months, reaches the whole year, every control in thumb reach at ${name}`, async ({ browser }) => {
    const ctx = await browser.newContext({ viewport, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
    const page = await ctx.newPage();
    await signIn(page);
    await expect(page.locator(".ph")).toBeVisible();
    await noPageScroll(page);
    // It opens on the current month (an animated scroll), then three whole months are on screen.
    await expect(page.locator('.ph-month[aria-label="Nov 2026"]')).toBeInViewport({ ratio: 0.99 });
    await expect.poll(async () => (await boxesInViewport(page, ".ph-month")).inside).toBeGreaterThanOrEqual(3);

    // Every control sits in the bottom third and is at least 44 px tall.
    const controls = await page.locator(".ph-bar button").evaluateAll((els) =>
      els.map((b) => {
        const r = b.getBoundingClientRect();
        return { label: b.getAttribute("aria-label") || b.textContent, top: r.top, h: r.height, w: r.width };
      }),
    );
    expect(controls.length).toBeGreaterThanOrEqual(17);
    for (const c of controls) {
      expect(c.top, c.label!).toBeGreaterThan((viewport.height * 2) / 3);
      expect(c.h, c.label!).toBeGreaterThanOrEqual(44);
      expect(c.w, c.label!).toBeGreaterThanOrEqual(24);
    }

    // Move through the whole year with the month strip.
    for (const [m, label] of [["Jan", "Jan 2026"], ["Jun", "Jun 2026"], ["Dec", "Dec 2026"]]) {
      await page.locator(".strip").getByRole("button", { name: m, exact: true }).tap();
      await expect(page.locator(`.ph-month[aria-label="${label}"]`)).toBeInViewport({ ratio: 0.99 });
    }
    // And by swiping: the months scroll sideways and snap.
    await page.locator(".strip").getByRole("button", { name: "Jan", exact: true }).tap();
    await expect(page.locator('.ph-month[aria-label="Jan 2026"]')).toBeInViewport({ ratio: 0.99 });
    await page.waitForTimeout(500);
    await page.locator(".ph-scroll").evaluate((el) => el.scrollBy({ left: el.clientWidth, behavior: "instant" }));
    await expect(page.locator('.ph-month[aria-label="Apr 2026"]')).toBeInViewport({ ratio: 0.99 });

    // Every control works by tap.
    await page.getByRole("button", { name: "Next year" }).tap();
    await expect(page.locator(".ph-year")).toHaveText("2027");
    await page.getByRole("button", { name: "Previous year" }).tap();
    await expect(page.locator(".ph-year")).toHaveText("2026");
    await page.getByRole("button", { name: "Next 12" }).tap();
    await expect(page.locator(".ph-year")).toHaveText("Next 12 months");
    await page.getByRole("button", { name: "Next 12" }).tap();
    await page.getByRole("button", { name: "Calendars" }).tap();
    await expect(page.getByRole("dialog", { name: "Calendars" })).toBeVisible();
    await page.getByRole("button", { name: "Done" }).tap();
    await page.getByRole("button", { name: "More" }).tap();
    await expect(page.getByRole("dialog", { name: "More" }).getByRole("button", { name: "Disconnect" })).toBeVisible();
    await page.getByRole("button", { name: "Done" }).tap();
    await ctx.close();
  });
}
