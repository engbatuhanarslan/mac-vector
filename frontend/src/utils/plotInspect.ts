import type { SignalSamplePoint } from '../types';

/** Time-ordered samples can share a timestamp. Returns the first index with `t >= target`. */
export function firstSampleAtOrAfter(points: SignalSamplePoint[], t: number): number {
  let lo = 0;
  let hi = points.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t < t) lo = mid + 1;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Value of the drawn trace at time `t`, or null where nothing was recorded.
 * The newest value is held for about two sample periods, because at the live edge
 * a slower signal is always slightly behind the fastest one.
 */
export function traceValueAt(points: SignalSamplePoint[], t: number): number | null {
  const n = points.length;
  if (n === 0 || !Number.isFinite(t) || t < points[0].t) return null;
  const last = points[n - 1];
  if (t >= last.t) {
    const period = n > 1 ? last.t - points[n - 2].t : 0;
    const hold = Math.min(2, Math.max(0.05, period * 2));
    return t - last.t <= hold ? last.v : null;
  }
  const idx = firstSampleAtOrAfter(points, t);
  const p1 = points[idx];
  if (idx === 0 || p1.t === t) return p1.v;
  const p0 = points[idx - 1];
  const span = p1.t - p0.t;
  if (span <= 1e-9) return p1.v;
  return p0.v + ((t - p0.t) / span) * (p1.v - p0.v);
}

/** Timestamp of the recorded sample closest to `t` across all given series. */
export function nearestSampleTime(series: SignalSamplePoint[][], t: number): number | null {
  let best: number | null = null;
  for (const points of series) {
    if (!points.length) continue;
    const idx = firstSampleAtOrAfter(points, t);
    for (const i of [idx - 1, idx]) {
      if (i < 0 || i >= points.length) continue;
      const candidate = points[i].t;
      if (best === null || Math.abs(candidate - t) < Math.abs(best - t)) best = candidate;
    }
  }
  return best;
}

export interface IntervalStats {
  count: number;
  min: number;
  max: number;
  mean: number;
}

/** Statistics of the recorded samples between two times (either order), or null if there are none. */
export function computeIntervalStats(
  points: SignalSamplePoint[],
  tA: number,
  tB: number
): IntervalStats | null {
  const from = Math.min(tA, tB);
  const to = Math.max(tA, tB);
  let count = 0;
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (let i = firstSampleAtOrAfter(points, from); i < points.length && points[i].t <= to; i++) {
    const v = points[i].v;
    count++;
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return count > 0 ? { count, min, max, mean: sum / count } : null;
}

export function formatReading(v: number | null, unit = ''): string {
  if (v === null || !Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  const text = abs === 0 || abs >= 1 ? v.toFixed(2) : abs >= 0.01 ? v.toFixed(4) : v.toExponential(2);
  return unit ? `${text} ${unit}` : text;
}

export function formatSignedReading(v: number | null, unit = ''): string {
  return v !== null && v >= 0 ? `+${formatReading(v, unit)}` : formatReading(v, unit);
}

export function formatDeltaTime(dt: number): string {
  return Math.abs(dt) < 1 ? `${(dt * 1000).toFixed(1)} ms` : `${dt.toFixed(3)} s`;
}

/** Frequency of one period of length `dt`, or null when the cursors coincide. */
export function formatDeltaRate(dt: number): string | null {
  const abs = Math.abs(dt);
  if (abs < 1e-6) return null;
  const hz = 1 / abs;
  return hz >= 1000 ? `${(hz / 1000).toFixed(2)} kHz` : `${hz.toFixed(hz >= 100 ? 1 : 2)} Hz`;
}

export interface MeasurePreferences {
  hoverValues: boolean;
  snapToSamples: boolean;
}

const MEASURE_PREFERENCES_KEY = 'macvector.graphicsMeasure.v1';

export function loadMeasurePreferences(): MeasurePreferences {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(MEASURE_PREFERENCES_KEY) || '{}');
    return {
      hoverValues: parsed?.hoverValues !== false,
      snapToSamples: parsed?.snapToSamples !== false,
    };
  } catch {
    return { hoverValues: true, snapToSamples: true };
  }
}

export function saveMeasurePreferences(prefs: MeasurePreferences): void {
  try {
    window.localStorage.setItem(MEASURE_PREFERENCES_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}
