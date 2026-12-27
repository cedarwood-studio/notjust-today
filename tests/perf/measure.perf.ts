// Measurements for docs/performance.md: load, each interaction, heap, nodes, listeners, idle cost.
// Not a pass/fail suite (the budgets are in soak.perf.ts and scripts/check-bundle-size.mjs); it
// writes numbers to perf-results/<PERF_LABEL>.json. Run: PERF_LABEL=after npm run perf:measure
import { expect, test, type Page } from "@playwright/test";
import { HEAVY_USER, heavyEvents } from "../fixtures/heavy";
import { control, resetGoogle, signIn, VIEWPORTS } from "../e2e/helpers";
import { apiWatch, cdpFor, delta, heavyAccount, median, metrics, PAGE_PROBE, record, round, settled, timeInPage } from "./harness";

test.describe.configure({ mode: "serial" });
test.beforeEach(resetGoogle);
test.use({ viewport: VIEWPORTS.laptop });

const RUNS = Number(process.env.PERF_RUNS ?? 5);
/** A trip on screen in 2026, moved a day back and forth by the "one event changed" refresh. */
const MOVED = heavyEvents().find((e) => e.title.startsWith("Trip ") && e.start.startsWith("2026-1"))!.title;

async function signInHeavy(page: Page) {
  await heavyAccount();
  await page.addInitScript(PAGE_PROBE);
  await signIn(page, HEAVY_USER, { clock: false });
}

async function loadOnce(page: Page, cold: boolean) {
  const cdp = await cdpFor(page);
  if (cold) {
    // A signed-in browser with nothing kept: no HTTP cache, no stored events (the cookie stays).
    await page.goto("/robots.txt");
    await page.evaluate(() => new Promise((ok) => {
      const r = indexedDB.deleteDatabase("notjust-today");
      r.onsuccess = r.onerror = r.onblocked = () => ok(null);
    }));
    await cdp.send("Network.enable");
    await cdp.send("Network.clearBrowserCache");
  } else {
    await page.goto("/robots.txt");
  }
  const m0 = await metrics(cdp);
  await page.goto("/");
  await page.waitForFunction(() => {
    const p = (window as unknown as { __perf: Record<string, number | null> }).__perf;
    return p.synced !== null && p.synced > 0 && p.firstBlock !== null && p.firstBlock > 0;
  }, null, { timeout: 60_000 });
  await page.waitForTimeout(300);
  const m1 = await metrics(cdp);
  const r = await page.evaluate(() => {
    const p = (window as unknown as { __perf: Record<string, unknown> }).__perf;
    const res = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming;
    const fcp = performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? null;
    const isApi = (e: PerformanceResourceTiming) => new URL(e.name).pathname.startsWith("/api/");
    const statics = res.filter((e) => !isApi(e));
    const api = res.filter(isApi);
    const js = statics.find((e) => e.name.endsWith(".js"));
    const sum = (xs: PerformanceResourceTiming[], k: "transferSize" | "encodedBodySize" | "decodedBodySize") => xs.reduce((a, e) => a + e[k], 0);
    return {
      firstGridMs: p.firstRow as number,
      firstBlocksMs: p.firstBlock as number,
      syncedMs: p.synced as number,
      fcpMs: fcp,
      longTasks: p.longTasks as number[],
      staticRequests: statics.length + 1,
      staticTransferBytes: sum(statics, "transferSize") + nav.transferSize,
      staticDecodedBytes: sum(statics, "decodedBodySize") + nav.decodedBodySize,
      staticFromCache: statics.filter((e) => e.transferSize === 0).length,
      apiRequests: api.length,
      apiDecodedBytes: sum(api, "decodedBodySize"),
      jsResponseEndMs: js ? js.responseEnd : null,
      liveElements: document.getElementsByTagName("*").length,
    };
  });
  await cdp.detach();
  return { ...r, scriptMs: round((m1.ScriptDuration - m0.ScriptDuration) * 1000), taskMs: round((m1.TaskDuration - m0.TaskDuration) * 1000), layouts: m1.LayoutCount - m0.LayoutCount };
}

function summarize<T extends Record<string, unknown>>(runs: T[]) {
  const out: Record<string, unknown> = { runs: runs.length };
  for (const k of Object.keys(runs[0])) {
    const vals = runs.map((r) => r[k]);
    if (vals.every((v) => typeof v === "number")) out[k] = round(median(vals as number[]));
    else if (k === "longTasks") out[k] = (vals as number[][]).map((l) => l.length);
  }
  return out;
}

for (const rate of [1, 4]) {
  test(`load, heavy account, CPU x${rate}`, async ({ page }) => {
    test.setTimeout(10 * 60_000);
    await signInHeavy(page);
    const cdp = await cdpFor(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate });
    const cold = [];
    const warm = [];
    for (let i = 0; i < RUNS; i++) cold.push(await loadOnce(page, true));
    for (let i = 0; i < RUNS; i++) warm.push(await loadOnce(page, false));
    record(`load.cpu${rate}.cold`, summarize(cold));
    record(`load.cpu${rate}.warm`, summarize(warm));
  });
}

for (const rate of [1, 4]) {
  test(`interactions, heavy account, CPU x${rate}`, async ({ page }) => {
    test.setTimeout(10 * 60_000);
    await signInHeavy(page);
    const api = apiWatch(page);
    const cdp = await cdpFor(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate });
    const out: Record<string, unknown> = {};

    async function measure(name: string, steps: { sel: string; pre?: () => Promise<void> }[]) {
      const ms: number[] = [];
      const muts: number[] = [];
      const lts: number[] = [];
      const before = await metrics(cdp);
      for (let i = 0; i < RUNS; i++) {
        for (const s of steps) {
          if (s.pre) await s.pre();
          const r = await timeInPage(page, s.sel);
          ms.push(r.ms);
          muts.push(r.mutations);
          lts.push(r.longTasks);
        }
        await api.idle();
      }
      const after = await metrics(cdp);
      const d = delta(before, after);
      const n = RUNS * steps.length;
      out[name] = {
        medianMs: round(median(ms)),
        maxMs: round(Math.max(...ms)),
        medianMutations: median(muts),
        longTasks: lts.reduce((a, b) => a + b, 0),
        perActionScriptMs: round(d.scriptMs / n),
        perActionLayouts: round(d.layouts / n),
        perActionStyleRecalcs: round(d.styleRecalcs / n),
      };
    }

    out.yearRender = await settled(cdp, page);
    await measure("yearChange", [{ sel: 'button[aria-label="Next year"]' }, { sel: 'button[aria-label="Previous year"]' }]);
    await measure("columnSwitch", [{ sel: '.seg[aria-label="Alignment"] button:not(.on)' }, { sel: '.seg[aria-label="Alignment"] button:not(.on)' }]);
    await measure("singleDaySwitch", [{ sel: ".inline-switch input" }, { sel: ".inline-switch input" }]);
    // The Calendars list by its name: the toolbar's More menu is a .calmenu too, and is always in the page.
    const openMenu = async () => {
      if (!(await page.locator('.calmenu[aria-label="Calendars"]').count())) await page.locator(".calmenu-btn").click();
    };
    await measure("calendarToggle", [
      { sel: '.calmenu[aria-label="Calendars"] .switch-row:nth-child(3) input', pre: openMenu },
      { sel: '.calmenu[aria-label="Calendars"] .switch-row:nth-child(3) input', pre: openMenu },
    ]);
    await page.keyboard.press("Escape");

    // Laptop to big-monitor layout and back: a resize that changes the layout class.
    {
      const before = await metrics(cdp);
      const t: number[] = [];
      for (let i = 0; i < RUNS; i++) {
        for (const vp of [VIEWPORTS.large, VIEWPORTS.laptop]) {
          const t0 = Date.now();
          await page.setViewportSize(vp);
          await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0))));
          t.push(Date.now() - t0);
        }
      }
      const d = delta(before, await metrics(cdp));
      out.layoutClassSwitch = { medianWallMs: median(t), perActionScriptMs: round(d.scriptMs / (2 * RUNS)), perActionLayouts: round(d.layouts / (2 * RUNS)) };
    }

    // A background refresh with nothing changed, and one with one event moved.
    async function refresh(change: boolean) {
      const res = [];
      for (let i = 0; i < RUNS; i++) {
        if (change) await control("move", { user: HEAVY_USER, title: MOVED, days: i % 2 ? -1 : 1 });
        await page.waitForTimeout(5200); // the app ignores a return to the window within 5 s of its last refresh
        await api.idle();
        const n0 = api.log.length;
        const m0 = await metrics(cdp);
        const probe = () => page.evaluate(() => {
          const p = (window as unknown as { __perf: { mutations: number; idbReads: number; idbWrites: number } }).__perf;
          return { mutations: p.mutations, idbReads: p.idbReads, idbWrites: p.idbWrites };
        });
        const p0 = await probe();
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await page.waitForTimeout(100);
        await api.idle(300);
        await page.waitForTimeout(200);
        const m1 = await metrics(cdp);
        const p1 = await probe();
        res.push({ requests: api.log.length - n0, mutations: p1.mutations - p0.mutations, idbReads: p1.idbReads - p0.idbReads, idbWrites: p1.idbWrites - p0.idbWrites, ...delta(m0, m1) });
      }
      return summarize(res);
    }
    out.refreshUnchanged = await refresh(false);
    out.refreshOneChanged = await refresh(true);
    out.afterInteractions = await settled(cdp, page);
    record(`interactions.cpu${rate}`, out);
  });
}

test("memory after load, small and heavy accounts", async ({ page, browser }) => {
  test.setTimeout(5 * 60_000);
  await page.addInitScript(PAGE_PROBE);
  await signIn(page, "test@example.com", { clock: false });
  const cdp = await cdpFor(page);
  await page.waitForTimeout(500);
  record("memory.small", await settled(cdp, page));
  const ctx = await browser.newContext({ viewport: VIEWPORTS.laptop });
  const heavy = await ctx.newPage();
  await signInHeavy(heavy);
  const cdp2 = await cdpFor(heavy);
  await heavy.waitForTimeout(500);
  const m = await settled(cdp2, heavy);
  const storage = await heavy.evaluate(async () => (await navigator.storage.estimate()).usage ?? 0);
  record("memory.heavy", { ...m, storageMB: round(storage / 1048576, 2) });
  await ctx.close();
});

test("idle cost, visible and hidden, heavy account", async ({ page }) => {
  test.setTimeout(5 * 60_000);
  const IDLE_S = Number(process.env.PERF_IDLE_S ?? 65);
  await signInHeavy(page);
  const api = apiWatch(page);
  const cdp = await cdpFor(page);
  await page.waitForTimeout(1000);
  const mut = () => page.evaluate(() => (window as unknown as { __perf: { mutations: number } }).__perf.mutations);
  const out: Record<string, unknown> = {};
  for (const hidden of [false, true]) {
    if (hidden) {
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
        Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
        document.dispatchEvent(new Event("visibilitychange"));
      });
    }
    const m0 = await metrics(cdp);
    const u0 = await mut();
    const n0 = api.log.length;
    await page.waitForTimeout(IDLE_S * 1000);
    const m1 = await metrics(cdp);
    const d = delta(m0, m1);
    out[hidden ? "hidden" : "visible"] = { seconds: IDLE_S, ...d, cpuPercent: round((d.taskMs / (IDLE_S * 1000)) * 100, 3), mutations: (await mut()) - u0, requests: api.log.length - n0 };
  }
  record("idle", out);
  expect(true).toBe(true);
});
