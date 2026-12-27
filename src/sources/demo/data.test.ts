import { describe, expect, it } from "vitest";
import { classify, selectBlocks } from "../../core/rule";
import { createDemoSource } from ".";
import { DEMO_CALENDARS, demoEventsForYear, nthWeekday } from "./data";
import { fetchRange } from "../../core/range";

const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;

describe("the made-up data exercises the rule", () => {
  const events = demoEventsForYear(2027);
  it("has at least four calendars with distinct colors", () => {
    expect(DEMO_CALENDARS.length).toBeGreaterThanOrEqual(4);
    expect(new Set(DEMO_CALENDARS.map((c) => c.color)).size).toBe(DEMO_CALENDARS.length);
  });
  it("has long, single and never-shown events", () => {
    const kinds = events.map(classify);
    expect(kinds.filter((k) => k === "long").length).toBeGreaterThan(10);
    expect(kinds.filter((k) => k === "single").length).toBeGreaterThanOrEqual(5);
    expect(kinds.filter((k) => k === "hidden").length).toBeGreaterThanOrEqual(5);
  });
  it("draws Friday-to-Monday trips over four dates", () => {
    const blocks = selectBlocks(events, { timeZone: TZ, showSingleDay: false });
    const tahoe = blocks.find((b) => b.title === "Tahoe ski weekend")!;
    expect(tahoe.first).toBe(nthWeekday(2027, 1, 5, 3));
    expect(tahoe.first).toBe("2027-01-15");
    expect(tahoe.last).toBe("2027-01-18");
  });
  it("hides the declined trip by default", () => {
    const blocks = selectBlocks(events, { timeZone: TZ, showSingleDay: true });
    expect(blocks.some((b) => b.title.includes("declined"))).toBe(false);
  });
  it("the source returns the Dec 30 to Jan 2 trip for both years", async () => {
    const range = (y: number) => fetchRange({ kind: "year", year: y }, TZ);
    const src = createDemoSource();
    const y27 = (await src.loadEvents({ userId: "t" }, "travel", range(2027))).events;
    const y28 = (await src.loadEvents({ userId: "t" }, "travel", range(2028))).events;
    const cabin = (list: typeof y27) => list.filter((e) => e.title === "New Year's at the cabin").map((e) => e.id);
    const crossing = cabin(y27).find((id) => id.startsWith("2027-"));
    expect(crossing).toBeDefined();
    expect(cabin(y28)).toContain(crossing);
  });
});
