export type CursorMode = 'off' | 'one' | 'two';
export type CursorId = 'A' | 'B';

const MIN_CURSOR_GAP_PCT = 2;
const SECOND_CURSOR_OFFSET_PCT = 25;

/** v1.0.0 only knows `cursorsEnabled`, so that flag decides whether cursors are on at all. */
export function normalizeCursorMode(mode: unknown, cursorsEnabled: boolean): CursorMode {
  if (!cursorsEnabled) return 'off';
  return mode === 'two' ? 'two' : 'one';
}

/** What a press on the chart does: the next mode and the cursor that moves to the pointer. */
export function pressCursor(o: {
  mode: CursorMode;
  shift: boolean;
  /** Cursor whose handle is under the pointer. */
  hit: CursorId | null;
  pct: number;
  aPct: number;
  bPct: number;
}): { mode: CursorMode; target: CursorId } {
  if (o.mode === 'off') return { mode: 'one', target: 'A' };
  if (o.mode === 'one') {
    return o.shift ? { mode: 'two', target: 'B' } : { mode: 'one', target: 'A' };
  }
  if (o.hit) return { mode: 'two', target: o.hit };
  if (o.shift) return { mode: 'two', target: 'B' };
  const nearA = Math.abs(o.pct - o.aPct) <= Math.abs(o.pct - o.bPct);
  return { mode: 'two', target: nearA ? 'A' : 'B' };
}

/** Position for cursor B when it is switched on, so that it never hides behind cursor A. */
export function secondCursorPct(aPct: number, bPct: number): number {
  if (Math.abs(aPct - bPct) >= MIN_CURSOR_GAP_PCT) return bPct;
  return aPct <= 100 - SECOND_CURSOR_OFFSET_PCT
    ? aPct + SECOND_CURSOR_OFFSET_PCT
    : aPct - SECOND_CURSOR_OFFSET_PCT;
}

/** "12.345 s, 3.2 s ago". `newest` is null when the chart is paused or has no samples. */
export function formatCursorTime(t: number, newest: number | null): string {
  const time = `${t.toFixed(3)} s`;
  if (newest === null || t > newest) return time;
  return `${time}, ${(newest - t).toFixed(1)} s ago`;
}
