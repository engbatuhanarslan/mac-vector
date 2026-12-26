import type {
  ChannelConfig,
  ChannelStats,
  EngineStatusSnapshot,
  HardwareInterfaceInfo,
} from '../types';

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

export function getHardwareChannelPlaceholder(interfaceName: string): string {
  switch (interfaceName) {
    case 'pcan':
      return 'e.g. PCAN_USBBUS1 (requires MacCAN PCBUSB)';
    case 'slcan':
      return 'e.g. /dev/cu.usbmodemCAN0';
    case 'gs_usb':
    case 'canalystii':
    case 'iscan':
      return 'e.g. 0';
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
      reasonIfBlocked: `Measurement is stopped. Start measurement (⌘R) and verify ${cfg.id} connects before transmitting.`,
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

  return {
    stateLabel: 'CONNECTED · LIVE',
    badgeClass: 'badge-emerald',
    canTransmit: true,
    reasonIfBlocked: null,
  };
}
