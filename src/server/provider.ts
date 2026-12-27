// What the server needs from a calendar service. One implementation per service
// (Google's is src/sources/google/server.ts). The rest of the server, and all of
// the browser side, only see this interface and the normalized types.

import type { NormalizedEvent, SourceCalendar } from "../sources/types";

export interface Tokens {
  accessToken: string;
  /** Seconds. */
  expiresIn: number;
  /** Present on the first sign-in; the long-lived key the server keeps, encrypted. */
  refreshToken?: string;
  /** Permissions the person actually granted (they can untick some on the service's screen). */
  granted: string[];
}

export type EventsQuery = { window: { from: Date; to: Date } } | { cursor: string };

export type EventsResult =
  | { kind: "page"; events: NormalizedEvent[]; deletedIds: string[]; next?: string; cursor?: string }
  /** The cursor is no longer valid; the browser drops its cache for that calendar and loads again. */
  | { kind: "resync" };

/** The service says the stored key no longer works (revoked, expired, removed). The session is over. */
export class ConnectionEnded extends Error {}

/** The service refused or failed in a way the person cannot fix by signing in again. */
export class ServiceError extends Error {
  readonly status: number;
  readonly reason: string;
  constructor(status: number, reason: string) {
    super(`${status} ${reason}`);
    this.status = status;
    this.reason = reason;
  }
}

/** The access token was refused; refresh it and try once more. */
export class AccessExpired extends Error {}

/** The Pro preorder's privacy additions (trusted HTML from the server, src/server/pro.ts), only while it is open. */
export interface PrivacyExtra {
  /** List items for "Where that data goes". */
  items: string;
  /** List items for "How long it's kept". */
  kept: string;
  /** The sentence that replaces "It doesn't sell your Google data, share it with anyone or use it for anything except showing you your own calendar." */
  use: string;
  /** A sentence after what Disconnect deletes. */
  disconnect: string;
}

export interface CalendarProvider {
  id: string;
  /** The service's name in messages to the person, for example "Google". */
  label: string;
  /** The privacy notice's body (HTML) for this service, with the operator's name and contact filled in. */
  /** `extra`: the Pro preorder's additions, only while it is open (src/server/pro.ts). */
  privacyHtml(p: { operator: string; contact: string; pro?: boolean; extra?: PrivacyExtra }): string;
  /** One sentence (HTML) the service requires on the home page as well, in small print. */
  limitedUseHtml(): string;
  /** The permissions to ask for. Every one is required. */
  scopes: string[];
  /** Fails early with a plain message when a setting or secret is missing. */
  checkConfig(env: Record<string, unknown>): string | null;
  authorizeUrl(env: Record<string, unknown>, p: { state: string; codeChallenge: string; redirectUri: string }): string;
  exchangeCode(env: Record<string, unknown>, p: { code: string; codeVerifier: string; redirectUri: string }): Promise<Tokens>;
  /** A fresh access token from the stored key. Throws ConnectionEnded if the key no longer works. */
  refresh(env: Record<string, unknown>, refreshToken: string): Promise<Tokens>;
  /** Ends the grant at the service. Returns false if the service said it was already gone. */
  revoke(env: Record<string, unknown>, refreshToken: string): Promise<boolean>;
  listCalendars(env: Record<string, unknown>, accessToken: string): Promise<{ calendars: SourceCalendar[]; timeZone?: string }>;
  /** One page of an initial load (a window) or of a delta (a cursor). */
  listEvents(env: Record<string, unknown>, accessToken: string, calendarId: string, q: EventsQuery, page?: string): Promise<EventsResult>;
}
