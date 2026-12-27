// Writes one .ics file per test calendar from tests/fixtures/calendar.ts, for
// import into the test Google calendars (Google Calendar > Settings > Import).
// Usage: node scripts/make-test-ics.ts <outdir>
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CALENDARS, EVENTS, nextDay, zonedToUtc, type FixtureEvent } from "../tests/fixtures/calendar.ts";

const out = process.argv[2] ?? "out/ics";
mkdirSync(out, { recursive: true });

const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const dateOnly = (s: string) => s.replace(/-/g, "");
const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,");

function vevent(e: FixtureEvent, i: number): string[] {
  const lines = ["BEGIN:VEVENT", `UID:njt-test-${e.calendar}-${i}@notjust-today.invalid`, `DTSTAMP:${stamp(new Date("2026-11-26T00:00:00Z"))}`, `SUMMARY:${esc(e.title)}`];
  if (e.start.includes("T")) {
    lines.push(`DTSTART:${stamp(zonedToUtc(e.start))}`, `DTEND:${stamp(zonedToUtc(e.end))}`);
  } else {
    lines.push(`DTSTART;VALUE=DATE:${dateOnly(e.start)}`, `DTEND;VALUE=DATE:${dateOnly(nextDay(e.end))}`);
  }
  if (e.rrule) lines.push(`RRULE:${e.rrule}`);
  lines.push("TRANSP:OPAQUE", "END:VEVENT");
  return lines;
}

for (const cal of CALENDARS) {
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Cedarwood Studio//Not Just Today test data//EN", `X-WR-CALNAME:${esc(cal.name)}`];
  EVENTS.forEach((e, i) => {
    if (e.calendar === cal.id) lines.push(...vevent(e, i));
  });
  lines.push("END:VCALENDAR");
  const file = join(out, `${cal.id}.ics`);
  writeFileSync(file, lines.join("\r\n") + "\r\n");
  console.log(file);
}
