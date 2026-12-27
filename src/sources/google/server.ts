// The Google Calendar connection, server side. The only module in the app that
// knows Google's addresses, parameters, permissions and JSON. It signs in with
// OAuth 2.0 (authorization code with PKCE, offline access), reads the calendar
// list and events read-only, and translates them to the normalized types.

import { AccessExpired, ConnectionEnded, ServiceError, type CalendarProvider, type EventsResult, type Tokens } from "../../server/provider";
import type { NormalizedEvent } from "../types";
import { limitedUseHtml, privacyHtml } from "./privacy";
import { translateCalendar, translateEvent, type GoogleCalendarListEntry, type GoogleEvent } from "./translate";

/**
 * The two narrowest read-only permissions that cover what the app reads:
 * the calendar list (names, colors, time zone) and the events. Checked against
 * the live API on 2026-11-26; see docs/handover.md.
 */
export const SCOPES = [
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
  "https://www.googleapis.com/auth/calendar.events.readonly",
];

const PRODUCTION = {
  auth: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  revoke: "https://oauth2.googleapis.com/revoke",
  api: "https://www.googleapis.com/calendar/v3",
};

/** Only what the app uses, which keeps responses small. */
const EVENT_FIELDS = "items(id,status,summary,start(date,dateTime),end(date,dateTime),attendees(self,responseStatus)),nextPageToken,nextSyncToken";
const CALENDAR_FIELDS = "items(id,summary,summaryOverride,backgroundColor,primary,timeZone,deleted),nextPageToken";
const PAGE_SIZE = "1000";
/** Give up on Google after this long; the browser tries again on its next refresh. */
const TIMEOUT_MS = 10_000;

interface Config {
  clientId: string;
  clientSecret: string;
  urls: typeof PRODUCTION;
}

function config(env: Record<string, unknown>): Config {
  const clientId = typeof env.GOOGLE_CLIENT_ID === "string" ? env.GOOGLE_CLIENT_ID : "";
  const clientSecret = typeof env.GOOGLE_CLIENT_SECRET === "string" ? env.GOOGLE_CLIENT_SECRET : "";
  // The automated tests point the app at a stand-in Google on this machine. Only a local address is accepted,
  // so a mistaken setting in production can never send a key anywhere but Google.
  const test = typeof env.GOOGLE_TEST_BASE === "string" ? env.GOOGLE_TEST_BASE : "";
  const urls =
    test && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(test)
      ? { auth: `${test}/o/oauth2/v2/auth`, token: `${test}/token`, revoke: `${test}/revoke`, api: `${test}/calendar/v3` }
      : PRODUCTION;
  return { clientId, clientSecret, urls };
}

const PERMANENT_REFRESH_ERRORS = new Set(["invalid_grant", "unauthorized_client", "invalid_client"]);

async function form(url: string, body: Record<string, string>): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(body).toString(),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, json };
}

function tokensFrom(json: Record<string, unknown>): Tokens {
  if (typeof json.access_token !== "string") throw new ServiceError(502, "no_access_token");
  return {
    accessToken: json.access_token,
    expiresIn: typeof json.expires_in === "number" ? json.expires_in : 3600,
    ...(typeof json.refresh_token === "string" ? { refreshToken: json.refresh_token } : {}),
    granted: typeof json.scope === "string" ? json.scope.split(" ").filter(Boolean) : [],
  };
}

/** Google's reason for a refusal, from its error body. */
async function reasonOf(res: Response): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as { error?: { errors?: { reason?: string }[]; status?: string } };
  return body.error?.errors?.[0]?.reason ?? body.error?.status ?? "unknown";
}

async function api(url: string, accessToken: string): Promise<Response> {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" } });
  if (res.status === 401) throw new AccessExpired();
  return res;
}

async function failure(res: Response): Promise<never> {
  const reason = await reasonOf(res);
  if (res.status === 429 || (res.status === 403 && /rateLimit|quota/i.test(reason))) throw new ServiceError(429, reason);
  if (res.status === 404) throw new ServiceError(404, "not_found");
  if (res.status === 403) throw new ServiceError(403, reason);
  if (res.status === 400) throw new ServiceError(400, reason);
  throw new ServiceError(502, `google_${res.status}`);
}

export const googleProvider: CalendarProvider = {
  id: "google",
  label: "Google",
  scopes: SCOPES,
  privacyHtml,
  limitedUseHtml,

  checkConfig(env) {
    const c = config(env);
    if (!c.clientId || !c.clientSecret) return "The Google sign-in is not set up yet: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are missing.";
    return null;
  },

  authorizeUrl(env, { state, codeChallenge, redirectUri }) {
    const c = config(env);
    const q = new URLSearchParams({
      client_id: c.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: SCOPES.join(" "),
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      // A refresh token, so the person stays signed in; consent every time so Google always returns one.
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "false",
    });
    return `${c.urls.auth}?${q}`;
  },

  async exchangeCode(env, { code, codeVerifier, redirectUri }) {
    const c = config(env);
    const { status, json } = await form(c.urls.token, {
      grant_type: "authorization_code",
      code,
      code_verifier: codeVerifier,
      redirect_uri: redirectUri,
      client_id: c.clientId,
      client_secret: c.clientSecret,
    });
    if (status !== 200) throw new ServiceError(status === 400 ? 400 : 502, typeof json.error === "string" ? json.error : "token_exchange_failed");
    return tokensFrom(json);
  },

  async refresh(env, refreshToken) {
    const c = config(env);
    const { status, json } = await form(c.urls.token, {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: c.clientId,
      client_secret: c.clientSecret,
    });
    // Permanent per RFC 6749 section 5.2 and Google's token endpoint: a retry cannot succeed, so the connection ends.
    // A token issued to another OAuth client answers 401 invalid_client or unauthorized_client, not 400.
    if (status === 401 || status === 403 || PERMANENT_REFRESH_ERRORS.has(String(json.error))) throw new ConnectionEnded();
    if (status !== 200) throw new ServiceError(502, typeof json.error === "string" ? json.error : "refresh_failed");
    return tokensFrom(json);
  },

  async revoke(env, refreshToken) {
    const { status } = await form(config(env).urls.revoke, { token: refreshToken });
    if (status === 200) return true;
    if (status === 400) return false; // already revoked or expired
    throw new ServiceError(502, `revoke_${status}`);
  },

  async listCalendars(env, accessToken) {
    const c = config(env);
    const calendars = [];
    let pageToken: string | undefined;
    for (let i = 0; i < 20; i++) {
      const q = new URLSearchParams({ fields: CALENDAR_FIELDS, maxResults: "250", ...(pageToken ? { pageToken } : {}) });
      const res = await api(`${c.urls.api}/users/me/calendarList?${q}`, accessToken);
      if (!res.ok) return failure(res);
      const body = (await res.json()) as { items?: GoogleCalendarListEntry[]; nextPageToken?: unknown };
      for (const raw of body.items ?? []) {
        const cal = translateCalendar(raw);
        if (cal) calendars.push(cal);
      }
      if (typeof body.nextPageToken !== "string") break;
      pageToken = body.nextPageToken;
    }
    return { calendars, timeZone: calendars.find((x) => x.primary)?.timeZone };
  },

  async listEvents(env, accessToken, calendarId, query, page): Promise<EventsResult> {
    const c = config(env);
    // The same parameters on the initial load and on every delta, as Google's sync guide requires.
    const q = new URLSearchParams({ singleEvents: "true", maxResults: PAGE_SIZE, maxAttendees: "1", fields: EVENT_FIELDS });
    if ("cursor" in query) {
      q.set("syncToken", query.cursor);
    } else {
      q.set("timeMin", query.window.from.toISOString());
      q.set("timeMax", query.window.to.toISOString());
    }
    if (page) q.set("pageToken", page);
    const res = await api(`${c.urls.api}/calendars/${encodeURIComponent(calendarId)}/events?${q}`, accessToken);
    // 410 Gone: the sync token is no longer valid (Google's "fullSyncRequired").
    if (res.status === 410) return { kind: "resync" };
    if (!res.ok) return failure(res);
    const body = (await res.json()) as { items?: GoogleEvent[]; nextPageToken?: unknown; nextSyncToken?: unknown };
    const events: NormalizedEvent[] = [];
    const deletedIds: string[] = [];
    for (const raw of body.items ?? []) {
      const t = translateEvent(raw, calendarId);
      if (t.event) events.push(t.event);
      if (t.deletedId) deletedIds.push(t.deletedId);
    }
    return {
      kind: "page",
      events,
      deletedIds,
      ...(typeof body.nextPageToken === "string" ? { next: body.nextPageToken } : {}),
      ...(typeof body.nextSyncToken === "string" ? { cursor: body.nextSyncToken } : {}),
    };
  },
};
