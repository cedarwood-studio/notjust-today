// A heavy, made-up account for the performance and memory tests (docs/performance.md):
// 15 calendars (13 here, the primary, and Google's holiday calendar, which refuses sync tokens) and
// 5,000 events over 2025 to 2027. Most are short meetings that the rule leaves off the
// year, as in a real work calendar; about a third are multi-day and show. Deterministic,
// so every run measures the same data. Every event is invented.

import { HOLIDAY_CALENDAR_ID, type FixtureEvent } from "./calendar";

export const HEAVY_USER = "heavy@example.com";
export const HEAVY_EVENT_COUNT = 5000;

export const HEAVY_CALENDARS = [
  "work", "team", "oncall", "travel", "family", "kids", "school", "sports",
  "music", "garden", "book-club", "volunteer", "health",
].map((name, i) => ({ id: `heavy-${name}@group.calendar.example`, name: `Heavy ${i + 1}: ${name}` }));

export { HOLIDAY_CALENDAR_ID };

const pad = (n: number) => String(n).padStart(2, "0");

/** A small seeded generator (mulberry32), so the data is the same on every run. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function dateOf(ordinal: number): { y: number; m: number; d: number } {
  const dt = new Date(ordinal * 86_400_000);
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}
const plain = (o: number) => {
  const { y, m, d } = dateOf(o);
  return `${y}-${pad(m)}-${pad(d)}`;
};

export function heavyEvents(): FixtureEvent[] {
  const r = rng(20261126);
  const first = Math.round(Date.UTC(2025, 0, 1) / 86_400_000);
  const last = Math.round(Date.UTC(2027, 11, 31) / 86_400_000);
  const span = last - first;
  const out: FixtureEvent[] = [];
  // About 30 holidays a year on the holiday calendar, single all-day.
  for (let y = 2025; y <= 2027; y++) {
    for (let k = 0; k < 30; k++) {
      const o = Math.round(Date.UTC(y, 0, 1) / 86_400_000) + Math.floor(r() * 365);
      out.push({ calendar: HOLIDAY_CALENDAR_ID, title: `Holiday ${y}-${k + 1}`, start: plain(o), end: plain(o) });
    }
  }
  let n = 0;
  while (out.length < HEAVY_EVENT_COUNT) {
    n++;
    const cal = HEAVY_CALENDARS[Math.floor(r() * HEAVY_CALENDARS.length)].id;
    const o = first + Math.floor(r() * span);
    const kind = r();
    if (kind < 0.55) {
      // A short meeting: fetched, never shown.
      const h = 8 + Math.floor(r() * 9);
      const mins = 30 + Math.floor(r() * 4) * 30;
      const end = h * 60 + mins;
      out.push({ calendar: cal, title: `Meeting ${n}`, start: `${plain(o)}T${pad(h)}:00`, end: `${plain(o)}T${pad(Math.floor(end / 60))}:${pad(end % 60)}` });
    } else if (kind < 0.7) {
      out.push({ calendar: cal, title: `Single day ${n}`, start: plain(o), end: plain(o) });
    } else if (kind < 0.9) {
      const len = 1 + Math.floor(r() * 13);
      out.push({ calendar: cal, title: `Multi-day stretch ${n} with a longer title`, start: plain(o), end: plain(Math.min(last, o + len)) });
    } else {
      const len = 1 + Math.floor(r() * 5);
      out.push({ calendar: cal, title: `Trip ${n}`, start: `${plain(o)}T18:00`, end: `${plain(Math.min(last, o + len))}T09:00` });
    }
  }
  return out;
}
