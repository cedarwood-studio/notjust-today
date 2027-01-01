import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { MONTH_SHORT, dateInZone, deviceTimeZone, parse, type PlainDate } from "../core/dates";
import { blocksOn, layoutMonths, type ColumnMode } from "../core/layout";
import { fetchRange, monthsOf, periodLabel, type Period } from "../core/range";
import { selectBlocks, type Block } from "../core/rule";
import type { YearDataClient } from "../sources/client";
import { NoConnection, NotConnected } from "../sources/http";
import { overlaps } from "../sync/engine";
import type { NormalizedEvent, SourceCalendar } from "../sources/types";
import { DetailCard, type Selection } from "./Detail";
import { updatedLabel } from "./format";
import { browserOffline, NEEDS_CONNECTION, offlineNote } from "./offline";
import { COLUMN_MIN, COLUMN_MIN_SINGLE, MonthColumns, opening, PHONE_VISIBLE_MONTHS } from "./MonthColumns";
import { OFFER_TITLE, POLL_TITLE, ProOfferBody, ProPoll } from "./ProPoll";
import type { ProOffer } from "../sources/http/wire";
import { Sheet, Switch } from "./Sheet";
import { usePersisted } from "./store";
import { loadView, saveView } from "./viewPref";
import { memo } from "./memo";
import { useClock, useLayoutClass, useMedia } from "./useViewport";
import { YearGrid } from "./YearGrid";
import { About, Wordmark } from "./About";
import { APP_NAME, MARK } from "../brand";

export const REFRESH_MS = 5 * 60 * 1000;
/** Returning to the window refreshes, unless the last refresh was this recent. */
const FOCUS_REFRESH_MIN_MS = 5_000;

type Status = "checking" | "connected" | "disconnected" | "ended";

export function App({ client }: { client: YearDataClient }) {
  const [status, setStatus] = useState<Status>("checking");
  // The Pro preorder, when one is open; it arrives with the session check, so it costs no request of its own.
  // False (also before that check answers): this copy doesn't sell Pro, so no Pro entry shows, not even the free question.
  const [offer, setOffer] = useState<ProOffer | null | false>(false);
  // The session check never reached the server: the year shows from this device, saying so.
  const [offline, setOffline] = useState(false);
  // The session check has answered. Until it does, a year opened from this device's cache lacks what the answer carries
  // (the Pro offer, this copy's source link), so the check below asks again.
  const [answered, setAnswered] = useState(false);
  useEffect(() => {
    // A device that holds a year draws it straight away, while the server is asked whether this browser is still
    // signed in; if it is not, the cache is cleared and the connect screen shows. Saves a round trip on every open.
    // Just signed in (the server sends "/?fresh"): start from an empty cache, so a year another account left on this
    // device is never drawn in this one's session. The marker leaves the address at once.
    let answered = false;
    if (new URLSearchParams(location.search).has("fresh")) {
      history.replaceState(history.state, "", location.pathname + location.hash);
      client.forget().catch(() => {});
    } else {
      client.cached(fetchRange({ kind: "year", year: new Date().getFullYear() }, deviceTimeZone())).then(
        (c) => {
          if (c && !answered) setStatus((s) => (s === "checking" ? "connected" : s));
        },
        () => {},
      );
    }
    client.isConnected().then(
      (on) => {
        answered = true;
        setAnswered(true);
        setOffer(client.proOffer());
        if (!on) client.forget().catch(() => {});
        setStatus(on ? "connected" : "disconnected");
      },
      (err) => {
        answered = true;
        // The server answered with a failure: show what this device has cached; the year says it couldn't update.
        if (!(err instanceof NoConnection)) return setStatus("connected");
        // No connection: the year this device holds, if it holds one. A device that was disconnected holds none
        // (Disconnect clears it). However old, what the device holds is shown, with the date it is as of.
        setOffline(true);
        client.cached(fetchRange({ kind: "year", year: new Date().getFullYear() }, deviceTimeZone())).then(
          (c) => {
            setStatus(c ? "connected" : "disconnected");
          },
          () => setStatus("disconnected"),
        );
      },
    );
  }, [client]);
  // On the connect screen, ask again whenever the window comes back. Sign-in can finish somewhere other than this
  // window: an app on the home screen can hand the calendar service's pages to a browser tab, and the session cookie
  // set there is this app's too. Without this the app would sit on the connect screen until it was closed and reopened.
  // A year opened from the cache before any answer asks the same way, until one answer comes.
  useEffect(() => {
    if (status === "checking" || (status === "connected" && answered)) return;
    let busy = false;
    const check = () => {
      if (busy || document.visibilityState === "hidden") return;
      busy = true;
      client.isConnected().then((on) => { setOffline(false); if (on) { setAnswered(true); setOffer(client.proOffer()); setStatus("connected"); } }, () => {}).finally(() => (busy = false));
    };
    document.addEventListener("visibilitychange", check);
    window.addEventListener("focus", check);
    window.addEventListener("pageshow", check);
    window.addEventListener("online", check);
    return () => {
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("focus", check);
      window.removeEventListener("pageshow", check);
      window.removeEventListener("online", check);
    };
  }, [client, status, answered]);
  if (status === "checking") return <main class="connect" aria-busy="true" />;
  if (status !== "connected") return <ConnectScreen ended={status === "ended"} offline={offline} />;
  return (
    <YearScreen
      client={client}
      offer={offer}
      offline={offline}
      onDisconnected={(ended) => {
        client.forget().catch(() => {});
        setStatus(ended ? "ended" : "disconnected");
      }}
    />
  );
}

function ConnectScreen({ ended, offline }: { ended: boolean; offline: boolean }) {
  const [noNet, setNoNet] = useState(offline);
  useEffect(() => setNoNet(offline), [offline]);
  return (
    <main class="connect">
      <div class="connect-card">
        <h1>{APP_NAME}</h1>
        <p class="lede">The long stretches of your year on one page: trips, vacations, school breaks. The daily noise stays out.</p>
        {ended && <p class="notice" role="status">The connection to Google Calendar has ended. Connect again to see your year.</p>}
        {noNet && <p class="notice" role="status">{NEEDS_CONNECTION.connect}</p>}
        <a class="btn primary big" href="/auth/start" onClick={(e) => browserOffline() && (e.preventDefault(), setNoNet(true))}>
          Connect Google Calendar
        </a>
        <p class="fine">Read only. {APP_NAME} can see your calendars and can't change them.</p>
        <p class="fine">
          To keep you signed in, {APP_NAME}'s server holds an encrypted key that lets it read your calendar. It stores none of your events.
          Disconnect deletes the key. <a href="/privacy">Privacy notice</a>
        </p>
      </div>
    </main>
  );
}

function YearScreen({ client, offer, offline: openedOffline, onDisconnected }: { client: YearDataClient; offer: ProOffer | null | false; offline: boolean; onDisconnected: (ended: boolean) => void }) {
  const proLabel = offer ? (offer.done ? "Pro preordered" : offer.pending ? "Preorder pending" : "Preorder Pro") : "Vote on Pro";
  // After a preorder, or while a bank payment clears, the entry goes to the thanks page, never to a new checkout.
  const openPro = () => {
    if (browserOffline()) return say(NEEDS_CONNECTION.pro);
    if (offer && (offer.done || offer.pending)) location.assign(offer.url);
    else setSheet("pro");
  };
  const proTitle = offer ? OFFER_TITLE : POLL_TITLE;
  const proBody = offer ? <ProOfferBody offer={offer} /> : <ProPoll />;
  const cls = useLayoutClass();
  const [timeZone, setTimeZone] = useState(deviceTimeZone());
  // Today's date, checked once a minute; the screen draws again only when the date changes.
  const today = useClock((now) => dateInZone(now, timeZone), 60_000, [timeZone]);
  const { y: thisYear, m: thisMonth } = parse(today);

  const [period, setPeriod] = useState<Period>(() =>
    loadView() === "next12" ? { kind: "next12", from: { year: thisYear, month: thisMonth } } : { kind: "year", year: thisYear },
  );
  const [showSingle, setShowSingle] = usePersisted("njt.single", false);
  const [hiddenList, setHiddenList] = usePersisted<string[]>("njt.hidden", []);
  // The computer's two layout settings, remembered on this device: by weekday or by date under the key every build reads
  // ("weekday" or "date"; anything else reads as weekday), and months as columns under a key of its own. The phone
  // ignores both: its months are always columns by date.
  const [columns, setColumns] = usePersisted<ColumnMode>("njt.columns", "weekday");
  const [storedVertical, setVertical] = usePersisted("njt.vertical", false);
  // From 1565 px the single-day switch, the update status and Pro sit in the toolbar; below, in the More menu.
  const wideBar = useMedia("(min-width: 1565px)");

  const [calendars, setCalendars] = useState<SourceCalendar[]>([]);
  // Everything this device holds for the calendars. A year change filters it in memory, so it never blanks and never waits.
  const [events, setEvents] = useState<NormalizedEvent[]>([]);
  // A part of the range is being fetched, and nothing new has arrived yet.
  const [loading, setLoading] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [failed, setFailed] = useState(false);
  // The last full refresh never reached the server. `savedAt`: when this device's copy was last brought up to date.
  const [offline, setOffline] = useState(openedOffline);
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [sheet, setSheet] = useState<null | "calendars" | "more" | "disconnect" | "pro" | "about">(null);
  const [calMenu, setCalMenu] = useState(false);
  const [moreMenu, setMoreMenu] = useState(false);
  const moreBtn = useRef<HTMLButtonElement>(null);
  // The phone's own More button, where focus goes back to when the About sheet closes.
  const phMoreBtn = useRef<HTMLButtonElement>(null);
  const [phoneMonth, setPhoneMonth] = useState(0);

  const periodRef = useRef(period);
  periodRef.current = period;
  const lastFetch = useRef(0);
  // Calendars switched off are not synced at all; the engine still hands back what it holds for them.
  const hiddenRef = useRef<ReadonlySet<string>>(new Set(hiddenList));
  hiddenRef.current = useMemo(() => new Set(hiddenList), [hiddenList]);

  const timeZoneRef = useRef(timeZone);
  timeZoneRef.current = timeZone;
  const ended = useRef(false);
  const onError = useCallback(
    (err: unknown) => {
      if (err instanceof NotConnected) {
        if (!ended.current) {
          ended.current = true;
          onDisconnected(err.ended);
        }
        return;
      }
      setFailed(true);
    },
    [onDisconnected],
  );

  // One timer for the next refresh: five minutes after the last one, or sooner after a failure (30 s, then 1, 2 and
  // 4 minutes). It does nothing while the page is hidden; coming back refreshes once and starts it again.
  const failures = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const schedule = useCallback((ms: number) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      if (document.visibilityState !== "hidden") refreshRef.current();
    }, ms);
  }, []);
  // `force` asks every calendar what changed (opening, the timer, coming back). A year arrow does not force: it only
  // fetches what the new year lacks, and otherwise asks nothing. `only` catches up one calendar just switched on.
  const refresh = useCallback(async (force = true, only?: ReadonlySet<string>) => {
    const started = Date.now();
    if (force && !only) lastFetch.current = started;
    // Quiet: only if the answer takes a moment.
    const showLoading = window.setTimeout(() => setLoading(true), 250);
    try {
      const data = await client.sync(fetchRange(periodRef.current, timeZoneRef.current), { force, skip: hiddenRef.current, only });
      // Unchanged answers keep their identity, so these cost nothing when nothing changed.
      setTimeZone(data.timeZone);
      setCalendars(data.calendars);
      setEvents(data.held);
      if (force && !only) {
        setLastUpdated(new Date());
        setOffline(false);
      }
      if (data.failed > 0) throw new Error("some calendars could not be updated");
      setFailed(false);
      failures.current = 0;
      // Five minutes from when this one started, so a slow answer never stretches the five minutes.
      if (force && !only) schedule(Math.max(0, REFRESH_MS - (Date.now() - started)));
    } catch (err) {
      if (force && !only) setOffline(err instanceof NoConnection);
      onError(err);
      if (!ended.current) schedule(Math.min(REFRESH_MS, 30_000 * 2 ** failures.current++));
    } finally {
      window.clearTimeout(showLoading);
      setLoading(false);
    }
  }, [client, onError, schedule]);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => () => window.clearTimeout(timer.current), []);

  // On opening, paint from this device's cache, then ask every calendar what changed. On a year change the events are
  // already in memory, so the new year is drawn at once; only a part of the range the device lacks is fetched.
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current) {
      refresh(false);
      return;
    }
    opened.current = true;
    (async () => {
      try {
        const cached = await client.cached(fetchRange(periodRef.current, timeZoneRef.current), hiddenRef.current);
        if (cached) {
          setTimeZone(cached.timeZone);
          setCalendars(cached.calendars);
          setEvents(cached.held);
          if (typeof cached.syncedAt === "number") setSavedAt(new Date(cached.syncedAt));
        }
      } catch {
        /* no cache; the sync below fills the screen */
      }
      refresh(true);
    })();
  }, [period, refresh, client]);

  const [toast, setToast] = useState<string | null>(null);
  const say = (text: string) => {
    setToast(text);
    window.setTimeout(() => setToast(null), 6000);
  };

  // Every five minutes while visible (the timer above), and on coming back to the window (acceptance checks 4 and 9).
  // A refresh that came due while the page was hidden happens on return, once.
  useEffect(() => {
    const back = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastFetch.current > FOCUS_REFRESH_MIN_MS || timer.current === undefined) refreshRef.current();
    };
    // The connection is back: sync now, however recent the last try was (it failed).
    const online = () => refreshRef.current();
    document.addEventListener("visibilitychange", back);
    window.addEventListener("focus", back);
    window.addEventListener("online", online);
    return () => {
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("focus", back);
      window.removeEventListener("online", online);
    };
  }, []);

  const calMap = useMemo(() => new Map(calendars.map((c) => [c.id, c])), [calendars]);
  const hidden = useMemo(() => new Set(hiddenList), [hiddenList]);
  const range = useMemo(() => fetchRange(period, timeZone), [period, timeZone]);
  const inRange = useMemo(() => events.filter((e) => overlaps(e, range)), [events, range]);
  const blocks = useMemo(
    () => selectBlocks(inRange, { timeZone, showSingleDay: showSingle, hiddenCalendars: hidden }),
    [inRange, timeZone, showSingle, hidden],
  );
  const months = useMemo(() => monthsOf(period), [period]);
  const isPhone = cls === "phone";
  const vertical = storedVertical === true;
  const alignment: ColumnMode = columns === "date" ? "date" : "weekday";
  // The update status's warning belongs on the More button only while the status is in its menu.
  const warn = failed && !wideBar;
  const asColumns = isPhone || vertical;
  const mode: ColumnMode = isPhone ? "date" : alignment;
  const rows = useMemo(() => layoutMonths(blocks, months, mode), [blocks, months, mode]);

  // On the phone, open on the current month when it is on screen.
  useEffect(() => {
    const idx = months.findIndex((m) => m.year === thisYear && m.month === thisMonth);
    setPhoneMonth(idx === -1 ? 0 : Math.min(idx, 12 - PHONE_VISIBLE_MONTHS));
  }, [period]);

  const toggleCalendar = (id: string, on: boolean) => {
    const next = on ? hiddenList.filter((x) => x !== id) : [...hiddenList, id];
    setHiddenList(next);
    if (on) {
      // What is held for it shows at once; it catches up in the background, alone.
      hiddenRef.current = new Set(next);
      refresh(true, new Set([id]));
    }
  };
  const stepYear = (d: number) => {
    setSelection(null);
    saveView("year");
    setPeriod(period.kind === "year" ? { kind: "year", year: period.year + d } : { kind: "year", year: thisYear + d });
  };
  const setNext12 = (on: boolean) => {
    setSelection(null);
    saveView(on ? "next12" : "year");
    setPeriod(on ? { kind: "next12", from: { year: thisYear, month: thisMonth } } : { kind: "year", year: thisYear });
  };
  const disconnect = async () => {
    if (browserOffline()) {
      setSheet(null);
      return say(NEEDS_CONNECTION.disconnect);
    }
    try {
      await client.disconnect();
    } catch (err) {
      if (!(err instanceof NotConnected)) {
        setSheet(null);
        say(err instanceof NoConnection ? NEEDS_CONNECTION.disconnect : "Couldn't disconnect. Check the connection and try again.");
        return;
      }
    }
    setSheet(null);
    ended.current = true;
    onDisconnected(false);
  };

  // Stable handlers, so the memoized year grid is not drawn again just because the screen around it was.
  const blocksRef = useRef(blocks);
  blocksRef.current = blocks;
  const onBlock = useCallback((b: Block, anchor: DOMRect, pinned: boolean) => {
    setSelection((s) => (!pinned && s?.pinned ? s : { kind: "block", block: b, anchor, pinned }));
  }, []);
  const onBlockLeave = useCallback(() => setSelection((s) => (s?.pinned ? s : null)), []);
  const onDay = useCallback(
    (first: PlainDate, last: PlainDate, anchor: DOMRect) =>
      setSelection({ kind: "day", date: first, endDate: last, blocks: blocksOn(blocksRef.current, first, last), anchor, pinned: true }),
    [],
  );

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSelection(null);
        setCalMenu(false);
        setSheet(null);
        setMoreMenu((o) => (o && moreBtn.current?.focus(), false));
      }
    };
    const click = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (!t.closest(".card, .block, .more, .calmenu, .calmenu-btn, .ph-block, .ph-more, .sheet-wrap, .modal-wrap")) {
        setSelection((s) => (s?.pinned ? null : s));
        setCalMenu(false);
      }
      if (!t.closest(".more-wrap")) setMoreMenu((o) => (o && !t.closest("button, a, label, input") && moreBtn.current?.focus(), false));
    };
    document.addEventListener("keydown", key);
    document.addEventListener("click", click);
    return () => {
      document.removeEventListener("keydown", key);
      document.removeEventListener("click", click);
    };
  }, []);

  const next12 = period.kind === "next12";
  const yearLabel = periodLabel(period);
  // "Updated 2 min ago" ticks in its own small component, never redrawing the year.
  const status = loading ? "Loading events" : offline ? "No connection" : failed ? "Couldn't update" : null;
  const updated = <UpdatedLabel status={status} last={lastUpdated} />;
  const note = offline && <OfflineNote asOf={lastUpdated ?? savedAt} />;

  const calendarSwitches = (
    <div class="switch-list">
      {calendars.map((c) => (
        <Switch key={c.id} label={c.name} swatch={c.color} checked={!hidden.has(c.id)} onChange={(on) => toggleCalendar(c.id, on)} />
      ))}
    </div>
  );

  const detail = selection && (
    <DetailCard
      selection={selection}
      calendars={calMap}
      timeZone={timeZone}
      asSheet={isPhone}
      onClose={() => setSelection(null)}
      onPickBlock={(b, a) => setSelection({ kind: "block", block: b, anchor: a, pinned: true })}
    />
  );

  // The single-day switch, the update status and Pro: in the toolbar from 1565 px, in the More menu below.
  const barItems = (
    <>
      <label class="inline-switch" title="Birthdays, holidays and other all-day events that cover one day">
        <input type="checkbox" role="switch" checked={showSingle} onChange={(e) => setShowSingle((e.currentTarget as HTMLInputElement).checked)} />
        <span class="switch-ui" aria-hidden="true" />
        Single-day events
      </label>
      <span class="updated" aria-live="polite">{updated}</span>
      {offer !== false && <button type="button" class="btn quiet" onClick={() => (setMoreMenu(false), openPro())}>{proLabel}</button>}
    </>
  );

  if (isPhone) {
    return (
      <div class="ph">
        <header class="ph-top">
          <a class="ph-brand" href="/" aria-label={APP_NAME}>
            <Mark />
          </a>
          <h1 class="ph-year">{next12 ? "Next 12 months" : yearLabel}</h1>
          <span class="updated" aria-live="polite">{updated}</span>
          {note}
        </header>
        <MonthColumnsMemo
          rows={rows}
          mode={mode}
          today={today}
          calendars={calMap}
          timeZone={timeZone}
          labelYears={next12}
          visible={PHONE_VISIBLE_MONTHS}
          paged
          focusMonth={phoneMonth}
          onScrollMonth={setPhoneMonth}
          onBlock={onBlock}
          onBlockLeave={onBlockLeave}
          onDay={onDay}
        />
        <nav class="ph-bar" aria-label="Controls">
          <MonthStrip months={months.map((m) => m.month)} first={phoneMonth} onPick={setPhoneMonth} />
          <div class="ph-controls">
            <button type="button" class="btn icon" aria-label="Previous year" onClick={() => stepYear(-1)}>‹</button>
            <span class="ph-ylabel">{next12 ? `${MONTH_SHORT[months[0].month - 1]} to ${MONTH_SHORT[months[11].month - 1]}` : yearLabel}</span>
            <button type="button" class="btn icon" aria-label="Next year" onClick={() => stepYear(1)}>›</button>
            <button type="button" class={`btn toggle${next12 ? " on" : ""}`} aria-pressed={next12} onClick={() => setNext12(!next12)}>
              Next 12
            </button>
            <button type="button" class="btn" onClick={() => setSheet("calendars")}>Calendars</button>
            <button type="button" ref={phMoreBtn} class="btn icon" aria-label="More" onClick={() => setSheet("more")}>⋯</button>
          </div>
        </nav>
        {sheet === "calendars" && <Sheet title="Calendars" onClose={() => setSheet(null)}>{calendarSwitches}</Sheet>}
        {sheet === "more" && (
          <Sheet title="More" onClose={() => setSheet(null)}>
            <div class="switch-list">
              <Switch label="Single-day events" checked={showSingle} onChange={setShowSingle} />
            </div>
            <p class="sheet-note">{updated}. It refreshes every few minutes and when you come back to the app.</p>
            <div class="sheet-actions">
              {offer !== false && <button type="button" class="btn" onClick={openPro}>{proLabel}</button>}
              <button type="button" class="btn" onClick={() => setSheet("about")}>About</button>
              <button type="button" class="btn danger" onClick={() => setSheet("disconnect")}>Disconnect</button>
            </div>
          </Sheet>
        )}
        {sheet === "pro" && <Sheet title={proTitle} onClose={() => setSheet(null)}>{proBody}</Sheet>}
        {sheet === "disconnect" && <DisconnectConfirm asSheet onCancel={() => setSheet(null)} onConfirm={disconnect} />}
        {sheet === "about" && <About asSheet source={client.sourceUrl()} onClose={() => setSheet(null)} returnTo={phMoreBtn} />}
        {detail}
        {toast && <div class="toast" role="status">{toast}</div>}
      </div>
    );
  }

  return (
    <div class={`desk ${cls}`}>
      <header class="bar">
        <div class="bar-left">
          <a class="brand" href="/" aria-label={APP_NAME}>
            <Mark />
            <span class="wordmark">{APP_NAME}</span>
          </a>
          <div class="yearnav">
            <button type="button" class="btn icon" aria-label="Previous year" onClick={() => stepYear(-1)}>‹</button>
            <h1 class="year">{yearLabel}</h1>
            <button type="button" class="btn icon" aria-label="Next year" onClick={() => stepYear(1)}>›</button>
          </div>
          <Pair name="Period" labels={["Calendar year", "Next 12 months"]} second={next12} onPick={setNext12} />
        </div>
        {/* The studio's wordmark takes the toolbar's free space and shows only where that space is wide enough for it (styles.css, .credit). */}
        <div class="credit">
          <Wordmark class="credit-mark" />
        </div>
        <div class="bar-right">
          <div class="calmenu-wrap">
            <button type="button" class="btn calmenu-btn" aria-expanded={calMenu} onClick={() => setCalMenu(!calMenu)}>
              <span class="swatches" aria-hidden="true">
                {calendars.map((c) => (
                  <span key={c.id} class={`swatch${hidden.has(c.id) ? " off" : ""}`} style={{ background: c.color }} />
                ))}
              </span>
              Calendars
            </button>
            {calMenu && <div class="calmenu" role="dialog" aria-label="Calendars">{calendarSwitches}</div>}
          </div>
          {wideBar && barItems}
          <div class="calmenu-wrap more-wrap">
            <button type="button" ref={moreBtn} class="btn icon more-btn" aria-haspopup="dialog" aria-expanded={moreMenu} aria-label={warn ? "More, couldn't update" : "More"} onClick={() => setMoreMenu(!moreMenu)}>
              ⋯{warn && <i class="dot" />}
            </button>
            <div class={`calmenu more-menu${moreMenu ? " open" : ""}`} role="dialog" aria-label="More">
              {/* Switching to Vertical opens it on today, as opening the app does. */}
              <Pair name="Orientation" labels={["Horizontal", "Vertical"]} second={vertical} onPick={(v) => (v && !vertical && (opening.today = true), setVertical(v))} />
              <Pair name="Alignment" labels={["Weekdays", "Dates"]} second={alignment === "date"} onPick={(d) => setColumns(d ? "date" : "weekday")} />
              {!wideBar && barItems}
              <button type="button" class="btn quiet" onClick={() => (setMoreMenu(false), setSheet("about"))}>About</button>
              {/* Disconnect is always the menu's last item, at every width. */}
              <button type="button" class="btn quiet" onClick={() => (setMoreMenu(false), setSheet("disconnect"))}>Disconnect</button>
            </div>
          </div>
        </div>
        {note}
      </header>
      <main class="main">
        {asColumns ? (
          <MonthColumnsMemo
            rows={rows}
            mode={mode}
            today={today}
            calendars={calMap}
            timeZone={timeZone}
            labelYears={next12}
            visible={12}
            minWidth={showSingle ? COLUMN_MIN_SINGLE : COLUMN_MIN}
            onBlock={onBlock}
            onBlockLeave={onBlockLeave}
            onDay={onDay}
          />
        ) : (
          <YearGridMemo
            rows={rows}
            mode={mode}
            today={today}
            calendars={calMap}
            timeZone={timeZone}
            labelYears={next12}
            dense={cls === "laptop"}
            onBlock={onBlock}
            onBlockLeave={onBlockLeave}
            onDay={onDay}
          />
        )}
      </main>
      {sheet === "disconnect" && <DisconnectConfirm onCancel={() => setSheet(null)} onConfirm={disconnect} />}
      {sheet === "about" && <About source={client.sourceUrl()} onClose={() => setSheet(null)} returnTo={moreBtn} />}
      {sheet === "pro" && (
        <div class="modal-wrap" onClick={() => setSheet(null)}>
          <div class="modal" role="dialog" aria-label={proTitle} onClick={(e) => e.stopPropagation()}>
            <h2>{proTitle}</h2>
            {proBody}
            <div class="sheet-actions">
              <button type="button" class="btn" onClick={() => setSheet(null)}>Done</button>
            </div>
          </div>
        </div>
      )}
      {detail}
      {toast && <div class="toast" role="status">{toast}</div>}
    </div>
  );
}

/** The logo mark, drawn inline so it costs no request. */
function Mark() {
  return (
    <svg class="mark" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <rect width="16" height="16" rx="3" fill={MARK.tile} />
      {MARK.bars.map((b) => (
        <rect key={b.y} x={b.x} y={b.y} width={b.w} height="2" fill={b.color} />
      ))}
    </svg>
  );
}

const YearGridMemo = memo(YearGrid);
const MonthColumnsMemo = memo(MonthColumns);

/** A two-way choice as a named group of two pressed-or-not buttons; `second` says the second one is on. */
function Pair({ name, labels, second, onPick }: { name: string; labels: [string, string]; second: boolean; onPick: (second: boolean) => void }) {
  return (
    <div class="seg" role="group" aria-label={name}>
      {labels.map((label, i) => (
        <button type="button" key={label} class={second === !!i ? "on" : ""} aria-pressed={second === !!i} onClick={() => onPick(!!i)}>
          {label}
        </button>
      ))}
    </div>
  );
}

function OfflineNote({ asOf }: { asOf: Date | null }) {
  const text = useClock((now) => offlineNote(asOf, now), 60_000, [asOf]);
  return <p class="offline-note" role="status">{text}</p>;
}

function UpdatedLabel({ status, last }: { status: string | null; last: Date | null }) {
  const label = useClock((now) => updatedLabel(last, now), 30_000, [last]);
  return <>{status ?? label}</>;
}

function MonthStrip({ months, first, onPick }: { months: number[]; first: number; onPick: (i: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const pick = (clientX: number) => {
    const r = ref.current!.getBoundingClientRect();
    const i = Math.floor(((clientX - r.left) / r.width) * 12);
    onPick(Math.max(0, Math.min(12 - PHONE_VISIBLE_MONTHS, i - 1)));
  };
  return (
    <div
      class="strip"
      ref={ref}
      role="group"
      aria-label="Months"
      onPointerMove={(e) => {
        if (e.buttons === 1 && e.pointerType !== "mouse") pick(e.clientX);
      }}
    >
      {months.map((m, i) => {
        const inView = i >= first && i < first + PHONE_VISIBLE_MONTHS;
        return (
          <button
            type="button"
            key={i}
            class={`strip-m${inView ? " in" : ""}`}
            aria-label={MONTH_SHORT[m - 1]}
            aria-current={i === first ? "true" : undefined}
            onClick={() => onPick(Math.max(0, Math.min(12 - PHONE_VISIBLE_MONTHS, i - 1)))}
          >
            {MONTH_SHORT[m - 1]}
          </button>
        );
      })}
    </div>
  );
}

function DisconnectConfirm({ onCancel, onConfirm, asSheet }: { onCancel: () => void; onConfirm: () => void; asSheet?: boolean }) {
  const body = (
    <>
      <h2>Disconnect Google Calendar?</h2>
      <p>{APP_NAME} stops reading your calendar and forgets its key. You can connect again at any time.</p>
      <div class="sheet-actions">
        <button type="button" class="btn" onClick={onCancel}>Cancel</button>
        <button type="button" class="btn danger" onClick={onConfirm}>Disconnect</button>
      </div>
    </>
  );
  return (
    <div class={asSheet ? "sheet-wrap" : "modal-wrap"} onClick={onCancel}>
      <div class={asSheet ? "sheet" : "modal"} role="alertdialog" aria-label="Disconnect" onClick={(e) => e.stopPropagation()}>
        {body}
      </div>
    </div>
  );
}
