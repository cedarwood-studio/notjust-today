// The sample year on the signed-out home page: the app's own display rule and
// layout, run over the made-up demo calendars, drawn as a static SVG. The files
// in public/ are generated from this and checked against it by sample.test.ts,
// so the picture can't drift from what the app actually shows.
// Regenerate: UPDATE_SAMPLE=1 npm test -- sample

import { MONTH_SHORT, daysInMonth, isWeekend, make, parse } from "../core/dates";
import { columnCount, layoutMonths, monthOffset } from "../core/layout";
import { monthsOf } from "../core/range";
import { selectBlocks } from "../core/rule";
import { DEMO_CALENDARS, demoEvents } from "../sources/demo/data";
import { textOn } from "../ui/format";

/** A fixed year, so the picture doesn't change on its own. */
export const SAMPLE_YEAR = 2027;
const TIME_ZONE = "America/Los_Angeles";

const PALETTES = {
  light: { bg: "#f7f6f2", we: "#ecE8de", line: "#d9d5cb", text: "#1f1f1f", muted: "#66645e" },
  dark: { bg: "#16181c", we: "#23272e", line: "#353942", text: "#e8e6e1", muted: "#a3a09a" },
};

const W = 1200;
const LABEL = 44;
const DAY_H = 15;
const LANE_H = 15;
const PAD = 3;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function sampleYearSvg(theme: keyof typeof PALETTES): string {
  const p = PALETTES[theme];
  const mode = "weekday" as const;
  const cols = columnCount(mode);
  const colW = (W - LABEL) / cols;
  const blocks = selectBlocks(demoEvents([SAMPLE_YEAR - 1, SAMPLE_YEAR, SAMPLE_YEAR + 1]), { timeZone: TIME_ZONE, showSingleDay: false });
  const rows = layoutMonths(blocks, monthsOf({ kind: "year", year: SAMPLE_YEAR }), mode);
  const lanes = Math.max(2, ...rows.map((r) => r.laneCount));
  const rowH = DAY_H + lanes * LANE_H + PAD * 2;
  const H = rows.length * rowH;
  const color = new Map(DEMO_CALENDARS.map((c) => [c.id, c.color]));
  const x = (col: number) => LABEL + col * colW;
  const out: string[] = [];
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif">`,
    `<rect width="${W}" height="${H}" fill="${p.bg}"/>`,
  );
  rows.forEach((row, i) => {
    const top = i * rowH;
    const { year, month } = row.month;
    const offset = monthOffset(row.month, mode);
    const days = daysInMonth(year, month);
    // Weekend shading, as runs of cells.
    for (let day = 1; day <= days; day++) {
      if (!isWeekend(make(year, month, day))) continue;
      out.push(`<rect x="${x(offset + day - 1).toFixed(1)}" y="${top}" width="${colW.toFixed(1)}" height="${rowH}" fill="${p.we}"/>`);
    }
    out.push(`<text x="6" y="${top + rowH / 2 + 4}" font-size="12" font-weight="700" fill="${p.text}">${MONTH_SHORT[month - 1]}</text>`);
    for (let day = 1; day <= days; day++) {
      out.push(`<text x="${(x(offset + day - 1) + 2).toFixed(1)}" y="${top + 11}" font-size="8" fill="${p.muted}">${day}</text>`);
    }
    for (const s of row.segments) {
      const c = color.get(s.block.calendarId) ?? "#616161";
      const bx = x(s.startCol) + 1;
      const bw = (s.endCol - s.startCol + 1) * colW - 2;
      const by = top + DAY_H + PAD + s.lane * LANE_H;
      out.push(`<rect x="${bx.toFixed(1)}" y="${by}" width="${bw.toFixed(1)}" height="${LANE_H - 2}" rx="3" fill="${c}"/>`);
      const room = Math.floor((bw - 6) / 5.6);
      const title = s.block.title.length > room ? `${s.block.title.slice(0, Math.max(0, room - 1))}…` : s.block.title;
      if (room >= 3) out.push(`<text x="${(bx + 3).toFixed(1)}" y="${by + 10}" font-size="9.5" font-weight="600" fill="${textOn(c)}">${esc(title)}</text>`);
    }
    out.push(`<line x1="0" y1="${top + rowH - 0.5}" x2="${W}" y2="${top + rowH - 0.5}" stroke="${p.line}"/>`);
  });
  out.push("</svg>");
  return `${out.join("\n")}\n`;
}

/** For the page's alt text: what the picture shows, read from the same data. */
export function sampleTitles(): string[] {
  const blocks = selectBlocks(demoEvents([SAMPLE_YEAR]), { timeZone: TIME_ZONE, showSingleDay: false });
  return [...new Set(blocks.filter((b) => parse(b.first).y === SAMPLE_YEAR).map((b) => b.title))];
}
