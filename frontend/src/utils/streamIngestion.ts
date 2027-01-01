import type {
  CanFrameRecord,
  ChannelStats,
  EngineStatusSnapshot,
  SignalSamplePoint,
} from '../types';
import type { OverwriteEntry } from '../components/TraceWindow';
import { appendMappedFramesBatch, type vssPlot } from '../components/vssPlot';
import {
  computeDerivedSeriesFromBuffers,
  evaluateIncomingBatchDerivedAlarmValues,
  extractFreshDerivedAlarmValues,
  type DerivedSignalDefinition,
} from './derivedSignals';
import { isUnidentifiedErrorFrame } from './frameId';
import type { SignalLimitRule, SignalLimitState } from './signalLimits';

export const MAX_SCROLL_BUFFER = 3000;
export const MAX_SIGNAL_SAMPLES = 3600;

export type StreamPacketType = 'snapshot' | 'frame_batch';

export interface StreamWsPacket {
  type: StreamPacketType;
  server_time?: number;
  stats?: EngineStatusSnapshot;
  frames: CanFrameRecord[];
}

export interface IngestSignalBatchOptions {
  incoming: readonly CanFrameRecord[];
  signalBuffers: Map<string, SignalSamplePoint[]>;
  mappedPlots?: ReadonlyMap<string, ReturnType<typeof vssPlot>>;
  derivedSignals?: readonly DerivedSignalDefinition[];
  limitRules?: Readonly<Record<string, SignalLimitRule>>;
  packetType?: string;
  maxSignalSamples?: number;
}

export interface IngestSignalBatchResult {
  touchedKeys: Set<string>;
  touchedMappedKeys: Set<string>;
  validAlarmBatches: Map<string, number[]>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidEngineStatusSnapshot(value: unknown): value is EngineStatusSnapshot {
  if (!isPlainObject(value)) return false;
  if (
    typeof value.running !== 'boolean' ||
    typeof value.recording !== 'boolean' ||
    typeof value.replaying !== 'boolean'
  ) {
    return false;
  }
  return isPlainObject(value.channels);
}

function isValidCanFrameRecord(value: unknown): value is CanFrameRecord {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.channel === 'string' &&
    typeof value.id_hex === 'string' &&
    typeof value.timestamp === 'number' &&
    Number.isFinite(value.timestamp) &&
    typeof value.rel_time === 'number' &&
    Number.isFinite(value.rel_time)
  );
}

/**
 * Parses and validates a `/ws/stream` JSON message (`snapshot` or `frame_batch`)
 * produced by the backend or Rust `serde_json` serializer.
 * Returns `null` on malformed JSON or invalid envelope structures.
 */
export function parseStreamWsPacket(raw: unknown): StreamWsPacket | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;

  const packetType = parsed.type;
  if (packetType !== 'snapshot' && packetType !== 'frame_batch') {
    return null;
  }

  let stats: EngineStatusSnapshot | undefined;
  if (parsed.stats !== undefined && parsed.stats !== null) {
    if (!isValidEngineStatusSnapshot(parsed.stats)) {
      return null;
    }
    stats = parsed.stats;
  }

  let frames: CanFrameRecord[] = [];
  if (parsed.frames !== undefined && parsed.frames !== null) {
    if (!Array.isArray(parsed.frames)) {
      return null;
    }
    const rawFrames = parsed.frames;
    let allValid = true;
    for (let i = 0; i < rawFrames.length; i++) {
      if (!isValidCanFrameRecord(rawFrames[i])) {
        allValid = false;
        break;
      }
    }
    if (allValid) {
      frames = rawFrames as CanFrameRecord[];
    } else {
      const filtered: CanFrameRecord[] = [];
      for (let i = 0; i < rawFrames.length; i++) {
        const item = rawFrames[i];
        if (isValidCanFrameRecord(item)) {
          filtered.push(item);
        }
      }
      frames = filtered;
    }
  }

  const serverTime =
    typeof parsed.server_time === 'number' && Number.isFinite(parsed.server_time)
      ? parsed.server_time
      : undefined;

  return {
    type: packetType,
    server_time: serverTime,
    stats,
    frames,
  };
}

function areChannelStatsEqual(a: ChannelStats, b: ChannelStats): boolean {
  return (
    a.id === b.id &&
    a.status === b.status &&
    (a.error_message ?? null) === (b.error_message ?? null) &&
    (a.bus_warning ?? null) === (b.bus_warning ?? null) &&
    (a.last_tx_error ?? null) === (b.last_tx_error ?? null) &&
    a.bus_load_pct === b.bus_load_pct &&
    a.fps === b.fps &&
    a.rx_count === b.rx_count &&
    a.tx_count === b.tx_count &&
    (a.tx_attempt_count ?? 0) === (b.tx_attempt_count ?? 0) &&
    (a.tx_failed_count ?? 0) === (b.tx_failed_count ?? 0) &&
    a.error_count === b.error_count
  );
}

/**
 * Shallow value comparison for `EngineStatusSnapshot` so idle/empty 33 Hz WS ticks
 * with unchanged status skip redundant React re-renders.
 */
export function areEngineStatusesEqual(
  a: EngineStatusSnapshot | null | undefined,
  b: EngineStatusSnapshot | null | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.running !== b.running ||
    a.recording !== b.recording ||
    (a.recording_file ?? null) !== (b.recording_file ?? null) ||
    (a.recording_frames ?? 0) !== (b.recording_frames ?? 0) ||
    (a.recording_written ?? 0) !== (b.recording_written ?? 0) ||
    (a.recording_dropped ?? 0) !== (b.recording_dropped ?? 0) ||
    (a.recording_error ?? null) !== (b.recording_error ?? null) ||
    (a.stream_dropped ?? 0) !== (b.stream_dropped ?? 0) ||
    a.replaying !== b.replaying ||
    (a.replay_file ?? null) !== (b.replay_file ?? null) ||
    (a.replay_progress ?? '') !== (b.replay_progress ?? '') ||
    (a.replay_error ?? null) !== (b.replay_error ?? null)
  ) {
    return false;
  }

  const aCh = a.channels;
  const bCh = b.channels;
  if (aCh === bCh) return true;
  if (!aCh || !bCh) return false;

  let aCount = 0;
  for (const key in aCh) {
    if (!Object.prototype.hasOwnProperty.call(aCh, key)) continue;
    aCount++;
    if (!Object.prototype.hasOwnProperty.call(bCh, key)) return false;
    if (!areChannelStatsEqual(aCh[key], bCh[key])) return false;
  }
  let bCount = 0;
  for (const key in bCh) {
    if (Object.prototype.hasOwnProperty.call(bCh, key)) bCount++;
  }
  return aCount === bCount;
}

/**
 * Compares two workspace limit state maps for UI-visible changes so steady-state
 * in-range signals do not force 33 Hz React state churn.
 */
export function hasVisibleLimitStateChanged(
  prev: Readonly<Record<string, SignalLimitState>>,
  next: Readonly<Record<string, SignalLimitState>>
): boolean {
  if (prev === next) return false;

  let prevCount = 0;
  for (const key in prev) {
    if (Object.prototype.hasOwnProperty.call(prev, key)) prevCount++;
  }

  let nextCount = 0;
  for (const key in next) {
    if (!Object.prototype.hasOwnProperty.call(next, key)) continue;
    nextCount++;
    if (!Object.prototype.hasOwnProperty.call(prev, key)) return true;
    const a = prev[key];
    const b = next[key];
    const aBreached = Boolean(a.breached);
    const bBreached = Boolean(b.breached);
    const aTransient = Boolean(a.transientBreach);
    const bTransient = Boolean(b.transientBreach);
    if (aBreached !== bBreached || aTransient !== bTransient) return true;
    if (
      bBreached &&
      (a.direction !== b.direction || a.threshold !== b.threshold || a.value !== b.value)
    ) {
      return true;
    }
    if (
      bTransient &&
      (a.transientDirection !== b.transientDirection ||
        a.transientPeakValue !== b.transientPeakValue ||
        a.transientThreshold !== b.transientThreshold)
    ) {
      return true;
    }
  }

  return prevCount !== nextCount;
}

/**
 * Appends `incoming` frames to a bounded FIFO scroll buffer in a single allocation,
 * preserving exact `prev.concat(incoming).slice(-maxSize)` semantics without intermediate copies.
 */
export function appendScrollFramesBuffer(
  prev: readonly CanFrameRecord[],
  incoming: readonly CanFrameRecord[],
  maxSize: number = MAX_SCROLL_BUFFER
): CanFrameRecord[] {
  if (maxSize <= 0) return [];
  const incomingLen = incoming.length;
  if (incomingLen === 0) return prev as CanFrameRecord[];
  if (incomingLen >= maxSize) {
    return incoming.slice(incomingLen - maxSize);
  }

  const prevLen = prev.length;
  const total = prevLen + incomingLen;
  if (total <= maxSize) {
    const out = new Array<CanFrameRecord>(total);
    for (let i = 0; i < prevLen; i++) out[i] = prev[i];
    for (let i = 0; i < incomingLen; i++) out[prevLen + i] = incoming[i];
    return out;
  }

  const drop = total - maxSize;
  const keepPrev = prevLen - drop;
  const out = new Array<CanFrameRecord>(maxSize);
  for (let i = 0; i < keepPrev; i++) out[i] = prev[drop + i];
  for (let i = 0; i < incomingLen; i++) out[keepPrev + i] = incoming[i];
  return out;
}

/**
 * Zero-regex, zero-substring byte-change comparison for space-separated hex payload strings.
 * Produces the exact same boolean mask as splitting both strings on `/\s+/` and comparing per index.
 */
export function computeChangedByteMask(prevHex: string, currHex: string): boolean[] {
  if (typeof currHex !== 'string' || currHex.length === 0) return [];
  const prev = typeof prevHex === 'string' ? prevHex : '';
  const cLen = currHex.length;

  // Fast path: identical hex payload string -> count tokens without comparisons
  if (prev === currHex) {
    let count = 0;
    let ci = 0;
    while (ci < cLen) {
      while (ci < cLen && currHex.charCodeAt(ci) <= 32) ci++;
      if (ci >= cLen) break;
      count++;
      while (ci < cLen && currHex.charCodeAt(ci) > 32) ci++;
    }
    return count === 0 ? [] : new Array<boolean>(count).fill(false);
  }

  const pLen = prev.length;
  const mask: boolean[] = [];
  let ci = 0;
  let pi = 0;

  while (ci < cLen) {
    while (ci < cLen && currHex.charCodeAt(ci) <= 32) ci++;
    if (ci >= cLen) break;
    const cStart = ci;
    while (ci < cLen && currHex.charCodeAt(ci) > 32) ci++;
    const cTokLen = ci - cStart;

    while (pi < pLen && prev.charCodeAt(pi) <= 32) pi++;
    const pStart = pi;
    while (pi < pLen && prev.charCodeAt(pi) > 32) pi++;
    const pTokLen = pi - pStart;

    let changed = cTokLen !== pTokLen;
    if (!changed) {
      for (let k = 0; k < cTokLen; k++) {
        if (currHex.charCodeAt(cStart + k) !== prev.charCodeAt(pStart + k)) {
          changed = true;
          break;
        }
      }
    }
    mask.push(changed);
  }

  return mask;
}

/**
 * Updates the Trace overwrite-mode map for an entire incoming frame batch.
 * Allocates at most one new `OverwriteEntry` per unique CAN ID/PGN touched in the batch
 * (never mutating `prev` entries) and computes `changedByteMask` once per touched key
 * against the immediately preceding frame.
 */
export function updateOverwriteMapBatch(
  prev: Map<string, OverwriteEntry>,
  incoming: readonly CanFrameRecord[]
): Map<string, OverwriteEntry> {
  if (incoming.length === 0) return prev;

  const next = new Map(prev);
  // Presence in `prevFrameByKey` marks that `next.get(key)` is a fresh working entry created
  // in this batch and may be updated in place; value is the immediately preceding frame (or null if first-ever).
  const prevFrameByKey = new Map<string, CanFrameRecord | null>();

  for (let i = 0; i < incoming.length; i++) {
    const f = incoming[i];
    // An error frame without an ID must not share a row with a real message 0x0.
    const groupId = f.j1939
      ? `PGN_${f.j1939.pgn}_SA_${f.j1939.sa}`
      : isUnidentifiedErrorFrame(f)
        ? 'ERR'
        : f.id_hex;
    const key = `${f.channel}:${f.direction}:${groupId}`;

    if (prevFrameByKey.has(key)) {
      const working = next.get(key)!;
      const prevFrame = working.frame;
      prevFrameByKey.set(key, prevFrame);

      const rawDeltaMs = (f.timestamp - prevFrame.timestamp) * 1000;
      const cycleMs = rawDeltaMs > 0.05 ? rawDeltaMs : f.dt > 0 ? f.dt * 1000 : null;

      if (cycleMs !== null) {
        working.lastCycleMs = cycleMs;
        working.avgCycleMs =
          working.avgCycleMs !== null ? working.avgCycleMs * 0.75 + cycleMs * 0.25 : cycleMs;
        working.minCycleMs =
          working.minCycleMs !== null ? Math.min(working.minCycleMs, cycleMs) : cycleMs;
        working.maxCycleMs =
          working.maxCycleMs !== null ? Math.max(working.maxCycleMs, cycleMs) : cycleMs;
      }

      working.frame = f;
      working.count += 1;
      continue;
    }

    const existing = next.get(key);
    if (!existing) {
      next.set(key, {
        key,
        frame: f,
        count: 1,
        firstRelTime: f.rel_time,
        lastCycleMs: null,
        avgCycleMs: null,
        minCycleMs: null,
        maxCycleMs: null,
        changedByteMask: [],
      });
      prevFrameByKey.set(key, null);
      continue;
    }

    const rawDeltaMs = (f.timestamp - existing.frame.timestamp) * 1000;
    const cycleMs = rawDeltaMs > 0.05 ? rawDeltaMs : f.dt > 0 ? f.dt * 1000 : null;

    const avgCycleMs =
      cycleMs !== null
        ? existing.avgCycleMs !== null
          ? existing.avgCycleMs * 0.75 + cycleMs * 0.25
          : cycleMs
        : existing.avgCycleMs;
    const minCycleMs =
      cycleMs !== null
        ? existing.minCycleMs !== null
          ? Math.min(existing.minCycleMs, cycleMs)
          : cycleMs
        : existing.minCycleMs;
    const maxCycleMs =
      cycleMs !== null
        ? existing.maxCycleMs !== null
          ? Math.max(existing.maxCycleMs, cycleMs)
          : cycleMs
        : existing.maxCycleMs;

    next.set(key, {
      key,
      frame: f,
      count: existing.count + 1,
      firstRelTime: existing.firstRelTime,
      lastCycleMs: cycleMs ?? existing.lastCycleMs,
      avgCycleMs,
      minCycleMs,
      maxCycleMs,
      changedByteMask: [],
    });
    prevFrameByKey.set(key, existing.frame);
  }

  for (const [key, prevFrame] of prevFrameByKey) {
    if (!prevFrame) continue;
    const entry = next.get(key);
    if (entry) {
      entry.changedByteMask = computeChangedByteMask(prevFrame.data_hex, entry.frame.data_hex);
    }
  }

  return next;
}

/**
 * Ingests a batch of frames into signal time-series buffers, VSS mapped plot buffers,
 * derived math signal buffers, and monitored signal-limit alarm sample batches.
 * Trims each touched buffer ONCE at the end of the batch (eliminating per-frame O(N) splices).
 */
export function ingestFrameBatchSignals(
  options: IngestSignalBatchOptions
): IngestSignalBatchResult {
  const {
    incoming,
    signalBuffers,
    mappedPlots,
    derivedSignals,
    limitRules,
    packetType,
    maxSignalSamples = MAX_SIGNAL_SAMPLES,
  } = options;

  const touchedKeys = new Set<string>();
  const validAlarmBatches = new Map<string, number[]>();

  if (incoming.length === 0) {
    return {
      touchedKeys,
      touchedMappedKeys: new Set<string>(),
      validAlarmBatches,
    };
  }

  let anyEnabledRule = false;
  if (packetType !== 'snapshot' && limitRules) {
    for (const k in limitRules) {
      if (Object.prototype.hasOwnProperty.call(limitRules, k) && limitRules[k]?.enabled) {
        anyEnabledRule = true;
        break;
      }
    }
  }

  // Snapshot pre-batch operand history ONLY for derived signals that have an enabled limit rule
  let preBatchDerivedOperands: Map<
    string,
    { ptsA: SignalSamplePoint[]; ptsB: SignalSamplePoint[] }
  > | null = null;
  if (anyEnabledRule && derivedSignals && derivedSignals.length > 0 && limitRules) {
    for (let i = 0; i < derivedSignals.length; i++) {
      const def = derivedSignals[i];
      if (!limitRules[def.key]?.enabled) continue;
      if (!preBatchDerivedOperands) preBatchDerivedOperands = new Map();
      const bufA = signalBuffers.get(def.operandAKey);
      const bufB = signalBuffers.get(def.operandBKey);
      preBatchDerivedOperands.set(def.id, {
        ptsA: bufA ? bufA.slice() : [],
        ptsB: bufB ? bufB.slice() : [],
      });
    }
  }

  // Single pass over incoming frames to append raw samples and collect monitored alarm samples
  for (let i = 0; i < incoming.length; i++) {
    const f = incoming[i];
    if (!f || f.is_error || f.is_remote) continue;
    const signals = f.signals;
    if (!signals || typeof signals !== 'object') continue;

    const msgPart = f.message_name || f.id_hex;
    const prefix = `${f.channel}.${msgPart}.`;
    for (const sigName in signals) {
      if (!Object.prototype.hasOwnProperty.call(signals, sigName)) continue;
      const sigVal = signals[sigName];
      if (!sigVal || typeof sigVal.value !== 'number' || !Number.isFinite(sigVal.value)) {
        continue;
      }
      const key = prefix + sigName;
      let buf = signalBuffers.get(key);
      if (!buf) {
        buf = [];
        signalBuffers.set(key, buf);
      }
      buf.push({ t: f.rel_time, v: sigVal.value });
      touchedKeys.add(key);

      if (anyEnabledRule && limitRules![key]?.enabled) {
        let samples = validAlarmBatches.get(key);
        if (!samples) {
          samples = [];
          validAlarmBatches.set(key, samples);
        }
        samples.push(sigVal.value);
      }
    }
  }

  // Trim each touched raw signal buffer ONCE per batch
  if (maxSignalSamples >= 0) {
    for (const key of touchedKeys) {
      const buf = signalBuffers.get(key);
      if (buf && buf.length > maxSignalSamples) {
        buf.splice(0, buf.length - maxSignalSamples);
      }
    }
  }

  // Ingest and trim VSS mapped plots ONCE per batch
  const touchedMappedKeys =
    mappedPlots && mappedPlots.size > 0
      ? appendMappedFramesBatch(mappedPlots.values(), incoming, signalBuffers, maxSignalSamples)
      : new Set<string>();

  // Recompute touched derived math signals and collect fresh alarm values if monitored
  if (derivedSignals && derivedSignals.length > 0 && touchedKeys.size > 0) {
    for (let i = 0; i < derivedSignals.length; i++) {
      const def = derivedSignals[i];
      if (!touchedKeys.has(def.operandAKey) && !touchedKeys.has(def.operandBKey)) continue;

      const prevSeries = signalBuffers.get(def.key);
      const ptsA = signalBuffers.get(def.operandAKey) || [];
      const ptsB = signalBuffers.get(def.operandBKey) || [];
      const nextSeries = computeDerivedSeriesFromBuffers(def, ptsA, ptsB, maxSignalSamples);
      signalBuffers.set(def.key, nextSeries);

      if (anyEnabledRule && limitRules![def.key]?.enabled) {
        const preOps = preBatchDerivedOperands?.get(def.id);
        const sequentialBatchValues = preOps
          ? evaluateIncomingBatchDerivedAlarmValues(def, preOps.ptsA, preOps.ptsB, incoming)
          : [];
        const freshSeriesDelta = extractFreshDerivedAlarmValues(prevSeries, nextSeries);
        const alarmSamples =
          sequentialBatchValues.length >= freshSeriesDelta.length
            ? sequentialBatchValues
            : freshSeriesDelta;
        if (alarmSamples.length > 0) {
          validAlarmBatches.set(def.key, alarmSamples);
        }
      }
    }
  }

  return {
    touchedKeys,
    touchedMappedKeys,
    validAlarmBatches,
  };
}
