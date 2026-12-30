import type { SignalSamplePoint } from '../types';

export type DerivedSignalOperator = '+' | '-' | '*' | '/';

export interface DerivedSignalDefinition {
  id: string;
  key: string; // e.g. "MATH.PackPower"
  name: string;
  operandAKey: string;
  operator: DerivedSignalOperator;
  operandBKey: string;
  scale?: number;
  offset?: number;
  unit: string;
  maxTimeSkewSec?: number;
}

export const DEFAULT_DERIVED_MAX_SKEW_SEC = 1.0;

/**
 * Evaluates a single derived arithmetic operation without `eval` or `Function`.
 * Returns `null` when either operand is missing/non-finite, on division by zero,
 * or if the result overflows to Infinity/NaN.
 */
export function evaluateDerivedArithmetic(
  valA: number | null | undefined,
  operator: DerivedSignalOperator,
  valB: number | null | undefined,
  scale = 1,
  offset = 0
): number | null {
  if (
    typeof valA !== 'number' ||
    !Number.isFinite(valA) ||
    typeof valB !== 'number' ||
    !Number.isFinite(valB) ||
    !Number.isFinite(scale) ||
    !Number.isFinite(offset)
  ) {
    return null;
  }

  let raw: number;
  switch (operator) {
    case '+':
      raw = valA + valB;
      break;
    case '-':
      raw = valA - valB;
      break;
    case '*':
      raw = valA * valB;
      break;
    case '/':
      if (Math.abs(valB) <= 1e-12) return null;
      raw = valA / valB;
      break;
    default:
      return null;
  }

  const scaled = raw * scale + offset;
  return Number.isFinite(scaled) ? scaled : null;
}

export function inferDerivedUnit(
  unitA: string,
  operator: DerivedSignalOperator,
  unitB: string
): string {
  const a = unitA.trim();
  const b = unitB.trim();
  if (operator === '*') {
    if (
      (a.toLowerCase() === 'v' && b.toLowerCase() === 'a') ||
      (a.toLowerCase() === 'a' && b.toLowerCase() === 'v')
    ) {
      return 'W';
    }
    if (a && b) return `${a}·${b}`;
    return a || b;
  }
  if (operator === '/') {
    if (a && b && a === b) return '';
    if (a && b) return `${a}/${b}`;
    return a;
  }
  if (a && b && a === b) return a;
  return a || b;
}

export function makeDerivedSignalKey(
  name: string,
  idSuffix?: string,
  existingKeys?: Iterable<string>
): string {
  const sanitized = name
    .trim()
    .replace(/[^A-Za-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const base = sanitized || 'Signal';
  const taken = existingKeys ? new Set(existingKeys) : null;

  if (idSuffix !== undefined && idSuffix !== '') {
    const candidate = `MATH.${base}_${idSuffix}`;
    if (!taken || !taken.has(candidate)) {
      return candidate;
    }
  } else if (taken) {
    let idx = 1;
    while (taken.has(`MATH.${base}_${idx}`)) {
      idx++;
    }
    return `MATH.${base}_${idx}`;
  } else {
    return `MATH.${base}`;
  }

  let idx = 1;
  while (taken.has(`MATH.${base}_${idx}`)) {
    idx++;
  }
  return `MATH.${base}_${idx}`;
}

export function validateDerivedSignalDraft(draft: {
  name: string;
  operandAKey: string;
  operator: string;
  operandBKey: string;
  scale?: number;
  offset?: number;
}): string | null {
  if (!draft.name.trim()) return 'Enter a name for the derived signal (e.g. PackPower).';
  if (!draft.operandAKey.trim()) return 'Select Operand A signal.';
  if (!draft.operandBKey.trim()) return 'Select Operand B signal.';
  if (!['+', '-', '*', '/'].includes(draft.operator)) {
    return 'Select a valid arithmetic operator (+, -, *, /).';
  }
  if (draft.scale !== undefined && !Number.isFinite(draft.scale)) {
    return 'Scale factor must be a finite number.';
  }
  if (draft.offset !== undefined && !Number.isFinite(draft.offset)) {
    return 'Offset must be a finite number.';
  }
  return null;
}

function findLatestSampleAtOrBefore(
  points: readonly SignalSamplePoint[],
  t: number
): SignalSamplePoint | null {
  if (!points.length || t < points[0].t) return null;
  let lo = 0;
  let hi = points.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t <= t) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best >= 0 ? points[best] : null;
}

/**
 * Computes synchronized time-series samples for a derived signal from two source sample buffers.
 * Uses sample-and-hold within `maxTimeSkewSec` so asynchronous CAN messages (e.g. PackVoltage at 20 Hz
 * and PackCurrent at 50 Hz) multiply cleanly into live Power without `eval`, while skipping gaps or NaNs.
 */
export function computeDerivedSeriesFromBuffers(
  def: DerivedSignalDefinition,
  pointsA: readonly SignalSamplePoint[],
  pointsB: readonly SignalSamplePoint[],
  maxPoints = 3600
): SignalSamplePoint[] {
  if (!pointsA.length || !pointsB.length) return [];

  const skew =
    typeof def.maxTimeSkewSec === 'number' && def.maxTimeSkewSec > 0
      ? def.maxTimeSkewSec
      : DEFAULT_DERIVED_MAX_SKEW_SEC;
  const scale = def.scale ?? 1;
  const offset = def.offset ?? 0;

  // Merge sorted timestamps from both operand streams using O(1) amortized sample-and-hold pointers
  const out: SignalSamplePoint[] = [];
  let i = 0;
  let j = 0;
  let idxA = -1;
  let idxB = -1;
  let prevScanT = -Infinity;
  let lastT = -Infinity;

  while (i < pointsA.length || j < pointsB.length) {
    let t: number;
    if (j >= pointsB.length || (i < pointsA.length && pointsA[i].t <= pointsB[j].t)) {
      t = pointsA[i].t;
      i++;
    } else {
      t = pointsB[j].t;
      j++;
    }
    if (!Number.isFinite(t)) continue;
    if (Math.abs(t - lastT) <= 1e-9) {
      // Collapse duplicate timestamp
      if (out.length > 0) out.pop();
    }

    let sA: SignalSamplePoint | null;
    let sB: SignalSamplePoint | null;
    if (t >= prevScanT) {
      while (idxA + 1 < pointsA.length && pointsA[idxA + 1].t <= t) {
        idxA++;
      }
      while (idxB + 1 < pointsB.length && pointsB[idxB + 1].t <= t) {
        idxB++;
      }
      sA = idxA >= 0 ? pointsA[idxA] : null;
      sB = idxB >= 0 ? pointsB[idxB] : null;
      prevScanT = t;
    } else {
      sA = findLatestSampleAtOrBefore(pointsA, t);
      sB = findLatestSampleAtOrBefore(pointsB, t);
    }
    if (!sA || !sB) continue;
    if (t - sA.t > skew || t - sB.t > skew) continue;

    const val = evaluateDerivedArithmetic(sA.v, def.operator, sB.v, scale, offset);
    if (val !== null) {
      out.push({ t, v: val });
      lastT = t;
    }
  }

  if (out.length > maxPoints) {
    return out.slice(out.length - maxPoints);
  }
  return out;
}

/**
 * Extracts only genuinely newly produced or updated valid derived sample values between `prevSeries`
 * and `nextSeries` without relying on array length (which stays capped at `maxPoints = 3600` on rollover).
 *
 * - Buffer rollover (e.g. 3600 points at t=0..3599 -> 3600 points at t=3..3602): emits all points with
 *   `t > prevLast.t` in chronological order (`t=3600, 3601, 3602`).
 * - Replaced same-timestamp point (e.g. second operand arrived at identical `rel_time` in a subsequent batch
 *   changing the computed value at `t === prevLast.t`, or duplicate timestamps within the batch): emits the
 *   updated value at `prevLast.t` when `v !== prevLast.v`, plus any points with `t > prevLast.t`.
 * - No new valid sample (e.g. incoming operand was NaN, divide-by-zero, or outside `maxTimeSkewSec` so
 *   `nextSeries` ends at the same `{t, v}` as `prevSeries`): returns `[]` to prevent stale alarm reprocessing.
 */
export function extractFreshDerivedAlarmValues(
  prevSeries: readonly SignalSamplePoint[] | undefined,
  nextSeries: readonly SignalSamplePoint[]
): number[] {
  if (!nextSeries.length) return [];

  if (!prevSeries || prevSeries.length === 0) {
    return nextSeries
      .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v))
      .map((p) => p.v);
  }

  const prevLast = prevSeries[prevSeries.length - 1];
  const nextFirst = nextSeries[0];

  // If timestamps rewound (new session/replay reset without explicit clear), treat all points in nextSeries as fresh
  if (nextFirst.t + 1e-9 < prevSeries[0].t && nextSeries[nextSeries.length - 1].t + 1e-9 < prevLast.t) {
    return nextSeries
      .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v))
      .map((p) => p.v);
  }

  const fresh: number[] = [];
  const TIME_EPS = 1e-9;

  // Binary search for first point with t >= prevLast.t - TIME_EPS
  let lo = 0;
  let hi = nextSeries.length - 1;
  let startIdx = nextSeries.length;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (nextSeries[mid].t >= prevLast.t - TIME_EPS) {
      startIdx = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }

  for (let i = startIdx; i < nextSeries.length; i++) {
    const pt = nextSeries[i];
    if (!Number.isFinite(pt.t) || !Number.isFinite(pt.v)) continue;
    if (Math.abs(pt.t - prevLast.t) <= TIME_EPS) {
      // Same timestamp as previous tail: emit only if the derived physical value actually changed
      if (Math.abs(pt.v - prevLast.v) > 1e-12) {
        fresh.push(pt.v);
      }
    } else if (pt.t > prevLast.t + TIME_EPS) {
      fresh.push(pt.v);
    }
  }

  return fresh;
}

/**
 * Evaluates incoming frames sequentially for a derived signal on top of pre-batch operand history,
 * returning every valid derived sample produced by the incoming batch (even if multiple frames in the
 * same batch share an identical `rel_time`, or if the batch contains > `maxPoints` samples).
 */
export function evaluateIncomingBatchDerivedAlarmValues(
  def: DerivedSignalDefinition,
  preBatchPointsA: readonly SignalSamplePoint[],
  preBatchPointsB: readonly SignalSamplePoint[],
  incomingFrames: readonly {
    rel_time: number;
    is_error?: boolean;
    is_remote?: boolean;
    channel: string;
    message_name?: string | null;
    id_hex: string;
    signals: Record<string, { value: number | string }>;
  }[]
): number[] {
  const skew =
    typeof def.maxTimeSkewSec === 'number' && def.maxTimeSkewSec > 0
      ? def.maxTimeSkewSec
      : DEFAULT_DERIVED_MAX_SKEW_SEC;
  const scale = def.scale ?? 1;
  const offset = def.offset ?? 0;

  let latestA: SignalSamplePoint | null =
    preBatchPointsA.length > 0 ? preBatchPointsA[preBatchPointsA.length - 1] : null;
  let latestB: SignalSamplePoint | null =
    preBatchPointsB.length > 0 ? preBatchPointsB[preBatchPointsB.length - 1] : null;

  const produced: number[] = [];

  for (let i = 0; i < incomingFrames.length; i++) {
    const f = incomingFrames[i];
    if (!f || f.is_error || f.is_remote || !f.signals || !Number.isFinite(f.rel_time)) continue;
    const msgPart = f.message_name || f.id_hex;
    const prefix = `${f.channel}.${msgPart}.`;
    let updatedOperand = false;

    for (const sigName in f.signals) {
      if (!Object.prototype.hasOwnProperty.call(f.signals, sigName)) continue;
      const sigVal = f.signals[sigName];
      if (!sigVal || typeof sigVal.value !== 'number' || !Number.isFinite(sigVal.value)) {
        continue;
      }
      const key = prefix + sigName;
      if (key === def.operandAKey) {
        if (!latestA || f.rel_time >= latestA.t - 1e-9) {
          latestA = { t: f.rel_time, v: sigVal.value };
          updatedOperand = true;
        } else {
          const histA = findLatestSampleAtOrBefore(preBatchPointsA, f.rel_time);
          if (histA) latestA = histA;
        }
      }
      if (key === def.operandBKey) {
        if (!latestB || f.rel_time >= latestB.t - 1e-9) {
          latestB = { t: f.rel_time, v: sigVal.value };
          updatedOperand = true;
        } else {
          const histB = findLatestSampleAtOrBefore(preBatchPointsB, f.rel_time);
          if (histB) latestB = histB;
        }
      }
    }

    if (!updatedOperand || !latestA || !latestB) continue;
    const evalTime = Math.max(latestA.t, latestB.t);
    if (evalTime - latestA.t > skew || evalTime - latestB.t > skew) continue;

    const val = evaluateDerivedArithmetic(latestA.v, def.operator, latestB.v, scale, offset);
    if (val !== null) {
      produced.push(val);
    }
  }

  return produced;
}
