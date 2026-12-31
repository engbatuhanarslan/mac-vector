import type {
  CanFrameRecord,
  RecordingReviewPoint,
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

export function formatReviewValue(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return '—';
  }
  if (Math.abs(value) >= 1000) return value.toFixed(1);
  if (Math.abs(value) >= 10) return value.toFixed(2);
  return value.toFixed(3);
}

/**
 * Keyboard step handler for the timeline scrubber.
 * Returns the new cursor time in seconds, or null if the key is not handled.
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

/**
 * Converts a pointer X fraction [0, 1] inside a timeline or plot area to relative cursor time.
 */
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

/**
 * Converts a cursor time to a normalized [0, 1] position within [startS, endS].
 */
export function cursorTimeToRatio(timeS: number, startS: number, endS: number): number {
  const span = endS - startS;
  if (!Number.isFinite(span) || span <= 0) return 0;
  if (!Number.isFinite(timeS)) return 0;
  return Math.max(0, Math.min(1, (timeS - startS) / span));
}

/**
 * Returns the index of the frame closest to ``cursorTimeS``, or -1 when empty.
 */
export function findNearestFrameIndex(
  frames: ReadonlyArray<Pick<CanFrameRecord, 'rel_time'>>,
  cursorTimeS: number
): number {
  if (frames.length === 0) return -1;
  let bestIdx = 0;
  let bestDist = Math.abs(frames[0].rel_time - cursorTimeS);
  for (let i = 1; i < frames.length; i += 1) {
    const dist = Math.abs(frames[i].rel_time - cursorTimeS);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * Returns the nearest numeric sample value in a sorted point array, or null when empty.
 */
export function findNearestPointValue(
  points: ReadonlyArray<RecordingReviewPoint>,
  cursorTimeS: number
): RecordingReviewPoint | null {
  if (points.length === 0 || !Number.isFinite(cursorTimeS)) return null;
  let lo = 0;
  let hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t < cursorTimeS) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const curr = points[lo];
  if (lo > 0) {
    const prev = points[lo - 1];
    if (Math.abs(prev.t - cursorTimeS) <= Math.abs(curr.t - cursorTimeS)) {
      return prev;
    }
  }
  return curr;
}

/**
 * Computes global [min, max] Y bounds across visible series with slight padding.
 */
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

/**
 * Monotonic request gate to prevent slow earlier responses from overwriting newer state.
 */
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
