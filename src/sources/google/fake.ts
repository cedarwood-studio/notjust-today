// A stand-in for Google's sign-in and Calendar API, for the automated tests only.
// It is never part of the app's build: the Worker reaches it only when the test
// setting GOOGLE_TEST_BASE points at a local address (see server.ts).
//
// It behaves like Google where the app depends on it, and it is strict, so the
// tests catch mistakes rather than paper over them:
// - sign-in: client id and redirect address must match, PKCE S256 is checked,
//   codes work once, a refresh token is issued for offline access, the person
//   can untick a permission, and revoking ends every token of the grant;
// - reading: each access token sees only its own person's calendars; the list
//   needs the calendar-list permission and events need the events permission;
// - sync: sync tokens belong to one person and one calendar, a sync token with
//   timeMin or timeMax is refused (400) as Google does, deltas include deleted
//   entries as "cancelled", and expired tokens answer 410 Gone;
// - Google's holiday calendars (an id with "#") never accept a sync token: every one answers 410;
// - recurring events are expanded one per occurrence with singleEvents=true.
// Deltas carry every change, even outside the first load's window, which is the
// harder case for the app (it filters on read).

import { APP_NAME } from "../../brand";
import { CALENDARS, EVENTS, FAKE_ONLY_EVENTS, HOLIDAY_CALENDAR_ID, HOLIDAY_EVENTS, ODD_CALENDAR_IDS, ZONE, nextDay, zonedToUtc, type FixtureEvent } from "../../../tests/fixtures/calendar";
import { HEAVY_CALENDARS, HEAVY_USER, heavyEvents } from "../../../tests/fixtures/heavy";
import { SCOPES } from "./server";
import { CALENDAR_COLORS } from "./translate";

/** Like Google's API, report each calendar's color from the older palette (see CALENDAR_COLORS). */
const apiColor = (shown: string) => Object.entries(CALENDAR_COLORS).find(([, v]) => v === shown)?.[0] ?? shown;

export const FAKE_CLIENT_ID = "fake-client-id.apps.example";
export const FAKE_CLIENT_SECRET = "fake-client-secret";

const ALL_READONLY = "https://www.googleapis.com/auth/calendar.readonly";
const SCOPE_TEXT: Record<string, string> = {
  [SCOPES[0]]: "See the list of Google calendars you're subscribed to",
  [SCOPES[1]]: "View events on all your calendars",
  [ALL_READONLY]: "See and download any calendar you can access using your Google Calendar",
};

interface FakeEvent {
  id: string;
  calendarId: string;
  summary: string;
  start: { date?: string; dateTime?: string };
  end: { date?: string; dateTime?: string };
  rrule?: string;
  declined?: boolean;
  status: "confirmed" | "cancelled";
  seq: number;
}

interface FakeCalendar {
  id: string;
  summary: string;
  backgroundColor: string;
  primary?: boolean;
  timeZone: string;
}

interface FakeUser {
  email: string;
  calendars: FakeCalendar[];
  events: FakeEvent[];
}

interface Grant {
  user: string;
  scopes: string[];
  revoked: boolean;
  /** Test control: the refresh token now belongs to another OAuth client, as after the Worker's client is swapped. */
  otherClient?: { status: number; error: string };
}

export interface FakeState {
  lastAuthRequest: Record<string, string> | null;
  revocations: number;
  refreshes: number;
  /** Refresh requests answered with a refusal that cannot succeed on retry. */
  refusedRefreshes: number;
  apiCalls: { path: string; params: Record<string, string> }[];
}

const enc = new TextEncoder();
async function s256(v: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(v)));
  let s = "";
  for (const b of h) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const rand = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const gError = (status: number, reason: string) => jsonRes({ error: { code: status, errors: [{ reason }], status: reason } }, status);
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function toFake(e: FixtureEvent, calendarId: string, id: string, seq: number): FakeEvent {
  const timed = e.start.includes("T");
  return {
    id,
    calendarId,
    summary: e.title,
    start: timed ? { dateTime: zonedToUtc(e.start).toISOString() } : { date: e.start },
    end: timed ? { dateTime: zonedToUtc(e.end).toISOString() } : { date: nextDay(e.end) },
    ...(e.rrule ? { rrule: e.rrule } : {}),
    ...(e.declined ? { declined: true } : {}),
    status: "confirmed",
    seq,
  };
}

/** The densest data the layouts must handle: many overlapping long blocks with long titles, in several months. */
export function denseEvents(): FixtureEvent[] {
  const out: FixtureEvent[] = [];
  const cals = ["travel", "family", "school", "work", "personal"];
  const pad = (n: number) => String(n).padStart(2, "0");
  for (const year of [2026, 2027]) {
    for (let m = 1; m <= 12; m++) {
      const busy = m === 7 || m === 12 ? 14 : 5;
      for (let i = 0; i < busy; i++) {
        const first = 1 + ((i * 3) % 20);
        const len = 4 + ((i * 5 + m) % 10);
        const last = Math.min(28, first + len);
        out.push({
          calendar: cals[i % cals.length],
          title: `Overlapping block ${i + 1} with a long title that will not fit, ${year}-${pad(m)}`,
          start: `${year}-${pad(m)}-${pad(first)}`,
          end: `${year}-${pad(m)}-${pad(last)}`,
        });
      }
      // A block that crosses into the next month on every row.
      out.push({ calendar: "travel", title: "Month-end trip", start: `${year}-${pad(m)}-27T18:00`, end: m === 12 ? `${year + 1}-01-03T09:00` : `${year}-${pad(m + 1)}-03T09:00` });
    }
  }
  return out;
}

/**
 * A busy family calendar with single-day events on: every month of 2026 and 2027 has two multi-day bars, a dozen
 * single all-day events beside them, and some days with two single-day events side by side.
 */
export function singleDayEvents(): FixtureEvent[] {
  const out: FixtureEvent[] = [];
  const pad = (n: number) => String(n).padStart(2, "0");
  const singles = ["Dentist appointment", "Grandma's birthday", "Book club", "Piano recital", "Team dinner", "Soccer game", "Parent-teacher night", "Farmers market", "Vet checkup", "Movie night", "Anniversary", "Recycling pickup"];
  for (const year of [2026, 2027]) {
    for (let m = 1; m <= 12; m++) {
      const day = (d: number) => `${year}-${pad(m)}-${pad(d)}`;
      out.push({ calendar: "school", title: "Spring break at the coast", start: day(5), end: day(12) });
      out.push({ calendar: "travel", title: "Work trip to Portland", start: day(18), end: day(23) });
      singles.forEach((title, i) => {
        // Days 7, 9, 11 and 20, 21, 22 sit beside a bar; 7 and 20 have two single-day events each.
        const d = [7, 7, 9, 11, 14, 20, 20, 21, 22, 26, 28, 3][i];
        out.push({ calendar: i % 2 ? "family" : "personal", title, start: day(d), end: day(d) });
      });
    }
  }
  return out;
}

function makeUser(email: string, cals: FakeCalendar[], fixtures: FixtureEvent[], seq: () => number): FakeUser {
  const events = fixtures.map((e, i) => toFake(e, cals.find((c) => c.id.startsWith(e.calendar))?.id ?? cals[0].id, `ev${i}${rand().slice(0, 6)}`, seq()));
  return { email, calendars: cals, events };
}

function calendarsFor(email: string, prefix: string, holidays = false): FakeCalendar[] {
  return [
    ...(holidays ? [{ id: HOLIDAY_CALENDAR_ID, summary: "Holidays in United States", backgroundColor: "#16a765", timeZone: ZONE }] : []),
    { id: email, summary: email, backgroundColor: "#9a9cff", primary: true, timeZone: ZONE },
    ...CALENDARS.map((c) => ({ id: `${c.id}-${prefix}@group.calendar.example`, summary: c.name, backgroundColor: apiColor(c.color), timeZone: ZONE })),
  ];
}

/** Expand a recurring event into its occurrences (weekly and yearly rules with COUNT, which is all the fixtures use). */
function instances(e: FakeEvent): FakeEvent[] {
  if (!e.rrule) return [e];
  const freq = /FREQ=(WEEKLY|YEARLY)/.exec(e.rrule)?.[1];
  const count = Number(/COUNT=(\d+)/.exec(e.rrule)?.[1] ?? 1);
  const out: FakeEvent[] = [];
  for (let k = 0; k < count; k++) {
    const shift = (v: { date?: string; dateTime?: string }) => {
      if (v.date) {
        const d = new Date(`${v.date}T00:00:00Z`);
        if (freq === "WEEKLY") d.setUTCDate(d.getUTCDate() + 7 * k);
        else d.setUTCFullYear(d.getUTCFullYear() + k);
        return { date: d.toISOString().slice(0, 10) };
      }
      const d = new Date(v.dateTime!);
      if (freq === "WEEKLY") d.setTime(d.getTime() + 7 * k * 86_400_000);
      else d.setUTCFullYear(d.getUTCFullYear() + k);
      return { dateTime: d.toISOString() };
    };
    const start = shift(e.start);
    out.push({ ...e, id: `${e.id}_${(start.date ?? start.dateTime!).slice(0, 10).replace(/-/g, "")}`, start, end: shift(e.end), rrule: undefined });
  }
  return out;
}

const startMs = (v: { date?: string; dateTime?: string }) => Date.parse(v.dateTime ?? `${v.date}T00:00:00Z`);

/** The heavy account is built once per process (5,000 events) and copied on each reset. */
let heavyTemplate: FakeUser | null = null;
function heavyUser(): FakeUser {
  heavyTemplate ??= makeUser(
    HEAVY_USER,
    [
      { id: HOLIDAY_CALENDAR_ID, summary: "Holidays in United States", backgroundColor: "#16a765", timeZone: ZONE },
      { id: HEAVY_USER, summary: HEAVY_USER, backgroundColor: "#9a9cff", primary: true, timeZone: ZONE },
      ...HEAVY_CALENDARS.map((c, i) => ({ id: c.id, summary: c.name, backgroundColor: Object.keys(CALENDAR_COLORS)[i % Object.keys(CALENDAR_COLORS).length] ?? "#9fe1e7", timeZone: ZONE })),
    ],
    heavyEvents(),
    // Sequence 0: older than any sync token, so a delta never repeats them.
    () => 0,
  );
  return structuredClone(heavyTemplate);
}

export function createFakeGoogle(opts: { redirectUris: string[] }) {
  let seqN = 0;
  const seq = () => ++seqN;
  let users = new Map<string, FakeUser>();
  const codes = new Map<string, { user: string; scopes: string[]; redirect: string; challenge: string; used: boolean; exp: number }>();
  const refreshTokens = new Map<string, Grant>();
  const accessTokens = new Map<string, { grant: Grant; exp: number }>();
  let epoch = 1;
  /** Test control: how long each Calendar API answer is held back, so a test can look at the screen meanwhile. */
  let delayMs = 0;
  /** Test control: the largest page the stand-in returns. Small by default so paging is always exercised; the
   * performance tests raise it to Google's own behavior with maxResults=1000. */
  let pageCap = 25;
  let state: FakeState = { lastAuthRequest: null, revocations: 0, refreshes: 0, refusedRefreshes: 0, apiCalls: [] };

  function reset() {
    seqN = 0;
    users = new Map();
    users.set("test@example.com", makeUser("test@example.com", calendarsFor("test@example.com", "t", true), [...EVENTS, ...FAKE_ONLY_EVENTS, ...HOLIDAY_EVENTS], seq));
    // Ids that need care in a URL, each with one long trip.
    users.set("odd@example.com", makeUser("odd@example.com", [
      { id: "odd@example.com", summary: "odd@example.com", backgroundColor: "#9a9cff", primary: true, timeZone: ZONE },
      ...ODD_CALENDAR_IDS.map((id) => ({ id, summary: id, backgroundColor: "#16a765", timeZone: ZONE })),
    ], ODD_CALENDAR_IDS.map((id, i) => ({ calendar: id, title: `Trip on ${id}`, start: `2026-12-1${i}T18:00`, end: `2026-12-1${i + 4}T09:00` })), seq));
    users.set("other@example.com", makeUser("other@example.com", calendarsFor("other@example.com", "o"), [
      { calendar: "travel", title: "Other person's private trip", start: "2027-01-08T18:00", end: "2027-01-11T09:00" },
    ], seq));
    users.set("dense@example.com", makeUser("dense@example.com", calendarsFor("dense@example.com", "d"), denseEvents(), seq));
    users.set("singles@example.com", makeUser("singles@example.com", calendarsFor("singles@example.com", "s"), singleDayEvents(), seq));
    // The performance tests' account: 15 calendars, 5,000 events over three years (tests/fixtures/heavy.ts).
    users.set(HEAVY_USER, heavyUser());
    codes.clear();
    refreshTokens.clear();
    accessTokens.clear();
    epoch++;
    delayMs = 0;
    pageCap = 25;
    state = { lastAuthRequest: null, revocations: 0, refreshes: 0, refusedRefreshes: 0, apiCalls: [] };
  }
  reset();

  const issueAccess = (grant: Grant) => {
    const at = `at_${rand()}`;
    accessTokens.set(at, { grant, exp: Date.now() + 3600_000 });
    return at;
  };

  function authPage(p: URLSearchParams): Response {
    const scopes = (p.get("scope") ?? "").split(" ").filter(Boolean);
    const hidden = ["redirect_uri", "state", "code_challenge"].map((k) => `<input type="hidden" name="${k}" value="${esc(p.get(k) ?? "")}">`).join("");
    const boxes = scopes.map((s) => `<label><input type="checkbox" name="grant" value="${esc(s)}" checked> ${esc(SCOPE_TEXT[s] ?? s)}</label><br>`).join("");
    const html = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in - Google Accounts (stand-in)</title><h1>${APP_NAME} wants to access your Google Account</h1>
<form method="get" action="/o/oauth2/v2/auth/approve">${hidden}<p>${APP_NAME} wants to:</p>${boxes}
${[...users.keys()].map((u) => `<button name="user" value="${esc(u)}">Allow as ${esc(u)}</button>`).join(" ")}
<button name="deny" value="1">Cancel</button></form>`;
    return new Response(html, { headers: { "content-type": "text/html" } });
  }

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const q = url.searchParams;

    // ----- control, for the tests -----
    if (path.startsWith("/_control/")) {
      const body = req.method === "POST" ? ((await req.json().catch(() => ({}))) as Record<string, unknown>) : {};
      if (path === "/_control/reset") {
        reset();
        return jsonRes({ ok: true });
      }
      if (path === "/_control/state") return jsonRes({ ...state, grants: [...refreshTokens.values()] });
      if (path === "/_control/delay") {
        delayMs = Number(body.ms ?? 0);
        return jsonRes({ ok: true });
      }
      if (path === "/_control/page-size") {
        pageCap = Math.max(1, Math.min(2500, Number(body.size ?? 25)));
        return jsonRes({ ok: true });
      }
      if (path === "/_control/expire-sync-tokens") {
        epoch++;
        return jsonRes({ ok: true });
      }
      if (path === "/_control/other-client") {
        const other = { status: Number(body.status ?? 401), error: String(body.error ?? "unauthorized_client") };
        for (const g of refreshTokens.values()) g.otherClient = other;
        for (const a of accessTokens.values()) a.exp = 0;
        return jsonRes({ ok: true });
      }
      if (path === "/_control/expire-access-tokens") {
        for (const a of accessTokens.values()) a.exp = 0;
        return jsonRes({ ok: true });
      }
      const user = users.get(String(body.user ?? "test@example.com"));
      if (!user) return jsonRes({ error: "no user" }, 404);
      if (path === "/_control/add") {
        const cal = user.calendars.find((c) => c.id.startsWith(String(body.calendar ?? "travel"))) ?? user.calendars[0];
        const e = toFake(body as unknown as FixtureEvent, cal.id, `added${rand().slice(0, 8)}`, seq());
        e.summary = String(body.title ?? "Added");
        user.events.push(e);
        return jsonRes({ id: e.id });
      }
      const target = user.events.find((e) => e.summary === body.title && e.status === "confirmed");
      if (!target) return jsonRes({ error: "no event" }, 404);
      if (path === "/_control/move") {
        const ms = Number(body.days ?? 7) * 86_400_000;
        const mv = (v: { date?: string; dateTime?: string }) =>
          v.dateTime ? { dateTime: new Date(Date.parse(v.dateTime) + ms).toISOString() } : { date: new Date(Date.parse(`${v.date}T00:00:00Z`) + ms).toISOString().slice(0, 10) };
        target.start = mv(target.start);
        target.end = mv(target.end);
        target.seq = seq();
        return jsonRes({ id: target.id });
      }
      if (path === "/_control/delete") {
        target.status = "cancelled";
        target.seq = seq();
        return jsonRes({ id: target.id });
      }
      return jsonRes({ error: "unknown control" }, 404);
    }

    // ----- sign-in -----
    if (path === "/o/oauth2/v2/auth") {
      state.lastAuthRequest = Object.fromEntries(q.entries());
      if (q.get("client_id") !== FAKE_CLIENT_ID) return new Response("Error 401: invalid_client", { status: 401 });
      if (!opts.redirectUris.includes(q.get("redirect_uri") ?? "")) return new Response("Error 400: redirect_uri_mismatch", { status: 400 });
      if (q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256" || !q.get("code_challenge")) {
        return new Response("Error 400: invalid_request", { status: 400 });
      }
      return authPage(q);
    }
    if (path === "/o/oauth2/v2/auth/approve") {
      const redirect = q.get("redirect_uri") ?? "";
      if (!opts.redirectUris.includes(redirect)) return new Response("Error 400: redirect_uri_mismatch", { status: 400 });
      const back = new URL(redirect);
      back.searchParams.set("state", q.get("state") ?? "");
      if (q.get("deny")) {
        back.searchParams.set("error", "access_denied");
      } else {
        const code = `code_${rand()}`;
        codes.set(code, { user: q.get("user") ?? "", scopes: q.getAll("grant"), redirect, challenge: q.get("code_challenge") ?? "", used: false, exp: Date.now() + 60_000 });
        back.searchParams.set("code", code);
      }
      return new Response(null, { status: 302, headers: { location: back.toString() } });
    }
    if (path === "/token" && req.method === "POST") {
      const f = new URLSearchParams(await req.text());
      if (f.get("client_id") !== FAKE_CLIENT_ID || f.get("client_secret") !== FAKE_CLIENT_SECRET) return jsonRes({ error: "invalid_client" }, 401);
      if (f.get("grant_type") === "authorization_code") {
        const c = codes.get(f.get("code") ?? "");
        if (!c || c.used || c.exp < Date.now() || c.redirect !== f.get("redirect_uri")) return jsonRes({ error: "invalid_grant" }, 400);
        c.used = true;
        if ((await s256(f.get("code_verifier") ?? "")) !== c.challenge) return jsonRes({ error: "invalid_grant", error_description: "code_verifier" }, 400);
        const grant: Grant = { user: c.user, scopes: c.scopes, revoked: false };
        const rt = `rt_${rand()}`;
        refreshTokens.set(rt, grant);
        return jsonRes({ access_token: issueAccess(grant), expires_in: 3599, refresh_token: rt, scope: c.scopes.join(" "), token_type: "Bearer" });
      }
      if (f.get("grant_type") === "refresh_token") {
        const grant = refreshTokens.get(f.get("refresh_token") ?? "");
        if (!grant || grant.revoked) return jsonRes({ error: "invalid_grant" }, 400);
        if (grant.otherClient) {
          state.refusedRefreshes++;
          return jsonRes({ error: grant.otherClient.error }, grant.otherClient.status);
        }
        state.refreshes++;
        return jsonRes({ access_token: issueAccess(grant), expires_in: 3599, scope: grant.scopes.join(" "), token_type: "Bearer" });
      }
      return jsonRes({ error: "unsupported_grant_type" }, 400);
    }
    if (path === "/revoke" && req.method === "POST") {
      const t = new URLSearchParams(await req.text()).get("token") ?? "";
      const grant = refreshTokens.get(t) ?? accessTokens.get(t)?.grant;
      if (!grant || grant.revoked) return jsonRes({ error: "invalid_token" }, 400);
      grant.revoked = true;
      state.revocations++;
      return jsonRes({});
    }

    // ----- Calendar API -----
    if (path.startsWith("/calendar/v3/")) {
      state.apiCalls.push({ path, params: Object.fromEntries(q.entries()) });
      const at = accessTokens.get((req.headers.get("authorization") ?? "").replace(/^Bearer /, ""));
      if (delayMs && path.endsWith("/events")) await new Promise((r) => setTimeout(r, delayMs));
      if (!at || at.exp < Date.now() || at.grant.revoked) return gError(401, "authError");
      const user = users.get(at.grant.user)!;
      const has = (s: string) => at.grant.scopes.includes(s) || at.grant.scopes.includes(ALL_READONLY);
      if (path === "/calendar/v3/users/me/calendarList") {
        if (!has(SCOPES[0])) return gError(403, "insufficientPermissions");
        return jsonRes({ items: user.calendars });
      }
      const m = /^\/calendar\/v3\/calendars\/([^/]+)\/events$/.exec(path);
      if (m) {
        if (!has(SCOPES[1])) return gError(403, "insufficientPermissions");
        const calId = decodeURIComponent(m[1]);
        if (!user.calendars.some((c) => c.id === calId)) return gError(404, "notFound");
        if (q.get("singleEvents") !== "true") return gError(400, "test: singleEvents must be true");
        const sync = q.get("syncToken");
        const all = user.events.filter((e) => e.calendarId === calId).flatMap(instances);
        let items: FakeEvent[];
        if (sync) {
          if (q.has("timeMin") || q.has("timeMax") || q.has("updatedMin") || q.has("orderBy")) return gError(400, "invalid");
          let tok: { u: string; c: string; s: number; e: number };
          try {
            tok = JSON.parse(atob(sync));
          } catch {
            return gError(410, "fullSyncRequired");
          }
          // Google's own holiday calendars answer 410 to every sync token, however fresh (found live, 2026-11-26).
          if (calId.includes("#holiday@")) return gError(410, "fullSyncRequired");
          if (tok.u !== user.email || tok.c !== encodeURIComponent(calId) || tok.e !== epoch) return gError(410, "fullSyncRequired");
          items = all.filter((e) => e.seq > tok.s);
        } else {
          const min = Date.parse(q.get("timeMin") ?? "");
          const max = Date.parse(q.get("timeMax") ?? "");
          if (Number.isNaN(min) || Number.isNaN(max)) return gError(400, "test: initial load must be bounded");
          items = all.filter((e) => e.status === "confirmed" && startMs(e.end) > min && startMs(e.start) < max);
        }
        // Pages of a fixed small size, so paging is always exercised.
        const size = Math.min(Number(q.get("maxResults") ?? 250), pageCap);
        const offset = Number(q.get("pageToken") ?? 0);
        const pageItems = items.slice(offset, offset + size).map((e) =>
          e.status === "cancelled"
            ? { id: e.id, status: "cancelled" }
            : { id: e.id, status: e.status, summary: e.summary, start: e.start, end: e.end, ...(e.declined ? { attendees: [{ self: true, responseStatus: "declined" }] } : {}) },
        );
        const more = offset + size < items.length;
        return jsonRes({
          items: pageItems,
          // Like Google's, a calendar's sync token stays the same while that calendar has not changed.
          ...(more ? { nextPageToken: String(offset + size) } : { nextSyncToken: btoa(JSON.stringify({ u: user.email, c: encodeURIComponent(calId), s: user.events.reduce((m, e) => (e.calendarId === calId && e.seq > m ? e.seq : m), 0), e: epoch })) }),
        });
      }
      return gError(404, "notFound");
    }
    return new Response("not found", { status: 404 });
  }

  return { handle, reset, stateCalls: () => state.apiCalls };
}
