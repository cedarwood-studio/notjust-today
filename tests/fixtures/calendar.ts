// The made-up test calendar. One source for both:
// - the fake Google server the browser tests run against (tests/fake-google), and
// - test calendars to import into a Google account of your own, to try a deployed copy
//   (scripts/make-test-ics.ts turns this into one .ics file per calendar).
// Every event is invented. Times are wall-clock times in America/Los_Angeles.
// All-day events give their first and last day (inclusive).

export const ZONE = "America/Los_Angeles";

export interface FixtureCalendar {
  id: string;
  name: string;
  color: string;
}

export interface FixtureEvent {
  calendar: string;
  title: string;
  /** "YYYY-MM-DDTHH:MM" for timed events, "YYYY-MM-DD" for all-day. */
  start: string;
  /** Timed: the end instant. All-day: the last day, inclusive. */
  end: string;
  /** An RRULE body, for example "FREQ=WEEKLY;COUNT=60". */
  rrule?: string;
  /** The signed-in person declined (only the fake server can express this). */
  declined?: boolean;
  /** Which acceptance check the event is there for. */
  note?: string;
}

export const CALENDARS: FixtureCalendar[] = [
  { id: "travel", name: "NJT test: Travel", color: "#f4511e" },
  { id: "family", name: "NJT test: Family", color: "#33b679" },
  { id: "school", name: "NJT test: Kids' school", color: "#f6bf26" },
  { id: "work", name: "NJT test: Work", color: "#8e24aa" },
  { id: "personal", name: "NJT test: Personal", color: "#039be5" },
];

export const EVENTS: FixtureEvent[] = [
  // Travel: trips entered as timed events, Friday 6 pm to Monday 9 am.
  { calendar: "travel", title: "Mendocino weekend", start: "2026-10-23T18:00", end: "2026-10-26T09:00" },
  { calendar: "travel", title: "Thanksgiving in Sacramento", start: "2026-11-25T16:00", end: "2026-11-29T12:00" },
  { calendar: "travel", title: "New Year's at the cabin", start: "2026-12-30T15:00", end: "2027-01-02T11:00", note: "check 8: on both years" },
  { calendar: "travel", title: "Tahoe ski weekend", start: "2027-01-15T18:00", end: "2027-01-18T09:00", note: "check 4 shape" },
  { calendar: "travel", title: "Road trip up the coast", start: "2027-04-30T07:00", end: "2027-05-04T19:00", note: "crosses a month" },
  { calendar: "travel", title: "Portland, Sam's wedding", start: "2027-05-14T18:00", end: "2027-05-17T09:00" },
  { calendar: "travel", title: "Red-eye to Boston", start: "2027-09-02T22:00", end: "2027-09-03T06:00", note: "short, never shown" },
  { calendar: "travel", title: "Austin with Dana", start: "2027-09-17T18:00", end: "2027-09-20T09:00" },

  // Family.
  { calendar: "family", title: "Sam's birthday", start: "2026-12-12", end: "2026-12-12", note: "check 6: single all-day" },
  { calendar: "family", title: "Christmas at Grandma's", start: "2026-12-24", end: "2026-12-26", note: "check 6" },
  { calendar: "family", title: "Mom's birthday", start: "2027-02-09", end: "2027-02-09", note: "single all-day" },
  { calendar: "family", title: "Italy vacation", start: "2027-06-19", end: "2027-07-03" },
  { calendar: "family", title: "Lake house with the Parks", start: "2027-07-09T15:00", end: "2027-07-12T11:00" },
  { calendar: "family", title: "Kids at camp", start: "2027-07-12", end: "2027-07-23" },
  { calendar: "family", title: "Christmas at Grandma's", start: "2027-12-24", end: "2027-12-26" },

  // Kids' school: all-day breaks, two of them across the new year.
  { calendar: "school", title: "Thanksgiving break", start: "2026-11-23", end: "2026-11-27" },
  { calendar: "school", title: "Winter break", start: "2026-12-21", end: "2027-01-01" },
  { calendar: "school", title: "Mid-winter break", start: "2027-02-15", end: "2027-02-19" },
  { calendar: "school", title: "Spring break", start: "2027-04-05", end: "2027-04-09" },
  { calendar: "school", title: "Summer break", start: "2027-06-12", end: "2027-08-19" },
  { calendar: "school", title: "Thanksgiving break", start: "2027-11-22", end: "2027-11-26" },
  { calendar: "school", title: "Winter break", start: "2027-12-20", end: "2027-12-31" },

  // Work.
  { calendar: "work", title: "Weekly planning", start: "2026-11-02T10:00", end: "2026-11-02T11:00", rrule: "FREQ=WEEKLY;COUNT=60", note: "check 5: recurring, one hour, never shown" },
  { calendar: "work", title: "On call", start: "2026-12-08T09:00", end: "2026-12-09T09:00", note: "check 5: Tuesday 9 am to Wednesday 9 am, exactly 24 hours, shown" },
  { calendar: "work", title: "Hackathon", start: "2026-12-15T09:00", end: "2026-12-16T08:59", note: "23 hours 59 minutes, never shown" },
  { calendar: "work", title: "Client visit, New York", start: "2027-03-14T16:00", end: "2027-03-17T20:00" },
  { calendar: "work", title: "Product conference, Denver", start: "2027-04-20T08:00", end: "2027-04-22T17:00" },
  { calendar: "work", title: "Summer intern program", start: "2027-07-06", end: "2027-07-30" },
  { calendar: "work", title: "Team offsite", start: "2027-07-20T09:00", end: "2027-07-22T16:00", note: "crowded July" },
  { calendar: "work", title: "On call", start: "2027-08-24T09:00", end: "2027-08-25T09:00" },

  // Personal.
  { calendar: "personal", title: "Family reunion", start: "2026-08-07", end: "2026-08-09", rrule: "FREQ=YEARLY;COUNT=3", note: "recurring all-day" },
  { calendar: "personal", title: "Dentist", start: "2026-12-03T14:00", end: "2026-12-03T15:00", note: "check 5: one hour, never shown" },
  { calendar: "personal", title: "Dinner with Alex", start: "2026-12-04T19:00", end: "2026-12-05T01:00", note: "check 5: 7 pm to 1 am, never shown" },
  { calendar: "personal", title: "Grandparents visiting", start: "2027-07-15", end: "2027-07-21" },
  { calendar: "personal", title: "Book club retreat", start: "2027-07-16T17:00", end: "2027-07-19T12:00", note: "crowded July" },
  { calendar: "personal", title: "Car registration due", start: "2027-10-06", end: "2027-10-06" },
];

/** Events only the fake server carries (Google's import cannot mark an event declined). */
export const FAKE_ONLY_EVENTS: FixtureEvent[] = [
  { calendar: "work", title: "Sales kickoff, Phoenix", start: "2027-03-26T18:00", end: "2027-03-29T09:00", declined: true },
];

/**
 * What Google's own "Holidays in United States" calendar looks like to the API: an id with a "#" and an "@",
 * single-day all-day events, and (the part that bit the first client) sync tokens it never accepts.
 */
export const HOLIDAY_CALENDAR_ID = "en.usa#holiday@group.v.calendar.google.com";
export const HOLIDAY_EVENTS: FixtureEvent[] = [
  { calendar: "en.usa", title: "Thanksgiving Day", start: "2026-11-26", end: "2026-11-26" },
  { calendar: "en.usa", title: "Christmas Day", start: "2026-12-25", end: "2026-12-25" },
  { calendar: "en.usa", title: "New Year's Day", start: "2027-01-01", end: "2027-01-01" },
  { calendar: "en.usa", title: "Independence Day", start: "2027-07-04", end: "2027-07-04" },
  { calendar: "en.usa", title: "Thanksgiving Day", start: "2027-11-25", end: "2027-11-25" },
  { calendar: "en.usa", title: "Independence Day", start: "2028-07-04", end: "2028-07-04" },
];

/** Calendar ids that need care in a URL: spaces, percent signs, ampersands, plus signs, accents and non-Latin text. */
export const ODD_CALENDAR_IDS = ["Family & Friends 100%", "Caf\u00e9 \u65e5\u672c 50% off+more", "a+b c@example.com#x"];

const zoneFormats = new Map<string, Intl.DateTimeFormat>();

/** Wall-clock time in ZONE ("YYYY-MM-DDTHH:MM") to the instant. */
export function zonedToUtc(local: string, zone: string = ZONE): Date {
  const [d, t] = local.split("T");
  const [y, m, day] = d.split("-").map(Number);
  const [hh, mm] = t.split(":").map(Number);
  const wanted = Date.UTC(y, m - 1, day, hh, mm);
  let guess = wanted;
  let f = zoneFormats.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
    zoneFormats.set(zone, f);
  }
  for (let i = 0; i < 3; i++) {
    const p = Object.fromEntries(
      f
        .formatToParts(new Date(guess))
        .map((x) => [x.type, x.value]),
    );
    const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute));
    guess += wanted - asUtc;
  }
  return new Date(guess);
}

/** The day after a plain date. */
export function nextDay(s: string): string {
  const d = new Date(`${s}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
