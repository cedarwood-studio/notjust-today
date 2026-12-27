// Year layout math: where each block sits in each month row, and in which lane.

import { daysInMonth, make, parse, toOrdinal, weekday, type PlainDate } from "./dates";
import { firstDate, lastDate, type MonthRef } from "./range";
import type { Block } from "./rule";

/** "date": columns are days of the month, 1 to 31. "weekday": 37 columns, each month starts under its weekday. */
export type ColumnMode = "date" | "weekday";

/** Monday first, so Saturday and Sunday sit side by side in weekday mode. */
export const WEEK_START = 1;

export function columnCount(mode: ColumnMode): number {
  return mode === "date" ? 31 : 37;
}

/** Columns before day 1 in weekday mode. */
export function monthOffset(m: MonthRef, mode: ColumnMode): number {
  if (mode === "date") return 0;
  return (weekday(firstDate(m)) - WEEK_START + 7) % 7;
}

/** Zero-based column of a date within its month row. */
export function columnOf(d: PlainDate, mode: ColumnMode): number {
  const { y, m, day } = parse(d);
  return monthOffset({ year: y, month: m }, mode) + day - 1;
}

export interface Segment {
  block: Block;
  month: MonthRef;
  first: PlainDate;
  last: PlainDate;
  startCol: number;
  /** Inclusive. */
  endCol: number;
  /** The block began before this piece (previous month, or before the period). */
  continuesBefore: boolean;
  /** The block goes on after this piece. */
  continuesAfter: boolean;
  lane: number;
}

export interface MonthRow {
  month: MonthRef;
  segments: Segment[];
  laneCount: number;
}

export function layoutMonths(blocks: readonly Block[], months: readonly MonthRef[], mode: ColumnMode): MonthRow[] {
  return months.map((month) => {
    const mFirst = firstDate(month);
    const mLast = lastDate(month);
    const pieces: Segment[] = [];
    for (const b of blocks) {
      if (b.last < mFirst || b.first > mLast) continue;
      const first = b.first < mFirst ? mFirst : b.first;
      const last = b.last > mLast ? mLast : b.last;
      pieces.push({
        block: b,
        month,
        first,
        last,
        startCol: columnOf(first, mode),
        endCol: columnOf(last, mode),
        continuesBefore: b.first < first,
        continuesAfter: b.last > last,
        lane: 0,
      });
    }
    const laneCount = assignLanes(pieces);
    return { month, segments: pieces, laneCount };
  });
}

/** Greedy interval packing: earliest start first, longer first on ties. Returns the lanes used. */
export function assignLanes(segments: Segment[]): number {
  segments.sort(
    (a, b) =>
      a.startCol - b.startCol ||
      b.endCol - b.startCol - (a.endCol - a.startCol) ||
      (a.block.display === b.block.display ? 0 : a.block.display === "long" ? -1 : 1) ||
      a.block.id.localeCompare(b.block.id),
  );
  const laneEnds: number[] = [];
  for (const s of segments) {
    let lane = laneEnds.findIndex((end) => end < s.startCol);
    if (lane === -1) {
      lane = laneEnds.length;
      laneEnds.push(s.endCol);
    } else {
      laneEnds[lane] = s.endCol;
    }
    s.lane = lane;
  }
  return laneEnds.length;
}

export interface Overflow {
  /** First and last column (inclusive) of a run of days with the same number hidden. */
  col: number;
  endCol: number;
  date: PlainDate;
  endDate: PlainDate;
  hidden: number;
}

/**
 * When a row needs more lanes than fit, the last lane that fits becomes "+N" markers.
 * Returns the lanes drawn as bars and the per-day markers.
 */
export function fitLanes(row: MonthRow, maxLanes: number, mode: ColumnMode): { barLanes: number; overflow: Overflow[] } {
  const max = Math.max(1, maxLanes);
  if (row.laneCount <= max) return { barLanes: row.laneCount, overflow: [] };
  const barLanes = max - 1;
  const counts = new Map<number, number>();
  for (const s of row.segments) {
    if (s.lane < barLanes) continue;
    for (let c = s.startCol; c <= s.endCol; c++) counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  const offset = monthOffset(row.month, mode);
  const dateAt = (col: number) => make(row.month.year, row.month.month, col - offset + 1);
  const overflow: Overflow[] = [];
  for (const [col, hidden] of [...counts.entries()].sort((a, b) => a[0] - b[0])) {
    const last = overflow[overflow.length - 1];
    if (last && last.endCol === col - 1 && last.hidden === hidden) {
      last.endCol = col;
      last.endDate = dateAt(col);
    } else {
      overflow.push({ col, endCol: col, hidden, date: dateAt(col), endDate: dateAt(col) });
    }
  }
  return { barLanes, overflow };
}

/** Blocks touching any day from first to last (inclusive). */
export function blocksOn(blocks: readonly Block[], first: PlainDate, last: PlainDate = first): Block[] {
  return blocks
    .filter((b) => b.first <= last && b.last >= first)
    .sort((a, b) => a.first.localeCompare(b.first) || b.last.localeCompare(a.last));
}

export function lengthInDays(b: Block): number {
  return toOrdinal(b.last) - toOrdinal(b.first) + 1;
}

export function monthDays(m: MonthRef): PlainDate[] {
  return Array.from({ length: daysInMonth(m.year, m.month) }, (_, i) => make(m.year, m.month, i + 1));
}
