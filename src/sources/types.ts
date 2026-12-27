// The contract the browser side of the app works against. The display rule, the
// sync engine and the screens only ever see these normalized types. In the app,
// the browser's CalendarSource is the HTTP source (src/sources/http), which asks
// the app's own server; the server turns each calendar service's answers into
// these types (Google's translation lives only in src/sources/google). The demo
// source (src/sources/demo) implements the same interface for the unit tests.

import type { PlainDate } from "../core/dates";

export interface Session {
  /** Opaque to the app; each source reads what it needs. */
  readonly userId: string;
}

export interface SourceCalendar {
  id: string;
  name: string;
  /** CSS color as the service shows it, for example "#039be5". */
  color: string;
  /** The account's main calendar; its time zone is the one the year is drawn in. */
  primary?: boolean;
  /** IANA time zone, for example "America/Los_Angeles". */
  timeZone?: string;
}

interface EventBase {
  id: string;
  calendarId: string;
  title: string;
  /** The signed-in person declined the invitation. */
  declined?: boolean;
  cancelled?: boolean;
}

export interface TimedEvent extends EventBase {
  kind: "timed";
  start: Date;
  end: Date;
}

export interface AllDayEvent extends EventBase {
  kind: "allDay";
  startDate: PlainDate;
  /** Exclusive, as Google and iCalendar give it: a one-day event on the 5th ends on the 6th. */
  endDateExclusive: PlainDate;
}

export type NormalizedEvent = TimedEvent | AllDayEvent;

export interface TimeRange {
  start: Date;
  end: Date;
}

/**
 * Opaque per-calendar position in a source's change stream. For Google it is a
 * sync token; the demo source holds a version number.
 */
export type SyncCursor = string;

export interface InitialLoad {
  /** Every event of this calendar overlapping the window. */
  events: NormalizedEvent[];
  cursor: SyncCursor;
}

export type ChangesResult =
  | {
      kind: "changes";
      /** New or changed events. May fall outside the cached window; the cache filters on read. */
      upserts: NormalizedEvent[];
      /** Ids of events deleted (or cancelled) since the cursor. */
      deletedIds: string[];
      cursor: SyncCursor;
    }
  /** The cursor is no longer valid (Google's 410 Gone): drop this calendar's cache and load again. */
  | { kind: "resync" };

export interface CalendarSource {
  /** "google", "demo", later "outlook" and so on. */
  id: string;
  listCalendars(session: Session): Promise<SourceCalendar[]>;
  /** Initial load for one calendar: recurring events expanded one per occurrence. */
  loadEvents(session: Session, calendarId: string, window: TimeRange): Promise<InitialLoad>;
  /** Only what changed in one calendar since the cursor. */
  changesSince(session: Session, calendarId: string, cursor: SyncCursor): Promise<ChangesResult>;
  disconnect(session: Session): Promise<void>;
}

/** A failure worth retrying later (network, rate limit, the service being down). Anything else ends the sync. */
export class TemporaryFailure extends Error {}

/** The request never reached the server: the device is offline, or the server can't be reached at all. */
export class NoConnection extends TemporaryFailure {
  constructor() {
    super("network");
  }
}
