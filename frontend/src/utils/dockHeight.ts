/** Only the tab row stays visible at this height. */
export const DOCK_MIN_HEIGHT = 48;
/** Kept free for the chart, the resize handle and the stage padding. */
export const DOCK_RESERVED_HEIGHT = 210;

export function clampDockHeight(height: number, containerHeight: number): number {
  const max = Math.max(DOCK_MIN_HEIGHT, containerHeight - DOCK_RESERVED_HEIGHT);
  return Math.round(Math.max(DOCK_MIN_HEIGHT, Math.min(max, height)));
}

export function loadDockHeight(storageKey: string): number | null {
  try {
    const parsed = Number.parseFloat(window.localStorage.getItem(storageKey) ?? '');
    return Number.isFinite(parsed) ? Math.max(DOCK_MIN_HEIGHT, parsed) : null;
  } catch {
    return null;
  }
}

export function saveDockHeight(storageKey: string, height: number | null): void {
  try {
    if (height === null) window.localStorage.removeItem(storageKey);
    else window.localStorage.setItem(storageKey, String(height));
  } catch {
    // ignore storage quota errors
  }
}
