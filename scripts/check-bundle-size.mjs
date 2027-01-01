// The bundle-size budget (docs/performance.md), run in CI after `npm run build`. Sizes are compressed
// as a browser receives them (gzip at level 9; Cloudflare serves Brotli, which is smaller still).
// Fails when the scripts, the styles or the page together pass their budget. Raise a budget only on
// purpose, in the same commit as the change that needs it, and say why there.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

// The service worker (sw.js) has its own budget and is not part of the page's: the browser fetches it after the page
// has loaded, in the background, and the page never waits on it.
// js raised from 21 to 21.2 KB on 2026-12-21 for months as columns (a choice drawn by the phone's column component), then
// to 21.4 KB, with the total from 26 to 26.2 KB, the same day, when the layout choice was split into two settings in
// the More menu (Horizontal or Vertical, Weekdays or Dates): weekday-aligned columns, opening the columns on today, and
// the More menu at every width cost about 270 bytes of script and 245 of page; the three-way selector, the 11 px toolbar
// rule and a shared two-button control won back what they could. Each raise is the smallest 0.1 KB step that fits.
// js raised to 22.2 KB, and the total to 27.2 KB, on 2027-01-01 for the About panel (what the app is, who made it, the
// source and license, the privacy notice and terms, the running version) and its keyboard handling. The studio's wordmark
// adds nothing to these bytes: it is its own same-origin file (public/cedarwood.svg, 6.8 KB, 3.3 KB compressed), fetched
// where it shows and kept by the service worker, which this budget doesn't count.
export const BUDGET_KB = { js: 22.2, css: 4.5, html: 1, total: 27.2, sw: 2.5 };

const dist = process.argv[2] ?? "dist";
const files = [];
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else files.push(p);
  }
};
walk(dist);
const kinds = { js: 0, css: 0, html: 0, sw: 0 };
const rows = [];
for (const f of files) {
  const kind = f.endsWith("sw.js") ? "sw" : f.endsWith(".js") ? "js" : f.endsWith(".css") && f.includes("assets") ? "css" : f.endsWith("index.html") ? "html" : null;
  if (!kind) continue;
  const raw = readFileSync(f);
  const gz = gzipSync(raw, { level: 9 }).length;
  kinds[kind] += gz;
  rows.push(`${f.padEnd(40)} ${(raw.length / 1024).toFixed(1).padStart(7)} KB raw ${(gz / 1024).toFixed(1).padStart(6)} KB gzip`);
}
const total = kinds.js + kinds.css + kinds.html;
console.log(rows.join("\n"));
let failed = false;
for (const [k, v] of Object.entries({ ...kinds, total })) {
  const kb = v / 1024;
  const ok = kb <= BUDGET_KB[k];
  if (!ok) failed = true;
  console.log(`${k.padEnd(6)} ${kb.toFixed(1).padStart(6)} KB gzip, budget ${BUDGET_KB[k]} KB ${ok ? "ok" : "OVER BUDGET"}`);
}
process.exit(failed ? 1 : 0);
