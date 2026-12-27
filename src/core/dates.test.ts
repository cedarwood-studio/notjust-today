import { describe, expect, it } from "vitest";
import { addDays, dateInZone, daysBetween, daysInMonth, fromOrdinal, isLeapYear, startOfDateInZone, toOrdinal, weekday } from "./dates";

describe("plain dates", () => {
  it("round-trips ordinals", () => {
    for (const d of ["1970-01-01", "2000-02-29", "2027-12-31", "2028-02-29", "2100-03-01"]) {
      expect(fromOrdinal(toOrdinal(d))).toBe(d);
    }
  });
  it("adds days across month, year and leap-day boundaries", () => {
    expect(addDays("2027-12-31", 1)).toBe("2028-01-01");
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2028-02-29", 1)).toBe("2028-03-01");
    expect(addDays("2027-02-28", 1)).toBe("2027-03-01");
    expect(addDays("2028-01-01", -1)).toBe("2027-12-31");
  });
  it("counts days without daylight-saving drift", () => {
    expect(daysBetween("2027-03-01", "2027-04-01")).toBe(31);
    expect(daysBetween("2027-10-31", "2027-11-30")).toBe(30);
  });
  it("knows leap years", () => {
    expect([2024, 2027, 2028, 1900, 2000].map(isLeapYear)).toEqual([true, false, true, false, true]);
    expect(daysInMonth(2028, 2)).toBe(29);
    expect(daysInMonth(2027, 2)).toBe(28);
  });
  it("knows weekdays", () => {
    expect(weekday("1970-01-01")).toBe(4);
    expect(weekday("2026-11-26")).toBe(4); // Thanksgiving 2026, a Thursday
    expect(weekday("2027-01-01")).toBe(5);
    expect(weekday("2028-02-29")).toBe(2);
  });
});

describe("time zones", () => {
  it("puts an instant on the right date in each zone", () => {
    const t = new Date("2027-01-01T05:30:00Z");
    expect(dateInZone(t, "America/Los_Angeles")).toBe("2026-12-31");
    expect(dateInZone(t, "UTC")).toBe("2027-01-01");
    expect(dateInZone(t, "Pacific/Kiritimati")).toBe("2027-01-01");
  });
  it("finds local midnight, including on daylight-saving days", () => {
    expect(startOfDateInZone("2027-01-15", "America/Los_Angeles").toISOString()).toBe("2027-01-15T08:00:00.000Z");
    expect(startOfDateInZone("2027-03-14", "America/Los_Angeles").toISOString()).toBe("2027-03-14T08:00:00.000Z");
    expect(startOfDateInZone("2027-03-15", "America/Los_Angeles").toISOString()).toBe("2027-03-15T07:00:00.000Z");
    expect(startOfDateInZone("2027-11-07", "America/Los_Angeles").toISOString()).toBe("2027-11-07T07:00:00.000Z");
    expect(startOfDateInZone("2027-06-01", "Asia/Kolkata").toISOString()).toBe("2027-05-31T18:30:00.000Z");
  });
});
