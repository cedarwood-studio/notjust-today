// The browser's calendar source: it asks the app's own server, which holds the
// signed-in person's key and forwards each read to the calendar service. The
// server stores no events; the browser keeps them in its cache (src/sync).
// Nothing here knows which calendar service is behind the server.

import { NoConnection, TemporaryFailure, type CalendarSource, type ChangesResult, type InitialLoad, type NormalizedEvent, type SourceCalendar, type TimeRange } from "../types";
export { NoConnection, TemporaryFailure };
import { calendarFromWire, fromWire, isTimeZone, proOfferFromWire, type CalendarsResponse, type EventsPage, type ProOffer } from "./wire";

/** The server says this browser is not signed in, or the service ended the connection. */
export class NotConnected extends Error {
  readonly ended: boolean;
  constructor(ended: boolean) {
    super(ended ? "session_ended" : "not_connected");
    this.ended = ended;
  }
}

/** A request that never got an answer: given up on after REQUEST_TIMEOUT_MS (slow, not offline), or never sent. */
const failure = (err: unknown) => (err instanceof DOMException && (err.name === "TimeoutError" || err.name === "AbortError") ? new TemporaryFailure("timeout") : new NoConnection());

const MAX_PAGES = 200;
/** A request that has not answered by then is given up on; the next refresh tries again. */
const REQUEST_TIMEOUT_MS = 20_000;

export interface HttpSource extends CalendarSource {
  /** The time zone the service gave with the last calendar list. */
  lastTimeZone(): string | undefined;
  isConnected(): Promise<boolean>;
  /** The Pro preorder, as the last session check gave it: null while none is open, false for a copy that doesn't sell Pro (and before the first check), which shows no Pro entry at all. */
  proOffer(): ProOffer | null | false;
  /** This copy's own source code (SOURCE_URL), as the last session check gave it, or null. */
  sourceUrl(): string | null;
}

export function createHttpSource(base = "", fetchImpl: typeof fetch = (...a) => fetch(...a)): HttpSource {
  let timeZone: string | undefined;
  let offer: ProOffer | null | false = false;
  let source: string | null = null;

  async function get<T>(path: string, params: Record<string, string>): Promise<{ status: number; body: T }> {
    const qs = new URLSearchParams(params).toString();
    let res: Response;
    try {
      res = await fetchImpl(`${base}${path}${qs ? `?${qs}` : ""}`, {
        credentials: "same-origin",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw failure(err);
    }
    if (res.status === 401) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new NotConnected(body.error === "session_ended");
    }
    if (res.status === 410) return { status: 410, body: {} as T };
    if (!res.ok) throw new TemporaryFailure(`HTTP ${res.status}`);
    return { status: res.status, body: (await res.json()) as T };
  }

  async function pages(path: string, params: Record<string, string>): Promise<{ events: NormalizedEvent[]; deletedIds: string[]; cursor: string } | null> {
    const events: NormalizedEvent[] = [];
    const deletedIds: string[] = [];
    let page: string | undefined;
    for (let i = 0; i < MAX_PAGES; i++) {
      const { status, body } = await get<EventsPage>(path, page ? { ...params, page } : params);
      if (status === 410) return null;
      for (const raw of body.events ?? []) {
        const e = fromWire(raw);
        if (e) events.push(e);
      }
      for (const id of body.deletedIds ?? []) if (typeof id === "string") deletedIds.push(id);
      if (body.next) {
        page = body.next;
        continue;
      }
      if (typeof body.cursor !== "string") throw new TemporaryFailure("no cursor");
      return { events, deletedIds, cursor: body.cursor };
    }
    throw new TemporaryFailure("too many pages");
  }

  return {
    id: "http",
    lastTimeZone: () => timeZone,
    async isConnected() {
      let res: Response;
      try {
        res = await fetchImpl(`${base}/api/session`, { credentials: "same-origin", headers: { accept: "application/json" }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      } catch (err) {
        throw failure(err);
      }
      if (!res.ok) throw new TemporaryFailure(`HTTP ${res.status}`);
      const body = (await res.json()) as { connected?: boolean; pro?: unknown; noPro?: unknown; source?: unknown };
      offer = body.noPro !== true && proOfferFromWire(body.pro);
      source = typeof body.source == "string" && body.source.startsWith("https://") ? body.source : null;
      return body.connected === true;
    },
    proOffer: () => offer,
    sourceUrl: () => source,
    async listCalendars(): Promise<SourceCalendar[]> {
      const { body } = await get<CalendarsResponse>("/api/calendars", {});
      if (isTimeZone(body.timeZone)) timeZone = body.timeZone;
      return (body.calendars ?? []).map(calendarFromWire).filter((c): c is SourceCalendar => !!c);
    },
    async loadEvents(_session, calendarId, window: TimeRange): Promise<InitialLoad> {
      const r = await pages("/api/events", { calendar: calendarId, from: window.start.toISOString(), to: window.end.toISOString() });
      if (!r) throw new TemporaryFailure("initial load refused");
      return { events: r.events.filter((e) => !e.cancelled), cursor: r.cursor };
    },
    async changesSince(_session, calendarId, cursor): Promise<ChangesResult> {
      const r = await pages("/api/changes", { calendar: calendarId, cursor });
      if (!r) return { kind: "resync" };
      const deleted = new Set(r.deletedIds);
      for (const e of r.events) if (e.cancelled) deleted.add(e.id);
      return { kind: "changes", upserts: r.events.filter((e) => !e.cancelled), deletedIds: [...deleted], cursor: r.cursor };
    },
    async disconnect() {
      let res: Response;
      try {
        res = await fetchImpl(`${base}/auth/disconnect`, { method: "POST", credentials: "same-origin", headers: { "x-notjust-today": "1" }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      } catch (err) {
        throw failure(err);
      }
      if (!res.ok && res.status !== 401) throw new TemporaryFailure(`HTTP ${res.status}`);
    },
  };
}
