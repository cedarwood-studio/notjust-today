import { describe, expect, it } from "vitest";
import { parseView, readView, viewCookie, VIEW_COOKIE } from "./viewPref";

describe("view preference cookie", () => {
  it("defaults to the calendar year with no cookie", () => {
    expect(readView("")).toBe("year");
    expect(readView("other=1; __Host-njt_session=abc")).toBe("year");
  });
  it("reads each allowed value among other cookies", () => {
    expect(readView(`${VIEW_COOKIE}=next12`)).toBe("next12");
    expect(readView(`a=b; ${VIEW_COOKIE}=year; c=d`)).toBe("year");
    expect(readView(`a=b; ${VIEW_COOKIE}=next12; c=d`)).toBe("next12");
  });
  it("falls back to the default on anything else", () => {
    for (const bad of ["", "garbage", "NEXT12", "next12;x", "year2", "<script>", "null"]) {
      expect(parseView(bad)).toBe("year");
    }
    expect(parseView(undefined)).toBe("year");
    expect(readView(`${VIEW_COOKIE}=garbage`)).toBe("year");
  });
  it("writes a first-party, Secure, Lax, one-year cookie that holds only the value", () => {
    expect(viewCookie("next12")).toBe(`${VIEW_COOKIE}=next12; Path=/; Max-Age=31536000; Secure; SameSite=Lax`);
    expect(viewCookie("year")).not.toMatch(/HttpOnly|Domain/);
  });
});
