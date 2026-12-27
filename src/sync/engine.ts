// Incremental sync, per calendar: one initial load for a window, then "changes
// since the cursor". First paint comes from the cache, and a year change inside
// what the cache holds asks the source for nothing.
//
// What the first real use taught (2026-11-26):
// - Moving to another year must not re-ask every calendar. Only a calendar that
//   does not hold the range is read, and only for the part it lacks.
// - Some calendars (Google's holiday calendars) refuse every cursor. A refused
//   cursor gets one bounded reload of that calendar; if the cursor was never
//   good, the calendar is read without one from then on, at most once a minute.
// - A failing calendar backs off and never stops the others or repeats on every
//   navigation.

import { TemporaryFailure, type CalendarSource, type NormalizedEvent, type Session, type SourceCalendar, type TimeRange } from "../sources/types";
import type { CalendarCache, EventStore } from "./store";

/** How far an initial load reaches beyond the period asked for, so a year arrow usually needs no new load. */
export const WINDOW_PAD_DAYS = 366;
const DAY_MS = 86_400_000;
/** One request never asks the source for more than this; a wider gap starts a fresh window instead. */
const MAX_PIECE_DAYS = 4 * 366;
/** A calendar read without a cursor is re-read at most this often. */
export const POLL_MIN_MS = 60_000;
/** A cursor that is refused this soon after it was handed out never worked: the calendar does not do cursors. */
const FRESH_CURSOR_MS = 10 * 60_000;
const BACKOFF_FIRST_MS = 30_000;
const BACKOFF_MAX_MS = 30 * 60_000;

export function overlaps(e: NormalizedEvent, range: TimeRange): boolean {
  if (e.kind === "timed") return e.end > range.start && e.start < range.end;
  // All-day dates, read as UTC midnights; the range is padded a day each side, which covers any zone.
  const s = Date.parse(`${e.startDate}T00:00:00Z`);
  const en = Date.parse(`${e.endDateExclusive}T00:00:00Z`);
  return en > range.start.getTime() - DAY_MS && s < range.end.getTime() + DAY_MS;
}

function covers(c: CalendarCache, range: TimeRange): boolean {
  return Date.parse(c.windowStart) <= range.start.getTime() && Date.parse(c.windowEnd) >= range.end.getTime();
}

export interface SyncStats {
  initialLoads: number;
  deltas: number;
  /** Calendars whose cursor was refused and that were reloaded. */
  resyncs: number;
  /** Calendars that gained the part of the range they lacked. */
  extensions: number;
  /** Calendars read again in full because they have no usable cursor. */
  polls: number;
  /** Calendars that could not be brought up to date (they back off). */
  failed: number;
}

export interface SyncOptions {
  /** Ask about changes in calendars that already hold the range. A year arrow does not; the timer, focus and opening do. */
  force?: boolean;
  /**
   * Calendars the person has switched off. They are not asked anything: no change check, no full read, no
   * load of a missing range. What is held for them stays in `held`, so switching one back on shows it at once.
   */
  skip?: ReadonlySet<string>;
  /** Force only these calendars (one just switched back on); the calendar list is not asked for again. */
  only?: ReadonlySet<string>;
}

export interface SyncResult {
  calendars: SourceCalendar[];
  /**
   * Everything this device holds, for every calendar, whatever the range. The screen filters it itself.
   * The same array as the last result when nothing held changed, so the screen can skip all work.
   */
  held: NormalizedEvent[];
  /** The part of it that overlaps the range asked for. */
  events: NormalizedEvent[];
  stats: SyncStats;
}

/** How many calendars are brought up to date at once: enough to hide round trips, few enough to be polite. */
export const SYNC_CONCURRENCY = 4;
/**
 * Events more than this far outside the period last shown are dropped from the device (memory and storage
 * stay bounded however far someone walks through the years). Going back there loads that part again.
 */
export const RETAIN_PAD_DAYS = 2 * 366;

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export class SyncEngine {
  /**
   * The engine's own copy of what the store holds, read once. The store is written only when something
   * changed; a refresh that finds nothing new reads and writes no storage at all.
   */
  private mem = new Map<string, CalendarCache>();
  private memCalendars: SourceCalendar[] | null = null;
  private loaded = false;
  private lastHeld: { refs: NormalizedEvent[][]; held: NormalizedEvent[] } | null = null;

  private source: CalendarSource;
  private session: Session;
  private store: EventStore;
  private now: () => number;

  constructor(source: CalendarSource, session: Session, store: EventStore, now: () => number = Date.now) {
    this.source = source;
    this.session = session;
    this.store = store;
    this.now = now;
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    const calendars = await this.store.getCalendars();
    if (calendars) for (const cal of calendars) {
      const c = await this.store.get(cal.id);
      if (c) this.mem.set(cal.id, c);
    }
    this.memCalendars = calendars;
    this.loaded = true;
  }

  /** All events held, in calendar order; the previous array when no calendar's events changed. */
  private heldFor(calendars: SourceCalendar[]): NormalizedEvent[] {
    const refs: NormalizedEvent[][] = [];
    for (const cal of calendars) {
      const c = this.mem.get(cal.id);
      if (c) refs.push(c.events);
    }
    const prev = this.lastHeld;
    if (prev && prev.refs.length === refs.length && prev.refs.every((r, i) => r === refs[i])) return prev.held;
    const held = refs.flat();
    this.lastHeld = { refs, held };
    return held;
  }

  /**
   * What the cache holds, without asking the source. Null when nothing is cached. `syncedAt`: when the calendar least
   * recently brought up to date was, among those not in `skip` (switched off), so the year is at least that fresh; null
   * when one of them has never been, or holds no time (caches written before syncedAt existed). `lastContact`: the most
   * recent time any calendar, switched off or not, was brought up to date, so the last time the server renewed the
   * session; null when none ever was. The offline age bound (src/ui/offline.ts) goes by this one: a calendar switched
   * off or failing for a long time says nothing about whether the session has ended.
   */
  async cached(range: TimeRange, skip?: ReadonlySet<string>): Promise<{ calendars: SourceCalendar[]; held: NormalizedEvent[]; events: NormalizedEvent[]; syncedAt: number | null; lastContact: number | null } | null> {
    await this.load();
    const calendars = this.memCalendars;
    if (!calendars) return null;
    const held = this.heldFor(calendars);
    let syncedAt: number | null = Infinity;
    let lastContact = 0;
    for (const c of calendars) {
      const t = this.mem.get(c.id)?.syncedAt;
      if (t! > lastContact) lastContact = t!;
      if (skip?.has(c.id)) continue;
      syncedAt = t === undefined || syncedAt === null ? null : Math.min(syncedAt, t);
    }
    return { calendars, held, events: held.filter((e) => overlaps(e, range)), syncedAt: syncedAt === Infinity ? null : syncedAt, lastContact: lastContact || null };
  }

  /** Bring the calendars up to date for the range and return what is held. */
  async sync(range: TimeRange, opts: SyncOptions = {}): Promise<SyncResult> {
    await this.load();
    const force = opts.force ?? false;
    const skip = opts.skip;
    const only = opts.only;
    const stats: SyncStats = { initialLoads: 0, deltas: 0, resyncs: 0, extensions: 0, polls: 0, failed: 0 };
    let calendars = this.memCalendars;
    if ((force && !only) || !calendars) {
      const listed = await this.source.listCalendars(this.session);
      const known = new Set(listed.map((c) => c.id));
      // Calendars removed from the account drop out of the cache.
      for (const old of calendars ?? []) {
        if (!known.has(old.id)) {
          this.mem.delete(old.id);
          await this.store.delete(old.id);
        }
      }
      // The same list as before keeps its identity (and is not written again).
      if (!calendars || !sameJson(calendars, listed)) {
        calendars = listed;
        this.memCalendars = listed;
        await this.store.putCalendars(listed);
      }
    }
    const list = calendars;
    // A few calendars at a time; a failure worth retrying stays with its calendar, anything else
    // (signed out, say) ends the sync.
    // The sync only returns, or throws, once every calendar started has finished, so nothing is written after.
    let next = 0;
    let fatal: { err: unknown } | null = null;
    const worker = async () => {
      while (next < list.length && !fatal) {
        const cal = list[next++];
        if (skip?.has(cal.id)) continue;
        const forceThis = force && (!only || only.has(cal.id));
        try {
          await this.bringUp(cal.id, this.mem.get(cal.id) ?? null, range, forceThis, stats);
        } catch (err) {
          if (err instanceof TemporaryFailure) stats.failed++;
          else fatal ??= { err };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(SYNC_CONCURRENCY, list.length) }, worker));
    if (fatal) throw (fatal as { err: unknown }).err;
    const held = this.heldFor(list);
    return { calendars: list, held, events: held.filter((e) => overlaps(e, range)), stats };
  }

  private async bringUp(id: string, cache: CalendarCache | null, range: TimeRange, force: boolean, stats: SyncStats): Promise<CalendarCache | null> {
    const t = this.now();
    if (cache?.retryAt && cache.retryAt > t) {
      stats.failed++; // still backing off: what is held is shown, and the screen says it is not fully up to date
      return cache;
    }
    try {
      return await this.step(id, cache, range, force, stats, t);
    } catch (err) {
      if (err instanceof TemporaryFailure && cache) {
        const failures = (cache.failures ?? 0) + 1;
        await this.remember({ ...cache, failures, retryAt: t + Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** (failures - 1)) });
      }
      throw err;
    }
  }

  private async step(id: string, cache: CalendarCache | null, range: TimeRange, force: boolean, stats: SyncStats, t: number): Promise<CalendarCache> {
    const pad = WINDOW_PAD_DAYS * DAY_MS;
    const fresh = async (): Promise<CalendarCache> => {
      stats.initialLoads++;
      const window = { start: new Date(range.start.getTime() - pad), end: new Date(range.end.getTime() + pad) };
      return this.read(id, window, t);
    };
    if (!cache) return this.save(await fresh());

    if (!covers(cache, range)) {
      // Read only the part of the range the calendar lacks, padded, and join it to what is held.
      const wStart = Date.parse(cache.windowStart);
      const wEnd = Date.parse(cache.windowEnd);
      const pieces: TimeRange[] = [];
      if (range.start.getTime() < wStart) pieces.push({ start: new Date(range.start.getTime() - pad), end: new Date(wStart) });
      if (range.end.getTime() > wEnd) pieces.push({ start: new Date(wEnd), end: new Date(range.end.getTime() + pad) });
      if (pieces.some((p) => p.end.getTime() - p.start.getTime() > MAX_PIECE_DAYS * DAY_MS)) return this.save(await fresh());
      stats.extensions++;
      let events = cache.events;
      let start = wStart;
      let end = wEnd;
      for (const p of pieces) {
        const got = await this.source.loadEvents(this.session, id, p);
        const ids = new Set(got.events.map((e) => e.id));
        events = [...events.filter((e) => !ids.has(e.id)), ...got.events];
        start = Math.min(start, p.start.getTime());
        end = Math.max(end, p.end.getTime());
      }
      // Keep what is held bounded: drop what lies far outside the period now shown.
      start = Math.max(start, range.start.getTime() - RETAIN_PAD_DAYS * DAY_MS);
      end = Math.min(end, range.end.getTime() + RETAIN_PAD_DAYS * DAY_MS);
      const kept: TimeRange = { start: new Date(start), end: new Date(end) };
      events = events.filter((e) => overlaps(e, kept));
      return this.save({ ...cache, events, windowStart: kept.start.toISOString(), windowEnd: kept.end.toISOString(), syncedAt: cache.syncedAt ?? t });
    }

    if (!force) return cache; // in sync as far as this navigation goes: the timer, focus and opening do the asking

    if (cache.cursor === null) {
      // No cursor to use: read the window again, but not more often than once a minute.
      if (t - (cache.syncedAt ?? 0) < POLL_MIN_MS) return cache;
      stats.polls++;
      const polled = await this.reload(id, cache, range, t, false);
      if (polled.windowStart === cache.windowStart && polled.windowEnd === cache.windowEnd && sameJson(polled.events, cache.events)) {
        // The same events as before (the usual case for a holiday calendar): keep them, write nothing.
        const same = { ...cache, syncedAt: t, retryAt: undefined, failures: undefined };
        this.mem.set(id, same);
        return same;
      }
      return this.save(polled);
    }

    const res = await this.source.changesSince(this.session, id, cache.cursor);
    if (res.kind === "resync") {
      stats.resyncs++;
      // Refused soon after it was handed out, and never once accepted: this calendar does not do cursors.
      const neverWorked = cache.cursorUsed !== true && cache.syncedAt !== undefined && t - cache.syncedAt < FRESH_CURSOR_MS;
      return this.save(await this.reload(id, cache, range, t, !neverWorked));
    }
    stats.deltas++;
    const changed = res.upserts.length > 0 || res.deletedIds.length > 0;
    if (!changed && res.cursor === cache.cursor && cache.cursorUsed === true && cache.retryAt === undefined) {
      // Nothing new: the held events keep their identity and nothing is written to storage.
      const same = { ...cache, syncedAt: t };
      this.mem.set(id, same);
      return same;
    }
    let events = cache.events;
    if (changed) {
      const gone = new Set([...res.deletedIds, ...res.upserts.map((e) => e.id)]);
      // Changes can arrive for any date; only those inside the held window are kept (the window is what is held).
      const window: TimeRange = { start: new Date(cache.windowStart), end: new Date(cache.windowEnd) };
      events = [...cache.events.filter((e) => !gone.has(e.id)), ...res.upserts.filter((e) => !e.cancelled && overlaps(e, window))];
    }
    return this.save({ ...cache, cursor: res.cursor, cursorUsed: true, syncedAt: t, events });
  }

  /** One bounded full read of a calendar: its held window (or, if that is huge or misses the range, the range padded). */
  private async reload(id: string, cache: CalendarCache, range: TimeRange, t: number, keepCursor: boolean): Promise<CalendarCache> {
    let window: TimeRange = { start: new Date(cache.windowStart), end: new Date(cache.windowEnd) };
    if (window.end.getTime() - window.start.getTime() > MAX_PIECE_DAYS * DAY_MS || !covers(cache, range)) {
      const pad = WINDOW_PAD_DAYS * DAY_MS;
      window = { start: new Date(range.start.getTime() - pad), end: new Date(range.end.getTime() + pad) };
    }
    const next = await this.read(id, window, t);
    return keepCursor ? next : { ...next, cursor: null };
  }

  private async read(id: string, window: TimeRange, t: number): Promise<CalendarCache> {
    const load = await this.source.loadEvents(this.session, id, window);
    return { calendarId: id, windowStart: window.start.toISOString(), windowEnd: window.end.toISOString(), cursor: load.cursor, cursorUsed: false, syncedAt: t, events: load.events };
  }

  /** Stores a calendar that was just brought up to date, which ends any back-off. */
  private async save(cache: CalendarCache): Promise<CalendarCache> {
    const done = { ...cache, retryAt: undefined, failures: undefined };
    await this.remember(done);
    return done;
  }

  private async remember(cache: CalendarCache): Promise<void> {
    this.mem.set(cache.calendarId, cache);
    await this.store.put(cache);
  }

  private reset(): void {
    this.mem.clear();
    this.memCalendars = null;
    this.lastHeld = null;
    this.loaded = true;
  }

  async disconnect(): Promise<void> {
    await this.store.clear();
    this.reset();
    await this.source.disconnect(this.session);
  }

  /** Clears this device's cache without telling the source. */
  async forget(): Promise<void> {
    await this.store.clear();
    this.reset();
  }
}
