// Made-up calendars and events for the mockup. Generated per year from rules
// ("the third Friday of January") so the mockup stays meaningful in any year.
// Timed events use the device's local time, which is the mockup's display zone.

import { addDays, daysInMonth, make, weekday, type PlainDate } from "../../core/dates";
import type { NormalizedEvent, SourceCalendar } from "../types";

// Colors from Google Calendar's own palette, as the real calendars will arrive.
export const DEMO_CALENDARS: SourceCalendar[] = [
  { id: "personal", name: "Personal", color: "#039be5" },
  { id: "travel", name: "Travel", color: "#f4511e" },
  { id: "family", name: "Family", color: "#33b679" },
  { id: "school", name: "Kids' school", color: "#f6bf26" },
  { id: "work", name: "Work", color: "#8e24aa" },
  { id: "holidays", name: "Holidays", color: "#616161" },
];

/** The n-th given weekday (0 = Sunday) of a month; n = -1 for the last. */
export function nthWeekday(y: number, m: number, wd: number, n: number): PlainDate {
  if (n > 0) {
    const first = make(y, m, 1);
    const shift = (wd - weekday(first) + 7) % 7;
    return addDays(first, shift + (n - 1) * 7);
  }
  const last = make(y, m, daysInMonth(y, m));
  return addDays(last, -((weekday(last) - wd + 7) % 7));
}

function at(d: PlainDate, hour: number, minute = 0): Date {
  const [y, m, day] = d.split("-").map(Number);
  return new Date(y, m - 1, day, hour, minute);
}

const FRI = 5;
const MON = 1;
const TUE = 2;
const THU = 4;
const SUN = 0;

export function demoEventsForYear(y: number): NormalizedEvent[] {
  const ev: NormalizedEvent[] = [];
  let n = 0;
  const id = (s: string) => `${y}-${s}-${n++}`;

  const timed = (calendarId: string, title: string, start: Date, end: Date, extra: Partial<NormalizedEvent> = {}) =>
    ev.push({ kind: "timed", id: id(calendarId), calendarId, title, start, end, ...extra } as NormalizedEvent);
  const allDay = (calendarId: string, title: string, startDate: PlainDate, lastDate: PlainDate) =>
    ev.push({ kind: "allDay", id: id(calendarId), calendarId, title, startDate, endDateExclusive: addDays(lastDate, 1) });

  // Trips entered as timed events: the flight out Friday 6 pm, back Monday 9 am.
  const trip = (title: string, friday: PlainDate) => timed("travel", title, at(friday, 18), at(addDays(friday, 3), 9));
  trip("Tahoe ski weekend", nthWeekday(y, 1, FRI, 3));
  trip("Portland, Sam's wedding", nthWeekday(y, 5, FRI, 2));
  trip("Austin with Dana", nthWeekday(y, 9, FRI, 3));
  trip("Anniversary weekend, Mendocino", nthWeekday(y, 10, FRI, 4));
  // A work trip Sunday afternoon to Wednesday evening.
  const nycSun = nthWeekday(y, 3, SUN, 2);
  timed("work", "Client visit, New York", at(nycSun, 16), at(addDays(nycSun, 3), 20));
  // A conference, Tuesday morning to Thursday afternoon.
  const confTue = nthWeekday(y, 4, TUE, 3);
  timed("work", "Product conference, Denver", at(confTue, 8), at(addDays(confTue, 2), 17));
  // A road trip that crosses from April into May.
  const roadFri = nthWeekday(y, 4, FRI, -1);
  timed("travel", "Road trip up the coast", at(roadFri, 7), at(addDays(roadFri, 4), 19));
  // The two-week vacation, all-day.
  const vacSat = nthWeekday(y, 6, 6, 3);
  allDay("family", "Italy vacation", vacSat, addDays(vacSat, 14));

  // School breaks on their own calendar.
  allDay("school", "Mid-winter break", nthWeekday(y, 2, MON, 3), addDays(nthWeekday(y, 2, MON, 3), 4));
  allDay("school", "Spring break", nthWeekday(y, 4, MON, 1), addDays(nthWeekday(y, 4, MON, 1), 4));
  allDay("school", "Summer break", make(y, 6, 12), make(y, 8, 19));
  allDay("school", "Thanksgiving break", addDays(nthWeekday(y, 11, THU, 4), -3), addDays(nthWeekday(y, 11, THU, 4), 1));
  // Winter break crosses December into January.
  allDay("school", "Winter break", make(y, 12, 21), make(y + 1, 1, 1));

  // A crowded July: four blocks over the same weeks.
  const campMon = nthWeekday(y, 7, MON, 2);
  allDay("family", "Kids at camp", campMon, addDays(campMon, 11));
  const lakeFri = nthWeekday(y, 7, FRI, 2);
  timed("family", "Lake house with the Parks", at(lakeFri, 15), at(addDays(lakeFri, 3), 11));
  const offsiteTue = nthWeekday(y, 7, TUE, 3);
  timed("work", "Team offsite", at(offsiteTue, 9), at(addDays(offsiteTue, 2), 16));
  allDay("personal", "Grandparents visiting", addDays(campMon, 3), addDays(campMon, 9));

  // Christmas at Grandma's: all-day December 24 to 26 (acceptance check 6).
  allDay("family", "Christmas at Grandma's", make(y, 12, 24), make(y, 12, 26));
  // December 30 to January 2, timed (acceptance check 8).
  timed("travel", "New Year's at the cabin", at(make(y, 12, 30), 15), at(make(y + 1, 1, 2), 11));

  // Exactly 24 hours: shows (acceptance check 5).
  const onCallTue = nthWeekday(y, 8, TUE, 4);
  timed("work", "On call", at(onCallTue, 9), at(addDays(onCallTue, 1), 9));

  // A trip the person declined: hidden by default.
  const declinedFri = nthWeekday(y, 3, FRI, 4);
  timed("work", "Sales kickoff, Phoenix (declined)", at(declinedFri, 18), at(addDays(declinedFri, 3), 9), { declined: true });

  // Single all-day events: only with the switch on.
  allDay("family", "Mom's birthday", make(y, 2, 9), make(y, 2, 9));
  allDay("family", "Sam's birthday", make(y, 8, 3), make(y, 8, 3));
  allDay("personal", "Car registration due", make(y, 10, 6), make(y, 10, 6));
  allDay("holidays", "New Year's Day", make(y, 1, 1), make(y, 1, 1));
  allDay("holidays", "Memorial Day", nthWeekday(y, 5, MON, -1), nthWeekday(y, 5, MON, -1));
  allDay("holidays", "Independence Day", make(y, 7, 4), make(y, 7, 4));
  allDay("holidays", "Labor Day", nthWeekday(y, 9, MON, 1), nthWeekday(y, 9, MON, 1));
  allDay("holidays", "Thanksgiving", nthWeekday(y, 11, THU, 4), nthWeekday(y, 11, THU, 4));
  allDay("holidays", "Christmas Day", make(y, 12, 25), make(y, 12, 25));

  // Short timed events that never show (acceptance check 5): kept to prove the filter.
  const wk = nthWeekday(y, 3, TUE, 1);
  timed("work", "Weekly planning", at(wk, 10), at(wk, 11));
  timed("personal", "Dentist", at(addDays(wk, 7), 14), at(addDays(wk, 7), 15));
  timed("personal", "Dinner with Alex", at(addDays(wk, 3), 19), at(addDays(wk, 4), 1));
  timed("work", "Hackathon", at(addDays(wk, 14), 9), at(addDays(wk, 15), 8, 59));
  timed("family", "Soccer tournament", at(nthWeekday(y, 5, 6, 1), 8), at(nthWeekday(y, 5, 6, 1), 17));
  timed("travel", "Red-eye to Boston", at(nthWeekday(y, 9, THU, 1), 22), at(addDays(nthWeekday(y, 9, THU, 1), 1), 6));

  return ev;
}

export function demoEvents(years: number[]): NormalizedEvent[] {
  return years.flatMap(demoEventsForYear);
}
