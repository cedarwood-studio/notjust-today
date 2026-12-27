import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Block } from "../core/rule";
import type { SourceCalendar } from "../sources/types";
import type { PlainDate } from "../core/dates";
import { blockDates, blockLength, plainLabel } from "./format";

export type Selection =
  | { kind: "block"; block: Block; anchor: DOMRect; pinned: boolean }
  | { kind: "day"; date: PlainDate; endDate: PlainDate; blocks: Block[]; anchor: DOMRect; pinned: boolean };

interface Props {
  selection: Selection;
  calendars: Map<string, SourceCalendar>;
  timeZone: string;
  asSheet: boolean;
  onClose: () => void;
  onPickBlock: (b: Block, anchor: DOMRect) => void;
}

function BlockSummary({ block, cal, timeZone }: { block: Block; cal?: SourceCalendar; timeZone: string }) {
  return (
    <div class="card-block">
      <div class="card-title">{block.title}</div>
      <div class="card-dates">{blockDates(block, timeZone)}</div>
      <div class="card-meta">
        <span class="swatch" style={{ background: cal?.color }} aria-hidden="true" />
        <span>{cal?.name ?? "Calendar"}</span>
        <span class="dot" aria-hidden="true">·</span>
        <span>{blockLength(block)}</span>
      </div>
    </div>
  );
}

export function DetailCard({ selection, calendars, timeZone, asSheet, onClose, onPickBlock }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (asSheet || !ref.current) return;
    const card = ref.current.getBoundingClientRect();
    const a = selection.anchor;
    const margin = 8;
    let top = a.bottom + margin;
    if (top + card.height > window.innerHeight - margin) top = Math.max(margin, a.top - card.height - margin);
    let left = Math.min(Math.max(margin, a.left), window.innerWidth - card.width - margin);
    setPos({ left, top });
  }, [selection, asSheet]);

  useEffect(() => {
    if (selection.pinned) ref.current?.focus();
  }, [selection]);

  const body =
    selection.kind === "block" ? (
      <BlockSummary block={selection.block} cal={calendars.get(selection.block.calendarId)} timeZone={timeZone} />
    ) : (
      <div>
        <div class="card-title">
          {selection.endDate === selection.date
            ? plainLabel(selection.date, true)
            : `${plainLabel(selection.date, false)} to ${plainLabel(selection.endDate, true)}`}
        </div>
        <ul class="card-list">
          {selection.blocks.map((b) => {
            const cal = calendars.get(b.calendarId);
            return (
              <li key={b.id}>
                <button type="button" class="card-row" onClick={(ev) => onPickBlock(b, (ev.currentTarget as HTMLElement).getBoundingClientRect())}>
                  <span class="swatch" style={{ background: cal?.color }} aria-hidden="true" />
                  <span class="card-row-title">{b.title}</span>
                  <span class="card-row-len">{blockLength(b)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    );

  if (asSheet) {
    return (
      <div class="sheet-wrap" onClick={onClose}>
        <div class="sheet" role="dialog" aria-label="Details" tabIndex={-1} ref={ref} onClick={(e) => e.stopPropagation()}>
          {body}
          <button type="button" class="btn sheet-close" onClick={onClose}>Close</button>
        </div>
      </div>
    );
  }
  return (
    <div
      class={`card${selection.pinned ? " pinned" : ""}`}
      role={selection.pinned ? "dialog" : "tooltip"}
      aria-label="Details"
      tabIndex={-1}
      ref={ref}
      style={pos ? { left: `${pos.left}px`, top: `${pos.top}px` } : { visibility: "hidden", left: 0, top: 0 }}
    >
      {body}
      {selection.pinned && (
        <button type="button" class="card-x" aria-label="Close" onClick={onClose}>×</button>
      )}
    </div>
  );
}
