// What period is on screen: a calendar year, or the twelve months from this one.

import { addDays, daysInMonth, make, startOfDateInZone, type PlainDate } from "./dates";
import type { TimeRange } from "../sources/types";

export interface MonthRef {
  year: number;
  /** 1..12 */
  month: number;
}

export type Period = { kind: "year"; year: number } | { kind: "next12"; from: MonthRef };

export function monthsOf(p: Period): MonthRef[] {
  const start = p.kind === "year" ? { year: p.year, month: 1 } : p.from;
  return Array.from({ length: 12 }, (_, i) => {
    const idx = start.month - 1 + i;
    return { year: start.year + Math.floor(idx / 12), month: (idx % 12) + 1 };
  });
}

export function firstDate(m: MonthRef): PlainDate {
  return make(m.year, m.month, 1);
}

export function lastDate(m: MonthRef): PlainDate {
  return make(m.year, m.month, daysInMonth(m.year, m.month));
}

export function periodDates(p: Period): { first: PlainDate; last: PlainDate } {
  const months = monthsOf(p);
  return { first: firstDate(months[0]), last: lastDate(months[11]) };
}

/** The instants to ask a source for, padded a day each side so zone differences never drop an edge event. */
export function fetchRange(p: Period, timeZone: string): TimeRange {
  const { first, last } = periodDates(p);
  return {
    start: startOfDateInZone(addDays(first, -1), timeZone),
    end: startOfDateInZone(addDays(last, 2), timeZone),
  };
}

export function periodLabel(p: Period): string {
  if (p.kind === "year") return String(p.year);
  const months = monthsOf(p);
  const fmt = (m: MonthRef) => `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][m.month - 1]} ${m.year}`;
  return `${fmt(months[0])} to ${fmt(months[11])}`;
}
