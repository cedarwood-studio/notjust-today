import { describe, expect, it } from "vitest";
import { classify, coveredDates, selectBlocks } from "./rule";
import type { NormalizedEvent } from "../sources/types";

const LA = "America/Los_Angeles";
const timed = (start: string, end: string, extra: Partial<NormalizedEvent> = {}): NormalizedEvent =>
  ({ kind: "timed", id: start, calendarId: "c", title: "t", start: new Date(start), end: new Date(end), ...extra }) as NormalizedEvent;
const allDay = (startDate: string, endDateExclusive: string, extra: Partial<NormalizedEvent> = {}): NormalizedEvent =>
  ({ kind: "allDay", id: startDate, calendarId: "c", title: "t", startDate, endDateExclusive, ...extra }) as NormalizedEvent;

describe("classify: timed events (acceptance check 5)", () => {
  it("hides a one-hour meeting", () => {
    expect(classify(timed("2027-03-02T10:00:00-08:00", "2027-03-02T11:00:00-08:00"))).toBe("hidden");
  });
  it("hides 7 pm to 1 am the next day", () => {
    expect(classify(timed("2027-03-02T19:00:00-08:00", "2027-03-03T01:00:00-08:00"))).toBe("hidden");
  });
  it("shows exactly 24 hours", () => {
    expect(classify(timed("2027-03-02T09:00:00-08:00", "2027-03-03T09:00:00-08:00"))).toBe("long");
  });
  it("hides 23 hours 59 minutes", () => {
    expect(classify(timed("2027-03-02T09:00:00-08:00", "2027-03-03T08:59:00-08:00"))).toBe("hidden");
  });
  it("shows Friday 6 pm to Monday 9 am", () => {
    expect(classify(timed("2027-01-15T18:00:00-08:00", "2027-01-18T09:00:00-08:00"))).toBe("long");
  });
  it("measures absolute time across the spring-forward night", () => {
    // 2027-03-14 02:00 local does not exist in Los Angeles; 9 am to 9 am local is only 23 hours.
    expect(classify(timed("2027-03-13T09:00:00-08:00", "2027-03-14T09:00:00-07:00"))).toBe("hidden");
    // 9 am to 10 am the next day local is 24 hours of real time.
    expect(classify(timed("2027-03-13T09:00:00-08:00", "2027-03-14T10:00:00-07:00"))).toBe("long");
  });
  it("measures absolute time across the fall-back night", () => {
    // 9 am to 9 am local across 2027-11-07 is 25 hours.
    expect(classify(timed("2027-11-06T09:00:00-07:00", "2027-11-07T09:00:00-08:00"))).toBe("long");
    // 9 am to 8:30 am the next day local is 24.5 hours of real time.
    expect(classify(timed("2027-11-06T09:00:00-07:00", "2027-11-07T08:30:00-08:00"))).toBe("long");
  });
  it("hides cancelled events", () => {
    expect(classify(timed("2027-01-15T18:00:00-08:00", "2027-01-18T09:00:00-08:00", { cancelled: true }))).toBe("hidden");
  });
});

describe("classify: all-day events (acceptance check 6)", () => {
  it("shows December 24 to 26 (end 27 exclusive)", () => {
    expect(classify(allDay("2027-12-24", "2027-12-27"))).toBe("long");
  });
  it("treats a two-day all-day event as long", () => {
    expect(classify(allDay("2027-05-01", "2027-05-03"))).toBe("long");
  });
  it("marks a one-day all-day event single", () => {
    expect(classify(allDay("2027-02-09", "2027-02-10"))).toBe("single");
  });
  it("hides a malformed zero-length all-day event", () => {
    expect(classify(allDay("2027-02-09", "2027-02-09"))).toBe("hidden");
  });
});

describe("coveredDates", () => {
  it("covers Friday to Monday for a 6 pm Friday to 9 am Monday trip", () => {
    expect(coveredDates(timed("2027-01-15T18:00:00-08:00", "2027-01-18T09:00:00-08:00"), LA)).toEqual({
      first: "2027-01-15",
      last: "2027-01-18",
    });
  });
  it("does not touch the next day when the event ends at midnight", () => {
    expect(coveredDates(timed("2027-03-02T00:00:00-08:00", "2027-03-04T00:00:00-08:00"), LA)).toEqual({
      first: "2027-03-02",
      last: "2027-03-03",
    });
  });
  it("uses the display time zone, not UTC", () => {
    const e = timed("2027-06-04T20:00:00-07:00", "2027-06-06T20:00:00-07:00");
    expect(coveredDates(e, LA)).toEqual({ first: "2027-06-04", last: "2027-06-06" });
    expect(coveredDates(e, "Asia/Kolkata")).toEqual({ first: "2027-06-05", last: "2027-06-07" });
    expect(coveredDates(e, "UTC")).toEqual({ first: "2027-06-05", last: "2027-06-07" });
  });
  it("covers Dec 24 to 26 for an all-day event ending Dec 27 exclusive", () => {
    expect(coveredDates(allDay("2027-12-24", "2027-12-27"), LA)).toEqual({ first: "2027-12-24", last: "2027-12-26" });
  });
  it("crosses the year boundary", () => {
    expect(coveredDates(timed("2027-12-30T15:00:00-08:00", "2028-01-02T11:00:00-08:00"), LA)).toEqual({
      first: "2027-12-30",
      last: "2028-01-02",
    });
  });
});

describe("selectBlocks", () => {
  const events = [
    timed("2027-01-15T18:00:00-08:00", "2027-01-18T09:00:00-08:00"),
    timed("2027-03-02T10:00:00-08:00", "2027-03-02T11:00:00-08:00"),
    allDay("2027-02-09", "2027-02-10"),
    { ...allDay("2027-04-01", "2027-04-05"), id: "other", calendarId: "other" } as NormalizedEvent,
    timed("2027-05-14T18:00:00-07:00", "2027-05-17T09:00:00-07:00", { declined: true }),
  ];
  it("keeps long events and drops short, single and declined ones by default", () => {
    const ids = selectBlocks(events, { timeZone: LA, showSingleDay: false }).map((b) => b.id);
    expect(ids).toEqual(["2027-01-15T18:00:00-08:00", "other"]);
  });
  it("adds single all-day events when the switch is on, never short timed ones", () => {
    const blocks = selectBlocks(events, { timeZone: LA, showSingleDay: true });
    expect(blocks.map((b) => b.display)).toEqual(["long", "single", "long"]);
  });
  it("drops calendars switched off", () => {
    const ids = selectBlocks(events, { timeZone: LA, showSingleDay: false, hiddenCalendars: new Set(["other"]) }).map((b) => b.id);
    expect(ids).toEqual(["2027-01-15T18:00:00-08:00"]);
  });
  it("shows declined events only when asked", () => {
    expect(selectBlocks(events, { timeZone: LA, showSingleDay: false, showDeclined: true })).toHaveLength(3);
  });
});
