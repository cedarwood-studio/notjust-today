// The sample year in public/ must be exactly what the app's rule and layout draw from the demo data.
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sampleTitles, sampleYearSvg } from "./sample";

const pub = join(import.meta.dirname, "..", "..", "public");

describe("the home page's sample year", () => {
  for (const theme of ["light", "dark"] as const) {
    it(`public/sample-year-${theme}.svg is current`, () => {
      const file = join(pub, `sample-year-${theme}.svg`);
      const svg = sampleYearSvg(theme);
      if (process.env.UPDATE_SAMPLE) writeFileSync(file, svg);
      expect(existsSync(file)).toBe(true);
      expect(readFileSync(file, "utf8")).toBe(svg);
    });
  }

  it("shows long stretches and leaves the short things out", () => {
    const titles = sampleTitles();
    expect(titles).toContain("Italy vacation");
    expect(titles).toContain("Summer break");
    expect(titles).not.toContain("Dentist");
    expect(titles).not.toContain("Weekly planning");
    expect(titles.some((t) => t.includes("declined"))).toBe(false);
  });

  it("has no script and no outside reference", () => {
    const svg = sampleYearSvg("light");
    expect(svg).not.toMatch(/<script|href=|url\(/i);
  });
});
