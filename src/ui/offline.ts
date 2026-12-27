import { MONTH_SHORT } from "../core/dates";
import { timeFormat } from "./format";

// What the app says, and holds back, when it opens or runs with no connection (the service worker, src/sw/, lets the
// installed app open offline at all).

/** "today at 4:05 PM", "Nov 18 at 4:05 PM", or "Dec 18, 2025" in an earlier year. */
export function asOfLabel(at: Date, now: Date): string {
  const date = `${MONTH_SHORT[at.getMonth()]} ${at.getDate()}`;
  if (at.getFullYear() !== now.getFullYear()) return `${date}, ${at.getFullYear()}`;
  return `${at.toDateString() === now.toDateString() ? "today" : date} at ${timeFormat.format(at)}`;
}

/** The line over the year while there is no connection: whether this is the real calendar, and how old. */
export function offlineNote(asOf: Date | null, now: Date): string {
  return asOf ? `No connection. Showing your calendar as of ${asOfLabel(asOf, now)}.` : "No connection. Showing the calendar saved on this device.";
}

export const NEEDS_CONNECTION = {
  connect: "No connection. Connecting Google Calendar needs the internet.",
  disconnect: "Disconnecting needs a connection. Try again when you're back online.",
  pro: "Pro needs a connection. Try again when you're back online.",
} as const;

/** Whether the browser itself says it is offline. It can say online with no real connection; never the other way. */
export const browserOffline = () => typeof navigator !== "undefined" && navigator.onLine === false;
