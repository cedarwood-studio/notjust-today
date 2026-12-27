import { describe, expect, it } from "vitest";
import { createDemoSource } from "../sources/demo";
import { fetchRange } from "../core/range";
import { SyncEngine } from "./engine";
import { memoryStore } from "./store";

const TZ = "America/Los_Angeles";
const session = { userId: "t" };
const y2027 = fetchRange({ kind: "year", year: 2027 }, TZ);
const today = new Date(2027, 0, 5);

function setup() {
  const source = createDemoSource();
  const store = memoryStore();
  return { source, store, engine: new SyncEngine(source, session, store) };
}

describe("SyncEngine", () => {
  it("has nothing cached before the first sync, then serves the first paint from the cache", async () => {
    const { engine } = setup();
    expect(await engine.cached(y2027)).toBeNull();
    const first = await engine.sync(y2027);
    expect(first.stats.initialLoads).toBe(6);
    const cached = await engine.cached(y2027);
    expect(cached?.events.length).toBe(first.events.length);
  });

  it("says when the calendars shown were last all brought up to date", async () => {
    const source = createDemoSource();
    let now = Date.parse("2027-01-05T12:00:00Z");
    const engine = new SyncEngine(source, session, memoryStore(), () => now);
    await engine.sync(y2027);
    const ids = (await engine.cached(y2027))!.calendars.map((c) => c.id);
    expect((await engine.cached(y2027))?.syncedAt).toBe(now);
    // One calendar caught up later: the year is as old as the one least recently brought up to date.
    const first = now;
    now += 3_600_000;
    await engine.sync(y2027, { force: true, only: new Set([ids[0]]) });
    expect((await engine.cached(y2027))?.syncedAt).toBe(first);
    // Switched-off calendars don't count; with only the fresh one shown, the year is as new as it.
    expect((await engine.cached(y2027, new Set(ids.slice(1))))?.syncedAt).toBe(now);
  });

  it("dates the last contact with the server by the calendar most recently brought up to date, switched off or not", async () => {
    // The offline age bound goes by this: one calendar switched off (never asked) or failing for a long time must not
    // make a session in daily use look ended, and one never loaded must not lift the bound for the rest.
    const source = createDemoSource();
    let now = Date.parse("2027-01-05T12:00:00Z");
    const engine = new SyncEngine(source, session, memoryStore(), () => now);
    await engine.sync(y2027);
    const ids = (await engine.cached(y2027))!.calendars.map((c) => c.id);
    const first = now;
    expect((await engine.cached(y2027))?.lastContact).toBe(first);
    now += 500 * 86_400_000;
    await engine.sync(y2027, { force: true, skip: new Set([ids[0]]) });
    const c = (await engine.cached(y2027))!;
    expect(c.syncedAt).toBe(first);
    expect(c.lastContact).toBe(now);
  });

  it("asks only for changes once a calendar is cached", async () => {
    const { engine } = setup();
    await engine.sync(y2027);
    const again = await engine.sync(y2027, { force: true });
    expect(again.stats).toEqual({ initialLoads: 0, deltas: 6, resyncs: 0, extensions: 0, polls: 0, failed: 0 });
    // A year arrow alone does not ask at all.
    expect((await engine.sync(y2027)).stats).toEqual({ initialLoads: 0, deltas: 0, resyncs: 0, extensions: 0, polls: 0, failed: 0 });
  });

  it("applies a moved event, an added one and a deletion", async () => {
    const { engine, source } = setup();
    const before = await engine.sync(y2027);
    const moved = source.simulateChange(today);
    const title = /"(.*)"/.exec(moved)![1];
    const after1 = await engine.sync(y2027, { force: true });
    const was = before.events.find((e) => e.title === title)!;
    const now = after1.events.find((e) => e.title === title)!;
    expect(now.kind === "timed" && was.kind === "timed" && now.start.getTime() - was.start.getTime()).toBe(7 * 86_400_000);
    expect(after1.events.filter((e) => e.title === title)).toHaveLength(1);

    source.simulateChange(today);
    const after2 = await engine.sync(y2027, { force: true });
    expect(after2.events.some((e) => e.title.startsWith("Weekend in Big Sur"))).toBe(true);

    source.simulateChange(today);
    const after3 = await engine.sync(y2027, { force: true });
    expect(after3.events.some((e) => e.title.startsWith("Weekend in Big Sur"))).toBe(false);
    expect(after3.stats.initialLoads).toBe(0);
  });

  it("reloads a calendar when its cursor is no longer valid", async () => {
    const { engine, source } = setup();
    await engine.sync(y2027);
    source.simulateChange(today);
    source.expireCursorsBefore(1);
    const res = await engine.sync(y2027, { force: true });
    expect(res.stats.resyncs).toBe(6);
    expect(res.stats.initialLoads).toBe(0);
  });

  it("loads only the missing range when the period moves outside the cached window, and nothing for a neighboring year", async () => {
    const { engine } = setup();
    await engine.sync(y2027);
    expect((await engine.sync(fetchRange({ kind: "year", year: 2028 }, TZ))).stats.initialLoads).toBe(0);
    expect((await engine.sync(fetchRange({ kind: "year", year: 2030 }, TZ))).stats.extensions).toBe(6);
  });

  it("clears the cache on disconnect", async () => {
    const { engine } = setup();
    await engine.sync(y2027);
    await engine.disconnect();
    expect(await engine.cached(y2027)).toBeNull();
  });
});

// ---- Behavior that came back from the first real use (2026-11-26): see docs/handover.md, "What changed after first use" ----
import { TemporaryFailure, type CalendarSource, type NormalizedEvent, type SourceCalendar } from "../sources/types";

const DAY = 86_400_000;
const ev = (calendarId: string, id: string, startDate: string): NormalizedEvent => ({ kind: "allDay", id, calendarId, title: id, startDate, endDateExclusive: startDate });

/** A scripted source: counts every call, and lets a test decide how deltas and loads behave. */
function scripted(ids: string[], opts: { changes?: (id: string, cursor: string) => "resync" | "ok" } = {}) {
  const calls = { listCalendars: 0, loads: [] as { id: string; start: number; end: number }[], changes: [] as { id: string; cursor: string }[] };
  let n = 0;
  let failLoads = false;
  const source: CalendarSource = {
    id: "scripted",
    async listCalendars() {
      calls.listCalendars++;
      return ids.map((id): SourceCalendar => ({ id, name: id, color: "#000000" }));
    },
    async loadEvents(_s, id, w) {
      calls.loads.push({ id, start: w.start.getTime(), end: w.end.getTime() });
      if (failLoads) throw new TemporaryFailure("down");
      // One event per window start, so a merge is visible.
      return { events: [ev(id, `${id}@${w.start.toISOString().slice(0, 10)}`, w.start.toISOString().slice(0, 10))], cursor: `c${++n}` };
    },
    async changesSince(_s, id, cursor) {
      calls.changes.push({ id, cursor });
      if (opts.changes?.(id, cursor) === "resync") return { kind: "resync" };
      return { kind: "changes", upserts: [], deletedIds: [], cursor };
    },
    async disconnect() {},
  };
  return { source, calls, failLoads: (v: boolean) => (failLoads = v) };
}

function engineWith(source: CalendarSource) {
  let t = Date.parse("2026-11-26T12:00:00Z");
  const engine = new SyncEngine(source, session, memoryStore(), () => t);
  return { engine, advance: (ms: number) => (t += ms) };
}

const y2026 = fetchRange({ kind: "year", year: 2026 }, TZ);
const y2027b = fetchRange({ kind: "year", year: 2027 }, TZ);
const y2028 = fetchRange({ kind: "year", year: 2028 }, TZ);

describe("SyncEngine: navigating", () => {
  it("asks for nothing when the year changes inside what is already loaded", async () => {
    const { source, calls } = scripted(["a", "b"]);
    const { engine } = engineWith(source);
    await engine.sync(y2026, { force: true });
    const before = { loads: calls.loads.length, changes: calls.changes.length, lists: calls.listCalendars };
    const res = await engine.sync(y2027b);
    expect(calls.loads.length).toBe(before.loads);
    expect(calls.changes.length).toBe(before.changes);
    expect(calls.listCalendars).toBe(before.lists);
    expect(res.stats).toMatchObject({ initialLoads: 0, deltas: 0, extensions: 0 });
  });

  it("fetches only the missing range outside the loaded window, and keeps the events already known", async () => {
    const { source, calls } = scripted(["a"]);
    const { engine } = engineWith(source);
    await engine.sync(y2026, { force: true });
    const first = calls.loads[0];
    const res = await engine.sync(y2028);
    expect(res.stats.extensions).toBe(1);
    expect(calls.loads).toHaveLength(2);
    // The second load starts where the first one ended; it does not re-ask for what is held.
    expect(calls.loads[1].start).toBe(first.end);
    // The new piece's event is added; the first load's event, dated at the very start of 2025, is more than two
    // years before 2028 and is let go (the retention bound below).
    expect(res.held.map((e) => e.id).sort()).toEqual([`a@${new Date(first.end).toISOString().slice(0, 10)}`]);
    // And the window now covers 2028, so the next visit asks for nothing.
    await engine.sync(y2028);
    expect(calls.loads).toHaveLength(2);
  });

  it("serves the held events synchronously-cheaply: cached() returns everything held, whatever the range", async () => {
    const { source } = scripted(["a"]);
    const { engine } = engineWith(source);
    await engine.sync(y2026, { force: true });
    const c = await engine.cached(y2028);
    expect(c?.held.length).toBe(1);
  });
});

describe("SyncEngine: a cursor Google refuses (410)", () => {
  it("makes one bounded reload of that calendar only, and replaces its cursor", async () => {
    const { source, calls } = scripted(["a", "b"], { changes: (id, cursor) => (id === "a" && cursor === "c1" ? "resync" : "ok") });
    const { engine, advance } = engineWith(source);
    await engine.sync(y2026, { force: true });
    expect(calls.loads.map((l) => l.id)).toEqual(["a", "b"]);
    advance(3_600_000); // an hour on: a cursor that has simply expired
    const res = await engine.sync(y2026, { force: true });
    expect(res.stats.resyncs).toBe(1);
    expect(calls.loads.filter((l) => l.id === "a")).toHaveLength(2);
    expect(calls.loads.filter((l) => l.id === "b")).toHaveLength(1);
    // The next refresh uses the replaced cursor, not the refused one.
    calls.changes.length = 0;
    await engine.sync(y2026, { force: true });
    expect(calls.changes.find((c) => c.id === "a")?.cursor).not.toBe("c1");
  });

  it("does not loop: a calendar whose cursors never work is read without one, and left alone between refreshes", async () => {
    const { source, calls } = scripted(["holiday"], { changes: () => "resync" });
    const { engine, advance } = engineWith(source);
    await engine.sync(y2026, { force: true });
    await engine.sync(y2026, { force: true }); // delta -> 410 -> reload without a cursor
    expect(calls.changes).toHaveLength(1);
    expect(calls.loads).toHaveLength(2);
    // Refresh after refresh inside a minute: no request at all for it.
    for (let i = 0; i < 5; i++) await engine.sync(y2026, { force: true });
    expect(calls.changes).toHaveLength(1);
    expect(calls.loads).toHaveLength(2);
    // After the minute it is read again in full, still without asking for a delta.
    advance(61_000);
    await engine.sync(y2026, { force: true });
    expect(calls.changes).toHaveLength(1);
    expect(calls.loads).toHaveLength(3);
  });

  it("backs off when the reload fails, keeps showing what it has, and still syncs the other calendars", async () => {
    const { source, calls, failLoads } = scripted(["a", "b"], { changes: (id) => (id === "a" ? "resync" : "ok") });
    const { engine, advance } = engineWith(source);
    const first = await engine.sync(y2026, { force: true });
    failLoads(true);
    const res = await engine.sync(y2026, { force: true });
    expect(res.stats.failed).toBe(1);
    expect(res.held.filter((e) => e.calendarId === "a")).toHaveLength(first.held.filter((e) => e.calendarId === "a").length);
    expect(calls.changes.filter((c) => c.id === "b")).toHaveLength(1);
    // Within the back-off nothing is asked for calendar a again, however often the app refreshes.
    const loadsAfterFail = calls.loads.length;
    const changesAfterFail = calls.changes.filter((c) => c.id === "a").length;
    for (let i = 0; i < 4; i++) await engine.sync(y2026, { force: true });
    expect(calls.loads.length).toBe(loadsAfterFail);
    expect(calls.changes.filter((c) => c.id === "a").length).toBe(changesAfterFail);
    // Later it tries again, and recovers.
    failLoads(false);
    advance(31 * 60_000);
    const later = await engine.sync(y2026, { force: true });
    expect(later.stats.failed).toBe(0);
  });
});

describe("SyncEngine: caches written before this version", () => {
  it("an old cache entry whose cursor Google refuses is healed within two refreshes", async () => {
    const { source, calls } = scripted(["a"], { changes: () => "resync" });
    const store = memoryStore();
    await store.putCalendars([{ id: "a", name: "a", color: "#000000" }]);
    // The shape the first release stored: no syncedAt, no cursorUsed.
    await store.put({ calendarId: "a", windowStart: y2026.start.toISOString(), windowEnd: new Date(y2026.end.getTime() + 366 * DAY).toISOString(), cursor: "old", events: [] });
    const engine = new SyncEngine(source, session, store, () => Date.parse("2026-11-26T12:00:00Z"));
    await engine.sync(y2026, { force: true });
    expect(calls.changes).toEqual([{ id: "a", cursor: "old" }]);
    expect(calls.loads).toHaveLength(1);
    // The reload's cursor is refused straight away too, so from here on the calendar is read without one.
    await engine.sync(y2026, { force: true });
    expect(calls.changes).toHaveLength(2);
    expect(calls.loads).toHaveLength(2);
    await engine.sync(y2026, { force: true });
    await engine.sync(y2026, { force: true });
    expect(calls.changes).toHaveLength(2);
    expect(calls.loads).toHaveLength(2);
  });
});

describe("SyncEngine: always open", () => {
  it("a refresh that finds nothing new writes nothing and returns the same held array", async () => {
    const { source } = scripted(["a", "b"]);
    const store = memoryStore();
    let writes = 0;
    const counted = { ...store, put: async (c: Parameters<typeof store.put>[0]) => { writes++; await store.put(c); }, putCalendars: async (c: SourceCalendar[]) => { writes++; await store.putCalendars(c); } };
    const engine = new SyncEngine(source, session, counted, () => Date.parse("2026-11-26T12:00:00Z"));
    await engine.sync(y2026, { force: true });
    const one = await engine.sync(y2026, { force: true }); // first accepted cursor: written once
    writes = 0;
    const two = await engine.sync(y2026, { force: true });
    const three = await engine.sync(y2026, { force: true });
    expect(writes).toBe(0);
    expect(two.held).toBe(one.held);
    expect(three.held).toBe(one.held);
    expect(three.calendars).toBe(one.calendars);
  });

  it("asks nothing at all about a calendar that is switched off, and still returns what it holds", async () => {
    const { source, calls } = scripted(["a", "off"]);
    const { engine } = engineWith(source);
    await engine.sync(y2026, { force: true });
    const held = (await engine.sync(y2026, { force: true })).held.filter((e) => e.calendarId === "off");
    calls.loads.length = 0;
    calls.changes.length = 0;
    const skip = new Set(["off"]);
    for (let i = 0; i < 3; i++) await engine.sync(y2026, { force: true, skip });
    await engine.sync(y2028, { skip }); // a year beyond the window: only "a" loads the missing part
    expect(calls.changes.filter((c) => c.id === "off")).toEqual([]);
    expect(calls.loads.filter((l) => l.id === "off")).toEqual([]);
    expect(calls.loads.filter((l) => l.id === "a")).toHaveLength(1);
    const res = await engine.sync(y2026, { skip });
    expect(res.held.filter((e) => e.calendarId === "off")).toEqual(held);
  });

  it("switching a calendar back on catches up that calendar only", async () => {
    const { source, calls } = scripted(["a", "b"]);
    const { engine } = engineWith(source);
    await engine.sync(y2026, { force: true });
    const lists = calls.listCalendars;
    calls.changes.length = 0;
    await engine.sync(y2026, { force: true, only: new Set(["b"]) });
    expect(calls.changes.map((c) => c.id)).toEqual(["b"]);
    expect(calls.listCalendars).toBe(lists);
  });

  it("keeps what is held bounded however far the years are walked", async () => {
    const { source } = scripted(["a"]);
    const { engine } = engineWith(source);
    await engine.sync(y2026, { force: true });
    let res = await engine.sync(y2026);
    for (let y = 2027; y <= 2045; y++) res = await engine.sync(fetchRange({ kind: "year", year: y }, TZ));
    // One event per load in this source; the held window never spans more than the period and two years each side.
    expect(res.held.length).toBeLessThanOrEqual(4);
    const span = Math.max(...res.held.map((e) => Date.parse((e as { startDate: string }).startDate))) - Math.min(...res.held.map((e) => Date.parse((e as { startDate: string }).startDate)));
    expect(span).toBeLessThanOrEqual((1 + 2 * 2) * 366 * DAY);
  });

  it("a sign-out during a sync ends it only after every calendar in flight has finished, and writes nothing after", async () => {
    const ids = ["a", "b", "c", "d", "e", "f"];
    const { source } = scripted(ids);
    const store = memoryStore();
    const engine = new SyncEngine(source, session, store, () => Date.parse("2026-11-26T12:00:00Z"));
    await engine.sync(y2026, { force: true });
    const ended = new Error("signed out");
    let open = 0;
    let max = 0;
    source.changesSince = async (_s, id, cursor) => {
      open++;
      max = Math.max(max, open);
      await new Promise((r) => setTimeout(r, id === "a" ? 1 : 20));
      open--;
      if (id === "a") throw ended;
      return { kind: "changes", upserts: [], deletedIds: [], cursor };
    };
    await expect(engine.sync(y2026, { force: true })).rejects.toBe(ended);
    expect(open).toBe(0);
    expect(max).toBeLessThanOrEqual(4);
  });
});
