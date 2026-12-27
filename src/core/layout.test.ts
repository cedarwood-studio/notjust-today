import { describe, expect, it } from "vitest";
import { blocksOn, columnOf, fitLanes, layoutMonths, monthOffset } from "./layout";
import { fetchRange, monthsOf, periodDates, periodLabel } from "./range";
import type { Block } from "./rule";

const block = (id: string, first: string, last: string): Block => ({
  id,
  calendarId: "c",
  title: id,
  first,
  last,
  display: first === last ? "single" : "long",
  event: { kind: "allDay", id, calendarId: "c", title: id, startDate: first, endDateExclusive: last },
});

describe("periods", () => {
  it("a calendar year is January to December", () => {
    expect(periodDates({ kind: "year", year: 2028 })).toEqual({ first: "2028-01-01", last: "2028-12-31" });
  });
  it("next twelve months starts with this month and crosses the year", () => {
    const months = monthsOf({ kind: "next12", from: { year: 2026, month: 11 } });
    expect(months[0]).toEqual({ year: 2026, month: 11 });
    expect(months[2]).toEqual({ year: 2027, month: 1 });
    expect(months[11]).toEqual({ year: 2027, month: 10 });
    expect(periodLabel({ kind: "next12", from: { year: 2026, month: 11 } })).toBe("Nov 2026 to Oct 2027");
  });
  it("pads the fetch range by a day on each side", () => {
    const r = fetchRange({ kind: "year", year: 2027 }, "America/Los_Angeles");
    expect(r.start.toISOString()).toBe("2026-12-31T08:00:00.000Z");
    expect(r.end.toISOString()).toBe("2028-01-02T08:00:00.000Z");
  });
});

describe("columns", () => {
  it("date mode puts the 1st in column 0 and the 31st in column 30", () => {
    expect(columnOf("2027-03-01", "date")).toBe(0);
    expect(columnOf("2027-03-31", "date")).toBe(30);
  });
  it("weekday mode starts each month under its weekday, Monday first", () => {
    expect(monthOffset({ year: 2027, month: 2 }, "weekday")).toBe(0); // Feb 1 2027 is a Monday
    expect(monthOffset({ year: 2027, month: 8 }, "weekday")).toBe(6); // Aug 1 2027 is a Sunday
    expect(columnOf("2027-08-31", "weekday")).toBe(36); // the widest month fills all 37 columns
  });
  it("handles leap day", () => {
    expect(columnOf("2028-02-29", "date")).toBe(28);
    expect(columnOf("2028-02-29", "weekday")).toBe(1 + 28); // Feb 1 2028 is a Tuesday
  });
});

describe("layoutMonths", () => {
  const months = monthsOf({ kind: "year", year: 2027 });
  it("splits a block that crosses a month boundary", () => {
    const rows = layoutMonths([block("road", "2027-04-30", "2027-05-04")], months, "date");
    const apr = rows[3].segments[0];
    const may = rows[4].segments[0];
    expect([apr.startCol, apr.endCol, apr.continuesBefore, apr.continuesAfter]).toEqual([29, 29, false, true]);
    expect([may.startCol, may.endCol, may.continuesBefore, may.continuesAfter]).toEqual([0, 3, true, false]);
  });
  it("shows a Dec 30 to Jan 2 block on both years, clipped at the edge", () => {
    const b = block("ny", "2027-12-30", "2028-01-02");
    const y2027 = layoutMonths([b], months, "date");
    const y2028 = layoutMonths([b], monthsOf({ kind: "year", year: 2028 }), "date");
    expect(y2027[11].segments[0]).toMatchObject({ first: "2027-12-30", last: "2027-12-31", continuesAfter: true });
    expect(y2028[0].segments[0]).toMatchObject({ first: "2028-01-01", last: "2028-01-02", continuesBefore: true });
    expect(y2027.slice(0, 11).every((r) => r.segments.length === 0)).toBe(true);
  });
  it("stacks overlapping blocks in lanes and reuses freed lanes", () => {
    const rows = layoutMonths(
      [block("a", "2027-07-05", "2027-07-16"), block("b", "2027-07-08", "2027-07-14"), block("c", "2027-07-09", "2027-07-11"), block("d", "2027-07-20", "2027-07-22")],
      months,
      "date",
    );
    const lanes = Object.fromEntries(rows[6].segments.map((s) => [s.block.id, s.lane]));
    expect(lanes).toEqual({ a: 0, b: 1, c: 2, d: 0 });
    expect(rows[6].laneCount).toBe(3);
  });
  it("turns lanes beyond the limit into per-day +N markers", () => {
    const rows = layoutMonths(
      [block("a", "2027-07-05", "2027-07-16"), block("b", "2027-07-08", "2027-07-14"), block("c", "2027-07-09", "2027-07-11")],
      months,
      "date",
    );
    const fit = fitLanes(rows[6], 2, "date");
    expect(fit.barLanes).toBe(1);
    // Runs of days with the same count merge into one marker.
    expect(fit.overflow.map((o) => [o.date, o.endDate, o.hidden])).toEqual([
      ["2027-07-08", "2027-07-08", 1],
      ["2027-07-09", "2027-07-11", 2],
      ["2027-07-12", "2027-07-14", 1],
    ]);
    expect(fitLanes(rows[6], 3, "date")).toEqual({ barLanes: 3, overflow: [] });
  });
  it("puts leap day in February 2028 only", () => {
    const rows = layoutMonths([block("leap", "2028-02-28", "2028-03-01")], monthsOf({ kind: "year", year: 2028 }), "date");
    expect(rows[1].segments[0]).toMatchObject({ startCol: 27, endCol: 28, continuesAfter: true });
    expect(rows[2].segments[0]).toMatchObject({ startCol: 0, endCol: 0, continuesBefore: true });
  });
  it("lists what is on a day", () => {
    const blocks = [block("a", "2027-07-05", "2027-07-16"), block("b", "2027-07-08", "2027-07-14")];
    expect(blocksOn(blocks, "2027-07-06").map((b) => b.id)).toEqual(["a"]);
    expect(blocksOn(blocks, "2027-07-10").map((b) => b.id)).toEqual(["a", "b"]);
    expect(blocksOn(blocks, "2027-07-01", "2027-07-07").map((b) => b.id)).toEqual(["a"]);
  });
});
