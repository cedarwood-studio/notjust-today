import { describe, expect, it } from "vitest";
import { asOfLabel, offlineNote } from "./offline";

describe("offline", () => {
  it("says how old the year is", () => {
    const now = new Date("2026-11-26T12:00:00-08:00");
    expect(asOfLabel(new Date("2026-11-26T09:05:00-08:00"), now)).toBe("today at 9:05 AM");
    expect(asOfLabel(new Date("2026-11-18T16:05:00-08:00"), now)).toBe("Nov 18 at 4:05 PM");
    expect(asOfLabel(new Date("2025-12-18T16:05:00-08:00"), now)).toBe("Dec 18, 2025");
    expect(asOfLabel(new Date("2024-03-02T16:05:00-08:00"), now)).toBe("Mar 2, 2024");
    expect(offlineNote(new Date("2024-03-02T16:05:00-08:00"), now)).toBe("No connection. Showing your calendar as of Mar 2, 2024.");
    expect(offlineNote(new Date("2026-11-18T16:05:00-08:00"), now)).toBe("No connection. Showing your calendar as of Nov 18 at 4:05 PM.");
    expect(offlineNote(null, now)).toBe("No connection. Showing the calendar saved on this device.");
  });
});
