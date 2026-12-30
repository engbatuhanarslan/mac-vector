import type {
  Ets2HistorySample,
  Ets2ReceiverState,
  Ets2SignalReading,
  Ets2TelemetryStatus,
} from '../types';

export const ETS2_SPEED_VSS_PATH = 'Vehicle.Speed' as const;
export const ETS2_RPM_VSS_PATH = 'Vehicle.Powertrain.CombustionEngine.Speed' as const;

export const ETS2_SPEED_GAUGE_MAX_KMH = 160;
export const ETS2_RPM_GAUGE_MAX = 3000;
export const ETS2_GAUGE_SWEEP_DEG = 240;
export const ETS2_GAUGE_START_DEG = -120;
export const ETS2_MAX_SPARKLINE_SAMPLES = 180;
export const ETS2_POLL_INTERVAL_MS = 250;

export const ETS2_MISSING_VALUE = '—';

export interface Ets2StateMeta {
  state: Ets2ReceiverState;
  label: string;
  badgeClass: string;
  tone: 'neutral' | 'info' | 'live' | 'warn' | 'error';
  dotClass: string;
}

const STATE_META: Record<Ets2ReceiverState, Ets2StateMeta> = {
  stopped: {
    state: 'stopped',
    label: 'Stopped',
    badgeClass: 'ets2-state-stopped',
    tone: 'neutral',
    dotClass: 'is-stopped',
  },
  waiting: {
    state: 'waiting',
    label: 'Waiting for ETS2',
    badgeClass: 'ets2-state-waiting',
    tone: 'info',
    dotClass: 'is-waiting',
  },
  live: {
    state: 'live',
    label: 'Live',
    badgeClass: 'ets2-state-live',
    tone: 'live',
    dotClass: 'is-live',
  },
  paused: {
    state: 'paused',
    label: 'Paused',
    badgeClass: 'ets2-state-paused',
    tone: 'warn',
    dotClass: 'is-paused',
  },
  disconnected: {
    state: 'disconnected',
    label: 'Disconnected',
    badgeClass: 'ets2-state-disconnected',
    tone: 'warn',
    dotClass: 'is-disconnected',
  },
  error: {
    state: 'error',
    label: 'Error',
    badgeClass: 'ets2-state-error',
    tone: 'error',
    dotClass: 'is-error',
  },
};

export function getEts2StateMeta(state: Ets2ReceiverState): Ets2StateMeta {
  return STATE_META[state] ?? STATE_META.stopped;
}

export function isReadableEts2Signal(
  reading: Ets2SignalReading | null | undefined,
  state: Ets2ReceiverState
): reading is Ets2SignalReading & { value: number } {
  if (state !== 'live') return false;
  if (!reading || !reading.available) return false;
  return typeof reading.value === 'number' && Number.isFinite(reading.value);
}

export function isEts2ReverseSpeed(
  reading: Ets2SignalReading | null | undefined,
  state: Ets2ReceiverState
): boolean {
  return isReadableEts2Signal(reading, state) && reading.value < 0;
}

export function formatEts2Speed(
  reading: Ets2SignalReading | null | undefined,
  state: Ets2ReceiverState
): string {
  if (!isReadableEts2Signal(reading, state)) {
    return ETS2_MISSING_VALUE;
  }
  const value = Object.is(reading.value, -0) ? 0 : reading.value;
  const formatted = value.toFixed(1);
  return formatted === '-0.0' ? '0.0' : formatted;
}

export function formatEts2Rpm(
  reading: Ets2SignalReading | null | undefined,
  state: Ets2ReceiverState
): string {
  if (!isReadableEts2Signal(reading, state)) {
    return ETS2_MISSING_VALUE;
  }
  const rounded = Math.round(reading.value);
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

export function formatEts2RawMps(
  reading: Ets2SignalReading | null | undefined,
  state: Ets2ReceiverState
): string {
  if (!isReadableEts2Signal(reading, state)) {
    return ETS2_MISSING_VALUE;
  }
  if (typeof reading.raw_mps !== 'number' || !Number.isFinite(reading.raw_mps)) {
    return ETS2_MISSING_VALUE;
  }
  const value = Object.is(reading.raw_mps, -0) ? 0 : reading.raw_mps;
  const formatted = value.toFixed(2);
  return formatted === '-0.00' ? '0.00' : formatted;
}

export interface Ets2GaugeGeometry {
  hasValue: boolean;
  ratio: number;
  angleDeg: number;
  isReverse: boolean;
  isOverRange: boolean;
}

export function computeGaugeAngle(
  value: number | null | undefined,
  max: number,
  options?: {
    state?: Ets2ReceiverState;
    available?: boolean;
    useAbsoluteValue?: boolean;
  }
): Ets2GaugeGeometry {
  const state = options?.state ?? 'live';
  const available = options?.available ?? true;
  const useAbs = options?.useAbsoluteValue ?? false;

  if (
    state !== 'live' ||
    !available ||
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isFinite(max) ||
    max <= 0
  ) {
    return {
      hasValue: false,
      ratio: 0,
      angleDeg: ETS2_GAUGE_START_DEG,
      isReverse: false,
      isOverRange: false,
    };
  }

  const isReverse = value < 0;
  const magnitude = useAbs ? Math.abs(value) : Math.max(0, value);
  const rawRatio = magnitude / max;
  const ratio = Math.min(1, Math.max(0, rawRatio));

  return {
    hasValue: true,
    ratio,
    angleDeg: ETS2_GAUGE_START_DEG + ratio * ETS2_GAUGE_SWEEP_DEG,
    isReverse,
    isOverRange: rawRatio > 1,
  };
}

export function computeSpeedGauge(
  reading: Ets2SignalReading | null | undefined,
  state: Ets2ReceiverState,
  maxKmh: number = ETS2_SPEED_GAUGE_MAX_KMH
): Ets2GaugeGeometry {
  return computeGaugeAngle(reading?.value, maxKmh, {
    state,
    available: reading?.available ?? false,
    useAbsoluteValue: true,
  });
}

export function computeRpmGauge(
  reading: Ets2SignalReading | null | undefined,
  state: Ets2ReceiverState,
  maxRpm: number = ETS2_RPM_GAUGE_MAX
): Ets2GaugeGeometry {
  return computeGaugeAngle(reading?.value, maxRpm, {
    state,
    available: reading?.available ?? false,
    useAbsoluteValue: false,
  });
}

export function polarToCartesian(
  cx: number,
  cy: number,
  radius: number,
  angleDegFromTop: number
): { x: number; y: number } {
  const rad = ((angleDegFromTop - 90) * Math.PI) / 180;
  return {
    x: cx + radius * Math.cos(rad),
    y: cy + radius * Math.sin(rad),
  };
}

export function describeArcPath(
  cx: number,
  cy: number,
  radius: number,
  startAngleDeg: number,
  endAngleDeg: number
): string {
  const span = Math.abs(endAngleDeg - startAngleDeg);
  if (span < 0.01) return '';
  const start = polarToCartesian(cx, cy, radius, startAngleDeg);
  const end = polarToCartesian(cx, cy, radius, endAngleDeg);
  const largeArcFlag = span > 180 ? 1 : 0;
  const sweepFlag = endAngleDeg >= startAngleDeg ? 1 : 0;
  return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${radius.toFixed(2)} ${radius.toFixed(2)} 0 ${largeArcFlag} ${sweepFlag} ${end.x.toFixed(2)} ${end.y.toFixed(2)}`;
}

export interface Ets2SparklineResult {
  segments: string[];
  pointCount: number;
  segmentCount: number;
  minValue: number | null;
  maxValue: number | null;
}

export interface Ets2SparklineOptions {
  width: number;
  height: number;
  padding?: number;
  min?: number;
  max: number;
  maxSamples?: number;
  useAbsoluteValue?: boolean;
}

export function buildEts2Sparkline(
  history: readonly Ets2HistorySample[],
  metric: 'speed_kmh' | 'rpm',
  options: Ets2SparklineOptions
): Ets2SparklineResult {
  const maxSamples = Math.max(1, options.maxSamples ?? ETS2_MAX_SPARKLINE_SAMPLES);
  const padding = options.padding ?? 4;
  const minVal = options.min ?? 0;
  const maxVal = options.max;
  const range = Math.max(1e-6, maxVal - minVal);
  const innerW = Math.max(1, options.width - padding * 2);
  const innerH = Math.max(1, options.height - padding * 2);

  const slice =
    history.length > maxSamples ? history.slice(history.length - maxSamples) : history;

  if (slice.length === 0) {
    return { segments: [], pointCount: 0, segmentCount: 0, minValue: null, maxValue: null };
  }

  const denominator = Math.max(1, slice.length - 1);
  const segments: string[] = [];
  let currentPoints: string[] = [];
  let prevSegmentId: number | null = null;
  let pointCount = 0;
  let observedMin: number | null = null;
  let observedMax: number | null = null;

  const flushSegment = () => {
    if (currentPoints.length === 1) {
      // Single isolated sample: draw a tiny horizontal tick so it remains visible without bridging gaps
      const [xStr, yStr] = currentPoints[0].split(' ');
      const x = Number(xStr);
      const y = Number(yStr);
      segments.push(
        `M ${(x - 0.8).toFixed(2)} ${y.toFixed(2)} L ${(x + 0.8).toFixed(2)} ${y.toFixed(2)}`
      );
    } else if (currentPoints.length > 1) {
      segments.push(`M ${currentPoints.join(' L ')}`);
    }
    currentPoints = [];
  };

  for (let i = 0; i < slice.length; i++) {
    const sample = slice[i];
    const raw = sample[metric];
    const isMissing = typeof raw !== 'number' || !Number.isFinite(raw);
    const segmentChanged =
      prevSegmentId !== null && sample.segment_id !== prevSegmentId;

    if (sample.timer_restart || segmentChanged) {
      flushSegment();
    }

    if (isMissing) {
      flushSegment();
      prevSegmentId = sample.segment_id;
      continue;
    }

    const numeric = options.useAbsoluteValue ? Math.abs(raw) : raw;
    if (observedMin === null || raw < observedMin) observedMin = raw;
    if (observedMax === null || raw > observedMax) observedMax = raw;

    const clamped = Math.min(maxVal, Math.max(minVal, numeric));
    const x =
      slice.length === 1 ? padding + innerW / 2 : padding + (i / denominator) * innerW;
    const y = padding + innerH - ((clamped - minVal) / range) * innerH;

    currentPoints.push(`${x.toFixed(2)} ${y.toFixed(2)}`);
    pointCount += 1;
    prevSegmentId = sample.segment_id;
  }

  flushSegment();

  return {
    segments,
    pointCount,
    segmentCount: segments.length,
    minValue: observedMin,
    maxValue: observedMax,
  };
}

export function formatEts2AgeMs(ageMs: number | null | undefined): string {
  if (typeof ageMs !== 'number' || !Number.isFinite(ageMs) || ageMs < 0) {
    return ETS2_MISSING_VALUE;
  }
  if (ageMs >= 1000) {
    return `${(ageMs / 1000).toFixed(1)} s`;
  }
  return `${Math.round(ageMs)} ms`;
}

export function formatEts2IntervalMs(intervalMs: number | null | undefined): string {
  if (typeof intervalMs !== 'number' || !Number.isFinite(intervalMs) || intervalMs < 0) {
    return ETS2_MISSING_VALUE;
  }
  return `${intervalMs.toFixed(intervalMs < 10 ? 1 : 0)} ms`;
}

export function formatEts2Count(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return ETS2_MISSING_VALUE;
  }
  return String(Math.round(value));
}

export function createInitialEts2Status(socketPath = '~/.macvector/ets2-telemetry.sock'): Ets2TelemetryStatus {
  return {
    running: false,
    state: 'stopped',
    socket_path: socketPath,
    is_fixture_data: false,
    source: null,
    sequence: null,
    segment_id: 0,
    paused: false,
    paused_simulation_us: null,
    sample_interval_ms: null,
    sample_count: 0,
    dropped_count: 0,
    last_received_age_ms: null,
    signals: {
      [ETS2_SPEED_VSS_PATH]: {
        path: ETS2_SPEED_VSS_PATH,
        value: null,
        raw_mps: null,
        unit: 'km/h',
        available: false,
      },
      [ETS2_RPM_VSS_PATH]: {
        path: ETS2_RPM_VSS_PATH,
        value: null,
        unit: 'rpm',
        available: false,
      },
    },
    history: [],
    error: null,
  };
}
