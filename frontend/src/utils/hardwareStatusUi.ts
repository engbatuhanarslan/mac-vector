import type { HardwareInterfaceInfo, PlatformCapabilities } from '../types';
import { resolvePlatform } from './platformGuidance';

export interface StreamDropNotice {
  count: number;
  shortLabel: string;
  headline: string;
  detail: string;
}

/**
 * Formats a UI live-display drop warning from `EngineStatusSnapshot.stream_dropped`.
 * Explicitly distinguishes display queue drops from recording/bus loss and notes that
 * the count is summed across connected UI clients (not unique bus frames when multiple
 * windows are open).
 */
export function formatStreamDropNotice(
  streamDropped: number | null | undefined,
): StreamDropNotice | null {
  if (typeof streamDropped !== 'number' || !Number.isFinite(streamDropped) || streamDropped <= 0) {
    return null;
  }
  const count = Math.floor(streamDropped);
  if (count <= 0) return null;
  return {
    count,
    shortLabel: `${count.toLocaleString()} UI drops`,
    headline: `Live display missed frames (${count.toLocaleString()} dropped across connected UI windows)`,
    detail:
      'Frames were discarded from the live UI queue under heavy traffic. ' +
      'This counter sums drops across open UI clients and is not an exact count of unique bus frames. ' +
      'Recording and bus delivery are tracked separately.',
  };
}

export interface InterfaceFdSupport {
  supported: boolean;
  reason: string | null;
}

/**
 * Derives CAN FD support directly from the backend `HardwareInterfaceInfo.supports_fd`
 * flag instead of maintaining a duplicate frontend interface list.
 */
export function getInterfaceFdSupport(
  hwInfo: HardwareInterfaceInfo | undefined,
): InterfaceFdSupport {
  if (!hwInfo) {
    return {
      supported: false,
      reason: 'CAN FD availability is unknown until interface capabilities are loaded from the engine.',
    };
  }
  if (hwInfo.supports_fd === true) {
    return { supported: true, reason: null };
  }
  return {
    supported: false,
    reason: `CAN FD is not supported on ${hwInfo.interface}. MacVector rejects fd=true for this classic-only interface.`,
  };
}

export interface FdControlState {
  checked: boolean;
  checkboxDisabled: boolean;
  bitrateDisabled: boolean;
  helpText: string | null;
  mustTurnOff: boolean;
}

/**
 * Computes CAN FD checkbox/bitrate state without ever hiding or silently clearing
 * a stored `fd=true` setting. When an unsupported interface (or unloaded metadata)
 * has `fd=true`, the checkbox stays checked and editable (unless locked by a running
 * physical measurement) so the user can turn it off, while turning it on stays blocked.
 */
export function getFdControlState(
  currentFd: boolean,
  hwInfo: HardwareInterfaceInfo | undefined,
  options: { running: boolean; isPhysical: boolean },
): FdControlState {
  const lockedByMeasurement = options.running && options.isPhysical;
  const fdSupport = getInterfaceFdSupport(hwInfo);
  const checked = Boolean(currentFd);

  if (fdSupport.supported) {
    return {
      checked,
      checkboxDisabled: lockedByMeasurement,
      bitrateDisabled: lockedByMeasurement || !checked,
      helpText: checked ? `CAN FD enabled for ${hwInfo!.interface}.` : null,
      mustTurnOff: false,
    };
  }

  if (checked) {
    const unknownMeta = !hwInfo;
    return {
      checked: true,
      checkboxDisabled: lockedByMeasurement,
      bitrateDisabled: true,
      helpText: unknownMeta
        ? 'CAN FD is enabled in the saved config, but interface capabilities have not loaded yet. Wait for discovery or turn it off.'
        : `CAN FD is enabled in the saved config, but ${hwInfo.interface} does not support CAN FD. Turn it off before connecting.`,
      mustTurnOff: !unknownMeta,
    };
  }

  return {
    checked: false,
    checkboxDisabled: true,
    bitrateDisabled: true,
    helpText: fdSupport.reason,
    mustTurnOff: false,
  };
}

/**
 * Clears `fd` when switching to an interface that does not report `supports_fd=true`.
 */
export function normalizeFdForInterfaceSwitch(
  currentFd: boolean,
  hwInfo: HardwareInterfaceInfo | undefined,
): boolean {
  return hwInfo?.supports_fd === true ? Boolean(currentFd) : false;
}

export interface EmptyHardwareCallout {
  title: string;
  detail: string;
  calloutClass: 'diag-callout-warn' | 'diag-callout-error';
  isScanFailure: boolean;
}

const SCAN_FAILURE_PATTERN = /scan failed|discovery failed|permission|access denied/i;

/**
 * Builds the callout shown when a driver is available but `detected_channels` is empty.
 * Surfaces backend `notes` directly so a failed USB scan is never disguised as a missing adapter.
 */
export function describeEmptyHardwareChannels(
  hwInfo: HardwareInterfaceInfo,
): EmptyHardwareCallout {
  const note = (hwInfo.notes ?? '').trim();
  const isScanFailure = SCAN_FAILURE_PATTERN.test(note);
  if (isScanFailure) {
    return {
      title: `${hwInfo.interface} Hardware Scan Failed:`,
      detail: note,
      calloutClass: 'diag-callout-error',
      isScanFailure: true,
    };
  }
  return {
    title: `No ${hwInfo.interface} Adapter Channels Detected:`,
    detail:
      note ||
      'Driver library is available, but 0 device channels were enumerated. Plug in the adapter and rescan.',
    calloutClass: 'diag-callout-warn',
    isScanFailure: false,
  };
}

export interface MacOsSupportBadge {
  label: string;
  badgeClass: string;
}

/**
 * Labels platform compatibility accurately for the active OS.
 * On macOS, preserves the exact "macOS Native" / "Bridge / VM" / "Not on macOS" labels.
 * When `capabilities` is missing/unknown, returns neutral labels without assuming macOS.
 */
export function getMacOsSupportBadge(
  hwInfo: Pick<HardwareInterfaceInfo, 'interface' | 'macos_supported'> & {
    driver_available?: boolean;
  },
  capabilities?: PlatformCapabilities | null,
): MacOsSupportBadge {
  const platform = resolvePlatform(capabilities);
  if (platform === 'macos') {
    if (hwInfo.macos_supported) {
      return { label: 'macOS Native', badgeClass: 'badge-emerald' };
    }
    if (hwInfo.interface === 'socketcan') {
      return { label: 'Bridge / VM', badgeClass: '' };
    }
    return { label: 'Not on macOS', badgeClass: 'badge-coral' };
  }
  if (platform === 'linux') {
    if (hwInfo.interface === 'socketcan') {
      return { label: 'Linux Native', badgeClass: 'badge-emerald' };
    }
    if (hwInfo.interface === 'virtual' || hwInfo.interface === 'udp_multicast') {
      return { label: 'Supported', badgeClass: 'badge-emerald' };
    }
    return hwInfo.driver_available
      ? { label: 'Driver Ready', badgeClass: 'badge-emerald' }
      : { label: 'Needs Driver', badgeClass: 'badge-amber' };
  }
  if (platform === 'windows') {
    if (hwInfo.interface === 'socketcan') {
      return { label: 'Linux only', badgeClass: 'badge-coral' };
    }
    if (hwInfo.interface === 'virtual' || hwInfo.interface === 'udp_multicast') {
      return { label: 'Supported', badgeClass: 'badge-emerald' };
    }
    return hwInfo.driver_available
      ? { label: 'Driver Ready', badgeClass: 'badge-emerald' }
      : { label: 'Needs Driver', badgeClass: 'badge-amber' };
  }
  if (hwInfo.interface === 'socketcan') {
    return { label: 'Linux / VM', badgeClass: '' };
  }
  if (hwInfo.interface === 'virtual' || hwInfo.interface === 'udp_multicast') {
    return { label: 'Supported', badgeClass: 'badge-emerald' };
  }
  if (hwInfo.driver_available === false) {
    return { label: 'Needs Driver', badgeClass: 'badge-amber' };
  }
  return { label: 'Supported', badgeClass: 'badge-emerald' };
}

/**
 * Short help hint describing the exact identifier format accepted by each driver.
 */
export function getHardwareChannelHelp(
  interfaceName: string,
  capabilities?: PlatformCapabilities | null,
): string | null {
  const platform = resolvePlatform(capabilities);
  switch (interfaceName) {
    case 'gs_usb':
      return 'Enter a USB device index (for example 0 for the first adapter).';
    case 'canalystii':
      return 'Enter CAN channel 0 or 1 (multi-device selection is not supported; device 0 only).';
    case 'slcan':
      if (platform === 'macos') {
        return 'Enter the USB-serial device path (for example /dev/cu.usbmodemCAN0).';
      }
      if (platform === 'windows') {
        return 'Enter the USB-serial COM port (for example COM3).';
      }
      if (platform === 'linux') {
        return 'Enter the USB-serial device path (for example /dev/ttyACM0 or /dev/ttyUSB0).';
      }
      return 'Enter the USB-serial device path or COM port reported by your OS.';
    case 'iscan':
      if (platform === 'macos') {
        return 'Thorsis isCAN (iscandrv) is Windows/Linux only and is not supported on macOS.';
      }
      if (platform === 'windows' || platform === 'linux') {
        return 'Requires the vendor iscandrv library for Thorsis isCAN.';
      }
      return 'Thorsis isCAN (iscandrv) is available on Windows and Linux only.';
    default:
      return null;
  }
}

export interface RxTimingReasonInput {
  direction: 'Rx' | 'Tx';
  state: 'ok' | 'late' | 'missing' | 'learning' | null;
  age_ms: number;
  period_ms: number | null;
  hz: number;
}

export interface RxTimingReason {
  shortReason: string;
  tooltip: string;
  isIntervalLate: boolean;
}

const AGE_LATE_MULTIPLIER = 1.5;
const AGE_LATE_MIN_MARGIN_MS = 50;
const INTERVAL_LATE_MULTIPLIER = 1.5;
const INTERVAL_LATE_MIN_MARGIN_MS = 5;

/**
 * Explains why an RX message is flagged `late`, using only fields already present in
 * `/api/statistics` (`age_ms`, `period_ms`, `hz`, `state`). Distinguishes age-based lateness
 * from interval-based lateness when `age_ms` is small.
 */
export function describeRxTimingReason(msg: RxTimingReasonInput): RxTimingReason | null {
  if (msg.direction !== 'Rx' || msg.state !== 'late') return null;
  if (typeof msg.period_ms !== 'number' || !Number.isFinite(msg.period_ms) || msg.period_ms <= 0) {
    return null;
  }
  const lateAgeThresholdMs = Math.max(
    msg.period_ms * AGE_LATE_MULTIPLIER,
    msg.period_ms + AGE_LATE_MIN_MARGIN_MS,
  );
  const ageMs = Number.isFinite(msg.age_ms) ? Math.max(0, msg.age_ms) : 0;
  if (ageMs >= lateAgeThresholdMs) {
    return {
      shortReason: `age ${Math.round(ageMs)} ms`,
      tooltip: `Last frame arrived ${Math.round(ageMs)} ms ago (late threshold ${Math.round(lateAgeThresholdMs)} ms for expected ${msg.period_ms} ms cycle).`,
      isIntervalLate: false,
    };
  }

  const intervalLateThresholdMs = Math.max(
    msg.period_ms * INTERVAL_LATE_MULTIPLIER,
    msg.period_ms + INTERVAL_LATE_MIN_MARGIN_MS,
  );
  const impliedIntervalMs =
    typeof msg.hz === 'number' && Number.isFinite(msg.hz) && msg.hz > 0
      ? 1000 / msg.hz
      : null;
  const shortReason =
    impliedIntervalMs !== null
      ? `~${impliedIntervalMs.toFixed(1)} ms/frame vs ${msg.period_ms} ms`
      : `slow interval vs ${msg.period_ms} ms`;
  const rateDetail =
    impliedIntervalMs !== null
      ? ` Current rate ${msg.hz.toFixed(1)} Hz (~${impliedIntervalMs.toFixed(1)} ms/frame).`
      : '';
  return {
    shortReason,
    tooltip:
      `Last frame is recent (${Math.round(ageMs)} ms ago, below the ${Math.round(lateAgeThresholdMs)} ms age threshold), ` +
      `but the measured inter-frame interval exceeded the expected ${msg.period_ms} ms cycle ` +
      `(interval late threshold: ${intervalLateThresholdMs.toFixed(1)} ms).${rateDetail}`,
    isIntervalLate: true,
  };
}
