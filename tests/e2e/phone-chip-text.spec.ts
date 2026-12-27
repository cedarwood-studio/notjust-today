// Event text on the phone is never cut through. Found on a 360 px wide phone in Firefox, where the
// day rows came out about 14 px tall: every single-day chip showed only the top half of its line.
//
// The rule: a day row is at least one line of chip text plus the chip's margins and top padding, in the chip's own
// line height, so it grows with a larger minimum font size or font scale. A chip shows whole lines only. When 31 rows
// at that height do not fit, the days scroll vertically, and the day numbers stay beside their rows.
// Set SHOTS=<dir> to save a screenshot of each case (made-up data only).
import { expect, test, type BrowserContext, type Page, type PlaywrightWorkerArgs } from "@playwright/test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetGoogle, signIn } from "./helpers";

test.beforeEach(resetGoogle);

interface Report {
  chips: number;
  singleDay: number;
  /** Chips whose first line does not fit inside the chip. */
  firstLineCut: string[];
  /** Lines that are partly visible: cut through by the chip's lower edge. */
  linesCut: string[];
  minRow: number;
  /** Largest gap between a day number's row and the same day's row in a month column. */
  misalign: number;
  lastDayReachable: boolean;
}

async function measure(page: Page): Promise<Report> {
  return page.evaluate(() => {
    const firstLineCut: string[] = [];
    const linesCut: string[] = [];
    let singleDay = 0;
    const chips = [...document.querySelectorAll<HTMLElement>(".ph-block")];
    for (const chip of chips) {
      const title = chip.querySelector<HTMLElement>(".btitle")!;
      const c = chip.getBoundingClientRect();
      const t = title.getBoundingClientRect();
      const clip = Math.min(c.bottom, t.bottom);
      const range = document.createRange();
      range.selectNodeContents(title);
      // Each line's box is the font's full ascent and descent, which reaches a little past the line height, so
      // allow 1 px before calling a line cut.
      const lines = [...range.getClientRects()].filter((r) => r.height > 0);
      if (chip.dataset.first === chip.dataset.last) singleDay++;
      const name = `${title.textContent} (${chip.dataset.first})`;
      const shown = lines.filter((l) => l.top < clip - 0.5);
      if (chip.dataset.first === chip.dataset.last && !chip.matches(".ca, .cb") && (!shown.length || shown[0].bottom > clip + 1)) firstLineCut.push(name);
      for (const l of shown) if (l.bottom > clip + 1) linesCut.push(`${name}: ${(l.bottom - clip).toFixed(1)} px`);
    }
    const gutter = [...document.querySelectorAll<HTMLElement>(".ph-gutter-days span")].map((e) => e.getBoundingClientRect());
    const cells = [...document.querySelector(".ph-month")!.querySelectorAll<HTMLElement>(".ph-cell")].map((e) => e.getBoundingClientRect());
    const misalign = Math.max(...cells.map((r, i) => Math.abs(r.top + r.height / 2 - (gutter[i].top + gutter[i].height / 2))));
    const body = document.querySelector<HTMLElement>(".ph-body")!;
    body.scrollTop = body.scrollHeight;
    const last = cells.length ? document.querySelector(".ph-month")!.querySelectorAll<HTMLElement>(".ph-cell")[cells.length - 1].getBoundingClientRect() : null;
    const lastDayReachable = !!last && last.bottom <= body.getBoundingClientRect().bottom + 1;
    body.scrollTop = 0;
    return { chips: chips.length, singleDay, firstLineCut, linesCut, minRow: Math.min(...cells.map((r) => r.height)), misalign, lastDayReachable };
  });
}

async function open(browserName: string, playwright: PlaywrightWorkerArgs["playwright"], height: number, minFont: number): Promise<{ ctx: BrowserContext; close: () => Promise<void> }> {
  const opts = { viewport: { width: 360, height }, deviceScaleFactor: 3, colorScheme: "dark" as const, baseURL: "http://localhost:8787", timezoneId: "America/Los_Angeles", locale: "en-US" };
  if (browserName === "firefox") {
    const b = await playwright.firefox.launch({ firefoxUserPrefs: minFont ? { "font.minimum-size.x-western": minFont } : {} });
    const ctx = await b.newContext(opts);
    return { ctx, close: () => b.close() };
  }
  // Chromium reads the minimum font size from the profile's preferences, which the headless shell ignores.
  const dir = mkdtempSync(join(tmpdir(), "njt-minfont-"));
  mkdirSync(join(dir, "Default"));
  writeFileSync(join(dir, "Default", "Preferences"), JSON.stringify({ webkit: { webprefs: { minimum_font_size: minFont, minimum_logical_font_size: minFont } } }));
  const ctx = await playwright.chromium.launchPersistentContext(dir, {
    ...opts,
    isMobile: true,
    hasTouch: true,
    ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: "chromium" }),
  });
  return { ctx, close: () => ctx.close() };
}

const CASES = [
  // A phone screen with rows about 14 px tall.
  { height: 600, minFont: 0 },
  { height: 680, minFont: 0 },
  { height: 780, minFont: 0 },
  // A reader who has set a minimum font size of 14 px.
  { height: 780, minFont: 14 },
  { height: 600, minFont: 14 },
];

for (const { height, minFont } of CASES) {
  test(`phone chips show whole lines at 360x${height}, minimum font ${minFont || "off"}`, async ({ browserName, playwright }, info) => {
    const { ctx, close } = await open(browserName, playwright, height, minFont);
    try {
      await ctx.addInitScript(() => localStorage.setItem("njt.single", "true"));
      const page = ctx.pages()[0] ?? (await ctx.newPage());
      await signIn(page);
      await expect(page.locator(".ph-block").first()).toBeVisible();
      await page.waitForTimeout(300);
      const m = await measure(page);
      console.log(`${info.project.name} 360x${height} min ${minFont}: ${JSON.stringify(m)}`);
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${info.project.name}-chips-360x${height}-min${minFont}.png` });
      expect(m.singleDay).toBeGreaterThan(0);
      expect(m.firstLineCut).toEqual([]);
      expect(m.linesCut).toEqual([]);
      expect(m.misalign).toBeLessThan(1.5);
      expect(m.lastDayReachable).toBe(true);
    } finally {
      await close();
    }
  });
}
