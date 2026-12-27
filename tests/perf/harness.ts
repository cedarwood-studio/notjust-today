// Helpers for the performance and memory tests (docs/performance.md). They read Chrome's
// own counters through the DevTools protocol: heap after a forced garbage collection,
// DOM nodes, event listeners, layouts and style recalculations, script and task time.
import { writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import type { CDPSession, Page } from "@playwright/test";
import { control } from "../e2e/helpers";

export type Metrics = Record<string, number>;

export async function cdpFor(page: Page): Promise<CDPSession> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable", { timeDomain: "threadTicks" });
  return cdp;
}

export async function metrics(cdp: CDPSession): Promise<Metrics> {
  const { metrics: list } = await cdp.send("Performance.getMetrics");
  return Object.fromEntries(list.map((m) => [m.name, m.value]));
}

export async function gc(cdp: CDPSession): Promise<void> {
  // Twice: the first pass can leave objects that only become unreachable after finalizers run.
  await cdp.send("HeapProfiler.collectGarbage");
  await cdp.send("HeapProfiler.collectGarbage");
}

/** Heap, nodes and listeners after a forced collection. */
export async function settled(cdp: CDPSession, page: Page) {
  await gc(cdp);
  const m = await metrics(cdp);
  const live = await page.evaluate(() => document.getElementsByTagName("*").length);
  return { heapMB: round(m.JSHeapUsedSize / 1048576, 2), nodes: m.Nodes, liveElements: live, listeners: m.JSEventListeners, documents: m.Documents };
}

/** Counts "Detached" DOM nodes in a heap snapshot (nodes no longer in the page but still reachable). */
export async function detachedNodes(cdp: CDPSession): Promise<number> {
  await gc(cdp);
  const chunks: string[] = [];
  const on = (e: { chunk: string }) => chunks.push(e.chunk);
  cdp.on("HeapProfiler.addHeapSnapshotChunk", on);
  await cdp.send("HeapProfiler.takeHeapSnapshot", { reportProgress: false, captureNumericValue: false } as never);
  cdp.off("HeapProfiler.addHeapSnapshotChunk", on);
  const snap = JSON.parse(chunks.join("")) as { snapshot: { meta: { node_fields: string[]; node_types: [string[]] } }; nodes: number[]; strings: string[] };
  const fields = snap.snapshot.meta.node_fields;
  const nameAt = fields.indexOf("name");
  const step = fields.length;
  let n = 0;
  for (let i = 0; i < snap.nodes.length; i += step) if (snap.strings[snap.nodes[i + nameAt]].startsWith("Detached ")) n++;
  return n;
}

/** Object counts and sizes in a heap snapshot, by constructor name, for finding what grows. */
export async function heapCensus(cdp: CDPSession): Promise<Map<string, { count: number; size: number }>> {
  await gc(cdp);
  const chunks: string[] = [];
  const on = (e: { chunk: string }) => chunks.push(e.chunk);
  cdp.on("HeapProfiler.addHeapSnapshotChunk", on);
  await cdp.send("HeapProfiler.takeHeapSnapshot", { reportProgress: false } as never);
  cdp.off("HeapProfiler.addHeapSnapshotChunk", on);
  const snap = JSON.parse(chunks.join("")) as { snapshot: { meta: { node_fields: string[]; node_types: [string[]] } }; nodes: number[]; strings: string[] };
  const f = snap.snapshot.meta.node_fields;
  const types = snap.snapshot.meta.node_types[0];
  const [ti, ni, si] = [f.indexOf("type"), f.indexOf("name"), f.indexOf("self_size")];
  const out = new Map<string, { count: number; size: number }>();
  for (let i = 0; i < snap.nodes.length; i += f.length) {
    const key = `${types[snap.nodes[i + ti]]}:${snap.strings[snap.nodes[i + ni]].slice(0, 60)}`;
    const c = out.get(key) ?? { count: 0, size: 0 };
    c.count++;
    c.size += snap.nodes[i + si];
    out.set(key, c);
  }
  return out;
}

export function censusDiff(a: Map<string, { count: number; size: number }>, b: Map<string, { count: number; size: number }>, top = 20) {
  const rows: { key: string; count: number; bytes: number }[] = [];
  for (const [k, v] of b) {
    const o = a.get(k) ?? { count: 0, size: 0 };
    if (v.size - o.size !== 0 || v.count - o.count !== 0) rows.push({ key: k, count: v.count - o.count, bytes: v.size - o.size });
  }
  return rows.sort((x, y) => y.bytes - x.bytes).slice(0, top);
}

export const round = (v: number, d = 1) => Math.round(v * 10 ** d) / 10 ** d;
export const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN;
};

export function delta(a: Metrics, b: Metrics) {
  return {
    scriptMs: round((b.ScriptDuration - a.ScriptDuration) * 1000),
    taskMs: round((b.TaskDuration - a.TaskDuration) * 1000),
    layouts: b.LayoutCount - a.LayoutCount,
    styleRecalcs: b.RecalcStyleCount - a.RecalcStyleCount,
    layoutMs: round((b.LayoutDuration - a.LayoutDuration) * 1000),
    styleMs: round((b.RecalcStyleDuration - a.RecalcStyleDuration) * 1000),
  };
}

/** Installed before the app's own script: first grid and first block times, long tasks, DOM mutation counts. */
export const PAGE_PROBE = () => {
  const w = window as unknown as { __perf: Record<string, unknown> };
  const p: Record<string, unknown> = { firstRow: null, firstBlock: null, synced: null, longTasks: [] as number[], mutations: 0 };
  w.__perf = p;
  // IndexedDB reads and writes, counted.
  p.idbReads = 0;
  p.idbWrites = 0;
  try {
    const proto = IDBObjectStore.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const [name, kind] of [["get", "idbReads"], ["getAll", "idbReads"], ["put", "idbWrites"], ["delete", "idbWrites"], ["clear", "idbWrites"]] as const) {
      const orig = proto[name];
      proto[name] = function (this: unknown, ...a: unknown[]) {
        p[kind] = (p[kind] as number) + 1;
        return orig.apply(this, a);
      };
    }
  } catch {
    /* no IndexedDB */
  }
  const mark = (k: string) => {
    if (p[k] !== null) return;
    p[k] = -1;
    const t = performance.now();
    p[`${k}Dom`] = t;
    // The frame after the DOM change: close to when it was painted.
    requestAnimationFrame(() => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => (p[k] = performance.now());
      ch.port2.postMessage(0);
    });
  };
  new MutationObserver((records) => {
    p.mutations = (p.mutations as number) + records.length;
    if (p.firstRow === null && document.querySelector(".row, .ph-month")) mark("firstRow");
    if (p.firstBlock === null && document.querySelector(".block, .ph-block")) mark("firstBlock");
    if (p.synced === null && document.querySelector(".updated")?.textContent === "Updated just now") mark("synced");
  }).observe(document, { childList: true, subtree: true, attributes: true, characterData: true });
  try {
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) (p.longTasks as number[]).push(Math.round(e.duration));
    }).observe({ type: "longtask", buffered: true });
  } catch {
    /* not supported */
  }
};

/** Clicks an element in the page and times it to the frame after the change (a stand-in for interaction to next paint). */
export async function timeInPage(page: Page, selector: string): Promise<{ ms: number; mutations: number; longTasks: number }> {
  return page.evaluate(async (sel) => {
    const p = (window as unknown as { __perf: { mutations: number; longTasks: number[] } }).__perf;
    const el = document.querySelector<HTMLElement>(sel);
    if (!el) throw new Error(`no ${sel}`);
    const m0 = p.mutations;
    const lt0 = p.longTasks.length;
    const t0 = performance.now();
    el.click();
    await new Promise<void>((r) =>
      requestAnimationFrame(() => {
        const ch = new MessageChannel();
        ch.port1.onmessage = () => r();
        ch.port2.postMessage(0);
      }),
    );
    const ms = performance.now() - t0;
    // Let the observer callbacks for this change run.
    await new Promise((r) => setTimeout(r, 50));
    return { ms, mutations: p.mutations - m0, longTasks: p.longTasks.length - lt0 };
  }, selector);
}

export async function heavyAccount(): Promise<void> {
  // Google returns up to 1,000 events a page with the maxResults the server asks for; the stand-in does the same here.
  await control("page-size", { size: 1000 });
}

/** Counts /api requests and waits for them to finish. */
export function apiWatch(page: Page) {
  let inflight = 0;
  const log: { path: string; calendar: string | null }[] = [];
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (!u.pathname.startsWith("/api/")) return;
    inflight++;
    log.push({ path: u.pathname, calendar: u.searchParams.get("calendar") });
  });
  const done = (r: { url(): string }) => {
    if (new URL(r.url()).pathname.startsWith("/api/")) inflight--;
  };
  page.on("requestfinished", done);
  page.on("requestfailed", done);
  return {
    log,
    get inflight() {
      return inflight;
    },
    /** Resolves once no /api request has been open for `quietMs` of real time. */
    async idle(quietMs = 150, timeoutMs = 60_000) {
      const end = Date.now() + timeoutMs;
      let quietSince = Date.now();
      while (Date.now() < end) {
        await new Promise((r) => setTimeout(r, 25));
        if (inflight > 0) quietSince = Date.now();
        else if (Date.now() - quietSince >= quietMs) return;
      }
      throw new Error("api never went idle");
    },
  };
}

const OUT = "perf-results";
/** Results go to perf-results/<PERF_LABEL or "run">.json, merged by section. */
export function record(section: string, value: unknown) {
  mkdirSync(OUT, { recursive: true });
  const file = `${OUT}/${process.env.PERF_LABEL || "run"}.json`;
  const all = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  all[section] = value;
  writeFileSync(file, JSON.stringify(all, null, 2));
  console.log(`[perf] ${section}: ${JSON.stringify(value)}`);
}

export async function setHidden(page: Page, hidden: boolean) {
  await page.evaluate((h) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (h ? "hidden" : "visible") });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => h });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}
