// The display rule: which events appear on the year, and across which dates.
// Scope item 3 and acceptance checks 5 and 6.

import { addDays, dateInZone, daysBetween, type PlainDate } from "./dates";
import type { NormalizedEvent } from "../sources/types";

export const DAY_MS = 86_400_000;

/** "long": always shown. "single": a one-day all-day event, shown with the switch. "hidden": never shown. */
export type Display = "long" | "single" | "hidden";

export function classify(e: NormalizedEvent): Display {
  if (e.cancelled) return "hidden";
  if (e.kind === "timed") {
    // Absolute time, so a night with a daylight-saving change does not alter the answer.
    return e.end.getTime() - e.start.getTime() >= DAY_MS ? "long" : "hidden";
  }
  const days = daysBetween(e.startDate, e.endDateExclusive);
  if (days >= 2) return "long";
  if (days === 1) return "single";
  return "hidden";
}

// Working out an instant's date in a zone is the costly part of the rule, and a year change asks it again for
// every event. Events that did not change keep their identity across refreshes, so the answer is kept per event.
const covered = new WeakMap<NormalizedEvent, { timeZone: string; first: PlainDate; last: PlainDate }>();

/** First and last date (inclusive) the event covers in the display time zone. */
export function coveredDates(e: NormalizedEvent, timeZone: string): { first: PlainDate; last: PlainDate } {
  if (e.kind === "allDay") {
    return { first: e.startDate, last: addDays(e.endDateExclusive, -1) };
  }
  const hit = covered.get(e);
  if (hit && hit.timeZone === timeZone) return { first: hit.first, last: hit.last };
  const first = dateInZone(e.start, timeZone);
  // The end is exclusive: an event ending at midnight does not touch the next day.
  const lastRaw = dateInZone(new Date(e.end.getTime() - 1), timeZone);
  const last = lastRaw < first ? first : lastRaw;
  covered.set(e, { timeZone, first, last });
  return { first, last };
}

export interface Block {
  id: string;
  calendarId: string;
  title: string;
  first: PlainDate;
  last: PlainDate;
  display: "long" | "single";
  event: NormalizedEvent;
}

export interface RuleOptions {
  timeZone: string;
  showSingleDay: boolean;
  hiddenCalendars?: ReadonlySet<string>;
  /** Declined events; hidden by default. */
  showDeclined?: boolean;
}

export function selectBlocks(events: readonly NormalizedEvent[], opts: RuleOptions): Block[] {
  const out: Block[] = [];
  for (const e of events) {
    if (opts.hiddenCalendars?.has(e.calendarId)) continue;
    if (e.declined && !opts.showDeclined) continue;
    const display = classify(e);
    if (display === "hidden") continue;
    if (display === "single" && !opts.showSingleDay) continue;
    const { first, last } = coveredDates(e, opts.timeZone);
    out.push({ id: e.id, calendarId: e.calendarId, title: e.title, first, last, display, event: e });
  }
  return out;
}
