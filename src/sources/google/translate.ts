// Google Calendar's JSON to the app's normalized types. Everything from Google is
// data: text is cleaned and capped, colors and dates are checked, and anything
// malformed is dropped rather than passed on.

import type { NormalizedEvent, SourceCalendar } from "../types";
import { LIMITS, cleanColor, cleanText, isPlainDate, isTimeZone } from "../http/wire";

/** The parts of a Google event the app asks for (see FIELDS in server.ts). */
export interface GoogleEvent {
  id?: unknown;
  status?: unknown;
  summary?: unknown;
  start?: { date?: unknown; dateTime?: unknown };
  end?: { date?: unknown; dateTime?: unknown };
  attendees?: { self?: unknown; responseStatus?: unknown }[];
}

export interface GoogleCalendarListEntry {
  id?: unknown;
  summary?: unknown;
  summaryOverride?: unknown;
  backgroundColor?: unknown;
  primary?: unknown;
  timeZone?: unknown;
  deleted?: unknown;
}

/**
 * The Calendar API still reports a calendar's color from Google's older palette (calendarList
 * backgroundColor), while Google Calendar itself shows the newer one. Checked on 2026-11-26 against
 * the test calendars: Tangerine came back as #fa573c, Sage #92e1c0, Banana #fad165, Grape #cd74e6,
 * Peacock #9fe1e7. This maps each palette color to the one Google Calendar shows; a custom color
 * the person picked comes back as itself and passes through.
 */
export const CALENDAR_COLORS: Record<string, string> = {
  "#ac725e": "#795548", // Cocoa
  "#d06b64": "#e67c73", // Flamingo
  "#f83a22": "#d50000", // Tomato
  "#fa573c": "#f4511e", // Tangerine
  "#ff7537": "#ef6c00", // Pumpkin
  "#ffad46": "#f09300", // Mango
  "#42d692": "#009688", // Eucalyptus
  "#16a765": "#0b8043", // Basil
  "#7bd148": "#7cb342", // Pistachio
  "#b3dc6c": "#c0ca33", // Avocado
  "#fbe983": "#e4c441", // Citron
  "#fad165": "#f6bf26", // Banana
  "#92e1c0": "#33b679", // Sage
  "#9fe1e7": "#039be5", // Peacock
  "#9fc6e7": "#4285f4", // Cobalt
  "#4986e7": "#3f51b5", // Blueberry
  "#9a9cff": "#7986cb", // Lavender
  "#b99aff": "#b39ddb", // Wisteria
  "#c2c2c2": "#616161", // Graphite
  "#cabdbf": "#a79b8e", // Birch
  "#cca6ac": "#ad1457", // Radicchio
  "#f691b2": "#d81b60", // Cherry blossom
  "#cd74e6": "#8e24aa", // Grape
  "#a47ae2": "#9e69af", // Amethyst
};

export function shownColor(apiColor: unknown): string {
  const c = cleanColor(apiColor);
  return CALENDAR_COLORS[c] ?? c;
}

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

export function translateEvent(raw: GoogleEvent, calendarId: string): { event?: NormalizedEvent; deletedId?: string } {
  if (typeof raw?.id !== "string" || !raw.id) return {};
  const id = raw.id.slice(0, LIMITS.id);
  if (raw.status === "cancelled") return { deletedId: id };
  const base = { id, calendarId, title: cleanText(raw.summary, LIMITS.title, "(No title)") };
  const declined = Array.isArray(raw.attendees) && raw.attendees.some((a) => a?.self === true && a.responseStatus === "declined");
  const extra = declined ? { declined: true } : {};
  const s = raw.start ?? {};
  const e = raw.end ?? {};
  if (isPlainDate(s.date) && isPlainDate(e.date)) {
    return { event: { ...base, ...extra, kind: "allDay", startDate: s.date, endDateExclusive: e.date } };
  }
  if (typeof s.dateTime === "string" && typeof e.dateTime === "string" && RFC3339.test(s.dateTime) && RFC3339.test(e.dateTime)) {
    const start = new Date(s.dateTime);
    const end = new Date(e.dateTime);
    if (!Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime())) return { event: { ...base, ...extra, kind: "timed", start, end } };
  }
  return {};
}

export function translateCalendar(raw: GoogleCalendarListEntry): SourceCalendar | null {
  if (typeof raw?.id !== "string" || !raw.id || raw.deleted === true) return null;
  return {
    id: raw.id.slice(0, LIMITS.id),
    // The name the person sees in Google Calendar: their own rename first.
    name: cleanText(typeof raw.summaryOverride === "string" && raw.summaryOverride ? raw.summaryOverride : raw.summary, LIMITS.calendarName, "Calendar"),
    color: shownColor(raw.backgroundColor),
    ...(raw.primary === true ? { primary: true } : {}),
    ...(isTimeZone(raw.timeZone) ? { timeZone: raw.timeZone } : {}),
  };
}
