// Narrow desktop windows and the quiet refresh. Found on 2026-12-10 at about 1085 x 1050:
// the last day columns and the end of the toolbar ran past the right edge with no way to reach them, and the
// screen shifted a couple of pixels every few minutes.
//
// The rule: the page itself never grows wider than the window. The toolbar wraps onto more lines. When the day
// columns at their minimum width (CSS: --colmin) do not fit, the grid scrolls sideways, with the month names and
// the weekday header kept in view. A refresh that changes nothing moves nothing.
import { expect, test } from "@playwright/test";
import { resetGoogle, signIn, setLayout } from "./helpers";

test.beforeEach(resetGoogle);

const SIZES = [
  { width: 1085, height: 1050 },
  { width: 1000, height: 800 },
  { width: 900, height: 700 },
  { width: 700, height: 800 },
  { width: 1440, height: 900 },
  { width: 2000, height: 500 },
];

for (const size of SIZES) {
  for (const mode of ["Weekdays", "Dates"] as const) {
    test(`every column and every control is reachable at ${size.width}x${size.height}, columns by ${mode}`, async ({ page }) => {
      await signIn(page);
      await page.setViewportSize(size);
      await setLayout(page, mode);
      await expect(page.locator(".row")).toHaveCount(12);

      const shots = process.env.SHOTS;
      if (shots && size.width <= 1085 && size.width >= 900) await page.screenshot({ path: `${shots}/${process.env.TAG ?? "now"}-${size.width}-${mode}-left.png` });
      const r = await page.evaluate(async () => {
        const grid = document.querySelector<HTMLElement>(".grid")!;
        const desk = document.querySelector<HTMLElement>(".desk")!;
        const bar = document.querySelector<HTMLElement>(".bar")!;
        const vw = document.documentElement.clientWidth;
        const out: Record<string, unknown> = {};
        out.pageOverflow = document.documentElement.scrollWidth - vw;
        out.deskWidth = desk.getBoundingClientRect().width - vw;
        // Toolbar: every control inside the window and inside the bar.
        const barBox = bar.getBoundingClientRect();
        out.hiddenControls = [...bar.querySelectorAll<HTMLElement>("button, label, .updated")]
          .filter((el) => {
            const b = el.getBoundingClientRect();
            return b.width > 0 && (b.left < -0.5 || b.right > vw + 0.5 || b.top < barBox.top - 0.5 || b.bottom > barBox.bottom + 0.5);
          })
          .map((el) => el.textContent?.trim() || el.getAttribute("aria-label"));
        // Grid: scroll to the far right; the last cell of every row is whole and in view.
        const fits = grid.scrollWidth <= grid.clientWidth + 1;
        out.fits = fits;
        grid.scrollLeft = grid.scrollWidth;
        const g = grid.getBoundingClientRect();
        const clipped: string[] = [];
        let minCell = Infinity;
        for (const row of grid.querySelectorAll<HTMLElement>(".row")) {
          const cells = [...row.querySelectorAll<HTMLElement>(".cell:not(.none)")];
          const last = cells[cells.length - 1].getBoundingClientRect();
          if (last.right > g.right + 0.5 || last.right > vw + 0.5) clipped.push(`${row.getAttribute("aria-label")}: last cell ends at ${last.right}, grid at ${g.right}`);
          for (const c of cells) {
            const cb = c.getBoundingClientRect();
            minCell = Math.min(minCell, cb.width);
            const n = c.querySelector<HTMLElement>(".dnum")!.getBoundingClientRect();
            if (n.right > cb.right + 0.5 || n.left < cb.left - 0.5) clipped.push(`${row.getAttribute("aria-label")}: day number sticks out of its cell`);
          }
          // Every month name stays in view while scrolled right.
          const ml = row.querySelector<HTMLElement>(".mlabel")!.getBoundingClientRect();
          if (ml.left < g.left - 0.5 || ml.right > g.left + 80) clipped.push(`${row.getAttribute("aria-label")}: month name scrolled away`);
        }
        out.clipped = clipped;
        out.minCell = minCell;
        // The weekday header scrolls with the columns: its last label ends where the last cell does.
        const heads = [...grid.querySelectorAll<HTMLElement>(".colhead-days > *")];
        out.headEnd = heads.length ? Math.abs(heads[heads.length - 1].getBoundingClientRect().right - grid.querySelector<HTMLElement>(".row .days")!.getBoundingClientRect().right) : 0;
        out.scrolled = grid.scrollLeft > 0;
        grid.scrollLeft = 0;
        return out;
      });

      if (shots && size.width <= 1085 && size.width >= 900) {
        await page.evaluate(() => document.querySelector(".grid")!.scrollTo(1e6, 0));
        await page.screenshot({ path: `${shots}/${process.env.TAG ?? "now"}-${size.width}-${mode}-right.png` });
      }
      expect(r.pageOverflow, "the page grows wider than the window").toBeLessThanOrEqual(0);
      expect(r.deskWidth, "the layout is wider than the window").toBeLessThanOrEqual(0.5);
      expect(r.hiddenControls, "toolbar controls outside the window").toEqual([]);
      expect(r.clipped).toEqual([]);
      expect(r.headEnd as number, "weekday header does not line up with the columns").toBeLessThan(1.5);
      expect(r.minCell as number, "columns narrower than the minimum").toBeGreaterThanOrEqual(25.5);
      if (!r.fits) expect(r.scrolled, "the grid does not scroll sideways").toBe(true);
      // Where the columns cannot fit at their minimum there is a scroll range: 37 columns at 900, either mode at 700.
      if (size.width <= 700 || (size.width <= 900 && mode === "Weekdays")) expect(r.fits).toBe(false);
    });
  }
}

// The toolbar's status label has a fixed room, so none of its texts moves the controls beside it: "Updated N min ago",
// "Loading events", and, when the refresh fails, "Couldn't update".
for (const outcome of ["works", "fails"] as const) {
test(`a refresh that ${outcome} moves nothing at 1085x1050`, async ({ page }) => {
  await signIn(page);
  await page.setViewportSize({ width: 1085, height: 1050 });
  await expect(page.locator(".row")).toHaveCount(12);
  // Hold the answer back so the "Loading events" state is on screen for a while.
  await page.route("**/api/changes*", async (route) => {
    await new Promise((res) => setTimeout(res, 1500));
    if (outcome === "fails") await route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "upstream", message: "The calendar service didn't answer." }) });
    else await route.continue();
  });
  await page.evaluate(() => {
    (window as any).__shift = 0;
    (window as any).__why = [];
    // The words of the "Updated ..." label are allowed to change length inside their own reserved box; the browser
    // reports that as a shift of the text itself (a few millionths of the window), though nothing else moves.
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as any[]) {
        if (e.hadRecentInput) continue;
        const sources = (e.sources ?? []) as any[];
        if (sources.length && sources.every((x) => x.node?.nodeType === 3 && (x.node.parentElement as Element)?.classList.contains("updated"))) continue;
        (window as any).__shift += e.value;
        (window as any).__why.push(sources.map((x) => `${x.node?.nodeName} in ${(x.node?.parentElement ?? x.node)?.className}`).join(", "));
      }
    }).observe({ type: "layout-shift" });
  });
  const boxes = () =>
    page.evaluate(() => {
      const rect = (el: Element | null | undefined) => {
        const b = el!.getBoundingClientRect();
        return [b.x, b.y, b.width, b.height].map((n) => Math.round(n * 100) / 100);
      };
      const mid = document.querySelectorAll(".row")[5].querySelectorAll(".cell")[15];
      return {
        grid: rect(document.querySelector(".grid")),
        toolbar: rect(document.querySelector(".bar")),
        controls: [...document.querySelectorAll(".bar button, .bar label")].map(rect),
        cell: rect(mid),
        header: rect(document.querySelector(".colhead")),
      };
    });
  // Let the label age to "Updated 4 min ago", then cross the five-minute mark.
  await page.clock.fastForward("04:50");
  await expect(page.locator(".updated")).toHaveText(/Updated 4 min ago/);
  const before = await boxes();
  await page.clock.fastForward("00:15");
  await page.clock.fastForward(400);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${process.env.TAG ?? "now"}-refresh-before.png` });
  const samples = [before];
  let sawLoading = false;
  for (let i = 0; i < 14; i++) {
    sawLoading ||= (await page.locator(".updated").textContent()) === "Loading events";
    samples.push(await boxes());
    if (i === 3 && process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${process.env.TAG ?? "now"}-refresh-during.png` });
    await new Promise((res) => setTimeout(res, 120));
  }
  await expect(page.locator(".updated")).toHaveText(outcome === "works" ? "Updated just now" : "Couldn't update", { timeout: 15_000 });
  for (let i = 0; i < 6; i++) {
    samples.push(await boxes());
    await new Promise((res) => setTimeout(res, 120));
  }
  samples.push(await boxes());
  expect(sawLoading, "the loading state was never on screen").toBe(true);
  expect(samples.length).toBeGreaterThanOrEqual(10);
  for (const s of samples) expect(s).toEqual(before);
  expect(await page.evaluate(() => (window as any).__why)).toEqual([]);
  expect(await page.evaluate(() => (window as any).__shift)).toBe(0);
});
}
