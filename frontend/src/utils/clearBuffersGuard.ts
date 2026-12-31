import type { OverwriteEntry } from '../components/TraceWindow';
import type { CanFrameRecord, SignalSamplePoint } from '../types';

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
  capturedAtMs: number;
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
  nowMs = Date.now()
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
  return {
    scrollFrames: [...scrollFrames],
    overwriteMap: clonedOverwrite,
    signalBuffers: clonedSignals,
    capturedAtMs: nowMs,
    frameCount: scrollFrames.length,
    uniqueIdCount: clonedOverwrite.size,
    signalSeriesCount: nonEmptySeries,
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
