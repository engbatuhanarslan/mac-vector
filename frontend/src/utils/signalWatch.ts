import type { SignalSamplePoint } from '../types';

export type SignalWatchScope = 'visible_window' | 'since_reset' | 'buffered_all';

export interface SignalWatchRowInput {
  key: string;
  label: string;
  unit: string;
  color?: string;
}

export interface SignalWatchStats {
  key: string;
  label: string;
  unit: string;
  color?: string;
  sampleCount: number;
  current: number | null;
  min: number | null;
  max: number | null;
  mean: number | null;
  latestTime: number | null;
}

export interface SignalWatchWindowBounds {
  tMin: number;
  tMax: number;
}

export function resolveWatchSampleSlice(
  points: readonly SignalSamplePoint[],
  scope: SignalWatchScope,
  options: {
    windowBounds?: SignalWatchWindowBounds | null;
    resetRelTime?: number | null;
  } = {}
): SignalSamplePoint[] {
  if (!points.length) return [];

  // Apply reset cutoff strictly when scope === 'since_reset' so 'visible_window' and 'buffered_all'
  // always reflect their exact labeled sample scopes without hidden reset filtering.
  const resetT =
    scope === 'since_reset' &&
    typeof options.resetRelTime === 'number' &&
    Number.isFinite(options.resetRelTime)
      ? options.resetRelTime
      : null;

  const out: SignalSamplePoint[] = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (!Number.isFinite(p.t) || !Number.isFinite(p.v)) continue;
    if (resetT !== null && p.t <= resetT) continue;
    if (scope === 'visible_window' && options.windowBounds) {
      if (p.t < options.windowBounds.tMin || p.t > options.windowBounds.tMax) {
        continue;
      }
    }
    out.push(p);
  }
  return out;
}

export function computeSignalWatchStats(
  input: SignalWatchRowInput,
  points: readonly SignalSamplePoint[],
  scope: SignalWatchScope = 'since_reset',
  options: {
    windowBounds?: SignalWatchWindowBounds | null;
    resetRelTime?: number | null;
  } = {}
): SignalWatchStats {
  const slice = resolveWatchSampleSlice(points, scope, options);
  if (slice.length === 0) {
    return {
      key: input.key,
      label: input.label,
      unit: input.unit,
      color: input.color,
      sampleCount: 0,
      current: null,
      min: null,
      max: null,
      mean: null,
      latestTime: null,
    };
  }

  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  for (let i = 0; i < slice.length; i++) {
    const val = slice[i].v;
    if (val < min) min = val;
    if (val > max) max = val;
    sum += val;
  }
  const last = slice[slice.length - 1];

  return {
    key: input.key,
    label: input.label,
    unit: input.unit,
    color: input.color,
    sampleCount: slice.length,
    current: last.v,
    min,
    max,
    mean: sum / slice.length,
    latestTime: last.t,
  };
}

export function computeSignalWatchTable(
  signals: readonly SignalWatchRowInput[],
  buffers: ReadonlyMap<string, readonly SignalSamplePoint[]>,
  scope: SignalWatchScope = 'since_reset',
  options: {
    windowBounds?: SignalWatchWindowBounds | null;
    resetAtByKey?: Readonly<Record<string, number>> | null;
    globalResetRelTime?: number | null;
  } = {}
): SignalWatchStats[] {
  return signals.map((sig) => {
    const pts = buffers.get(sig.key) ?? [];
    const perKeyReset = options.resetAtByKey?.[sig.key];
    const effectiveReset =
      typeof perKeyReset === 'number' && typeof options.globalResetRelTime === 'number'
        ? Math.max(perKeyReset, options.globalResetRelTime)
        : typeof perKeyReset === 'number'
        ? perKeyReset
        : typeof options.globalResetRelTime === 'number'
        ? options.globalResetRelTime
        : null;

    return computeSignalWatchStats(sig, pts, scope, {
      windowBounds: options.windowBounds,
      resetRelTime: effectiveReset,
    });
  });
}

export function latestSignalBufferTime(
  buffers: ReadonlyMap<string, readonly SignalSamplePoint[]>,
  keys?: readonly string[]
): number {
  let latest = 0;
  if (keys) {
    for (const k of keys) {
      const pts = buffers.get(k);
      if (pts && pts.length > 0) {
        const lastT = pts[pts.length - 1].t;
        if (Number.isFinite(lastT) && lastT > latest) latest = lastT;
      }
    }
    return latest;
  }
  for (const pts of buffers.values()) {
    if (pts.length > 0) {
      const lastT = pts[pts.length - 1].t;
      if (Number.isFinite(lastT) && lastT > latest) latest = lastT;
    }
  }
  return latest;
}

export function describeWatchScope(scope: SignalWatchScope, windowSec?: number): string {
  switch (scope) {
    case 'visible_window':
      return windowSec ? `Visible Chart Window (${windowSec}s)` : 'Visible Chart Window';
    case 'since_reset':
      return 'Buffered Samples Since Reset';
    case 'buffered_all':
      return 'All Buffered Samples (up to 3,600 pts)';
  }
}
