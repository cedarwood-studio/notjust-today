import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { MONTH_SHORT, WEEKDAY_LETTER, WEEKDAY_SHORT, daysInMonth, isWeekend, weekday, type PlainDate } from "../core/dates";
import { WEEK_START, columnCount, fitLanes, monthDays, monthOffset, type ColumnMode, type MonthRow, type Segment } from "../core/layout";
import type { Block } from "../core/rule";
import type { SourceCalendar } from "../sources/types";
import { blockAccessibleName, textOn } from "./format";

interface Props {
  rows: MonthRow[];
  mode: ColumnMode;
  today: PlainDate;
  calendars: Map<string, SourceCalendar>;
  timeZone: string;
  /** Show the year on January and on the first row (next twelve months). */
  labelYears: boolean;
  dense: boolean;
  onBlock: (b: Block, anchor: DOMRect, pinned: boolean) => void;
  onBlockLeave: () => void;
  onDay: (first: PlainDate, last: PlainDate, anchor: DOMRect) => void;
}

/** The date ranges of blocks not drawn as bars in a row ("first..last,first..last"), for the layout tests. */
export function hiddenRanges(row: MonthRow, barLanes: number): string {
  return row.segments
    .filter((s) => s.lane >= barLanes)
    .map((s) => `${s.first}..${s.last}`)
    .join(",");
}

/**
 * How many lanes of blocks fit in a month row of this height. Exported for tests. Never fewer than two: the row's
 * minimum height (.row in styles.css) holds the day numbers, one bar and the "+N more" line, and with one lane the
 * only thing drawn would be "+N more", never a real bar.
 */
export function lanesThatFit(rowHeight: number, headHeight: number, laneHeight: number): number {
  if (!(laneHeight > 0)) return 2;
  // Half a pixel of slack for subpixel rounding, never more: a lane that does not fit is not drawn.
  return Math.max(2, Math.floor((rowHeight - headHeight + 0.5) / laneHeight));
}

/**
 * One event bar, for the rows and the columns alike: they differ only in the class and the grid placement passed in.
 * It records the block in `drawn`, where the shared click and hover handlers find it by its data-i.
 */
export function bar(s: Segment, calendars: Map<string, SourceCalendar>, timeZone: string, drawn: Block[], cls: string, place: Record<string, string | number>) {
  const cal = calendars.get(s.block.calendarId);
  const color = cal?.color ?? "#888";
  drawn.push(s.block);
  return (
    <button
      type="button"
      class={`${cls}${s.continuesBefore ? " cb" : ""}${s.continuesAfter ? " ca" : ""}`}
      key={`${s.block.calendarId}\u0000${s.block.id}`}
      data-i={drawn.length - 1}
      data-first={s.first}
      data-last={s.last}
      data-calendar={s.block.calendarId}
      style={{ ...place, "--c": color, "--fg": textOn(color) }}
      aria-label={blockAccessibleName(s.block, cal?.name ?? "", timeZone)}
    >
      <span class="btitle">{s.block.title}</span>
    </button>
  );
}

/**
 * One set of handlers on a whole year instead of three on every block: a year of blocks is hundreds of buttons, and
 * each handler is a listener the browser keeps. A block carries its index into `drawn` (data-i); a "+N" marker carries
 * only its dates. Shared by the rows and the columns.
 */
export function useBlockEvents(onBlock: Props["onBlock"], onBlockLeave: () => void, onDay: Props["onDay"]) {
  const drawn: Block[] = [];
  const drawnRef = useRef(drawn);
  drawnRef.current = drawn;
  const handlers = useRef({ onBlock, onBlockLeave, onDay });
  handlers.current = { onBlock, onBlockLeave, onDay };
  const hoverTimer = useRef<number | undefined>(undefined);
  const hovered = useRef<HTMLElement | null>(null);
  const delegate = useRef({
    click(e: MouseEvent) {
      const el = (e.target as HTMLElement).closest<HTMLElement>("[data-first]");
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (!el.dataset.i) handlers.current.onDay(el.dataset.first!, el.dataset.last!, rect);
      else {
        const b = drawnRef.current[Number(el.dataset.i)];
        if (b) handlers.current.onBlock(b, rect, true);
      }
    },
    over(e: MouseEvent) {
      const el = (e.target as HTMLElement).closest<HTMLElement>("[data-i]");
      if (!el || el === hovered.current) return;
      hovered.current = el;
      clearTimeout(hoverTimer.current);
      hoverTimer.current = window.setTimeout(() => {
        const b = drawnRef.current[Number(el.dataset.i)];
        if (b && el.isConnected) handlers.current.onBlock(b, el.getBoundingClientRect(), false);
      }, 250);
    },
    out(e: MouseEvent) {
      const el = hovered.current;
      if (!el || (e.relatedTarget instanceof Node && el.contains(e.relatedTarget))) return;
      hovered.current = null;
      clearTimeout(hoverTimer.current);
      handlers.current.onBlockLeave();
    },
  }).current;
  useEffect(() => () => clearTimeout(hoverTimer.current), []);
  return [drawn, delegate] as const;
}

export function YearGrid({ rows, mode, today, calendars, timeZone, labelYears, dense, onBlock, onBlockLeave, onDay }: Props) {
  const cols = columnCount(mode);
  const gridRef = useRef<HTMLDivElement>(null);
  const probeHead = useRef<HTMLDivElement>(null);
  const probeLane = useRef<HTMLDivElement>(null);
  const [maxLanes, setMaxLanes] = useState(2);
  // Bumped on every measurement, so the overflow guard below runs even when the lane count is unchanged.
  const [measured, setMeasured] = useState(0);
  // What the guard below learned: at this row height, this many lanes is the most that fits. Without it, every
  // change of data measured one lane more, drew it, found it did not fit and drew the year again with one less.
  const learned = useRef<{ height: number; lanes: number } | null>(null);

  // The number of lanes is measured from a month row's real height. The observer watches the
  // grid itself, which never changes identity; the row is looked up fresh on every measure,
  // because month rows are new elements whenever the year or the period changes. (The mockup
  // watched the first row, kept watching it after a year change, and drew lanes that did not fit.)
  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    const measure = () => {
      const row = grid.querySelector<HTMLElement>(".row");
      if (!row) return;
      // The row's own height (set by the screen, not by its content), less its bottom rule.
      const height = row.clientHeight;
      const head = probeHead.current?.getBoundingClientRect().height ?? 16;
      const lane = probeLane.current?.getBoundingClientRect().height ?? 16;
      const fit = lanesThatFit(height, head, lane);
      const l = learned.current;
      setMaxLanes(l && l.height === height && l.lanes < fit ? l.lanes : fit);
      setMeasured((n) => n + 1);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(grid);
    window.addEventListener("resize", measure);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
    };
    // The row height does not depend on what is drawn in it, so new data does not measure again.
  }, [rows.length, mode, dense]);

  // A last guard: if any drawn lane still ends below its month row (fonts, zoom, rounding),
  // drop one lane; the hidden blocks then move into the "+N more" markers. It reads the layout, so it runs
  // only when what is drawn or the room for it changed, not on every draw.
  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!grid || maxLanes <= 2) return;
    for (const days of grid.querySelectorAll<HTMLElement>(".row .days")) {
      const bottom = days.getBoundingClientRect().bottom;
      for (const el of days.querySelectorAll<HTMLElement>(".block, .more")) {
        if (el.getBoundingClientRect().bottom > bottom + 0.5) {
          const height = grid.querySelector<HTMLElement>(".row")?.clientHeight ?? 0;
          learned.current = { height, lanes: Math.max(2, maxLanes - 1) };
          setMaxLanes((n) => Math.max(2, n - 1));
          return;
        }
      }
    }
  }, [rows, maxLanes, mode, dense, measured]);

  const [drawn, delegate] = useBlockEvents(onBlock, onBlockLeave, onDay);

  return (
    <div
      ref={gridRef}
      class={`grid${dense ? " dense" : ""}`}
      style={{ "--cols": cols, "--rows": rows.length, "--lanes": maxLanes }}
      onClick={delegate.click}
      onMouseOver={delegate.over}
      onMouseOut={delegate.out}
    >
      <div class="probe-lane" ref={probeLane} aria-hidden="true" />
      <div class="probe-head" ref={probeHead} aria-hidden="true" />
      {mode === "weekday" && (
        <div class="colhead" aria-hidden="true">
          <div />
          <div class="colhead-days">
            {Array.from({ length: cols }, (_, c) => {
              const wd = (c + WEEK_START) % 7;
              return (
                <span class={wd === 0 || wd === 6 ? "we" : ""} key={c}>
                  {dense ? WEEKDAY_LETTER[wd] : WEEKDAY_SHORT[wd].slice(0, 2)}
                </span>
              );
            })}
          </div>
        </div>
      )}
      {rows.map((row, i) => {
        const { month } = row;
        const offset = monthOffset(month, mode);
        const dim = daysInMonth(month.year, month.month);
        const { barLanes, overflow } = fitLanes(row, maxLanes, mode);
        const showYear = labelYears && (i === 0 || month.month === 1);
        return (
          <div
            class="row"
            role="group"
            aria-label={`${MONTH_SHORT[month.month - 1]} ${month.year}`}
            key={`${month.year}-${month.month}`}
            data-hidden={hiddenRanges(row, barLanes)}
          >
            <div class="mlabel">
              <span class="mname">{MONTH_SHORT[month.month - 1]}</span>
              {showYear && <span class="myear">{month.year}</span>}
            </div>
            <div class="days">
              {monthDays(month).map((d, k) => {
                const wd = weekday(d);
                const cls = `cell${isWeekend(d) ? " we" : ""}${d === today ? " today" : ""}`;
                return (
                  <div class={cls} style={{ gridColumn: offset + k + 1 }} key={d} data-date={d}>
                    <span class="dnum">{k + 1}</span>
                    {mode === "date" && <span class="wd">{dense ? WEEKDAY_LETTER[wd] : WEEKDAY_SHORT[wd]}</span>}
                  </div>
                );
              })}
              {mode === "date" &&
                Array.from({ length: 31 - dim }, (_, k) => (
                  <div class="cell none" style={{ gridColumn: dim + k + 1 }} key={`n${k}`} aria-hidden="true" />
                ))}
              {row.segments
                .filter((s) => s.lane < barLanes)
                .map((s) =>
                  bar(s, calendars, timeZone, drawn, `block${s.block.display === "single" ? " single" : ""}`, { gridColumn: `${s.startCol + 1} / ${s.endCol + 2}`, gridRow: s.lane + 2 }),
                )}
              {overflow.map((o) => (
                <button
                  type="button"
                  class="more"
                  key={`m${o.col}`}
                  data-first={o.date}
                  data-last={o.endDate}
                  style={{ gridColumn: `${o.col + 1} / ${o.endCol + 2}`, gridRow: barLanes + 2 }}
                  aria-label={`${o.hidden} more, ${MONTH_SHORT[month.month - 1]} ${o.col - offset + 1}${o.endCol > o.col ? ` to ${o.endCol - offset + 1}` : ""}`}
                >
                  +{o.hidden}{o.endCol - o.col >= 2 ? " more" : ""}
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
