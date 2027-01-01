import type {
  ChannelConfig,
  ChannelStats,
  EngineStatusSnapshot,
  HardwareInterfaceInfo,
  PlatformCapabilities,
} from '../types';
import { formatShortcut, resolvePlatform } from './platformGuidance';

export type BusTransportKind = 'virtual' | 'network_bridge' | 'physical';

export function getBusTransportKind(interfaceName: string): BusTransportKind {
  if (interfaceName === 'virtual') return 'virtual';
  if (interfaceName === 'udp_multicast') return 'network_bridge';
  return 'physical';
}

export function isVirtualInterface(interfaceName: string): boolean {
  return interfaceName === 'virtual';
}

export function isPhysicalHardwareInterface(interfaceName: string): boolean {
  return getBusTransportKind(interfaceName) === 'physical';
}

export function getInterfaceModeLabel(cfg: ChannelConfig): string {
  const kind = getBusTransportKind(cfg.interface);
  if (cfg.listen_only) return cfg.interface.toUpperCase() + ' · LISTEN ONLY';
  if (kind === 'virtual') {
    return cfg.simulator_profile === 'none'
      ? 'VIRTUAL (MANUAL / LOOPBACK)'
      : `SIMULATION (${cfg.simulator_profile.toUpperCase()})`;
  }
  if (kind === 'network_bridge') {
    return 'UDP NETWORK BRIDGE';
  }
  return `PHYSICAL HARDWARE (${cfg.interface.toUpperCase()})`;
}

export function getInterfaceShortBadge(cfg: ChannelConfig): {
  label: string;
  badgeClass: string;
  isPhysical: boolean;
} {
  const kind = getBusTransportKind(cfg.interface);
  if (cfg.listen_only) {
    return {
      label: cfg.interface.toUpperCase() + ' · RX ONLY',
      badgeClass: 'badge-sky',
      isPhysical: isPhysicalHardwareInterface(cfg.interface),
    };
  }
  if (kind === 'virtual') {
    return {
      label: cfg.simulator_profile === 'none' ? 'VIRTUAL' : 'SIM',
      badgeClass: 'badge-sky',
      isPhysical: false,
    };
  }
  if (kind === 'network_bridge') {
    return {
      label: 'UDP BRIDGE',
      badgeClass: 'badge-amber',
      isPhysical: false,
    };
  }
  return {
    label: `HW · ${cfg.interface.toUpperCase()}`,
    badgeClass: 'badge-teal',
    isPhysical: true,
  };
}

export function isStaleVirtualChannelName(hardwareChannel: string): boolean {
  const trimmed = hardwareChannel.trim().toLowerCase();
  return trimmed.startsWith('vcan_');
}

export function getHardwareChannelPlaceholder(
  interfaceName: string,
  capabilities?: PlatformCapabilities | null,
): string {
  const platform = resolvePlatform(capabilities);
  switch (interfaceName) {
    case 'pcan':
      if (platform === 'macos') return 'e.g. PCAN_USBBUS1 (requires MacCAN PCBUSB)';
      if (platform === 'windows') return 'e.g. PCAN_USBBUS1 (requires PCAN-Basic)';
      if (platform === 'linux') return 'e.g. PCAN_USBBUS1 or can0 via SocketCAN';
      return 'e.g. PCAN_USBBUS1';
    case 'slcan':
      if (platform === 'macos') return 'e.g. /dev/cu.usbmodemCAN0';
      if (platform === 'windows') return 'e.g. COM3';
      if (platform === 'linux') return 'e.g. /dev/ttyACM0';
      return 'e.g. USB-serial port';
    case 'gs_usb':
      return 'e.g. 0 (USB device index)';
    case 'canalystii':
      return 'e.g. 0 or 1 (CAN channel on device 0)';
    case 'iscan':
      if (platform === 'macos') return 'Not supported on macOS (Windows/Linux only)';
      if (platform === 'windows' || platform === 'linux') return 'Requires iscandrv library';
      return 'Windows/Linux only (requires iscandrv)';
    case 'udp_multicast':
      return 'e.g. 239.74.163.2';
    case 'socketcan':
      return 'e.g. can0';
    case 'virtual':
    default:
      return 'e.g. vcan_bus_1';
  }
}

export interface ChannelConnectionSummary {
  stateLabel: string;
  badgeClass: string;
  canTransmit: boolean;
  reasonIfBlocked: string | null;
}

export function summarizeChannelConnection(
  cfg: ChannelConfig | undefined,
  status: EngineStatusSnapshot,
  channelStats?: ChannelStats
): ChannelConnectionSummary {
  if (!cfg) {
    return {
      stateLabel: 'NO CHANNEL',
      badgeClass: 'badge-coral',
      canTransmit: false,
      reasonIfBlocked: 'Select a valid CAN target channel before transmitting.',
    };
  }

  const st = channelStats ?? status.channels[cfg.id];
  if (!cfg.enabled) {
    return {
      stateLabel: 'DISABLED',
      badgeClass: '',
      canTransmit: false,
      reasonIfBlocked: `${cfg.id} is disabled. Enable ${cfg.id} in Bus & Hardware Config first.`,
    };
  }

  if (!cfg.hardware_channel.trim()) {
    return {
      stateLabel: 'NO DEVICE CHANNEL',
      badgeClass: 'badge-amber',
      canTransmit: false,
      reasonIfBlocked: `${cfg.id} (${cfg.interface}) has no adapter/device channel configured. Select a detected channel or enter a valid device identifier in Bus & Hardware Config.`,
    };
  }

  if (cfg.interface !== 'virtual' && isStaleVirtualChannelName(cfg.hardware_channel)) {
    return {
      stateLabel: 'INVALID CHANNEL ID',
      badgeClass: 'badge-coral',
      canTransmit: false,
      reasonIfBlocked: `${cfg.id} is set to ${cfg.interface}, but device channel is "${cfg.hardware_channel}" (virtual bus name). Configure a real ${cfg.interface} channel first.`,
    };
  }

  if (!status.running) {
    return {
      stateLabel: 'MEASUREMENT STOPPED',
      badgeClass: 'badge-amber',
      canTransmit: false,
      reasonIfBlocked: `Measurement is stopped. Start measurement (${formatShortcut('R', status.platform_capabilities)}) and verify ${cfg.id} connects before transmitting.`,
    };
  }

  if (st?.status === 'error') {
    const detail = st.error_message ? `: ${st.error_message}` : '.';
    return {
      stateLabel: 'CONNECTION ERROR',
      badgeClass: 'badge-coral',
      canTransmit: false,
      reasonIfBlocked: `${cfg.id} failed to open ${cfg.interface} (${cfg.hardware_channel})${detail}`,
    };
  }

  if (st?.status !== 'connected') {
    return {
      stateLabel: 'DISCONNECTED',
      badgeClass: 'badge-amber',
      canTransmit: false,
      reasonIfBlocked: `${cfg.id} is not connected. Verify adapter driver and connection in Bus & Hardware Config.`,
    };
  }

  if (hasBusOff(st.bus_warning)) {
    return {
      stateLabel: 'BUSOFF',
      badgeClass: 'badge-coral',
      canTransmit: false,
      reasonIfBlocked: 'Controller is bus-off. Check the bus and wait for recovery before starting a new transmission.',
    };
  }

  if (cfg.listen_only) {
    return {
      stateLabel: 'CONNECTED · RX ONLY',
      badgeClass: 'badge-sky',
      canTransmit: false,
      reasonIfBlocked: `${cfg.id} is in Listen Only mode. Stop measurement before changing the channel mode.`,
    };
  }

  return {
    stateLabel: 'CONNECTED · LIVE',
    badgeClass: 'badge-emerald',
    canTransmit: true,
    reasonIfBlocked: null,
  };
}

export interface ChannelTxCounterSummary {
  hasAttemptBreakdown: boolean;
  attempts: number;
  accepted: number;
  failed: number;
}

export function getChannelTxCounters(stats?: ChannelStats): ChannelTxCounterSummary {
  const accepted = stats?.tx_count ?? 0;
  const failed = stats?.tx_failed_count ?? 0;
  const hasExplicitAttempts = typeof stats?.tx_attempt_count === 'number';
  const hasExplicitFailed = typeof stats?.tx_failed_count === 'number';
  const attempts = hasExplicitAttempts
    ? (stats!.tx_attempt_count as number)
    : accepted + failed;

  return {
    hasAttemptBreakdown: hasExplicitAttempts || hasExplicitFailed,
    attempts,
    accepted,
    failed,
  };
}

export interface JobTxCounterSummary {
  hasAttemptBreakdown: boolean;
  attempts: number;
  accepted: number;
  failed: number;
}

export function getJobTxCounters(job: {
  sent_count: number;
  attempt_count?: number;
  failed_count?: number;
}): JobTxCounterSummary {
  const accepted = job.sent_count ?? 0;
  const failed = job.failed_count ?? 0;
  const hasExplicitAttempts = typeof job.attempt_count === 'number';
  const hasExplicitFailed = typeof job.failed_count === 'number';
  const attempts = hasExplicitAttempts ? (job.attempt_count as number) : accepted + failed;

  return {
    hasAttemptBreakdown: hasExplicitAttempts || hasExplicitFailed,
    attempts,
    accepted,
    failed,
  };
}

export interface BusWarningExplanation {
  shortBadge: string;
  badgeClass: string;
  calloutClass: 'diag-callout-warn' | 'diag-callout-error';
  headline: string;
  guidance: string;
}

function hasBusOff(status?: string | null): boolean {
  return /\bBUS[- ]?OFF\b/i.test(status ?? '');
}

export function describeBusWarningOrTxError(
  busWarning?: string | null,
  lastTxError?: string | null
): BusWarningExplanation | null {
  const warning = busWarning?.trim();
  const previous = lastTxError?.trim();
  // A job's stop reason can persist after the controller has recovered.
  if (!warning) {
    if (!previous) return null;
    return {
      shortBadge: 'LAST TX ERROR',
      badgeClass: 'badge-amber',
      calloutClass: 'diag-callout-warn',
      headline: `Last TX error: ${previous}`,
      guidance: 'Review the stopped job before restarting. Stopped jobs stay stopped after recovery.',
    };
  }

  const off = hasBusOff(warning);
  const full = /XMTFULL|QUEUE FULL|BUFFER FULL/i.test(warning);
  const status = warning.toUpperCase().match(/BUSHEAVY|BUSPASSIVE|BUSLIGHT|BUSWARNING/);
  return {
    shortBadge: off ? 'BUSOFF' : full ? 'TX QUEUE FULL' : status?.[0] ?? 'BUS WARN',
    badgeClass: off || full ? 'badge-coral' : 'badge-amber',
    calloutClass: off || full ? 'diag-callout-error' : 'diag-callout-warn',
    headline: warning,
    guidance: off
      ? 'TX is blocked. Check wiring, bitrate and termination. Restart jobs manually after recovery.'
      : full
      ? 'Stop cyclic TX and check the bus. Pending frames may be transmitted when the bus recovers.'
      : 'Check termination, bitrate and the presence of an active peer. Missing ACK can cause repeated retries.',
  };
}

export function formatJobDiagReason(lastError?: string | null, active = true): string | null {
  const raw = (lastError ?? '').trim();
  if (!raw) return null;
  const upper = raw.toUpperCase();
  const alreadyMentionsAck =
    upper.includes('ACK') || upper.includes('TERMINATION') || upper.includes('BITRATE');
  const ackHint =
    !alreadyMentionsAck &&
    (upper.includes('BUSHEAVY') ||
      upper.includes('BUSPASSIVE') ||
      upper.includes('BUSOFF') ||
      upper.includes('QXMTFULL') ||
      upper.includes('XMTFULL'))
      ? ' (possible missing ACK / peer, termination, or bitrate mismatch)'
      : '';
  const hasStopPrefix = /^cyclic tx stopped/i.test(raw) || /^stopped:/i.test(raw);
  const prefix = hasStopPrefix ? '' : active ? 'Retry / warning: ' : 'Stopped: ';
  return `${prefix}${raw}${ackHint}`;
}
