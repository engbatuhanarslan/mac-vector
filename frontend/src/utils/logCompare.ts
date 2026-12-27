import type { LogCompareEntry, LogCompareResponse, SignalSamplePoint } from '../types';

export interface ComparedOverlayTrace {
  traceId: string;
  signalKey: string;
  logIndex: 0 | 1;
  filename: string;
  label: string;
  unit: string;
  color: string;
  dash: number[];
  points: SignalSamplePoint[];
}

export interface CompareSignalOption {
  key: string;
  unit: string;
  presentInLogA: boolean;
  presentInLogB: boolean;
}

export const COMPARE_LOG_A_PALETTE = [
  '#38bdf8',
  '#34d399',
  '#2dd4bf',
  '#a3e635',
  '#60a5fa',
];

export const COMPARE_LOG_B_PALETTE = [
  '#fbbf24',
  '#fb923c',
  '#f87171',
  '#f472b6',
  '#e2e8f0',
];

export function validateLogCompareSelection(
  fileA: string,
  fileB: string
): string | null {
  const a = fileA.trim();
  const b = fileB.trim();
  if (!a || !b) {
    return 'Select both Recording A and Recording B to compare.';
  }
  if (a === b) {
    return 'Select two different recordings to compare on the relative time chart.';
  }
  return null;
}

export function extractComparableSignals(
  response: LogCompareResponse | null
): CompareSignalOption[] {
  if (!response || !Array.isArray(response.logs) || response.logs.length === 0) {
    return [];
  }
  const logA = response.logs[0];
  const logB = response.logs[1];
  const map = new Map<string, CompareSignalOption>();

  for (const s of logA?.series ?? []) {
    map.set(s.key, {
      key: s.key,
      unit: s.unit || '',
      presentInLogA: s.points.length > 0,
      presentInLogB: false,
    });
  }
  for (const s of logB?.series ?? []) {
    const existing = map.get(s.key);
    if (existing) {
      existing.presentInLogB = s.points.length > 0;
      if (!existing.unit && s.unit) existing.unit = s.unit;
    } else {
      map.set(s.key, {
        key: s.key,
        unit: s.unit || '',
        presentInLogA: false,
        presentInLogB: s.points.length > 0,
      });
    }
  }

  return Array.from(map.values()).sort((a, b) => {
    const bothA = a.presentInLogA && a.presentInLogB ? 0 : 1;
    const bothB = b.presentInLogA && b.presentInLogB ? 0 : 1;
    if (bothA !== bothB) return bothA - bothB;
    return a.key.localeCompare(b.key, undefined, { numeric: true });
  });
}

export function buildLogCompareOverlayTraces(
  logs: readonly LogCompareEntry[],
  selectedKeys: readonly string[]
): ComparedOverlayTrace[] {
  if (!logs.length || !selectedKeys.length) return [];
  const traces: ComparedOverlayTrace[] = [];

  selectedKeys.forEach((sigKey, keyIdx) => {
    const shortSig = sigKey.split('.').slice(-1)[0] || sigKey;
    logs.slice(0, 2).forEach((log, rawIdx) => {
      const logIndex = (rawIdx === 0 ? 0 : 1) as 0 | 1;
      const found = log.series.find((s) => s.key === sigKey);
      if (!found || !found.points.length) return;
      const palette = logIndex === 0 ? COMPARE_LOG_A_PALETTE : COMPARE_LOG_B_PALETTE;
      const color = palette[keyIdx % palette.length];
      const tag = logIndex === 0 ? 'A' : 'B';
      traces.push({
        traceId: `${logIndex}:${log.filename}:${sigKey}`,
        signalKey: sigKey,
        logIndex,
        filename: log.filename,
        label: `[${tag}: ${log.filename}] ${shortSig}`,
        unit: found.unit || '',
        color,
        dash: logIndex === 0 ? [] : [6, 4],
        points: found.points.filter(
          (p) => Number.isFinite(p.t) && Number.isFinite(p.v)
        ),
      });
    });
  });

  return traces;
}

export function computeCompareBounds(traces: readonly ComparedOverlayTrace[]): {
  tMin: number;
  tMax: number;
  yMin: number;
  yMax: number;
} {
  let tMin = Infinity;
  let tMax = -Infinity;
  let yMin = Infinity;
  let yMax = -Infinity;

  for (const tr of traces) {
    for (const p of tr.points) {
      if (p.t < tMin) tMin = p.t;
      if (p.t > tMax) tMax = p.t;
      if (p.v < yMin) yMin = p.v;
      if (p.v > yMax) yMax = p.v;
    }
  }

  if (!Number.isFinite(tMin) || !Number.isFinite(tMax)) {
    tMin = 0;
    tMax = 10;
  } else if (Math.abs(tMax - tMin) < 1e-3) {
    tMax = tMin + 1;
  }

  if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) {
    yMin = 0;
    yMax = 100;
  } else if (Math.abs(yMax - yMin) < 1e-4) {
    const pad = Math.max(1, Math.abs(yMin) * 0.1);
    yMin -= pad;
    yMax += pad;
  } else {
    const pad = (yMax - yMin) * 0.12;
    yMin -= pad;
    yMax += pad;
  }

  return { tMin: Math.min(0, tMin), tMax, yMin, yMax };
}
