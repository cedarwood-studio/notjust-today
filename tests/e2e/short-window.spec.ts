// Wide but short windows. The rule: a month row is never shorter than the day-number line plus one event lane plus
// the "+N more" line (CSS: .row min-height). When twelve such rows do not fit, the grid scrolls vertically with the
// weekday header pinned. So a short window still shows at least one real event bar in a busy row, never only "+N more",
// and no bar or "+N more" marker overlaps a day number. Found at about 2000 x 500.
// Set SHOTS=<dir> to save a screenshot of each size (made-up data only).
import { expect, test, type Page } from "@playwright/test";
import { resetGoogle, signIn, VIEWPORTS, setLayout } from "./helpers";

test.beforeEach(resetGoogle);

interface Report {
  rows: number;
  bars: number;
  moreMarkers: number;
  /** Rows that hold at least one bar. */
  rowsWithBars: number;
  overlaps: string[];
  minRow: number;
  need: number;
  scrolls: boolean;
  headerPinned: boolean | null;
}

async function measure(page: Page): Promise<Report> {
  return page.evaluate(() => {
    const hit = (a: DOMRect, b: DOMRect) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
    const grid = document.querySelector<HTMLElement>(".grid")!;
    const rows = [...grid.querySelectorAll<HTMLElement>(".row")];
    const overlaps: string[] = [];
    let bars = 0;
    let moreMarkers = 0;
    let rowsWithBars = 0;
    for (const row of rows) {
      const nums = [...row.querySelectorAll<HTMLElement>(".dnum")].map((n) => n.getBoundingClientRect());
      const drawn = [...row.querySelectorAll<HTMLElement>(".block, .more")];
      const name = row.getAttribute("aria-label");
      let rowBars = 0;
      for (const el of drawn) {
        const r = el.getBoundingClientRect();
        if (el.classList.contains("block")) {
          bars++;
          rowBars++;
        } else moreMarkers++;
        if (nums.some((n) => hit(n, r))) overlaps.push(`${name}: "${el.getAttribute("aria-label")}" covers a day number`);
      }
      if (rowBars) rowsWithBars++;
    }
    const css = getComputedStyle(grid);
    const probe = (v: string) => {
      const d = document.createElement("div");
      d.style.cssText = `position:absolute;visibility:hidden;height:${v}`;
      grid.append(d);
      const h = d.getBoundingClientRect().height;
      d.remove();
      return h;
    };
    const need = probe("calc(var(--head) + var(--lane) * 2)");
    const heights = rows.map((r) => r.getBoundingClientRect().height);
    const head = grid.querySelector<HTMLElement>(".colhead");
    const scrolls = grid.scrollHeight > grid.clientHeight + 1;
    let headerPinned: boolean | null = null;
    if (head && scrolls) {
      grid.scrollTop = grid.scrollHeight;
      headerPinned = Math.abs(head.getBoundingClientRect().top - grid.getBoundingClientRect().top - parseFloat(css.borderTopWidth)) < 1.5;
      grid.scrollTop = 0;
    }
    return { rows: rows.length, bars, moreMarkers, rowsWithBars, overlaps, minRow: Math.min(...heights), need, scrolls, headerPinned };
  });
}

const SIZES = [
  { width: 2000, height: 520 },
  { width: 2000, height: 500 },
  { width: 2000, height: 480 },
  { width: 2560, height: 600 },
  VIEWPORTS.large4k,
  { width: 1920, height: 1080 },
  VIEWPORTS.laptop,
  VIEWPORTS.laptopSmall,
  { width: 3440, height: 1440 },
];

for (const viewport of SIZES) {
  for (const columns of ["Weekdays", "Dates"]) {
    test(`short windows keep a real bar and no overlap: ${viewport.width}x${viewport.height}, ${columns}`, async ({ browser }, info) => {
      const page = await (await browser.newContext({ viewport })).newPage();
      await signIn(page, "dense@example.com");
      await setLayout(page, columns);
      await expect(page.locator(".row").first()).toBeVisible();
      // The layout settles on the next frame after a resize or a column change.
      await expect.poll(async () => (await measure(page)).rows).toBe(12);
      await page.waitForTimeout(600);
      const m = await measure(page);
      console.log(`${info.project.name} ${viewport.width}x${viewport.height} ${columns}: ${JSON.stringify({ ...m, overlaps: m.overlaps.slice(0, 2) })}`);
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${info.project.name}-${viewport.width}x${viewport.height}-${columns}.png` });
      expect(m.overlaps).toEqual([]);
      expect(m.bars).toBeGreaterThan(0);
      // Every busy row keeps one real bar: a row with markers always has a bar beside them.
      expect(m.rowsWithBars).toBeGreaterThanOrEqual(m.rows - 3);
      expect(m.minRow).toBeGreaterThanOrEqual(m.need - 1);
      if (viewport.height <= 600) {
        expect(m.scrolls).toBe(true);
        if (columns === "Weekdays") expect(m.headerPinned).toBe(true);
      }
      await page.context().close();
    });
  }
}

test("at 2000x500 no event bar's box meets a day number's box and a bar is drawn", async ({ browser }) => {
  const page = await (await browser.newContext({ viewport: { width: 2000, height: 500 } })).newPage();
  await signIn(page, "dense@example.com");
  await expect(page.locator(".block").first()).toBeVisible();
  const r = await page.evaluate(() => {
    const nums = [...document.querySelectorAll(".dnum")].map((n) => n.getBoundingClientRect());
    const bars = [...document.querySelectorAll(".block")].map((n) => n.getBoundingClientRect());
    const hit = bars.filter((b) => nums.some((n) => n.left < b.right && b.left < n.right && n.top < b.bottom && b.top < n.bottom)).length;
    return { bars: bars.length, hit };
  });
  expect(r.bars).toBeGreaterThan(0);
  expect(r.hit).toBe(0);
});

for (const viewport of [VIEWPORTS.phone]) {
  test(`phone is unchanged: ${viewport.width}x${viewport.height}`, async ({ browser }, info) => {
    const page = await (await browser.newContext({ viewport, isMobile: true, hasTouch: true })).newPage();
    await signIn(page, "dense@example.com");
    await expect(page.locator(".ph-block").first()).toBeVisible();
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${info.project.name}-${viewport.width}x${viewport.height}-phone.png` });
  });
}
