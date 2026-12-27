// The mockup-round defect: in weekday columns on a laptop, blocks beyond the lanes that fit were
// clipped and bled into the next month's row with no "+N more" marker. This fails if any block or
// marker is drawn outside its month row, or if a block that is not drawn has no marker over each of
// its days. Run with the densest data, in both column modes, at all six standard sizes plus a
// 1376 x 964 laptop window (and in months as columns on each computer size), and after the moves that exposed the defect (a year change, then a resize).
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { resetGoogle, setLayout, signIn, VIEWPORTS } from "./helpers";

test.beforeEach(resetGoogle);

// Each test opens its own context at its own size; closing it afterwards keeps a long run's memory flat.
const contexts: BrowserContext[] = [];
async function open(browser: Browser, options: Parameters<Browser["newContext"]>[0]): Promise<Page> {
  const ctx = await browser.newContext(options);
  contexts.push(ctx);
  return ctx.newPage();
}
test.afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.close();
});

async function layoutProblems(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const problems: string[] = [];
    const rows = [...document.querySelectorAll<HTMLElement>(".row, .ph-month")];
    if (!rows.length) problems.push("no month rows");
    for (const row of rows) {
      const box = (row.querySelector<HTMLElement>(".days, .ph-days") ?? row).getBoundingClientRect();
      const name = row.getAttribute("aria-label");
      const drawn = [...row.querySelectorAll<HTMLElement>(".block, .more, .ph-block, .ph-more")];
      for (const el of drawn) {
        const r = el.getBoundingClientRect();
        if (r.top < box.top - 0.5 || r.bottom > box.bottom + 0.5 || r.left < box.left - 0.5 || r.right > box.right + 0.5) {
          problems.push(`${name}: "${el.getAttribute("aria-label")}" is outside its row by ${Math.max(box.top - r.top, r.bottom - box.bottom, box.left - r.left, r.right - box.right).toFixed(1)} px`);
        }
        if (r.height < 4 || r.width < 2) problems.push(`${name}: "${el.getAttribute("aria-label")}" is squashed to ${r.width.toFixed(1)}x${r.height.toFixed(1)}`);
      }
      // Every block not drawn as a bar has a "+N more" marker over each of its days.
      const markers = [...row.querySelectorAll<HTMLElement>(".more, .ph-more")].map((m) => [m.dataset.first!, m.dataset.last!]);
      for (const range of (row.dataset.hidden ?? "").split(",").filter(Boolean)) {
        const [first, last] = range.split("..");
        for (let d = new Date(`${first}T00:00:00Z`); d.toISOString().slice(0, 10) <= last; d.setUTCDate(d.getUTCDate() + 1)) {
          const day = d.toISOString().slice(0, 10);
          if (!markers.some(([a, b]) => a <= day && day <= b)) problems.push(`${name}: a hidden block on ${day} has no marker`);
        }
      }
    }
    return problems;
  });
}

const desk = [VIEWPORTS.large4k, VIEWPORTS.large, VIEWPORTS.laptop, VIEWPORTS.laptopSmall, VIEWPORTS.laptopTall];
const phones = [VIEWPORTS.phone, VIEWPORTS.phoneSmall];

for (const viewport of desk) {
  // Each orientation in each alignment; vertical is months as columns (the phone's layout), with lanes counted from the column width.
  for (const [orientation, columns] of [["Horizontal", "Weekdays"], ["Horizontal", "Dates"], ["Vertical", "Weekdays"], ["Vertical", "Dates"]]) {
    test(`no block outside its month row: ${viewport.width}x${viewport.height}, ${orientation}, ${columns}`, async ({ browser }) => {
      const page = await open(browser, { viewport });
      await signIn(page, "dense@example.com");
      await setLayout(page, orientation, columns);
      const check = async (when: string, rows = orientation === "Horizontal") => {
        await expect(page.locator(rows ? ".row" : ".desk .ph-month").first()).toBeVisible();
        // Polls until the layout settles (a resize is re-measured on the next frame); any overflow that stays fails.
        await expect.poll(() => layoutProblems(page), { message: when }).toEqual([]);
      };
      await check("2026 on first load");
      // The dense data overflows somewhere at every size, so the markers are really exercised.
      expect(await page.locator(".more, .ph-more").count()).toBeGreaterThan(0);
      await page.getByRole("button", { name: "Next year" }).click();
      await check("2027");
      await page.getByRole("button", { name: "Next 12 months" }).click();
      await check("next twelve months");
      // The path that exposed the defect: open taller, change the year, then shrink the window.
      await page.getByRole("button", { name: "Calendar year" }).click();
      await page.setViewportSize({ width: viewport.width, height: Math.round(viewport.height * 1.3) });
      await page.getByRole("button", { name: "Previous year" }).click();
      await page.getByRole("button", { name: "Next year" }).click();
      await page.setViewportSize(viewport);
      await check("after a year change and a resize");
      // And switching the alignment after that, then the orientation.
      await setLayout(page, columns === "Weekdays" ? "Dates" : "Weekdays");
      await check("after switching the alignment");
      await setLayout(page, orientation === "Horizontal" ? "Vertical" : "Horizontal");
      await check("after switching the orientation", orientation !== "Horizontal");
    });
  }
}

for (const viewport of phones) {
  test(`no block outside its month on the phone: ${viewport.width}x${viewport.height}`, async ({ browser }) => {
    const page = await open(browser, { viewport, isMobile: true, hasTouch: true });
    await signIn(page, "dense@example.com");
    expect(await layoutProblems(page)).toEqual([]);
    expect(await page.locator(".ph-more").count()).toBeGreaterThan(0);
    await page.getByRole("button", { name: "Next year" }).tap();
    expect(await layoutProblems(page)).toEqual([]);
  });
}

test("a tall laptop window: 1376x964, weekday columns, July 2026 with the made-up test data", async ({ browser }) => {
  const page = await open(browser, { viewport: { width: 1376, height: 1150 } });
  await signIn(page);
  await page.getByRole("button", { name: "Next year" }).click();
  await page.getByRole("button", { name: "Previous year" }).click();
  await page.setViewportSize(VIEWPORTS.laptopTall);
  await page.getByRole("button", { name: "Next year" }).click();
  expect(await layoutProblems(page)).toEqual([]);
  // July 2027 has five overlapping blocks: some sit behind a "+N more" marker that lists them.
  const july = page.locator('.row[aria-label="Jul 2027"]');
  const more = july.locator(".more").first();
  await expect(more).toBeVisible();
  await more.click();
  await expect(page.getByRole("dialog", { name: "Details" }).locator(".card-row")).not.toHaveCount(0);
});
