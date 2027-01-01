import type {
  EngineStatusSnapshot,
  FeatureAvailability,
  PlatformCapabilities,
  PlatformName,
} from '../types';
import { detectMacPlatform } from './clearBuffersGuard';

/**
 * Returns the backend-reported platform name when available, or `null` before
 * `/api/health` loads (or when the field is absent).
 */
export function resolvePlatform(
  capabilities?: PlatformCapabilities | null,
): PlatformName | null {
  const p = capabilities?.platform;
  if (p === 'macos' || p === 'linux' || p === 'windows') {
    return p;
  }
  return null;
}

/**
 * Determines whether macOS shortcuts (`⌘` / `Cmd`) should be shown.
 * Prefers backend `platform_capabilities.platform` when available and falls back
 * to `detectMacPlatform()` so displayed labels match the active keyboard handler.
 */
export function isMacPlatform(
  capabilities?: PlatformCapabilities | null,
): boolean {
  const known = resolvePlatform(capabilities);
  if (known !== null) return known === 'macos';
  return detectMacPlatform();
}

/**
 * Formats a keyboard shortcut consistently across the UI.
 * - macOS: `⌘R` (`style: 'symbol'`) or `Cmd+R` (`style: 'text'`)
 * - Linux/Windows: `Ctrl+R`
 */
export function formatShortcut(
  key: string,
  capabilities?: PlatformCapabilities | null,
  style: 'symbol' | 'text' = 'symbol',
): string {
  if (isMacPlatform(capabilities)) {
    return style === 'symbol' ? `⌘${key}` : `Cmd+${key}`;
  }
  return `Ctrl+${key}`;
}

export function getPlatformDisplayName(
  capabilities?: PlatformCapabilities | null,
): string | null {
  switch (resolvePlatform(capabilities)) {
    case 'macos':
      return 'macOS';
    case 'linux':
      return 'Linux';
    case 'windows':
      return 'Windows';
    default:
      return null;
  }
}

export function getPlatformSupportColumnHeader(
  capabilities?: PlatformCapabilities | null,
): string {
  switch (resolvePlatform(capabilities)) {
    case 'macos':
      return 'macOS Native';
    case 'linux':
      return 'Linux';
    case 'windows':
      return 'Windows';
    default:
      return 'Platform';
  }
}

/**
 * Returns backend availability for a platform-gated feature.
 * When `platform_capabilities` is missing (before health loads), reports available
 * with no reason so neutral UI is shown without premature macOS-only warnings.
 */
export function getFeatureAvailability(
  capabilities: PlatformCapabilities | undefined | null,
  feature: 'scripts' | 'ets2',
): FeatureAvailability {
  const entry = capabilities?.[feature];
  if (entry && typeof entry.available === 'boolean') {
    return entry;
  }
  return { available: true, reason: null };
}

/**
 * Overlays separately owned `platform_capabilities` (fetched once from GET /api/health)
 * onto any coordinator status snapshot so WS/start/stop/channel updates can never erase it.
 */
export function mergeStatusWithCapabilities(
  status: EngineStatusSnapshot,
  capabilities?: PlatformCapabilities | null,
): EngineStatusSnapshot {
  if (!capabilities) return status;
  if (status.platform_capabilities === capabilities) return status;
  return { ...status, platform_capabilities: capabilities };
}
