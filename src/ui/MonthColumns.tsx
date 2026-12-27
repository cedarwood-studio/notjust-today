import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { MONTH_SHORT, WEEKDAY_LETTER, isWeekend, weekday, type PlainDate } from "../core/dates";
import { WEEK_START, columnCount, fitLanes, monthDays, monthOffset, type ColumnMode, type MonthRow } from "../core/layout";
import type { Block } from "../core/rule";
import type { SourceCalendar } from "../sources/types";
import { bar, hiddenRanges, useBlockEvents } from "./YearGrid";

/** True until the computer's columns first draw, and again when the person switches to Vertical: they then open on today. */
export const opening = { today: true };
export const PHONE_MAX_LANES = 3;
export const PHONE_VISIBLE_MONTHS = 3;
/**
 * The narrowest a month column gets on a computer (threshold X for the columns): below 12 of these the months stop
 * narrowing and scroll sideways. At 96 px a month holds the weekday column and two lanes of about 40 px, one bar
 * beside its "+N" marker, the same minimum the rows keep; the phone's own columns are 98 to 143 px wide.
 */
export const COLUMN_MIN = 96;
/** With single-day events on, a month holds many more short events side by side, so its narrowest width is 1.5 times as wide (144 px). */
export const COLUMN_MIN_SINGLE = 144;

/** Lanes in a month column of this width on a computer: each at least 2.8 times the root type size, never fewer than two. */
export function columnLanes(width: number, rem: number): number {
  return Math.max(2, Math.floor(width / (2.8 * rem)));
}

interface Props {
  rows: MonthRow[];
  /** "date": day 1 in the first row, the day numbers in the gutter. "weekday": 37 rows, each month starting beside its
   * weekday so weekends line up as bands across the year, the weekday letters in the gutter and the day numbers in the cells. */
  mode: ColumnMode;
  today: PlainDate;
  calendars: Map<string, SourceCalendar>;
  timeZone: string;
  labelYears: boolean;
  /** Months side by side when the window is wide enough: 3 on the phone, 12 on a computer. */
  visible: number;
  /** The narrowest a month column gets, in px; below it the columns scroll sideways. */
  minWidth?: number;
  /** The phone: whole months snap into place and follow `focusMonth`; three lanes at most. Otherwise free scroll, as many lanes as the width holds, and hover details. */
  paged?: boolean;
  /** Index of the month to bring to the left edge (paged only). */
  focusMonth?: number;
  onScrollMonth?: (index: number) => void;
  onBlock: (b: Block, anchor: DOMRect, pinned: boolean) => void;
  onBlockLeave: () => void;
  onDay: (first: PlainDate, last: PlainDate, anchor: DOMRect) => void;
}

/**
 * The year turned on its side: months as columns, days running down. The phone's layout, and the computer's
 * "Vertical" choice in the More menu. The two differ only in what they pass: months on screen at once, the
 * narrowest column, and paging (the phone) or free scroll (a computer). Class names keep their "ph-" prefix from when
 * only the phone drew it; `.cols` marks the computer's use.
 */
export function MonthColumns({ rows, mode, today, calendars, timeZone, labelYears, visible, minWidth = 0, paged, focusMonth, onScrollMonth, onBlock, onBlockLeave, onDay }: Props) {
  const scroller = useRef<HTMLDivElement>(null);
  const programmatic = useRef(false);
  const [lanes, setLanes] = useState(PHONE_MAX_LANES);
  // The narrowest month width the columns last drew with.
  const lastMin = useRef(minWidth);
  const [drawn, delegate] = useBlockEvents(onBlock, onBlockLeave, onDay);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !paged) return;
    const colW = el.clientWidth / visible;
    const target = Math.round(Math.min(focusMonth!, rows.length - visible) * colW);
    if (Math.abs(el.scrollLeft - target) > 2) {
      programmatic.current = true;
      el.scrollTo({ left: target, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      window.setTimeout(() => (programmatic.current = false), 400);
    }
  }, [focusMonth, rows]);

  useEffect(() => {
    const el = scroller.current;
    if (!el || !paged) return;
    let t: number | undefined;
    const on = () => {
      clearTimeout(t);
      t = window.setTimeout(() => {
        if (programmatic.current) return;
        onScrollMonth!(Math.round(el.scrollLeft / (el.clientWidth / visible)));
      }, 120);
    };
    el.addEventListener("scroll", on, { passive: true });
    return () => el.removeEventListener("scroll", on);
  }, [onScrollMonth]);

  // On a computer, open with today's month in view, the month before it at the left edge, when the months are wider
  // than the window: when the app opens and when the person switches to Vertical (`opening.today`). Any other new draw
  // (back from the phone width) starts at January; keeping the earlier position would cost about 9 bytes. A year change,
  // a refresh or a resize never draws them anew, so never moves the scroll. When the narrowest month width changes
  // (single-day events switched on or off, so every month widens or narrows), today is brought into view the same way.
  useLayoutEffect(() => {
    if (paged) return;
    const s = scroller.current!;
    const t = (opening.today || lastMin.current !== minWidth) && s.querySelector(".today")?.closest<HTMLElement>(".ph-month");
    // Offsets are from .cols (position: relative); the scroller's own offset is the gutter's width.
    if (t) s.parentElement!.scrollLeft = t.offsetLeft - t.offsetWidth - s.offsetLeft;
    opening.today = false;
    lastMin.current = minWidth;
  }, [minWidth]);

  // On a computer, as many lanes as a month column's width holds, each at least 2.8 times the root type size (about
  // 34 px on a laptop), never fewer than two. Read after layout, from the scroller's width alone, and drawn again only
  // when the count changes, so a resize costs one read a frame and no extra layout; and again when the narrowest width changes.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || paged) return;
    const measure = () => {
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
      setLanes(columnLanes(Math.max(minWidth, el.clientWidth / visible), rem));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [minWidth]);

  const n = columnCount(mode);
  return (
    <div
      class={`ph-body${paged ? "" : " cols"}`}
      style={{ "--vis": visible, "--monthmin": minWidth, "--days": n }}
      onClick={delegate.click}
      onMouseOver={paged ? undefined : delegate.over}
      onMouseOut={paged ? undefined : delegate.out}
    >
      <div class="ph-gutter" aria-hidden="true">
        <div class="ph-mhead" />
        <div class="ph-gutter-days">
          {Array.from({ length: n }, (_, i) => (
            <span key={i}>{mode === "date" ? i + 1 : WEEKDAY_LETTER[(i + WEEK_START) % 7]}</span>
          ))}
        </div>
      </div>
      <div class="ph-scroll" ref={scroller} tabIndex={-1}>
        {rows.map((row, i) => {
          const { month } = row;
          const offset = monthOffset(month, mode);
          const { barLanes, overflow } = fitLanes(row, lanes, mode);
          const laneCols = Math.max(1, barLanes + (overflow.length ? 1 : 0));
          const showYear = labelYears && (i === 0 || month.month === 1);
          const name = MONTH_SHORT[month.month - 1];
          return (
            <div class="ph-month" role="group" aria-label={`${name} ${month.year}`} key={`${month.year}-${month.month}`} data-hidden={hiddenRanges(row, barLanes)}>
              <h2 class="ph-mhead">
                {name}
                {showYear && <span class="myear"> {month.year}</span>}
              </h2>
              <div class="ph-days" style={{ "--lanecols": laneCols }}>
                {monthDays(month).map((d, k) => (
                  <div class={`ph-cell${isWeekend(d) ? " we" : ""}${d === today ? " today" : ""}`} style={{ gridRow: offset + k + 1 }} key={d} data-date={d}>
                    <span class="wd">{mode === "date" ? WEEKDAY_LETTER[weekday(d)] : k + 1}</span>
                  </div>
                ))}
                {row.segments
                  .filter((s) => s.lane < barLanes)
                  .map((s) => bar(s, calendars, timeZone, drawn, "ph-block", { gridRow: `${s.startCol + 1} / ${s.endCol + 2}`, gridColumn: s.lane + 2 }))}
                {overflow.map((o) => (
                  <button
                    type="button"
                    class="ph-more"
                    key={`m${o.col}`}
                    data-first={o.date}
                    data-last={o.endDate}
                    style={{ gridRow: `${o.col + 1} / ${o.endCol + 2}`, gridColumn: barLanes + 2 }}
                    aria-label={`${o.hidden} more, ${name} ${o.col - offset + 1}${o.endCol > o.col ? ` to ${o.endCol - offset + 1}` : ""}`}
                  >
                    +{o.hidden}
                  </button>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
