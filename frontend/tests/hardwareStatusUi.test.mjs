import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

const baseStatus = {
  running: true,
  recording: false,
  replaying: false,
  stream_dropped: 0,
  recording_dropped: 0,
  channels: {
    CAN1: {
      id: 'CAN1',
      status: 'connected',
      bus_load_pct: 12.5,
      fps: 100,
      rx_count: 200,
      tx_count: 0,
      error_count: 0,
    },
  },
};

const sampleInterfaces = [
  {
    interface: 'virtual',
    title: 'Virtual CAN',
    macos_supported: true,
    driver_available: true,
    supports_fd: true,
    detected_channels: ['vcan_bus_1'],
    notes: 'Loopback bus',
  },
  {
    interface: 'gs_usb',
    title: 'gs_usb CAN',
    macos_supported: true,
    driver_available: true,
    supports_fd: false,
    detected_channels: [],
    notes: 'gs_usb driver ready, but USB device scan failed (PermissionError: access denied).',
  },
  {
    interface: 'canalystii',
    title: 'CANalyst-II',
    macos_supported: true,
    driver_available: true,
    supports_fd: false,
    detected_channels: [],
    notes: 'CANalyst-II driver ready (canalystii + pyusb + libusb); no CANalyst-II adapter detected.',
  },
  {
    interface: 'slcan',
    title: 'SLCAN',
    macos_supported: true,
    driver_available: true,
    supports_fd: false,
    detected_channels: [],
    notes: 'No USB serial CAN adapters detected.',
  },
  {
    interface: 'socketcan',
    title: 'SocketCAN',
    macos_supported: false,
    driver_available: false,
    supports_fd: true,
    detected_channels: [],
    notes: 'SocketCAN is Linux-only and not natively supported on macOS.',
  },
  {
    interface: 'iscan',
    title: 'Thorsis isCAN',
    macos_supported: false,
    driver_available: false,
    supports_fd: false,
    detected_channels: [],
    notes: 'Thorsis isCAN driver (iscandrv) is not supported on macOS (Windows/Linux only).',
  },
];

test('areEngineStatusesEqual detects stream_dropped changes alone', async () => {
  const { areEngineStatusesEqual } = await loadTsModule('src/utils/streamIngestion.ts');
  assert.equal(areEngineStatusesEqual(baseStatus, { ...baseStatus }), true);
  assert.equal(areEngineStatusesEqual(baseStatus, { ...baseStatus, stream_dropped: 1 }), false);
  assert.equal(
    areEngineStatusesEqual({ ...baseStatus, stream_dropped: undefined }, { ...baseStatus, stream_dropped: 4 }),
    false,
  );
  assert.equal(
    areEngineStatusesEqual({ ...baseStatus, stream_dropped: undefined }, { ...baseStatus, stream_dropped: 0 }),
    true,
  );
});

test('formatStreamDropNotice warns about live display drops without claiming recording/bus loss', async () => {
  const { formatStreamDropNotice } = await loadTsModule('src/utils/hardwareStatusUi.ts');
  assert.equal(formatStreamDropNotice(0), null);
  assert.equal(formatStreamDropNotice(undefined), null);
  assert.equal(formatStreamDropNotice(null), null);
  assert.equal(formatStreamDropNotice(Number.NaN), null);
  assert.equal(formatStreamDropNotice(-3), null);

  const notice = formatStreamDropNotice(1906);
  assert.ok(notice);
  assert.equal(notice.count, 1906);
  assert.match(notice.headline, /live display missed frames/i);
  assert.match(notice.headline, /1,906/);
  assert.match(notice.headline, /ui windows/i);
  assert.match(notice.detail, /not an exact count of unique bus frames/i);
  assert.match(notice.detail, /recording and bus delivery are tracked separately/i);
});

test('PulseStatusRail renders stream_dropped indicator when > 0 and omits it when 0', async () => {
  const { PulseStatusRail } = await loadTsModule('src/components/PulseStatusRail.tsx');
  const commonProps = {
    channels: {
      CAN1: {
        id: 'CAN1',
        enabled: true,
        interface: 'virtual',
        hardware_channel: 'vcan_bus_1',
        bitrate: 500000,
        fd: false,
        data_bitrate: 2000000,
        protocol_hint: 'can',
        dbc_ids: [],
        simulator_profile: 'none',
      },
    },
    wsConnected: true,
    bufferedFrames: 100,
    uniqueIds: 4,
    activity: [],
    activeLimitAlertCount: 0,
    timingAlertCount: 0,
  };

  const cleanHtml = renderToStaticMarkup(
    React.createElement(PulseStatusRail, { ...commonProps, status: { ...baseStatus, stream_dropped: 0 } }),
  );
  assert.ok(!cleanHtml.includes('rail-stream-dropped-row'));

  const droppedHtml = renderToStaticMarkup(
    React.createElement(PulseStatusRail, { ...commonProps, status: { ...baseStatus, stream_dropped: 25 } }),
  );
  assert.ok(droppedHtml.includes('rail-stream-dropped-row'));
  assert.ok(droppedHtml.includes('25 UI drops'));
});

test('FD capability helpers follow backend supports_fd and clear fd on classic-only switch', async () => {
  const { getInterfaceFdSupport, normalizeFdForInterfaceSwitch } = await loadTsModule(
    'src/utils/hardwareStatusUi.ts',
  );
  const virtualHw = sampleInterfaces.find((x) => x.interface === 'virtual');
  const gsUsbHw = sampleInterfaces.find((x) => x.interface === 'gs_usb');

  assert.deepEqual(getInterfaceFdSupport(virtualHw), { supported: true, reason: null });
  assert.equal(getInterfaceFdSupport(gsUsbHw).supported, false);
  assert.match(getInterfaceFdSupport(gsUsbHw).reason, /gs_usb/);
  assert.equal(getInterfaceFdSupport(undefined).supported, false);

  assert.equal(normalizeFdForInterfaceSwitch(true, virtualHw), true);
  assert.equal(normalizeFdForInterfaceSwitch(true, gsUsbHw), false);
  assert.equal(normalizeFdForInterfaceSwitch(true, undefined), false);
});

test('empty hardware callout, macOS badge, placeholders, and help match driver reality', async () => {
  const {
    describeEmptyHardwareChannels,
    getHardwareChannelHelp,
    getMacOsSupportBadge,
  } = await loadTsModule('src/utils/hardwareStatusUi.ts');
  const { getHardwareChannelPlaceholder } = await loadTsModule('src/utils/hardwareDiagnostics.ts');

  const gsUsb = sampleInterfaces.find((x) => x.interface === 'gs_usb');
  const canalyst = sampleInterfaces.find((x) => x.interface === 'canalystii');
  const socketcan = sampleInterfaces.find((x) => x.interface === 'socketcan');
  const iscan = sampleInterfaces.find((x) => x.interface === 'iscan');

  const scanFail = describeEmptyHardwareChannels(gsUsb);
  assert.equal(scanFail.isScanFailure, true);
  assert.equal(scanFail.calloutClass, 'diag-callout-error');
  assert.match(scanFail.title, /Scan Failed/i);
  assert.equal(scanFail.detail, gsUsb.notes);

  const missingAdapter = describeEmptyHardwareChannels(canalyst);
  assert.equal(missingAdapter.isScanFailure, false);
  assert.equal(missingAdapter.calloutClass, 'diag-callout-warn');
  assert.equal(missingAdapter.detail, canalyst.notes);

  const macCaps = {
    platform: 'macos',
    scripts: { available: true, reason: null },
    ets2: { available: true, reason: null },
  };
  const winCaps = {
    platform: 'windows',
    scripts: { available: false, reason: 'Scripts macOS only.' },
    ets2: { available: false, reason: 'ETS2 macOS only.' },
  };
  const linuxCaps = {
    platform: 'linux',
    scripts: { available: false, reason: 'Scripts macOS only.' },
    ets2: { available: false, reason: 'ETS2 macOS only.' },
  };

  assert.equal(getMacOsSupportBadge(gsUsb, macCaps).label, 'macOS Native');
  assert.equal(getMacOsSupportBadge(socketcan, macCaps).label, 'Bridge / VM');
  assert.equal(getMacOsSupportBadge(iscan, macCaps).label, 'Not on macOS');

  assert.equal(getMacOsSupportBadge({ ...socketcan, driver_available: true }, linuxCaps).label, 'Linux Native');
  assert.equal(getMacOsSupportBadge({ ...socketcan, driver_available: false }, winCaps).label, 'Linux only');
  assert.equal(getMacOsSupportBadge({ ...gsUsb, driver_available: false }, linuxCaps).label, 'Needs Driver');
  assert.equal(getMacOsSupportBadge({ ...gsUsb, driver_available: true }, winCaps).label, 'Driver Ready');

  assert.match(getHardwareChannelPlaceholder('gs_usb', macCaps), /0.*index/i);
  assert.match(getHardwareChannelPlaceholder('canalystii', macCaps), /0 or 1/i);
  assert.match(getHardwareChannelPlaceholder('iscan', macCaps), /not supported on macos/i);
  assert.match(getHardwareChannelPlaceholder('pcan', macCaps), /MacCAN PCBUSB/i);
  assert.match(getHardwareChannelPlaceholder('pcan', winCaps), /PCAN-Basic/i);
  assert.match(getHardwareChannelPlaceholder('pcan', linuxCaps), /SocketCAN/i);
  assert.match(getHardwareChannelPlaceholder('slcan', macCaps), /\/dev\/cu\.usbmodem/i);
  assert.match(getHardwareChannelPlaceholder('slcan', winCaps), /COM3/i);
  assert.match(getHardwareChannelPlaceholder('slcan', linuxCaps), /\/dev\/ttyACM0/i);

  assert.match(getHardwareChannelHelp('gs_usb', macCaps), /device index/i);
  assert.match(getHardwareChannelHelp('canalystii', macCaps), /0 or 1/i);
  assert.match(getHardwareChannelHelp('slcan', macCaps), /\/dev\/cu\.usbmodem/i);
  assert.match(getHardwareChannelHelp('slcan', winCaps), /COM3/i);
  assert.match(getHardwareChannelHelp('slcan', linuxCaps), /\/dev\/ttyACM0/i);
  assert.match(getHardwareChannelHelp('iscan', macCaps), /not supported on macos/i);
});

test('BusConfigPanel shows stored fd=true on unsupported/unloaded interface, lets user turn it off, locks while running, and avoids duplicate scan notes', async () => {
  const { BusConfigPanel } = await loadTsModule('src/components/BusConfigPanel.tsx');
  const { getFdControlState } = await loadTsModule('src/utils/hardwareStatusUi.ts');
  const noop = async () => {};

  const gsUsbHw = sampleInterfaces.find((x) => x.interface === 'gs_usb');

  // Unit coverage for all FD control states
  assert.deepEqual(
    {
      checked: getFdControlState(true, gsUsbHw, { running: false, isPhysical: true }).checked,
      checkboxDisabled: getFdControlState(true, gsUsbHw, { running: false, isPhysical: true }).checkboxDisabled,
      bitrateDisabled: getFdControlState(true, gsUsbHw, { running: false, isPhysical: true }).bitrateDisabled,
      mustTurnOff: getFdControlState(true, gsUsbHw, { running: false, isPhysical: true }).mustTurnOff,
    },
    { checked: true, checkboxDisabled: false, bitrateDisabled: true, mustTurnOff: true },
  );
  // Locked while a measurement runs on a physical channel
  assert.equal(getFdControlState(true, gsUsbHw, { running: true, isPhysical: true }).checkboxDisabled, true);
  // Turning it on stays blocked when fd=false on classic-only interface
  assert.equal(getFdControlState(false, gsUsbHw, { running: false, isPhysical: true }).checkboxDisabled, true);
  // Unknown (unloaded) interface metadata preserves stored fd=true as checked and turn-off-able
  const unloadedFd = getFdControlState(true, undefined, { running: false, isPhysical: true });
  assert.equal(unloadedFd.checked, true);
  assert.equal(unloadedFd.checkboxDisabled, false);
  assert.match(unloadedFd.helpText, /capabilities have not loaded yet/i);

  // Case A: stored fd=true on classic-only gs_usb (stopped) -> checked, NOT disabled, explains to turn it off
  const storedFdHtml = renderToStaticMarkup(
    React.createElement(BusConfigPanel, {
      channels: {
        CAN1: {
          id: 'CAN1',
          enabled: true,
          interface: 'gs_usb',
          hardware_channel: '',
          bitrate: 500000,
          fd: true,
          data_bitrate: 2000000,
          protocol_hint: 'can',
          dbc_ids: [],
          simulator_profile: 'none',
        },
      },
      status: {
        ...baseStatus,
        running: false,
        channels: {},
        platform_capabilities: {
          platform: 'macos',
          scripts: { available: true, reason: null },
          ets2: { available: true, reason: null },
        },
      },
      interfaces: sampleInterfaces,
      dbcs: [],
      onSaveChannel: noop,
      onLoadSampleDbc: noop,
      onUploadDbc: noop,
      onDeleteDbc: noop,
      onInspectDbc: () => {},
      onRefreshHardware: noop,
      onReconnect: async () => baseStatus,
    }),
  );

  // Stored fd=true is visible (checked) and NOT locked so user can turn it off
  assert.match(storedFdHtml, /id="chk-fd-CAN1"[^>]*checked=""/);
  assert.doesNotMatch(storedFdHtml, /id="chk-fd-CAN1"[^>]*disabled=""/);
  assert.ok(storedFdHtml.includes('does not support CAN FD. Turn it off before connecting.'));
  // Scan failure note appears in the callout and is NOT duplicated verbatim under the channel input
  assert.ok(storedFdHtml.includes('gs_usb Hardware Scan Failed:'));
  assert.equal(storedFdHtml.split('PermissionError: access denied').length - 1, 2); // callout + matrix table only
  assert.ok(storedFdHtml.includes('Scan failed — see error above.'));
  assert.ok(!storedFdHtml.includes('0 device channels were enumerated'));
  // iscan badge says Not on macOS
  assert.ok(storedFdHtml.includes('Not on macOS'));
  assert.ok(storedFdHtml.includes('Bridge / VM'));

  // Case B: fd=false on classic-only gs_usb -> unchecked and disabled (cannot turn on)
  const classicOffHtml = renderToStaticMarkup(
    React.createElement(BusConfigPanel, {
      channels: {
        CAN1: {
          id: 'CAN1',
          enabled: true,
          interface: 'gs_usb',
          hardware_channel: '',
          bitrate: 500000,
          fd: false,
          data_bitrate: 2000000,
          protocol_hint: 'can',
          dbc_ids: [],
          simulator_profile: 'none',
        },
      },
      status: {
        ...baseStatus,
        running: false,
        channels: {},
        platform_capabilities: {
          platform: 'macos',
          scripts: { available: true, reason: null },
          ets2: { available: true, reason: null },
        },
      },
      interfaces: sampleInterfaces,
      dbcs: [],
      onSaveChannel: noop,
      onLoadSampleDbc: noop,
      onUploadDbc: noop,
      onDeleteDbc: noop,
      onInspectDbc: () => {},
      onRefreshHardware: noop,
      onReconnect: async () => baseStatus,
    }),
  );
  assert.match(classicOffHtml, /id="chk-fd-CAN1"[^>]*disabled=""/);
  assert.doesNotMatch(classicOffHtml, /id="chk-fd-CAN1"[^>]*checked=""/);
  assert.ok(classicOffHtml.includes('CAN FD is not supported on gs_usb'));
});

test('describeRxTimingReason and BusStatistics explain interval-based LATE when age is small', async () => {
  const { describeRxTimingReason } = await loadTsModule('src/utils/hardwareStatusUi.ts');
  const { BusStatistics } = await loadTsModule('src/components/BusStatistics.tsx');

  const intervalLate = describeRxTimingReason({
    direction: 'Rx',
    state: 'late',
    age_ms: 4,
    period_ms: 10,
    hz: 30,
  });
  assert.ok(intervalLate);
  assert.equal(intervalLate.isIntervalLate, true);
  assert.match(intervalLate.shortReason, /33\.3 ms\/frame vs 10 ms/);
  assert.match(intervalLate.tooltip, /below the 60 ms age threshold/i);

  const ageLate = describeRxTimingReason({
    direction: 'Rx',
    state: 'late',
    age_ms: 180,
    period_ms: 100,
    hz: 5,
  });
  assert.ok(ageLate);
  assert.equal(ageLate.isIntervalLate, false);

  const html = renderToStaticMarkup(
    React.createElement(BusStatistics, {
      channels: {
        CAN1: {
          id: 'CAN1',
          enabled: true,
          interface: 'virtual',
          hardware_channel: 'vcan_bus_1',
          bitrate: 500000,
          fd: false,
          data_bitrate: 2000000,
          protocol_hint: 'can',
          dbc_ids: [],
          simulator_profile: 'none',
        },
      },
      status: baseStatus,
      error: '',
      snapshot: {
        messages: [
          {
            channel: 'CAN1',
            arbitration_id: 0x110,
            is_extended: false,
            direction: 'Rx',
            count: 10,
            hz: 30,
            age_ms: 4,
            period_ms: 10,
            interval_variation_ms: 0.2,
            max_gap_ms: 34.0,
            state: 'late',
          },
        ],
        errors: [],
      },
    }),
  );

  assert.ok(html.includes('LATE'));
  assert.ok(html.includes('~33.3 ms/frame vs 10 ms'));
  assert.ok(html.includes('measured interval exceeds 1.5 cycles (≥5 ms)'));
});
