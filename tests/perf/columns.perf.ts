// The four computer layouts (Horizontal or Vertical, by weekday or by date) against each other, with the heavy account
// (docs/performance.md, "Months as columns"): drawing an orientation, a year change, the window crossing the width where
// each stops narrowing, and sideways scrolling. Not pass/fail; numbers go to perf-results/<PERF_LABEL>.json.
// Run: PERF_LABEL=columns npx playwright test -c playwright.perf.config.ts columns.perf
import { test, type Page } from "@playwright/test";
import { HEAVY_USER } from "../fixtures/heavy";
import { resetGoogle, signIn, VIEWPORTS } from "../e2e/helpers";
import { apiWatch, cdpFor, delta, heavyAccount, median, metrics, PAGE_PROBE, record, round, settled, timeInPage } from "./harness";

test.describe.configure({ mode: "serial" });
test.beforeEach(resetGoogle);
test.use({ viewport: VIEWPORTS.laptop });

const RUNS = Number(process.env.PERF_RUNS ?? 5);
/** The four layouts: Horizontal or Vertical, by weekday or by date. */
const LAYOUTS = ["Horizontal, Weekdays", "Horizontal, Dates", "Vertical, Dates", "Vertical, Weekdays"];
/** A setting's button in the (closed) More menu: Orientation 1 Horizontal, 2 Vertical; Alignment 1 Weekdays, 2 Dates. */
const button = (group: string, second: boolean) => `.seg[aria-label="${group}"] button:nth-child(${second ? 2 : 1})`;
async function setLayout(page: Page, layout: string) {
  const [orientation, alignment] = layout.split(", ");
  // One press at a time, each drawn before the next, as a person's would be.
  for (const sel of [button("Orientation", orientation === "Vertical"), button("Alignment", alignment === "Dates")]) {
    await page.evaluate((s) => document.querySelector<HTMLElement>(s)!.click(), sel);
    await page.waitForTimeout(150);
  }
}

/** Sideways scroll, one step a frame, across the whole width and back: frames, the longest, and work per step. */
async function scrollSweep(page: Page, sel: string) {
  return page.evaluate(async (s) => {
    const el = document.querySelector<HTMLElement>(s)!;
    const max = el.scrollWidth - el.clientWidth;
    const steps = 60;
    const gaps: number[] = [];
    let last = performance.now();
    for (let i = 1; i <= 2 * steps; i++) {
      const x = i <= steps ? (max * i) / steps : (max * (2 * steps - i)) / steps;
      el.scrollLeft = x;
      await new Promise((r) => requestAnimationFrame(r));
      const now = performance.now();
      gaps.push(now - last);
      last = now;
    }
    gaps.sort((a, b) => a - b);
    return { maxScrollPx: max, frames: gaps.length, medianFrameMs: gaps[gaps.length >> 1], worstFrameMs: gaps[gaps.length - 1], over20ms: gaps.filter((g) => g > 20).length };
  }, sel);
}

test("the four layouts, heavy account, CPU x1 and x4", async ({ page }) => {
  test.setTimeout(20 * 60_000);
  await heavyAccount();
  await page.addInitScript(PAGE_PROBE);
  await signIn(page, HEAVY_USER, { clock: false });
  const api = apiWatch(page);
  const cdp = await cdpFor(page);
  await api.idle();
  const out: Record<string, unknown> = {};

  for (const rate of [1, 4]) {
    await cdp.send("Emulation.setCPUThrottlingRate", { rate });
    const r: Record<string, unknown> = {};
    // Drawing each orientation from the other, in each alignment: click to the next frame, script, layouts, mutations.
    for (const alignment of ["Weekdays", "Dates"]) {
      for (const to of ["Vertical", "Horizontal"]) {
        const ms: number[] = [];
        const muts: number[] = [];
        const m0 = await metrics(cdp);
        for (let i = 0; i < RUNS; i++) {
          await setLayout(page, `${to === "Vertical" ? "Horizontal" : "Vertical"}, ${alignment}`);
          const t = await timeInPage(page, button("Orientation", to === "Vertical"));
          ms.push(t.ms);
          muts.push(t.mutations);
        }
        const d = delta(m0, await metrics(cdp));
        r[`draw ${to}, ${alignment}`] = { medianMs: round(median(ms)), medianMutations: median(muts), perSwitchScriptMs: round(d.scriptMs / (2 * RUNS)), perSwitchLayouts: round(d.layouts / (2 * RUNS)) };
      }
    }
    // A year change in each layout.
    for (const layout of LAYOUTS) {
      await setLayout(page, layout);
      const ms: number[] = [];
      const muts: number[] = [];
      const m0 = await metrics(cdp);
      for (let i = 0; i < RUNS; i++) {
        for (const sel of ['button[aria-label="Next year"]', 'button[aria-label="Previous year"]']) {
          const t = await timeInPage(page, sel);
          ms.push(t.ms);
          muts.push(t.mutations);
        }
        await api.idle();
      }
      const d = delta(m0, await metrics(cdp));
      r[`year change, ${layout}`] = { medianMs: round(median(ms)), medianMutations: median(muts), perChangeScriptMs: round(d.scriptMs / (2 * RUNS)), perChangeLayouts: round(d.layouts / (2 * RUNS)), perChangeStyleRecalcs: round(d.styleRecalcs / (2 * RUNS)) };
    }
    // Resizes: 1440 to 1000 and back (across where each layout stops narrowing), and a slow drag of 40 one-frame steps.
    for (const layout of LAYOUTS) {
      await setLayout(page, layout);
      const m0 = await metrics(cdp);
      const muts0 = await page.evaluate(() => (window as unknown as { __perf: { mutations: number } }).__perf.mutations);
      for (let i = 0; i < 40; i++) {
        await page.setViewportSize({ width: i < 20 ? 1440 - i * 22 : 1000 + (i - 20) * 22, height: 900 });
        await page.evaluate(() => new Promise((res) => requestAnimationFrame(() => setTimeout(res, 0))));
      }
      const muts1 = await page.evaluate(() => (window as unknown as { __perf: { mutations: number } }).__perf.mutations);
      const d = delta(m0, await metrics(cdp));
      await page.setViewportSize(VIEWPORTS.laptop);
      r[`resize drag 1440 to 1000 and back, ${layout}`] = { steps: 40, perStepScriptMs: round(d.scriptMs / 40, 2), perStepLayouts: round(d.layouts / 40, 2), perStepStyleRecalcs: round(d.styleRecalcs / 40, 2), mutations: muts1 - muts0 };
    }
    // Sideways scroll at 1000 x 800, where every layout but horizontal by date scrolls (their ranges differ, so compare work, not frames).
    await page.setViewportSize({ width: 1000, height: 800 });
    for (const layout of LAYOUTS) {
      const sel = layout.startsWith("Vertical") ? ".cols" : ".grid";
      await setLayout(page, layout);
      await page.waitForTimeout(150);
      const m0 = await metrics(cdp);
      const s = await scrollSweep(page, sel);
      const d = delta(m0, await metrics(cdp));
      r[`scroll sideways at 1000x800, ${layout}`] = { ...s, scriptMs: d.scriptMs, layouts: d.layouts, styleRecalcs: d.styleRecalcs, layoutMs: d.layoutMs };
    }
    await page.setViewportSize(VIEWPORTS.laptop);
    out[`cpu${rate}`] = r;
  }
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });

  // What each layout holds once drawn, at 1440 x 900.
  for (const layout of LAYOUTS) {
    await setLayout(page, layout);
    await page.waitForTimeout(150);
    out[`settled, ${layout}`] = await settled(cdp, page);
  }
  record("columns", out);
});
