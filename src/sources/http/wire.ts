// The JSON the app's server sends the browser, shared by both sides. It carries
// normalized events only; no calendar service's own types cross this line.

import type { AllDayEvent, NormalizedEvent, SourceCalendar, TimedEvent } from "../types";

export type WireEvent =
  | (Omit<TimedEvent, "start" | "end"> & { start: string; end: string })
  | AllDayEvent;

export interface CalendarsResponse {
  calendars: SourceCalendar[];
  /** The time zone of the account's primary calendar, when the service gives one. */
  timeZone?: string;
}

/** One page of an initial load or of a delta. */
export interface EventsPage {
  events: WireEvent[];
  /** Ids deleted or cancelled since the cursor (deltas only). */
  deletedIds: string[];
  /** Present when there is another page: pass it back as `page`. */
  next?: string;
  /** Present on the last page: the cursor for the next delta. */
  cursor?: string;
}

/** Returned with HTTP 410 when a cursor is no longer valid. */
export interface ResyncResponse {
  resync: true;
}

export interface SessionResponse {
  connected: boolean;
  /** Only to a signed-in browser, and only while the Pro preorder is open (PRO_URL, PRO_PRICE and PRO_SHIPS_BY set). */
  pro?: ProOffer;
  /** Sent (as true) only by a copy that doesn't sell Pro (PRO_PREORDER not "on"): the app then shows no Pro entry, not even the free question. */
  noPro?: true;
  /** SOURCE_URL, when this copy sets it: where its own source code is, linked from the About panel. */
  source?: string;
}

/** The Pro preorder: the payment page (a Stripe Payment Link, without the account reference: that is added only after the notice is accepted), the price as shown, and the month Pro is set to ship by. */
export interface ProOffer {
  url: string;
  price: string;
  shipsBy: string;
  /** This account has preordered: the entry reads "Pro preordered" and `url` is the thanks page. */
  done?: boolean;
  /** This account's bank payment is still clearing (never Pro): the entry reads "Preorder pending" and `url` is the thanks page. */
  pending?: boolean;
}

/** The server bounds the lengths (src/server/pro.ts); here only the shape and an https link (or, after a preorder, the thanks page) are checked. */
export function proOfferFromWire(v: unknown): ProOffer | null {
  const o = v as Partial<ProOffer> | null | undefined;
  return o && typeof o.price == "string" && typeof o.shipsBy == "string" && isProLink(o.url) ? (o as ProOffer) : null;
}

/** The answers to "What should Pro do first?" (src/server/poll.ts): more than one account, more services, calendar files and feeds. */
export const POLL_CHOICES = ["accounts", "calendars", "ical"] as const;
export type PollChoice = (typeof POLL_CHOICES)[number];
export const isPollChoice = (v: unknown): v is PollChoice => typeof v === "string" && (POLL_CHOICES as readonly string[]).includes(v);

/** POST /api/pro-start: where to go after the preorder notice was accepted. */
export interface ProStartResponse {
  url: string;
}

/** The same check as for an offer's link: an https address, or after a preorder the thanks page. */
export const isProLink = (v: unknown): v is string => typeof v === "string" && /^(https:\/\/|\/pro\/thanks$)/.test(v);

/** GET and POST /api/pro-vote: this browser's own answer, or null. Totals are never sent. */
export interface ProVoteResponse {
  choice: PollChoice | null;
}

export interface ErrorResponse {
  error: "not_connected" | "session_ended" | "bad_request" | "not_found" | "rate_limited" | "upstream" | "server";
  message: string;
}

export const LIMITS = {
  title: 300,
  calendarName: 200,
  id: 1024,
  cursor: 4096,
  /** Longest window one initial load may ask for. */
  windowDays: 5 * 366,
} as const;

const HEX = /^#[0-9a-fA-F]{6}$/;
const PLAIN_DATE = /^\d{4}-\d{2}-\d{2}$/;
const FALLBACK_COLOR = "#9e9e9e";

/** Strip control characters and cap the length. Text is always rendered as text, never as markup. */
export function cleanText(v: unknown, max: number, fallback = ""): string {
  if (typeof v !== "string") return fallback;
  const s = v.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return (s || fallback).slice(0, max);
}

export function cleanColor(v: unknown): string {
  return typeof v === "string" && HEX.test(v) ? v.toLowerCase() : FALLBACK_COLOR;
}

export function isPlainDate(v: unknown): v is string {
  return typeof v === "string" && PLAIN_DATE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
}

export function isTimeZone(v: unknown): v is string {
  if (typeof v !== "string" || v.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: v });
    return true;
  } catch {
    return false;
  }
}

export function toWire(e: NormalizedEvent): WireEvent {
  return e.kind === "timed" ? { ...e, start: e.start.toISOString(), end: e.end.toISOString() } : e;
}

/** Parse and check one event from the server. Returns null for anything malformed. */
export function fromWire(raw: unknown): NormalizedEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || typeof r.calendarId !== "string") return null;
  const base = {
    id: r.id.slice(0, LIMITS.id),
    calendarId: r.calendarId.slice(0, LIMITS.id),
    title: cleanText(r.title, LIMITS.title, "(No title)"),
    ...(r.declined === true ? { declined: true } : {}),
    ...(r.cancelled === true ? { cancelled: true } : {}),
  };
  if (r.kind === "timed") {
    const start = new Date(String(r.start));
    const end = new Date(String(r.end));
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
    return { ...base, kind: "timed", start, end };
  }
  if (r.kind === "allDay" && isPlainDate(r.startDate) && isPlainDate(r.endDateExclusive)) {
    return { ...base, kind: "allDay", startDate: r.startDate, endDateExclusive: r.endDateExclusive };
  }
  return null;
}

export function calendarFromWire(raw: unknown): SourceCalendar | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string") return null;
  return {
    id: r.id.slice(0, LIMITS.id),
    name: cleanText(r.name, LIMITS.calendarName, "Calendar"),
    color: cleanColor(r.color),
    ...(r.primary === true ? { primary: true } : {}),
    ...(isTimeZone(r.timeZone) ? { timeZone: r.timeZone } : {}),
  };
}
