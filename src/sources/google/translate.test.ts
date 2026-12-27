import { describe, expect, it } from "vitest";
import { shownColor, translateCalendar, translateEvent } from "./translate";

describe("Google translation", () => {
  it("shows a calendar in the color Google Calendar shows, not the API's older palette (check 7)", () => {
    // Measured on the demo's test calendars, 2026-11-26.
    expect(shownColor("#fa573c")).toBe("#f4511e"); // Tangerine
    expect(shownColor("#92e1c0")).toBe("#33b679"); // Sage
    expect(shownColor("#fad165")).toBe("#f6bf26"); // Banana
    expect(shownColor("#cd74e6")).toBe("#8e24aa"); // Grape
    expect(shownColor("#9FE1E7")).toBe("#039be5"); // Peacock, any case
    expect(shownColor("#123456")).toBe("#123456"); // a custom color passes through
    expect(shownColor("red; background:url(x)")).toBe("#9e9e9e"); // anything else is refused
  });
  it("uses the person's own name for a calendar first", () => {
    expect(translateCalendar({ id: "a", summary: "Team", summaryOverride: "Work trips", backgroundColor: "#fa573c", primary: true, timeZone: "America/Los_Angeles" })).toEqual({
      id: "a", name: "Work trips", color: "#f4511e", primary: true, timeZone: "America/Los_Angeles",
    });
  });
  it("turns Google events into the app's own types", () => {
    expect(translateEvent({ id: "1", summary: "Trip", start: { dateTime: "2027-01-15T18:00:00-08:00" }, end: { dateTime: "2027-01-18T09:00:00-08:00" } }, "c").event).toMatchObject({ kind: "timed", title: "Trip" });
    expect(translateEvent({ id: "2", start: { date: "2027-12-24" }, end: { date: "2027-12-27" } }, "c").event).toMatchObject({ kind: "allDay", title: "(No title)", endDateExclusive: "2027-12-27" });
    expect(translateEvent({ id: "3", status: "cancelled" }, "c")).toEqual({ deletedId: "3" });
    expect(translateEvent({ id: "4", start: { dateTime: "2027-01-15T18:00:00-08:00" }, end: { dateTime: "2027-01-18T09:00:00-08:00" }, attendees: [{ self: true, responseStatus: "declined" }] }, "c").event?.declined).toBe(true);
    expect(translateEvent({ id: "5", start: { dateTime: "yesterday" }, end: { dateTime: "today" } }, "c")).toEqual({});
  });
});
