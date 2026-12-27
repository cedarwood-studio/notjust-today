import { describe, expect, it } from "vitest";
import { COLUMN_MIN, columnLanes } from "./MonthColumns";

describe("lanes in a month column on a computer", () => {
  it("keeps two lanes (one bar and its +N) at the narrowest column", () => {
    expect(columnLanes(COLUMN_MIN, 12)).toBe(2);
  });
  it("adds lanes as the column widens, at the laptop's and the big monitor's type sizes", () => {
    expect(columnLanes(115, 12)).toBe(3); // a 1440 px window
    expect(columnLanes(209, 16)).toBe(4); // a 2560 px window
    expect(columnLanes(316, 22)).toBe(5); // a 3840 px window
  });
  it("never goes below two, however narrow or large the type", () => {
    expect(columnLanes(0, 12)).toBe(2);
    expect(columnLanes(96, 40)).toBe(2);
  });
});
