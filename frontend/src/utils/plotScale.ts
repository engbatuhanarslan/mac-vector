import type { SignalSamplePoint } from '../types';

export type PlotSize = 'fit' | 'small' | 'medium' | 'large';
export type YScaleMode = 'auto' | 'common' | 'range';
export type Range = [number, number];
export interface YRange {
  min: number;
  max: number;
}

export const PLOT_SIZE_OPTIONS: ReadonlyArray<{ value: PlotSize; label: string }> = [
  { value: 'fit', label: 'Fit to window' },
  { value: 'small', label: 'Small' },
  { value: 'medium', label: 'Medium' },
  { value: 'large', label: 'Large' },
];

export const Y_SCALE_OPTIONS: ReadonlyArray<{ value: YScaleMode; label: string }> = [
  { value: 'auto', label: 'Auto, each plot' },
  { value: 'common', label: 'Same for all' },
  { value: 'range', label: 'Set range' },
];

export const PAD_TOP = 26;
export const PAD_BOTTOM = 26;
export const LANE_GAP = 14;
/** Below this height a plot has no room for its title and one cursor value. */
export const MIN_FIT_LANE_HEIGHT = 72;
const FIXED_LANE_HEIGHT: Record<Exclude<PlotSize, 'fit'>, number> = {
  small: 90,
  medium: 124,
  large: 220,
};

/** Every plot gets the same `laneH`. The chart scrolls when `height` exceeds the container. */
export function computeLaneLayout(
  laneCount: number,
  size: PlotSize,
  containerH: number
): { laneH: number; totalPlotH: number; height: number } {
  const available = Math.max(80, containerH - PAD_TOP - PAD_BOTTOM);
  if (laneCount <= 0) return { laneH: available, totalPlotH: available, height: containerH };
  const gaps = LANE_GAP * (laneCount - 1);
  const laneH =
    size === 'fit'
      ? Math.max(MIN_FIT_LANE_HEIGHT, (available - gaps) / laneCount)
      : FIXED_LANE_HEIGHT[size];
  const totalPlotH = laneCount * laneH + gaps;
  return { laneH, totalPlotH, height: Math.max(containerH, totalPlotH + PAD_TOP + PAD_BOTTOM) };
}

const MIN_LABEL_SPACING = 15;

/** Grid lines that get a Y label. Labels never overlap, and the first and last always show. */
export function yLabelIndexes(yDivs: number, laneH: number): number[] {
  const spacing = laneH / yDivs;
  const step = Math.max(yDivs > 8 ? 2 : 1, Math.ceil(MIN_LABEL_SPACING / spacing));
  const out: number[] = [];
  for (let i = 0; i < yDivs; i += step) {
    if (i === 0 || (yDivs - i) * spacing >= MIN_LABEL_SPACING) out.push(i);
  }
  return [...out, yDivs];
}

export type RangeCheck = { ok: true; range: YRange } | { ok: false; message: string };

function parseLimit(text: string): number | null {
  const trimmed = text.trim().replace(',', '.');
  if (!trimmed) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : NaN;
}

/** Checks the text of a min/max pair and says in plain words what is wrong with it. */
export function checkRangeInput(minText: string, maxText: string): RangeCheck {
  const min = parseLimit(minText);
  const max = parseLimit(maxText);
  if (Number.isNaN(min)) return { ok: false, message: 'Min is not a number.' };
  if (Number.isNaN(max)) return { ok: false, message: 'Max is not a number.' };
  if (min === null && max === null) return { ok: false, message: 'Enter a min and a max.' };
  if (min === null) return { ok: false, message: 'Enter a min too.' };
  if (max === null) return { ok: false, message: 'Enter a max too.' };
  if (min >= max) return { ok: false, message: 'Min must be below max.' };
  return { ok: true, range: { min, max } };
}

interface ScaledSignal {
  key: string;
  yMin?: number | null;
  yMax?: number | null;
}

/** The signal's own limits, or null when they are missing or cannot be used. */
export function ownRange(sig: ScaledSignal): Range | null {
  const { yMin, yMax } = sig;
  return typeof yMin === 'number' && typeof yMax === 'number' && yMin < yMax ? [yMin, yMax] : null;
}

export function hasOwnLimits(sig: ScaledSignal): boolean {
  return sig.yMin != null || sig.yMax != null;
}

/** Lowest and highest sample between tMin and tMax with a margin, or null without samples. */
export function computeAutoRange(
  series: ReadonlyArray<SignalSamplePoint[]>,
  tMin: number,
  tMax: number
): Range | null {
  let lo = Infinity;
  let hi = -Infinity;
  for (const pts of series) {
    for (let i = pts.length - 1; i >= 0; i--) {
      const p = pts[i];
      if (p.t < tMin) break;
      if (p.t <= tMax) {
        if (p.v < lo) lo = p.v;
        if (p.v > hi) hi = p.v;
      }
    }
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
  if (Math.abs(hi - lo) < 1e-4) {
    const pad = Math.max(1, Math.abs(lo) * 0.1);
    return [lo - pad, hi + pad];
  }
  const margin = (hi - lo) * 0.14;
  return [lo - margin, hi + margin];
}

/** Widens a range to short numbers, so that it can be shown in the min/max fields. */
export function roundRangeOutward([lo, hi]: Range): YRange {
  const exponent = Math.floor(Math.log10(hi - lo)) - 1;
  const digits = Math.min(12, Math.max(0, -exponent));
  const step = 10 ** exponent;
  return {
    min: Number((Math.floor(lo / step) * step).toFixed(digits)),
    max: Number((Math.ceil(hi / step) * step).toFixed(digits)),
  };
}

export interface AxisScalerOptions<S extends ScaledSignal> {
  mode: YScaleMode;
  setRange: YRange | null;
  /** All visible signals. They share one range in the 'common' mode. */
  visibleSignals: S[];
  /** Keep the last range of each axis instead of following the data. */
  held: boolean;
  /** Compute the ranges again once, even while they are held. */
  refit: boolean;
  /** Last range of each axis. It lives longer than one frame. */
  cache: Map<string, Range>;
  measure: (signals: S[]) => Range | null;
}

/**
 * Returns the range function for one frame. `axisKey` names one Y axis on the chart.
 * Limits of a single signal win. On an axis with several signals they apply to the whole axis,
 * because one axis can show only one scale.
 */
export function createAxisScaler<S extends ScaledSignal>(
  o: AxisScalerOptions<S>
): (axisKey: string, signals: S[]) => Range {
  const fresh = new Set<string>();
  const follow = (key: string, signals: S[]): Range => {
    if (!fresh.has(key) && (!o.held || o.refit || !o.cache.has(key))) {
      fresh.add(key);
      const measured = o.measure(signals);
      if (measured) o.cache.set(key, measured);
    }
    return o.cache.get(key) ?? [0, 100];
  };
  return (axisKey, signals) => {
    let own: Range | null = null;
    for (const sig of signals) {
      const r = ownRange(sig);
      if (r) own = own ? [Math.min(own[0], r[0]), Math.max(own[1], r[1])] : r;
    }
    if (own) return own;
    if (o.mode === 'range' && o.setRange) return [o.setRange.min, o.setRange.max];
    return o.mode === 'common' ? follow('all', o.visibleSignals) : follow(axisKey, signals);
  };
}

export function normalizePlotSize(value: unknown): PlotSize {
  return PLOT_SIZE_OPTIONS.find((o) => o.value === value)?.value ?? 'fit';
}

export function normalizeYScaleMode(value: unknown): YScaleMode {
  return Y_SCALE_OPTIONS.find((o) => o.value === value)?.value ?? 'auto';
}

export function normalizeYRange(value: unknown): YRange | null {
  const { min, max } = (value ?? {}) as Partial<YRange>;
  return Number.isFinite(min) && Number.isFinite(max) && (min as number) < (max as number)
    ? { min: min as number, max: max as number }
    : null;
}
