import { expect, it } from "vitest";

it("runs in the studio's time zone however vitest is started", () => {
  expect(new Date(2026, 6, 1).getTimezoneOffset()).toBe(420); // Pacific daylight time
  expect(new Date(2026, 0, 1).getTimezoneOffset()).toBe(480);
});
