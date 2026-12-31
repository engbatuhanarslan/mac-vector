import type { OverwriteEntry } from '../components/TraceWindow';
import type { CanFrameRecord, SignalSamplePoint } from '../types';
import {
  snapshotActiveCatalogSignals,
  type ActiveCatalogSignal,
  type ActiveSignalTrackerEntry,
} from './activeSignalCatalog';
import type { SignalLimitState } from './signalLimits';
import { appendScrollFramesBuffer } from './streamIngestion';

export interface ClearShortcutEventLike {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey?: boolean;
  target: EventTarget | null;
}

export interface ClearBuffersSnapshot {
  scrollFrames: CanFrameRecord[];
  overwriteMap: Map<string, OverwriteEntry>;
  signalBuffers: Map<string, SignalSamplePoint[]>;
  activeSignalsTracker: Map<string, ActiveSignalTrackerEntry>;
  limitStates: Record<string, SignalLimitState>;
  capturedAtMs: number;
  capturedAtMonoMs: number;
  frameCount: number;
  uniqueIdCount: number;
  signalSeriesCount: number;
}

export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    tagName?: unknown;
    isContentEditable?: unknown;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => unknown;
  };
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  if (el.isContentEditable === true) {
    return true;
  }
  if (typeof el.getAttribute === 'function') {
    const attr = el.getAttribute('contenteditable');
    if (attr === '' || attr === 'true' || attr === 'plaintext-only') {
      return true;
    }
  }
  if (typeof el.closest === 'function') {
    try {
      if (el.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) {
        return true;
      }
    } catch {
      // ignore selector errors on non-DOM mocks
    }
  }
  return false;
}

export function detectMacPlatform(platformHint?: string): boolean {
  if (typeof platformHint === 'string') {
    return /mac|iphone|ipad|ipod/i.test(platformHint);
  }
  if (typeof navigator !== 'undefined') {
    const p =
      (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData
        ?.platform ||
      navigator.platform ||
      navigator.userAgent ||
      '';
    return /mac|iphone|ipad|ipod/i.test(p);
  }
  return false;
}

/**
 * Determines whether a keydown event should invoke the Clear Buffers request.
 * - Never triggers while typing in an input, textarea, select, or contentEditable field
 *   (so macOS Ctrl+K kill-to-end-of-line and text editing shortcuts are never hijacked).
 * - On macOS, only Cmd+K triggers Clear (never Ctrl+K).
 * - On non-macOS platforms, Ctrl+K (or Meta+K) triggers Clear when not typing.
 */
export function shouldTriggerClearBuffersShortcut(
  event: ClearShortcutEventLike,
  isMac: boolean = detectMacPlatform()
): boolean {
  if (event.key.toLowerCase() !== 'k' || event.altKey || event.shiftKey) {
    return false;
  }
  if (isEditableEventTarget(event.target)) {
    return false;
  }
  if (isMac) {
    return event.metaKey && !event.ctrlKey;
  }
  return (event.ctrlKey && !event.metaKey) || (event.metaKey && !event.ctrlKey);
}

export function hasClearableBufferData(
  scrollFrames: ReadonlyArray<CanFrameRecord>,
  overwriteMap: ReadonlyMap<string, OverwriteEntry>,
  signalBuffers: ReadonlyMap<string, ReadonlyArray<SignalSamplePoint>>
): boolean {
  if (scrollFrames.length > 0 || overwriteMap.size > 0) return true;
  for (const pts of signalBuffers.values()) {
    if (pts.length > 0) return true;
  }
  return false;
}

export function captureClearBuffersSnapshot(
  scrollFrames: ReadonlyArray<CanFrameRecord>,
  overwriteMap: ReadonlyMap<string, OverwriteEntry>,
  signalBuffers: ReadonlyMap<string, ReadonlyArray<SignalSamplePoint>>,
  nowMs = Date.now(),
  extras?: {
    activeSignalsTracker?: ReadonlyMap<string, ActiveSignalTrackerEntry>;
    limitStates?: Readonly<Record<string, SignalLimitState>>;
    nowMonoMs?: number;
  }
): ClearBuffersSnapshot {
  const clonedOverwrite = new Map<string, OverwriteEntry>();
  for (const [key, entry] of overwriteMap.entries()) {
    clonedOverwrite.set(key, { ...entry });
  }
  const clonedSignals = new Map<string, SignalSamplePoint[]>();
  let nonEmptySeries = 0;
  for (const [key, pts] of signalBuffers.entries()) {
    if (pts.length > 0) {
      clonedSignals.set(key, pts.map((p) => ({ ...p })));
      nonEmptySeries += 1;
    }
  }
  const clonedTracker = new Map<string, ActiveSignalTrackerEntry>();
  if (extras?.activeSignalsTracker) {
    for (const [key, entry] of extras.activeSignalsTracker.entries()) {
      clonedTracker.set(key, { ...entry });
    }
  }
  const clonedLimitStates: Record<string, SignalLimitState> = {};
  if (extras?.limitStates) {
    for (const [key, st] of Object.entries(extras.limitStates)) {
      clonedLimitStates[key] = { ...st };
    }
  }
  const capturedAtMonoMs =
    extras?.nowMonoMs ??
    (typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : nowMs);

  return {
    scrollFrames: [...scrollFrames],
    overwriteMap: clonedOverwrite,
    signalBuffers: clonedSignals,
    activeSignalsTracker: clonedTracker,
    limitStates: clonedLimitStates,
    capturedAtMs: nowMs,
    capturedAtMonoMs,
    frameCount: scrollFrames.length,
    uniqueIdCount: clonedOverwrite.size,
    signalSeriesCount: nonEmptySeries,
  };
}

export interface RestoreClearBuffersResult {
  scrollFrames: CanFrameRecord[];
  overwriteMap: Map<string, OverwriteEntry>;
  signalBuffers: Map<string, SignalSamplePoint[]>;
  activeSignalsTracker: Map<string, ActiveSignalTrackerEntry>;
  activeCatalogSignals: ActiveCatalogSignal[];
  limitStates: Record<string, SignalLimitState>;
}

/**
 * Purely merges a captured Clear snapshot back with any newer live data arrived
 * since Clear. Designed to be executed once outside any React state updater so
 * React StrictMode double-invocations can never duplicate buffered samples.
 */
export function restoreClearBuffersSnapshot(input: {
  snapshot: ClearBuffersSnapshot;
  currentScrollFrames: ReadonlyArray<CanFrameRecord>;
  currentOverwriteMap: ReadonlyMap<string, OverwriteEntry>;
  currentSignalBuffers: ReadonlyMap<string, ReadonlyArray<SignalSamplePoint>>;
  currentActiveSignalsTracker: ReadonlyMap<string, ActiveSignalTrackerEntry>;
  currentLimitStates: Readonly<Record<string, SignalLimitState>>;
  maxScrollBuffer: number;
  maxSignalSamples: number;
  activeWindowMs: number;
  nowMs?: number;
  nowMonoMs?: number;
}): RestoreClearBuffersResult {
  const {
    snapshot,
    currentScrollFrames,
    currentOverwriteMap,
    currentSignalBuffers,
    currentActiveSignalsTracker,
    currentLimitStates,
    maxScrollBuffer,
    maxSignalSamples,
    activeWindowMs,
  } = input;
  const nowMs = input.nowMs ?? Date.now();
  const nowMonoMs =
    input.nowMonoMs ??
    (typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : nowMs);

  const scrollFrames = appendScrollFramesBuffer(
    snapshot.scrollFrames,
    currentScrollFrames as CanFrameRecord[],
    maxScrollBuffer
  );

  const overwriteMap = new Map<string, OverwriteEntry>();
  for (const [k, v] of snapshot.overwriteMap.entries()) {
    overwriteMap.set(k, { ...v });
  }
  for (const [k, v] of currentOverwriteMap.entries()) {
    overwriteMap.set(k, { ...v });
  }

  const signalBuffers = new Map<string, SignalSamplePoint[]>();
  for (const [k, pts] of currentSignalBuffers.entries()) {
    signalBuffers.set(
      k,
      pts.map((p) => ({ ...p }))
    );
  }
  for (const [key, savedPts] of snapshot.signalBuffers.entries()) {
    const currentPts = signalBuffers.get(key) || [];
    const combined = [...savedPts.map((p) => ({ ...p })), ...currentPts];
    signalBuffers.set(
      key,
      combined.length > maxSignalSamples
        ? combined.slice(combined.length - maxSignalSamples)
        : combined
    );
  }

  const elapsedMonoMs = Math.max(0, nowMonoMs - snapshot.capturedAtMonoMs);
  const activeSignalsTracker = new Map<string, ActiveSignalTrackerEntry>();
  for (const [key, entry] of snapshot.activeSignalsTracker.entries()) {
    activeSignalsTracker.set(key, {
      ...entry,
      lastSeenMonoMs: entry.lastSeenMonoMs + elapsedMonoMs,
    });
  }
  for (const [key, entry] of currentActiveSignalsTracker.entries()) {
    activeSignalsTracker.set(key, { ...entry });
  }
  const activeCatalogSignals = snapshotActiveCatalogSignals(
    activeSignalsTracker,
    nowMonoMs,
    activeWindowMs
  );

  const elapsedWallMs = Math.max(0, nowMs - snapshot.capturedAtMs);
  const limitStates: Record<string, SignalLimitState> = {};
  for (const [key, st] of Object.entries(snapshot.limitStates)) {
    limitStates[key] = {
      ...st,
      transientUntilMs:
        typeof st.transientUntilMs === 'number'
          ? st.transientUntilMs + elapsedWallMs
          : st.transientUntilMs,
    };
  }
  for (const [key, st] of Object.entries(currentLimitStates)) {
    limitStates[key] = { ...st };
  }

  return {
    scrollFrames,
    overwriteMap,
    signalBuffers,
    activeSignalsTracker,
    activeCatalogSignals,
    limitStates,
  };
}

export function formatClearSnapshotSummary(snapshot: {
  frameCount: number;
  uniqueIdCount: number;
  signalSeriesCount: number;
}): string {
  const parts: string[] = [];
  if (snapshot.frameCount > 0) {
    parts.push(`${snapshot.frameCount.toLocaleString()} frame${snapshot.frameCount === 1 ? '' : 's'}`);
  }
  if (snapshot.uniqueIdCount > 0) {
    parts.push(
      `${snapshot.uniqueIdCount} unique ID${snapshot.uniqueIdCount === 1 ? '' : 's'}`
    );
  }
  if (snapshot.signalSeriesCount > 0) {
    parts.push(
      `${snapshot.signalSeriesCount} signal series`
    );
  }
  return parts.join(', ') || 'buffered data';
}
