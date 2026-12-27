// Plain calendar dates ("YYYY-MM-DD") and the arithmetic the year layout needs.
// A plain date has no time and no zone. Day arithmetic runs on a day ordinal
// (days since 1970-01-01) computed in UTC, so daylight saving never shifts it.

export type PlainDate = string;

const DAY_MS = 86_400_000;

export function parse(d: PlainDate): { y: number; m: number; day: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
  if (!match) throw new Error(`Not a plain date: ${d}`);
  return { y: Number(match[1]), m: Number(match[2]), day: Number(match[3]) };
}

export function make(y: number, m: number, day: number): PlainDate {
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function toOrdinal(d: PlainDate): number {
  const { y, m, day } = parse(d);
  return Math.round(Date.UTC(y, m - 1, day) / DAY_MS);
}

export function fromOrdinal(n: number): PlainDate {
  const dt = new Date(n * DAY_MS);
  return make(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

export function addDays(d: PlainDate, n: number): PlainDate {
  return fromOrdinal(toOrdinal(d) + n);
}

/** Number of days from a to b (b - a). */
export function daysBetween(a: PlainDate, b: PlainDate): number {
  return toOrdinal(b) - toOrdinal(a);
}

/** 0 = Sunday ... 6 = Saturday. 1970-01-01 was a Thursday. */
export function weekday(d: PlainDate): number {
  return (((toOrdinal(d) + 4) % 7) + 7) % 7;
}

export function isWeekend(d: PlainDate): boolean {
  const w = weekday(d);
  return w === 0 || w === 6;
}

export function isLeapYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

/** Month is 1..12. */
export function daysInMonth(y: number, m: number): number {
  return [31, isLeapYear(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** The calendar date an instant falls on in an IANA time zone. */
export function dateInZone(instant: Date, timeZone: string): PlainDate {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    formatters.set(timeZone, f);
  }
  const parts = f.formatToParts(instant);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return make(get("year"), get("month"), get("day"));
}

/** The first instant (midnight) of a plain date in a time zone. */
export function startOfDateInZone(d: PlainDate, timeZone: string): Date {
  const { y, m, day } = parse(d);
  // Guess midnight UTC, then correct by the zone's offset; repeat once for DST edges.
  let guess = Date.UTC(y, m - 1, day);
  for (let i = 0; i < 2; i++) {
    const offset = zoneOffsetMs(new Date(guess), timeZone);
    guess = Date.UTC(y, m - 1, day) - offset;
  }
  return new Date(guess);
}

const offsetFormatters = new Map<string, Intl.DateTimeFormat>();

function zoneOffsetMs(instant: Date, timeZone: string): number {
  let f = offsetFormatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    offsetFormatters.set(timeZone, f);
  }
  const p = Object.fromEntries(f.formatToParts(instant).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

export function deviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const MONTH_LONG = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
export const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const WEEKDAY_LETTER = ["S", "M", "T", "W", "T", "F", "S"];
