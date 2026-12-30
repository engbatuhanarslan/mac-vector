import type { CanFrameRecord, ChannelConfig } from '../types';
import { isPhysicalHardwareInterface } from './hardwareDiagnostics';

export const ACTIVE_SIGNAL_WINDOW_MS = 5000;
export const ACTIVE_SIGNAL_WINDOW_SECONDS = ACTIVE_SIGNAL_WINDOW_MS / 1000;
export const MIN_ACTIVE_SIGNAL_WINDOW_SECONDS = 1;
export const MAX_ACTIVE_SIGNAL_WINDOW_SECONDS = 120;

export interface ActiveCatalogSignal {
  key: string;
  channel: string;
  message: string;
  signal: string;
  unit: string;
  lastSeenMonoMs?: number;
}

export interface ActiveSignalTrackerEntry extends ActiveCatalogSignal {
  lastSeenMonoMs: number;
}

export interface ChannelSignalGroup {
  channel: string;
  signals: ActiveCatalogSignal[];
}

export interface ActiveSignalBatchContext {
  packetType?: string;
  replaying: boolean;
  running?: boolean;
  channels: Record<string, ChannelConfig>;
}

/** Only fresh samples count. Driver submission alone does not establish bus activity. */
export function shouldCountFrameForActiveCatalog(
  frame: CanFrameRecord,
  ctx: ActiveSignalBatchContext
): boolean {
  if (ctx.packetType === 'snapshot' || frame.is_error || frame.is_remote) return false;
  if (ctx.running === false && !ctx.replaying) return false;
  if (frame.direction === 'Rx') return true;
  // During offline replay either direction can come from a recording. During a live
  // measurement, avoid treating a physical TX as a replay based on global state alone.
  if (ctx.replaying && !ctx.running) return true;
  const config = ctx.channels[frame.channel];
  return !!config && !isPhysicalHardwareInterface(config.interface);
}

export function isFiniteDecodedNumericSignal(rawVal: unknown): rawVal is number {
  return typeof rawVal === 'number' && Number.isFinite(rawVal);
}

/**
 * Records fresh decoded finite numeric signals from a batch of frames at `arrivalMonoMs`.
 * Returns `true` if the set of catalog entries or any entry's metadata (`unit`/`message`) changed,
 * while always updating `lastSeenMonoMs` in place for already-active signals to avoid 33 Hz re-renders.
 */
export function ingestActiveSignalsFromBatch(
  tracker: Map<string, ActiveSignalTrackerEntry>,
  frames: readonly CanFrameRecord[],
  arrivalMonoMs: number,
  ctx: ActiveSignalBatchContext
): boolean {
  if (
    frames.length === 0 ||
    ctx.packetType === 'snapshot' ||
    (ctx.running === false && !ctx.replaying)
  ) {
    return false;
  }

  let membershipOrMetaChanged = false;

  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    if (!frame || !shouldCountFrameForActiveCatalog(frame, ctx)) {
      continue;
    }
    const signalsObj = frame.signals;
    if (!signalsObj) continue;

    const msgPart = frame.message_name || frame.id_hex;
    const prefix = `${frame.channel}.${msgPart}.`;
    for (const sigName in signalsObj) {
      if (!Object.prototype.hasOwnProperty.call(signalsObj, sigName)) continue;
      const sigVal = signalsObj[sigName];
      if (!sigVal || !isFiniteDecodedNumericSignal(sigVal.value)) {
        continue;
      }
      const key = prefix + sigName;
      const unit = sigVal.unit || '';
      const existing = tracker.get(key);
      if (!existing) {
        tracker.set(key, {
          key,
          channel: frame.channel,
          message: msgPart,
          signal: sigName,
          unit,
          lastSeenMonoMs: arrivalMonoMs,
        });
        membershipOrMetaChanged = true;
      } else {
        existing.lastSeenMonoMs = arrivalMonoMs;
        if (existing.unit !== unit) {
          existing.unit = unit;
          membershipOrMetaChanged = true;
        }
      }
    }
  }

  return membershipOrMetaChanged;
}

/**
 * Prunes any tracked signals whose last monotonic arrival time is older than `windowMs`.
 * Returns `true` if at least one entry expired and was removed.
 */
export function pruneExpiredActiveSignals(
  tracker: Map<string, ActiveSignalTrackerEntry>,
  nowMonoMs: number,
  windowMs: number = ACTIVE_SIGNAL_WINDOW_MS
): boolean {
  let removedAny = false;
  for (const [key, entry] of tracker.entries()) {
    if (nowMonoMs - entry.lastSeenMonoMs > windowMs) {
      tracker.delete(key);
      removedAny = true;
    }
  }
  return removedAny;
}

/**
 * Exports deterministic sorted catalog items from the active signal tracker.
 * Optional `nowMonoMs` and `windowMs` filter active entries cleanly without destroying recent timestamps when the user adjusts the active window.
 */
export function snapshotActiveCatalogSignals(
  tracker: Map<string, ActiveSignalTrackerEntry>,
  nowMonoMs?: number,
  windowMs?: number
): ActiveCatalogSignal[] {
  const result: ActiveCatalogSignal[] = [];
  for (const entry of tracker.values()) {
    if (
      typeof nowMonoMs === 'number' &&
      typeof windowMs === 'number' &&
      nowMonoMs - entry.lastSeenMonoMs > windowMs
    ) {
      continue;
    }
    const item: ActiveCatalogSignal = {
      key: entry.key,
      channel: entry.channel,
      message: entry.message,
      signal: entry.signal,
      unit: entry.unit,
    };
    if (typeof entry.lastSeenMonoMs === 'number') {
      item.lastSeenMonoMs = entry.lastSeenMonoMs;
    }
    result.push(item);
  }
  return result.sort((a, b) => {
    const chCmp = a.channel.localeCompare(b.channel, undefined, { numeric: true });
    if (chCmp !== 0) return chCmp;
    const msgCmp = a.message.localeCompare(b.message, undefined, { numeric: true });
    if (msgCmp !== 0) return msgCmp;
    return a.signal.localeCompare(b.signal, undefined, { numeric: true });
  });
}

export function normalizeActiveWindowSeconds(seconds: number): number {
  if (!Number.isFinite(seconds)) return ACTIVE_SIGNAL_WINDOW_SECONDS;
  return Math.max(
    MIN_ACTIVE_SIGNAL_WINDOW_SECONDS,
    Math.min(MAX_ACTIVE_SIGNAL_WINDOW_SECONDS, Math.round(seconds))
  );
}

export function formatSignalLastSeenAge(
  lastSeenMonoMs: number | undefined,
  nowMonoMs: number
): string {
  if (typeof lastSeenMonoMs !== 'number' || !Number.isFinite(lastSeenMonoMs)) {
    return '—';
  }
  const ageMs = Math.max(0, nowMonoMs - lastSeenMonoMs);
  if (ageMs < 250) return 'just now';
  if (ageMs < 10_000) return `${(ageMs / 1000).toFixed(1)}s ago`;
  return `${Math.round(ageMs / 1000)}s ago`;
}

export function filterAndSortCatalogSignals(
  signals: ActiveCatalogSignal[],
  options: {
    searchQuery?: string;
    favorites?: ReadonlySet<string>;
    favoritesOnly?: boolean;
  } = {}
): ActiveCatalogSignal[] {
  const base = filterActiveCatalogSignals(signals, options.searchQuery || '');
  const favs = options.favorites;
  const filtered = options.favoritesOnly && favs ? base.filter((s) => favs.has(s.key)) : base;
  if (!favs || favs.size === 0) return filtered;
  return [...filtered].sort((a, b) => {
    const favA = favs.has(a.key) ? 0 : 1;
    const favB = favs.has(b.key) ? 0 : 1;
    if (favA !== favB) return favA - favB;
    const chCmp = a.channel.localeCompare(b.channel, undefined, { numeric: true });
    if (chCmp !== 0) return chCmp;
    const msgCmp = a.message.localeCompare(b.message, undefined, { numeric: true });
    if (msgCmp !== 0) return msgCmp;
    return a.signal.localeCompare(b.signal, undefined, { numeric: true });
  });
}

export function groupCatalogSignalsByChannel(
  signals: ActiveCatalogSignal[],
  favorites?: ReadonlySet<string>
): ChannelSignalGroup[] {
  const byChannel = new Map<string, ActiveCatalogSignal[]>();
  for (const sig of signals) {
    const list = byChannel.get(sig.channel);
    if (list) list.push(sig);
    else byChannel.set(sig.channel, [sig]);
  }
  return Array.from(byChannel.entries())
    .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
    .map(([channel, list]) => ({
      channel,
      signals:
        favorites && favorites.size > 0
          ? [...list].sort((a, b) => {
              const favA = favorites.has(a.key) ? 0 : 1;
              const favB = favorites.has(b.key) ? 0 : 1;
              if (favA !== favB) return favA - favB;
              const msgCmp = a.message.localeCompare(b.message, undefined, { numeric: true });
              if (msgCmp !== 0) return msgCmp;
              return a.signal.localeCompare(b.signal, undefined, { numeric: true });
            })
          : list,
    }));
}

/**
 * Filters active catalog signals by channel, message, signal name, unit, or full key.
 */
export function filterActiveCatalogSignals(
  signals: ActiveCatalogSignal[],
  searchQuery: string
): ActiveCatalogSignal[] {
  const q = searchQuery.trim().toLowerCase();
  if (!q) return signals;
  return signals.filter(
    (s) =>
      s.signal.toLowerCase().includes(q) ||
      s.message.toLowerCase().includes(q) ||
      s.channel.toLowerCase().includes(q) ||
      s.unit.toLowerCase().includes(q) ||
      s.key.toLowerCase().includes(q)
  );
}
