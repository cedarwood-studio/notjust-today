// The numbers behind the Worker's own limits. In their own file because a Worker's entry module may export only its
// handler: any other export from src/server/index.ts stops the Worker from starting.

/**
 * Reads per session per minute on /api/calendars, /api/events and /api/changes (wrangler.jsonc, API_LIMITER, 60-second period).
 * The sync engine reads four calendars at a time, one request per calendar and page: a first load of an account with 30
 * calendars is about 30 to 90 requests (a page holds up to 1,000 events), and a refresh every 5 minutes is 31. So 200
 * a minute is never reached by a normal browser, even loading a new year on top of a refresh, while one session can
 * still send at most 288,000 a day (the project's Google quota is 1,000,000 a day), and a loop in a script hits the
 * wall in seconds. The browser reads a 429 as a temporary failure and backs off (src/sources/http/index.ts), never as signed out.
 */
export const READ_LIMIT_PER_MINUTE = 200;

/** Real store writes a day from one address on the thanks page; see thanksWritePermit in index.ts for why and how. */
export const THANKS_WRITES_PER_DAY = 30;

/**
 * Sign-ins a day from one address that write a session record. Each costs one of the free plan's 1,000 store writes a
 * day for the whole account, and the 10-a-minute sign-in limit alone would let one address spend them all in under two
 * hours. A person signs in a few times a day at most, so 30 leaves room for a household or an office behind one address.
 */
export const SIGNIN_WRITES_PER_DAY = 30;

/**
 * Session cookies a day from one address that name no stored session. Each costs a store read before it can be known
 * to be made up. A real browser sends one after its session ended (Disconnect elsewhere, 400 days unused, a key change),
 * which is a handful a day even behind a shared address; past 100, cookies from that address get a 429 before the read.
 */
export const UNKNOWN_SESSIONS_PER_DAY = 100;

/**
 * What the per-address daily budgets above are multiplied by: the setting DAILY_LIMIT_FACTOR, a whole number from 1 to
 * 100000, and 1 when it is absent or anything else. Only the browser test config sets it (wrangler.test.jsonc), because
 * the suite signs in hundreds of times from one address; a deployed copy leaves it unset and keeps the numbers as designed.
 */
export function dailyFactor(env: { [name: string]: unknown }): number {
  const v = env.DAILY_LIMIT_FACTOR;
  const n = typeof v === "string" && /^\d{1,6}$/.test(v) ? Number(v) : 1;
  return n >= 1 && n <= 100000 ? n : 1;
}

/**
 * The key one address is counted under. IPv4 as given. IPv6 by its /64, the block one connection or one home is
 * usually handed, so stepping through addresses inside it doesn't reset the count. An IPv4-mapped IPv6 address counts
 * as its IPv4 address. Anything unreadable is counted as given.
 */
export function addressKey(ip: string): string {
  const a = ip.trim().toLowerCase();
  if (!a.includes(":")) return a;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  if (mapped) return mapped[1];
  const halves = a.split("::");
  if (halves.length > 2) return a;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array<string>(Math.max(fill, 0)).fill("0"), ...tail];
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return a;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/**
 * A count per key per UTC day, kept in the Worker instance's memory, not in the store, so nothing about an address is
 * saved. Best effort: it holds while one address keeps reaching a warm instance, which is the case that matters, and
 * resets when the instance is replaced.
 */
export class DailyBudget {
  private readonly counts = new Map<string, { day: number; n: number }>();
  readonly perDay: number;
  private readonly now: () => number;
  constructor(perDay: number, now: () => number = () => Date.now()) {
    this.perDay = perDay;
    this.now = now;
  }
  private entry(key: string): { day: number; n: number } {
    const day = Math.floor(this.now() / 86_400_000);
    if (this.counts.size > 5000) for (const [k, v] of this.counts) if (v.day !== day) this.counts.delete(k);
    const c = this.counts.get(key);
    if (c && c.day === day) return c;
    const fresh = { day, n: 0 };
    this.counts.set(key, fresh);
    return fresh;
  }
  /** Whether the key has any of today's budget left, without spending it. `factor` scales the day's budget (dailyFactor). */
  left(key: string, factor = 1): boolean {
    return this.entry(key).n < this.perDay * factor;
  }
  /** Spends one, if any is left; false when the day's budget is spent. */
  take(key: string, factor = 1): boolean {
    const c = this.entry(key);
    if (c.n >= this.perDay * factor) return false;
    c.n++;
    return true;
  }
}
