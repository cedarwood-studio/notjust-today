// What the screens talk to. The sync engine and the cache live in the browser;
// the source behind them is the HTTP source, whose requests the app's server
// forwards to the calendar service with the signed-in person's stored key.

import type { NormalizedEvent, SourceCalendar, TimeRange } from "./types";
import { deviceTimeZone } from "../core/dates";
import { SyncEngine, type SyncOptions } from "../sync/engine";
import { browserStore, type EventStore } from "../sync/store";
import { createHttpSource, type HttpSource } from "./http";
import type { ProOffer } from "./http/wire";

export interface YearData {
  calendars: SourceCalendar[];
  /** Everything this device holds for the calendars, whatever the period on screen. The screen filters it. */
  held: NormalizedEvent[];
  /** How many calendars could not be brought up to date this time (they retry on their own schedule). */
  failed: number;
  /** The zone the year is drawn in: the primary calendar's, else the device's. */
  timeZone: string;
  /** From the cache only: when the shown calendars were last all brought up to date (ms), if known. */
  syncedAt?: number | null;
  /** From the cache only: the last time any calendar was brought up to date (ms), if ever. */
  lastContact?: number | null;
}

export interface YearDataClient {
  /** Asks the server whether this browser is signed in. */
  isConnected(): Promise<boolean>;
  /** The Pro preorder the last `isConnected` answer carried, null (none open), or false (a copy that doesn't sell Pro, or not asked yet): no Pro entry. */
  proOffer(): ProOffer | null | false;
  /** This copy's own source code (SOURCE_URL) from the last `isConnected` answer, or null when the server named none. */
  sourceUrl(): string | null;
  /** From this device's cache, for the first paint. Null when nothing is cached. `skip`: calendars switched off. */
  cached(range: TimeRange, skip?: ReadonlySet<string>): Promise<YearData | null>;
  /**
   * Brings the cache up to date. Without `force` (a year arrow) a calendar that already holds the range is not asked
   * at all, and one that lacks part of it is asked for that part only. With `force` (opening, the timer, coming back)
   * every calendar is asked what changed. Calendars in `skip` (switched off) are never asked anything.
   */
  sync(range: TimeRange, opts?: SyncOptions): Promise<YearData>;
  /** Ends the connection at the server and clears this device's cache. */
  disconnect(): Promise<void>;
  /** Clears this device's cache only (after the server says the connection has ended). */
  forget(): Promise<void>;
}

function zoneOf(calendars: SourceCalendar[], fallback?: string): string {
  return calendars.find((c) => c.primary)?.timeZone ?? fallback ?? deviceTimeZone();
}

export function createHttpClient(opts: { source?: HttpSource; store?: EventStore } = {}): YearDataClient {
  const source = opts.source ?? createHttpSource();
  const session = { userId: "me" };
  let engine: Promise<SyncEngine> | null = null;
  const getEngine = () => (engine ??= (opts.store ? Promise.resolve(opts.store) : browserStore()).then((s) => new SyncEngine(source, session, s)));
  // One sync at a time: a refresh that starts while another runs waits for it, so two never race on the cache.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(job: () => Promise<T>): Promise<T> => {
    const run = queue.then(job, job);
    queue = run.catch(() => {});
    return run;
  };
  return {
    isConnected: () => source.isConnected(),
    proOffer: () => source.proOffer(),
    sourceUrl: () => source.sourceUrl(),
    async cached(range, skip) {
      const c = await (await getEngine()).cached(range, skip);
      return c && { ...c, failed: 0, timeZone: zoneOf(c.calendars) };
    },
    sync(range, opts) {
      return serial(async () => {
        const { calendars, held, stats } = await (await getEngine()).sync(range, opts);
        return { calendars, held, failed: stats.failed, timeZone: zoneOf(calendars, source.lastTimeZone()) };
      });
    },
    disconnect() {
      // The cache goes first: a tab closed between the two steps never leaves this account's year behind.
      return serial(async () => {
        await (await getEngine()).forget();
        await source.disconnect({ userId: "me" });
      });
    },
    // In the same queue as the syncs, so a sync in flight can never write the cache back after it was cleared.
    forget() {
      return serial(async () => {
        await (await getEngine()).forget();
      });
    },
  };
}
