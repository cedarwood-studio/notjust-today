// The always-open soak (docs/performance.md): the app's own timers driven by Playwright's fake
// clock, so hours of use run in minutes. 300 refreshes (every tenth with an event moved), 200 year
// changes, 100 layout switches and 100 hide-and-show cycles, on the heavy account, with heap,
// DOM nodes, listeners and stored events sampled after a forced garbage collection. Fails when
// any of them trends upward past its budget. Run: npm run perf:soak
import { expect, test, type Page } from "@playwright/test";
import { HEAVY_USER, heavyEvents } from "../fixtures/heavy";
import { control, resetGoogle, signIn, VIEWPORTS } from "../e2e/helpers";
import { apiWatch, cdpFor, censusDiff, detachedNodes, heapCensus, heavyAccount, record, round, settled, setHidden } from "./harness";

test.beforeEach(resetGoogle);
test.use({ viewport: VIEWPORTS.laptop });

/** The budgets. Measured values and the reasoning are in docs/performance.md. */
export const BUDGET = {
  /** Heap after GC may not grow more than this from the first sample after warm-up to the last. */
  heapGrowthMB: 1.5,
  /** Heap after GC never above this on the heavy account (15 calendars, 5,000 events). */
  heapCeilingMB: 8,
  /** DOM nodes (Chrome's count, which includes detached ones) never above this on the heavy account. */
  nodeCeiling: 9000,
  /** Nodes and listeners may not grow more than this from first to last sample. */
  nodeGrowth: 150,
  listenerGrowth: 20,
  /** Detached DOM nodes still held at the end, over what was held at the start. */
  detachedGrowth: 50,
};

const SCALE = Number(process.env.PERF_SOAK_SCALE ?? 1);
const ROUNDS = 10;
const MOVED = heavyEvents().filter((e) => e.title.startsWith("Trip ") && e.start.startsWith("2026-1")).slice(0, 3).map((e) => e.title);

async function storedEvents(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      new Promise<number>((ok) => {
        const open = indexedDB.open("notjust-today");
        open.onsuccess = () => {
          const db = open.result;
          const all = db.transaction("calendars", "readonly").objectStore("calendars").getAll();
          all.onsuccess = () => {
            ok((all.result as { events: unknown[] }[]).reduce((a, c) => a + c.events.length, 0));
            db.close();
          };
        };
        open.onerror = () => ok(-1);
      }),
  );
}

test("soak: hours of always-open use stay flat in heap, nodes, listeners and storage", async ({ page }) => {
  test.setTimeout(45 * 60_000);
  await heavyAccount();
  await signIn(page, HEAVY_USER);
  const api = apiWatch(page);
  const cdp = await cdpFor(page);

  /** Waits for the next forced refresh (it always starts with the calendar list), then for it to finish. */
  const refreshed = async (trigger: () => Promise<void>) => {
    const n = api.log.filter((a) => a.path === "/api/calendars").length;
    await trigger();
    await expect.poll(() => api.log.filter((a) => a.path === "/api/calendars").length, { timeout: 30_000 }).toBeGreaterThan(n);
    await api.idle(100);
  };

  const samples: Record<string, number>[] = [];
  const sample = async (round: number) => {
    const s = await settled(cdp, page);
    const stored = await storedEvents(page);
    const usage = await page.evaluate(async () => (await navigator.storage.estimate()).usage ?? 0);
    samples.push({ round, ...s, storedEvents: stored, storageMB: Math.round((usage / 1048576) * 100) / 100, requests: api.log.length });
  };

  // Warm-up: a few of everything, so caches and JIT settle before the first sample.
  for (let i = 0; i < 3; i++) await refreshed(() => page.clock.fastForward("05:01"));
  await page.getByRole("button", { name: "Next year" }).click();
  await page.getByRole("button", { name: "Previous year" }).click();
  await api.idle();
  const detachedStart = await detachedNodes(cdp);
  await sample(0);

  let census: Awaited<ReturnType<typeof heapCensus>> | undefined;
  let refreshes = 0;
  let years = 0;
  let layouts = 0;
  let visibility = 0;
  for (let r = 1; r <= ROUNDS; r++) {
    for (let i = 0; i < 30 * SCALE; i++) {
      if (i % 10 === 0) await control("move", { user: HEAVY_USER, title: MOVED[r % MOVED.length], days: r % 2 ? 1 : -1 });
      await refreshed(() => page.clock.fastForward("05:01"));
      refreshes++;
    }
    // Year changes: back and forth inside what is held, plus one trip beyond it and back.
    const steps = ["Next", "Previous", "Next", "Previous", "Next", "Previous", "Next", "Previous", "Next", "Next", "Previous", "Previous"];
    for (let i = 0; i < 20 * SCALE; i++) {
      await page.getByRole("button", { name: `${steps[i % steps.length]} year` }).click();
      await api.idle(50);
      years++;
    }
    // Back to 2026 whatever the walk left.
    while ((await page.locator(".year").textContent()) !== "2026") {
      const y = Number(await page.locator(".year").textContent());
      await page.getByRole("button", { name: y > 2026 ? "Previous year" : "Next year" }).click();
      await api.idle(50);
    }
    // Layout switches: column mode, and the window moving between the laptop and big-monitor layouts.
    for (let i = 0; i < 10 * SCALE; i++) {
      // The alignment setting lives in the closed More menu: pressed directly, as a click would.
      if (i % 2 === 0) await page.locator('.seg[aria-label="Alignment"] button:not(.on)').evaluate((b) => (b as HTMLElement).click());
      else await page.setViewportSize(i % 4 === 1 ? VIEWPORTS.large : VIEWPORTS.laptop);
      layouts++;
    }
    await page.setViewportSize(VIEWPORTS.laptop);
    // End each round in the column mode it started in, so the samples compare like with like.
    if (await page.locator('.seg[aria-label="Alignment"] button.on').textContent() !== "Weekdays") await page.locator('.seg[aria-label="Alignment"] button:first-child').evaluate((b) => (b as HTMLElement).click());
    // Hide and show: away for 10 minutes, then back, which refreshes.
    for (let i = 0; i < 10 * SCALE; i++) {
      await setHidden(page, true);
      await page.clock.fastForward("10:00");
      await api.idle(50);
      await setHidden(page, false);
      await page.waitForTimeout(100);
      await api.idle(100);
      visibility++;
    }
    await sample(r);
    if (r === 2 && process.env.PERF_CENSUS) census = await heapCensus(cdp);
  }
  const growth = census ? censusDiff(census, await heapCensus(cdp)) : undefined;
  const detachedEnd = await detachedNodes(cdp);
  const first = samples[0];
  const last = samples[samples.length - 1];
  const maxOf = (k: string) => Math.max(...samples.map((s) => s[k]));
  // Least-squares slope of the heap over the rounds, in MB per round.
  const xs = samples.map((s) => s.round);
  const ys = samples.map((s) => s.heapMB);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  const slope = xs.reduce((a, x, i) => a + (x - mx) * (ys[i] - my), 0) / xs.reduce((a, x) => a + (x - mx) ** 2, 0);
  const result = {
    counts: { refreshes, yearChanges: years, layoutSwitches: layouts, visibilityCycles: visibility },
    samples,
    heapGrowthMB: round(last.heapMB - first.heapMB, 2),
    heapSlopeMBPerRound: round(slope, 3),
    detachedStart,
    detachedEnd,
    ...(growth ? { growthByConstructor: growth } : {}),
  };
  record(`soak${process.env.PERF_LABEL ? "" : ""}`, result);

  expect(last.heapMB - first.heapMB, "heap growth after GC").toBeLessThanOrEqual(BUDGET.heapGrowthMB);
  expect(maxOf("heapMB"), "heap ceiling").toBeLessThanOrEqual(BUDGET.heapCeilingMB);
  expect(maxOf("nodes"), "node ceiling").toBeLessThanOrEqual(BUDGET.nodeCeiling);
  expect(last.nodes - first.nodes, "node growth").toBeLessThanOrEqual(BUDGET.nodeGrowth);
  expect(last.listeners - first.listeners, "listener growth").toBeLessThanOrEqual(BUDGET.listenerGrowth);
  expect(detachedEnd - detachedStart, "detached DOM nodes").toBeLessThanOrEqual(BUDGET.detachedGrowth);
  expect(last.storedEvents, "stored events").toBeLessThanOrEqual(first.storedEvents);
});

test("hidden tab: no refreshes while hidden, one on return", async ({ page }) => {
  test.setTimeout(5 * 60_000);
  await heavyAccount();
  await signIn(page, HEAVY_USER);
  const api = apiWatch(page);
  await api.idle();
  await setHidden(page, true);
  const n0 = api.log.length;
  // Half an hour away: six refresh periods.
  for (let i = 0; i < 6; i++) {
    await page.clock.fastForward("05:01");
    await api.idle(100);
  }
  const whileHidden = api.log.length - n0;
  const calendarsWhileHidden = api.log.slice(n0).filter((a) => a.path === "/api/calendars").length;
  const n1 = api.log.length;
  await setHidden(page, false);
  await page.waitForTimeout(500);
  await api.idle(200);
  const onReturn = api.log.slice(n1);
  const result = { requestsWhileHidden: whileHidden, refreshesWhileHidden: calendarsWhileHidden, refreshesOnReturn: onReturn.filter((a) => a.path === "/api/calendars").length, requestsOnReturn: onReturn.length };
  record("hidden", result);
  expect(result.refreshesWhileHidden).toBe(0);
  expect(result.refreshesOnReturn).toBe(1);
});
