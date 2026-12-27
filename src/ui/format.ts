import { MONTH_SHORT, WEEKDAY_SHORT, parse, weekday, type PlainDate } from "../core/dates";
import { lengthInDays } from "../core/layout";
import type { Block } from "../core/rule";

export function plainLabel(d: PlainDate, withYear: boolean): string {
  const { y, m, day } = parse(d);
  return `${WEEKDAY_SHORT[weekday(d)]}, ${MONTH_SHORT[m - 1]} ${day}${withYear ? `, ${y}` : ""}`;
}

// Making a formatter costs far more than using one, and every timed block on the year needs two.
const instantFormats = new Map<string, Intl.DateTimeFormat>();

function instantLabel(t: Date, timeZone: string, withYear: boolean): string {
  const key = `${timeZone}|${withYear}`;
  let f = instantFormats.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      month: "short",
      day: "numeric",
      year: withYear ? "numeric" : undefined,
      hour: "numeric",
      minute: "2-digit",
    });
    instantFormats.set(key, f);
  }
  return f.format(t);
}

export function blockDates(b: Block, timeZone: string): string {
  const crossesYear = b.first.slice(0, 4) !== b.last.slice(0, 4);
  const e = b.event;
  if (e.kind === "timed") {
    return `${instantLabel(e.start, timeZone, crossesYear)} to ${instantLabel(e.end, timeZone, crossesYear)}`;
  }
  if (b.first === b.last) return `${plainLabel(b.first, false)}, all day`;
  return `${plainLabel(b.first, crossesYear)} to ${plainLabel(b.last, crossesYear)}`;
}

export function blockLength(b: Block): string {
  const n = lengthInDays(b);
  return n === 1 ? "1 day" : `${n} days`;
}

export function blockAccessibleName(b: Block, calendarName: string, timeZone: string): string {
  return `${b.title}. ${blockDates(b, timeZone)}. ${calendarName} calendar.`;
}

export const timeFormat = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });

export function updatedLabel(last: Date | null, now: Date): string {
  if (!last) return "Loading";
  const s = Math.round((now.getTime() - last.getTime()) / 1000);
  if (s < 60) return "Updated just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `Updated ${m} min ago`;
  return `Updated at ${timeFormat.format(last)}`;
}

/** Black or white text, whichever reads better on the calendar's color. */
export function textOn(hex: string): string {
  const v = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  // Contrast against white vs. near-black.
  return (1.05 / (lum + 0.05) >= (lum + 0.05) / 0.0603) ? "#ffffff" : "#1a1a1a";
}
