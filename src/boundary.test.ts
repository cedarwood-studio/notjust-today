// Acceptance check 14: the Google connection is the only part of the code that knows about Google.
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const root = import.meta.dirname; // src/
const GOOGLE_DIR = join("sources", "google");
/** The one file that plugs a calendar service into the server. */
const REGISTRY = join("server", "providers.ts");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [p] : [];
  });
}

const outside = files(root).filter((p) => !relative(root, p).startsWith(GOOGLE_DIR + sep));

describe("module boundary (acceptance check 14)", () => {
  it("finds the code it checks", () => {
    expect(outside.length).toBeGreaterThan(20);
    expect(files(join(root, GOOGLE_DIR)).length).toBeGreaterThan(1);
  });

  it("no code outside src/sources/google imports a Google package", () => {
    const offenders = outside.filter((p) => /from\s+["'](googleapis|@google|google-auth-library|@googleapis)/.test(readFileSync(p, "utf8")));
    expect(offenders).toEqual([]);
  });

  it("no code outside src/sources/google contains a Google address or Google API name", () => {
    const pattern = /googleapis\.com|accounts\.google\.com|google\.com\/|calendarList|nextSyncToken|syncToken|access_type|refresh_token|\bdateTime\b/;
    const offenders = outside.filter((p) => pattern.test(readFileSync(p, "utf8"))).map((p) => relative(root, p));
    expect(offenders).toEqual([]);
  });

  it("only the provider registry imports the Google folder", () => {
    const offenders = outside
      .filter((p) => relative(root, p) !== REGISTRY)
      .filter((p) => /from\s+["'][./]*(\.\.\/)*sources\/google|from\s+["']\.\/google|from\s+["']\.\.\/google/.test(readFileSync(p, "utf8")))
      .map((p) => relative(root, p));
    expect(offenders).toEqual([]);
  });

  it("the browser code never reaches the server or a calendar service directly", () => {
    const browser = outside.filter((p) => !relative(root, p).startsWith("server" + sep));
    const offenders = browser.filter((p) => /from\s+["'][./]*server\//.test(readFileSync(p, "utf8"))).map((p) => relative(root, p));
    expect(offenders).toEqual([]);
  });
});
