// The demo calendar source: made-up events behind the same incremental
// interface the Google source will implement in the build. A "change" can be
// simulated (the mockup notes have a button) so the screens are built against
// deltas, not only initial loads.

import { overlaps } from "../../sync/engine";
import type { CalendarSource, ChangesResult, NormalizedEvent, Session, TimeRange } from "../types";
import { DEMO_CALENDARS, demoEvents } from "./data";

interface Change {
  version: number;
  calendarId: string;
  upserts: NormalizedEvent[];
  deletedIds: string[];
}

const WEEK_MS = 7 * 86_400_000;

export interface DemoSource extends CalendarSource {
  /**
   * Simulates an edit in the calendar service, in turn: a trip moves a week later,
   * then a new trip is added, then that trip is deleted. Returns a description.
   */
  simulateChange(today: Date): string;
  /** Forget old changes so older cursors become invalid (tests the resync path). */
  expireCursorsBefore(version: number): void;
}

export function createDemoSource(): DemoSource {
  const years = new Map<number, NormalizedEvent[]>();
  const eventsFor = (year: number) => {
    let list = years.get(year);
    if (!list) {
      list = demoEvents([year]);
      years.set(year, list);
    }
    return list;
  };
  // Live state: generated events, overridden by simulated edits.
  const overrides = new Map<string, NormalizedEvent | null>();
  const log: Change[] = [];
  let version = 0;
  let oldestValid = 0;
  let step = 0;
  // A fresh instance (a page reload) cannot honor an old cursor, as a real service would not either.
  const instance = Math.random().toString(36).slice(2, 10);

  const current = (window: TimeRange, calendarId: string): NormalizedEvent[] => {
    const out: NormalizedEvent[] = [];
    for (let y = window.start.getFullYear() - 1; y <= window.end.getFullYear(); y++) {
      for (const e of eventsFor(y)) {
        if (e.calendarId !== calendarId) continue;
        const o = overrides.has(e.id) ? overrides.get(e.id) : e;
        if (o && overlaps(o, window)) out.push(o);
      }
    }
    for (const [id, e] of overrides) if (e && id.startsWith("sim-") && e.calendarId === calendarId && overlaps(e, window)) out.push(e);
    return out;
  };

  const record = (calendarId: string, upserts: NormalizedEvent[], deletedIds: string[]) => {
    version++;
    log.push({ version, calendarId, upserts, deletedIds });
    for (const e of upserts) overrides.set(e.id, e);
    for (const id of deletedIds) overrides.set(id, null);
  };

  return {
    id: "demo",
    async listCalendars(_session: Session) {
      return DEMO_CALENDARS.map((c) => ({ ...c }));
    },
    async loadEvents(_session, calendarId, window) {
      return { events: current(window, calendarId), cursor: `demo:${instance}:${version}` };
    },
    async changesSince(_session, calendarId, cursor): Promise<ChangesResult> {
      const [, inst, v] = cursor.split(":");
      const from = Number(v);
      if (inst !== instance || !Number.isFinite(from) || from < oldestValid) return { kind: "resync" };
      const changes = log.filter((c) => c.version > from && c.calendarId === calendarId);
      return {
        kind: "changes",
        upserts: changes.flatMap((c) => c.upserts),
        deletedIds: changes.flatMap((c) => c.deletedIds),
        cursor: `demo:${instance}:${version}`,
      };
    },
    async disconnect(_session: Session) {},
    simulateChange(today: Date) {
      const y = today.getFullYear();
      const kind = step++ % 3;
      if (kind === 0) {
        // Move the trip nearest today a week later, choosing one that stays inside this year so it stays on screen.
        const trips = eventsFor(y)
          .map((e) => (overrides.has(e.id) ? overrides.get(e.id) : e))
          .filter((e): e is NormalizedEvent & { kind: "timed" } => !!e && e.kind === "timed" && e.calendarId === "travel")
          .filter((e) => new Date(e.end.getTime() + WEEK_MS).getFullYear() === y && e.start.getFullYear() === y);
        const dist = (e: { start: Date }) => Math.abs(e.start.getTime() - today.getTime());
        const t = trips.sort((a, b) => dist(a) - dist(b))[0];
        if (!t) return "Nothing to move";
        const moved = { ...t, start: new Date(t.start.getTime() + WEEK_MS), end: new Date(t.end.getTime() + WEEK_MS) };
        record(t.calendarId, [moved], []);
        return `Moved "${t.title}" a week later`;
      }
      if (kind === 1) {
        // Add a Friday 6 pm to Monday 9 am trip three weeks out.
        const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 21);
        while (d.getDay() !== 5) d.setDate(d.getDate() + 1);
        const start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 18);
        const end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 3, 9);
        record("travel", [{ kind: "timed", id: `sim-${version + 1}`, calendarId: "travel", title: "Weekend in Big Sur (new)", start, end }], []);
        return `Added "Weekend in Big Sur (new)"`;
      }
      const added = [...overrides.entries()].reverse().find(([id, e]) => id.startsWith("sim-") && e);
      if (!added) return "Nothing to delete";
      record("travel", [], [added[0]]);
      return `Deleted "${added[1]!.title}"`;
    },
    expireCursorsBefore(v: number) {
      oldestValid = v;
    },
  };
}
