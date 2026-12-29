export type PulseTheme = 'dark' | 'light';

export const THEME_STORAGE_KEY = 'macvector.theme.v1';
export const SIDEBAR_COLLAPSED_KEY = 'macvector.sidebarCollapsed.v1';
export const RAIL_COLLAPSED_KEY = 'macvector.railCollapsed.v1';

export function loadPulseTheme(): PulseTheme {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // ignore storage errors
  }
  return 'dark';
}

export function savePulseTheme(theme: PulseTheme): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // ignore storage errors
  }
}

export function loadCollapsedFlag(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === 'true';
  } catch {
    return false;
  }
}

export function saveCollapsedFlag(key: string, collapsed: boolean): void {
  try {
    window.localStorage.setItem(key, String(collapsed));
  } catch {
    // ignore storage errors
  }
}

export type ActivitySeverity = 'ok' | 'info' | 'warn' | 'error';

export interface ActivityEvent {
  id: string;
  severity: ActivitySeverity;
  message: string;
  timestampMs: number;
}

export function formatRelativeTime(timestampMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.round((nowMs - timestampMs) / 1000));
  if (diffSec < 10) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  return `${diffHr}h ago`;
}
