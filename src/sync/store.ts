// Where events are kept between polls: in the browser, per device. The server
// stores no events (scope: "It stores none of your events"). Disconnect clears it.

import type { NormalizedEvent, SourceCalendar, SyncCursor } from "../sources/types";

export interface CalendarCache {
  calendarId: string;
  /** The window the initial load covered, as ISO instants. */
  windowStart: string;
  windowEnd: string;
  /** Null when the service does not do cursors for this calendar: it is read again in full instead. */
  cursor: SyncCursor | null;
  /** The cursor has been accepted at least once. Caches written by the first release lack this. */
  cursorUsed?: boolean;
  /** When this calendar was last brought up to date, in ms. */
  syncedAt?: number;
  /** After a failure: do not ask again before this (ms), and how many failures in a row. */
  retryAt?: number;
  failures?: number;
  events: NormalizedEvent[];
}

export interface EventStore {
  getCalendars(): Promise<SourceCalendar[] | null>;
  putCalendars(c: SourceCalendar[]): Promise<void>;
  get(calendarId: string): Promise<CalendarCache | null>;
  put(cache: CalendarCache): Promise<void>;
  delete(calendarId: string): Promise<void>;
  clear(): Promise<void>;
}

export function memoryStore(): EventStore {
  let calendars: SourceCalendar[] | null = null;
  const map = new Map<string, CalendarCache>();
  return {
    async getCalendars() { return calendars; },
    async putCalendars(c) { calendars = c; },
    async get(id) { return map.get(id) ?? null; },
    async put(c) { map.set(c.calendarId, c); },
    async delete(id) { map.delete(id); },
    async clear() { calendars = null; map.clear(); },
  };
}

// Dates do not survive JSON, so timed events are stored with ISO strings.
type Stored = Omit<CalendarCache, "events"> & { events: unknown[] };
function toStored(c: CalendarCache): Stored {
  return { ...c, events: c.events.map((e) => (e.kind === "timed" ? { ...e, start: e.start.toISOString(), end: e.end.toISOString() } : e)) };
}
function fromStored(s: Stored): CalendarCache {
  return {
    ...s,
    events: s.events.map((raw) => {
      const e = raw as NormalizedEvent & { start: string; end: string };
      return e.kind === "timed" ? { ...e, start: new Date(e.start), end: new Date(e.end) } : e;
    }) as NormalizedEvent[],
  };
}

const DB = "notjust-today";
/** The database's first name: deleted on start so nothing is orphaned (the events load again from the server). Remove once every browser has run this. */
const OLD_DB = "year-view";
const CALS = "calendars";
const META = "meta";

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((ok, fail) => {
    r.onsuccess = () => ok(r.result);
    r.onerror = () => fail(r.error);
  });
}

/** IndexedDB in the browser; falls back to memory where it is unavailable (some private windows). */
export async function browserStore(): Promise<EventStore> {
  if (typeof indexedDB === "undefined") return memoryStore();
  try {
    indexedDB.deleteDatabase(OLD_DB);
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => {
      open.result.createObjectStore(CALS, { keyPath: "calendarId" });
      open.result.createObjectStore(META);
    };
    const db = await req(open);
    const tx = (name: string, mode: IDBTransactionMode) => db.transaction(name, mode).objectStore(name);
    return {
      async getCalendars() { return ((await req(tx(META, "readonly").get("calendars"))) as SourceCalendar[] | undefined) ?? null; },
      async putCalendars(c) { await req(tx(META, "readwrite").put(c, "calendars")); },
      async get(id) {
        const s = (await req(tx(CALS, "readonly").get(id))) as Stored | undefined;
        return s ? fromStored(s) : null;
      },
      async put(c) { await req(tx(CALS, "readwrite").put(toStored(c))); },
      async delete(id) { await req(tx(CALS, "readwrite").delete(id)); },
      async clear() {
        await req(tx(CALS, "readwrite").clear());
        await req(tx(META, "readwrite").clear());
      },
    };
  } catch {
    return memoryStore();
  }
}
