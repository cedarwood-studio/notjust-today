// The per-address counting behind the free plan's limits (src/server/limits.ts), and the hosted copy's config.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { addressKey, dailyFactor, DailyBudget } from "./limits";

describe("addressKey", () => {
  it("keeps an IPv4 address as it is", () => {
    expect(addressKey("203.0.113.7")).toBe("203.0.113.7");
    expect(addressKey("local")).toBe("local");
  });
  it("counts IPv6 by its /64, however it is written", () => {
    const k = "2001:db8:a:b::/64";
    expect(addressKey("2001:db8:a:b::1")).toBe(k);
    expect(addressKey("2001:0DB8:000a:000b:ffff:ffff:ffff:fffe")).toBe(k);
    expect(addressKey("2001:db8:a:b:1:2:3:4")).toBe(k);
    expect(addressKey("2001:db8:a:c::1")).not.toBe(k);
    expect(addressKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(addressKey("::1")).toBe("0:0:0:0::/64");
  });
  it("counts an IPv4-mapped address as its IPv4 address", () => {
    expect(addressKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
  });
  it("leaves anything unreadable as given, so it is still counted", () => {
    expect(addressKey("2001:db8::a::1")).toBe("2001:db8::a::1");
    expect(addressKey("2001:db8:zz::1")).toBe("2001:db8:zz::1");
  });
});

describe("DailyBudget", () => {
  it("spends up to the day's budget per key, and starts again the next UTC day", () => {
    let now = Date.parse("2026-12-18T10:00:00Z");
    const b = new DailyBudget(2, () => now);
    expect(b.left("a")).toBe(true);
    expect([b.take("a"), b.take("a"), b.take("a")]).toEqual([true, true, false]);
    expect(b.left("a")).toBe(false);
    expect(b.take("b")).toBe(true);
    now = Date.parse("2026-12-19T00:00:01Z");
    expect(b.left("a")).toBe(true);
  });
  it("left() spends nothing", () => {
    const b = new DailyBudget(1);
    for (let i = 0; i < 5; i++) expect(b.left("a")).toBe(true);
    expect(b.take("a")).toBe(true);
  });
});

describe("the hosted copy's config", () => {
  const cfg = JSON.parse(readFileSync(new URL("../../wrangler.jsonc", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, ""));
  // A copy that deleted the demo block, as wrangler.jsonc suggests, has nothing to check here.
  it.skipIf(!cfg.env?.demo)("answers only on its own domain, not on a workers.dev address", () => {
    expect(cfg.env.demo.workers_dev).toBe(false);
    expect(cfg.env.demo.routes.length).toBeGreaterThan(0);
  });
});

describe("dailyFactor", () => {
  it("is 1 unless the setting is a whole number from 1 to 100000", () => {
    for (const v of [undefined, "", "0", "-5", "1.5", "abc", "100001", 7, null]) expect(dailyFactor({ DAILY_LIMIT_FACTOR: v })).toBe(1);
    expect(dailyFactor({ DAILY_LIMIT_FACTOR: "1000" })).toBe(1000);
  });
  it("scales a budget, and only the browser test config sets it", () => {
    const b = new DailyBudget(2);
    for (let i = 0; i < 6; i++) expect(b.take("a", 3)).toBe(true);
    expect(b.take("a", 3)).toBe(false);
    expect(readFileSync("wrangler.test.jsonc", "utf8")).toContain("DAILY_LIMIT_FACTOR");
    expect(readFileSync("wrangler.jsonc", "utf8")).not.toContain("DAILY_LIMIT_FACTOR");
  });
});
