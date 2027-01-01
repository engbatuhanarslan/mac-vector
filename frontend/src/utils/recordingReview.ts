import type {
  CanFrameRecord,
  ChannelConfig,
  DbcDetail,
  DbcSummary,
  RecordingReviewCursorValue,
  RecordingReviewSeries,
} from '../types';

export const REVIEW_TRACE_WINDOW_LIMIT = 250;
export const REVIEW_SIGNAL_BUCKETS = 400;
export const REVIEW_MAX_SELECTED_SIGNALS = 12;

export const REVIEW_SERIES_COLORS = [
  '#38bdf8',
  '#22c55e',
  '#f59e0b',
  '#ef4444',
  '#2dd4bf',
  '#fb923c',
  '#60a5fa',
  '#4ade80',
  '#facc15',
  '#f87171',
  '#34d399',
  '#93c5fd',
];

export function clampCursorTime(timeS: number, durationS: number): number {
  if (!Number.isFinite(durationS) || durationS <= 0) return 0;
  if (!Number.isFinite(timeS)) return 0;
  return Math.max(0, Math.min(durationS, timeS));
}

/**
 * Cursor position for an absolute log time. `inRange` is false when the review did not read that
 * moment, so the cursor can only go to the nearest end.
 */
export function cursorForTimestamp(
  timestamp: number,
  startTime: number | null,
  durationS: number
): { cursorS: number; inRange: boolean } {
  if (startTime === null || !Number.isFinite(timestamp)) return { cursorS: 0, inRange: false };
  // Frame times are rounded to 1 µs, and the cursor selects the last frame at or before it.
  const relS = Math.round((timestamp - startTime) * 1e6) / 1e6;
  return {
    cursorS: clampCursorTime(relS, durationS),
    inRange: relS >= 0 && relS <= durationS + 1e-6,
  };
}

/** A long interval of one message, in absolute log times. */
export interface RecordingGap {
  start: number;
  end: number;
  title: string;
  note: string;
}

/** Both ends of a gap as cursor positions. `inRange` is false when one end was not read. */
export function locateGap(
  gap: Pick<RecordingGap, 'start' | 'end'>,
  startTime: number | null,
  durationS: number
): { startS: number; endS: number; inRange: boolean } {
  // The length is rounded to 1 µs, so the start can be 1 µs before its frame. The cursor would
  // then select an earlier frame.
  const start = cursorForTimestamp(gap.start + 1e-6, startTime, durationS);
  const end = cursorForTimestamp(gap.end, startTime, durationS);
  return { startS: start.cursorS, endS: end.cursorS, inRange: start.inRange && end.inRange };
}

export function formatReviewTime(seconds: number | null | undefined, precision = 3): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) {
    return '—';
  }
  const sign = seconds < 0 ? '-' : '';
  const abs = Math.abs(seconds);
  if (abs >= 3600) {
    const h = Math.floor(abs / 3600);
    const m = Math.floor((abs % 3600) / 60);
    const s = (abs % 60).toFixed(precision);
    return `${sign}${h}:${String(m).padStart(2, '0')}:${s.padStart(precision + 3, '0')}`;
  }
  if (abs >= 60) {
    const m = Math.floor(abs / 60);
    const s = (abs % 60).toFixed(precision);
    return `${sign}${m}:${s.padStart(precision + 3, '0')}`;
  }
  return `${sign}${abs.toFixed(precision)} s`;
}

export function formatReviewFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatReviewValue(value: number | string | null | undefined): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value || '—';
  if (!Number.isFinite(value)) return '—';
  if (Math.abs(value) >= 1000) return value.toFixed(1);
  if (Math.abs(value) >= 10) return value.toFixed(2);
  return value.toFixed(3);
}

export function formatCursorReadout(
  entry: RecordingReviewCursorValue | undefined,
  unitFallback: string
): { valueText: string; note: string | null } {
  if (!entry) {
    return { valueText: '—', note: null };
  }
  if (entry.status === 'ok' && entry.value !== null) {
    const unit = entry.unit || unitFallback;
    return {
      valueText: `${formatReviewValue(entry.value)}${unit ? ` ${unit}` : ''}`,
      note: entry.rel_time !== null ? `@ ${formatReviewTime(entry.rel_time)}` : null,
    };
  }
  if (entry.status === 'not_in_scan_limit') {
    return { valueText: '—', note: 'outside backscan limit' };
  }
  if (entry.status === 'not_found') {
    return { valueText: '—', note: 'no sample ≤ cursor' };
  }
  return { valueText: '—', note: 'unavailable' };
}

/**
 * Keyboard step handler for the timeline scrubber.
 */
export function computeTimelineKeyboardTime(
  key: string,
  shiftKey: boolean,
  currentTimeS: number,
  durationS: number
): number | null {
  if (!Number.isFinite(durationS) || durationS <= 0) return null;
  const fineStep = Math.max(0.001, durationS * (shiftKey ? 0.05 : 0.005));
  const pageStep = Math.max(0.01, durationS * 0.1);

  switch (key) {
    case 'ArrowLeft':
    case 'ArrowDown':
      return clampCursorTime(currentTimeS - fineStep, durationS);
    case 'ArrowRight':
    case 'ArrowUp':
      return clampCursorTime(currentTimeS + fineStep, durationS);
    case 'PageDown':
      return clampCursorTime(currentTimeS - pageStep, durationS);
    case 'PageUp':
      return clampCursorTime(currentTimeS + pageStep, durationS);
    case 'Home':
      return 0;
    case 'End':
      return durationS;
    default:
      return null;
  }
}

export function ratioToCursorTime(
  ratio: number,
  startS: number,
  endS: number,
  durationS: number
): number {
  const clampedRatio = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
  const span = Math.max(0, endS - startS);
  return clampCursorTime(startS + clampedRatio * span, durationS);
}

export function cursorTimeToRatio(timeS: number, startS: number, endS: number): number {
  const span = endS - startS;
  if (!Number.isFinite(span) || span <= 0) return 0;
  if (!Number.isFinite(timeS)) return 0;
  return Math.max(0, Math.min(1, (timeS - startS) / span));
}

/**
 * Returns the index of the LAST frame at or before ``cursorTimeS``.
 * Matches the backend exact cursor readout rule ("last sample ≤ cursor").
 * Falls back to 0 only when all frames in the window occur after ``cursorTimeS``.
 */
export function findCursorFrameIndex(
  frames: ReadonlyArray<Pick<CanFrameRecord, 'rel_time'>>,
  cursorTimeS: number
): number {
  if (frames.length === 0) return -1;
  let lastAtOrBefore = -1;
  for (let i = 0; i < frames.length; i += 1) {
    if (frames[i].rel_time <= cursorTimeS + 1e-9) {
      lastAtOrBefore = i;
    } else if (lastAtOrBefore >= 0) {
      break;
    }
  }
  return lastAtOrBefore >= 0 ? lastAtOrBefore : 0;
}

export function computeSeriesYBounds(
  seriesList: ReadonlyArray<Pick<RecordingReviewSeries, 'points'>>
): { min: number; max: number } | null {
  let min = Infinity;
  let max = -Infinity;
  for (const s of seriesList) {
    for (const p of s.points) {
      if (!Number.isFinite(p.v)) continue;
      if (p.v < min) min = p.v;
      if (p.v > max) max = p.v;
    }
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
  if (min === max) {
    const pad = Math.max(1, Math.abs(min) * 0.1);
    return { min: min - pad, max: max + pad };
  }
  const pad = (max - min) * 0.08;
  return { min: min - pad, max: max + pad };
}

export interface RequestGate {
  next(): number;
  isLatest(token: number): boolean;
  invalidate(): void;
}

export function createRequestGate(): RequestGate {
  let current = 0;
  return {
    next() {
      current += 1;
      return current;
    },
    isLatest(token: number) {
      return token === current;
    },
    invalidate() {
      current += 1;
    },
  };
}

export interface CoalescedRequestTarget {
  filename: string;
  timeS: number;
  signalKeys: string[];
}

/**
 * Ensures at most one frame request is in flight at a time and coalesces intermediate
 * cursor positions so only the latest position is dispatched when the current request finishes.
 */
export function createSingleFlightFrameScheduler(
  runRequest: (target: CoalescedRequestTarget, token: number) => Promise<void>
) {
  let inFlight = false;
  let pending: CoalescedRequestTarget | null = null;
  let token = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  };

  const pump = () => {
    if (inFlight || !pending) return;
    const next = pending;
    pending = null;
    inFlight = true;
    const myToken = ++token;
    runRequest(next, myToken).finally(() => {
      inFlight = false;
      if (pending) {
        pump();
      }
    });
  };

  return {
    schedule(target: CoalescedRequestTarget, delayMs = 35) {
      clearTimer();
      pending = target;
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        pump();
      }, delayMs);
    },
    requestImmediate(target: CoalescedRequestTarget) {
      clearTimer();
      pending = target;
      pump();
    },
    cancel() {
      clearTimer();
      pending = null;
      token += 1;
    },
    isLatest(reqToken: number) {
      return reqToken === token;
    },
    isInFlight() {
      return inFlight;
    },
    hasPending() {
      return inFlight || pending !== null || debounceTimer !== null;
    },
  };
}

/**
 * Pure signature helper for Recording Review catalog/decoding invalidation.
 * Captures every DBCSignalSchema field that affects decoded values or display, plus channel bindings.
 */
export function computeRecordingReviewDbcSignature(
  dbcs: ReadonlyArray<Pick<DbcSummary, 'dbc_id' | 'message_count' | 'signal_count'>>,
  dbcDetails: Readonly<Record<string, Pick<DbcDetail, 'messages'>>>,
  channels: Readonly<Record<string, Pick<ChannelConfig, 'dbc_ids'>>>
): string {
  const dbPart = [...dbcs]
    .sort((a, b) => a.dbc_id.localeCompare(b.dbc_id))
    .map((d) => `${d.dbc_id}:${d.message_count}:${d.signal_count}`)
    .join(',');

  const detailPart = Object.keys(dbcDetails)
    .sort()
    .map((id) => {
      const msgs = [...(dbcDetails[id]?.messages ?? [])].sort((a, b) => {
        if (a.frame_id !== b.frame_id) return a.frame_id - b.frame_id;
        return Number(a.is_extended) - Number(b.is_extended);
      });
      const msgSig = msgs
        .map((m) => {
          const sigs = [...(m.signals ?? [])]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((s) => {
              const muxIds = s.multiplexer_ids ? [...s.multiplexer_ids].sort((x, y) => x - y).join('/') : '';
              const choices = s.choices
                ? Object.keys(s.choices)
                    .sort((x, y) => Number(x) - Number(y))
                    .map((k) => `${k}=${s.choices![Number(k)]}`)
                    .join('~')
                : '';
              return [
                s.name,
                s.start_bit,
                s.length,
                s.byte_order,
                s.value_type,
                s.scale,
                s.offset,
                s.minimum ?? '',
                s.maximum ?? '',
                s.unit,
                s.is_multiplexer ? 1 : 0,
                muxIds,
                s.multiplexer_signal ?? '',
                s.spn ?? '',
                choices,
              ].join(':');
            })
            .join('|');
          return `${m.frame_id}:${m.is_extended ? 1 : 0}:${m.name}[${sigs}]`;
        })
        .join(';');
      return `${id}{${msgSig}}`;
    })
    .join('||');

  const chPart = Object.keys(channels)
    .sort()
    .map((ch) => `${ch}=${(channels[ch]?.dbc_ids ?? []).join(',')}`)
    .join(';');

  return `${dbPart}#${detailPart}#${chPart}`;
}
