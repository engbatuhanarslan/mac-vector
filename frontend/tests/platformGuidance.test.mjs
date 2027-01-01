import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

const MAC_CAPS = {
  platform: 'macos',
  scripts: { available: true, reason: null },
  ets2: { available: true, reason: null },
};

const LINUX_CAPS = {
  platform: 'linux',
  scripts: {
    available: false,
    reason: 'Automation scripts are available on macOS only until a Linux sandbox is added.',
  },
  ets2: {
    available: false,
    reason: 'ETS2 live telemetry is available on macOS only until a Linux transport is added.',
  },
};

const WINDOWS_CAPS = {
  platform: 'windows',
  scripts: {
    available: false,
    reason: 'Automation scripts are available on macOS only until a Windows sandbox is added.',
  },
  ets2: {
    available: false,
    reason: 'ETS2 live telemetry is available on macOS only until a Windows transport is added.',
  },
};

const FORBIDDEN_NON_MAC_RE = /⌘|Cmd\+|brew\b|MacCAN|PCBUSB|\/dev\/cu\.|on this Mac/i;

function makeSidebarProps(platformCapabilities) {
  return {
    collapsed: false,
    onToggleCollapsed: () => {},
    theme: 'dark',
    onToggleTheme: () => {},
    status: {
      running: false,
      recording: false,
      replaying: false,
      channels: {},
      ...(platformCapabilities ? { platform_capabilities: platformCapabilities } : {}),
    },
    activeTab: 'trace',
    onSelectTab: () => {},
    onToggleMeasurement: () => {},
    onOpenDbc: () => {},
    onClearBuffers: () => {},
    searchInputRef: { current: null },
    searchValue: '',
    onSearchChange: () => {},
    onSearchSubmit: () => {},
    activePlotCount: 0,
    activeLimitAlertCount: 0,
    timingAlertCount: 0,
    errorFrameCount: 0,
    dbcCount: 1,
  };
}

function makeHeaderProps(activeTab, platformCapabilities) {
  return {
    activeTab,
    status: {
      running: false,
      recording: false,
      replaying: false,
      channels: {},
      ...(platformCapabilities ? { platform_capabilities: platformCapabilities } : {}),
    },
    onToggleMeasurement: () => {},
    onClearBuffers: () => {},
    graphicsWindowSec: 15,
    onChangeGraphicsWindowSec: () => {},
    activeLimitAlertCount: 0,
    timingAlertCount: 0,
    alarmsMuted: false,
    onToggleAlarmsMuted: () => {},
    onOpenLimits: () => {},
    railCollapsed: false,
    onToggleRail: () => {},
  };
}

test('formatShortcut and helpers render macOS, Linux, Windows, and neutral outputs', async () => {
  const {
    formatShortcut,
    getFeatureAvailability,
    getPlatformSupportColumnHeader,
  } = await loadTsModule('src/utils/platformGuidance.ts');

  assert.equal(formatShortcut('R', MAC_CAPS, 'symbol'), '⌘R');
  assert.equal(formatShortcut('R', MAC_CAPS, 'text'), 'Cmd+R');
  assert.equal(formatShortcut('R', LINUX_CAPS, 'symbol'), 'Ctrl+R');
  assert.equal(formatShortcut('R', LINUX_CAPS, 'text'), 'Ctrl+R');
  assert.equal(formatShortcut('K', WINDOWS_CAPS, 'symbol'), 'Ctrl+K');
  assert.equal(formatShortcut('O', WINDOWS_CAPS, 'text'), 'Ctrl+O');

  assert.equal(getPlatformSupportColumnHeader(MAC_CAPS), 'macOS Native');
  assert.equal(getPlatformSupportColumnHeader(LINUX_CAPS), 'Linux');
  assert.equal(getPlatformSupportColumnHeader(WINDOWS_CAPS), 'Windows');
  assert.equal(getPlatformSupportColumnHeader(undefined), 'Platform');

  assert.equal(getFeatureAvailability(MAC_CAPS, 'scripts').available, true);
  assert.equal(getFeatureAvailability(LINUX_CAPS, 'scripts').available, false);
  assert.equal(getFeatureAvailability(WINDOWS_CAPS, 'ets2').available, false);
  assert.equal(getFeatureAvailability(undefined, 'scripts').available, true);
});

test('PulseSidebar and PulseHeader omit Mac-only guidance on Linux and Windows', async () => {
  const { PulseSidebar } = await loadTsModule('src/components/PulseSidebar.tsx');
  const { PulseHeader } = await loadTsModule('src/components/PulseHeader.tsx');

  for (const caps of [LINUX_CAPS, WINDOWS_CAPS]) {
    const sidebarHtml = renderToStaticMarkup(
      React.createElement(PulseSidebar, makeSidebarProps(caps)),
    );
    assert.doesNotMatch(sidebarHtml, FORBIDDEN_NON_MAC_RE);
    assert.match(sidebarHtml, /Ctrl\+R/);
    assert.match(sidebarHtml, /Ctrl\+O/);
    assert.match(sidebarHtml, /Ctrl\+K/);
    assert.match(sidebarHtml, /Ctrl\+1/);

    const ets2HeaderHtml = renderToStaticMarkup(
      React.createElement(PulseHeader, makeHeaderProps('ets2', caps)),
    );
    assert.doesNotMatch(ets2HeaderHtml, FORBIDDEN_NON_MAC_RE);
    assert.doesNotMatch(ets2HeaderHtml, /Unix socket/i);
    assert.ok(ets2HeaderHtml.includes(caps.ets2.reason));

    const scriptsHeaderHtml = renderToStaticMarkup(
      React.createElement(PulseHeader, makeHeaderProps('scripts', caps)),
    );
    assert.doesNotMatch(scriptsHeaderHtml, FORBIDDEN_NON_MAC_RE);
    assert.ok(scriptsHeaderHtml.includes(caps.scripts.reason));
  }

  // Neutral when platform_capabilities is missing
  const neutralHeaderHtml = renderToStaticMarkup(
    React.createElement(PulseHeader, makeHeaderProps('ets2', undefined)),
  );
  assert.doesNotMatch(neutralHeaderHtml, /Unix socket/i);
  assert.doesNotMatch(neutralHeaderHtml, /macOS only/i);
});

test('TopToolbar renders Ctrl shortcuts on Linux/Windows and Cmd shortcuts on macOS', async () => {
  const { TopToolbar } = await loadTsModule('src/components/TopToolbar.tsx');
  const makeToolbar = (caps) =>
    renderToStaticMarkup(
      React.createElement(TopToolbar, {
        status: {
          running: false,
          recording: false,
          replaying: false,
          channels: {},
          ...(caps ? { platform_capabilities: caps } : {}),
        },
        channels: {},
        activeTab: 'trace',
        onSelectTab: () => {},
        onToggleMeasurement: () => {},
        onUploadDbc: async () => {},
        onClearBuffers: () => {},
        wsConnected: true,
        activeLimitAlertCount: 0,
      }),
    );

  const macHtml = makeToolbar(MAC_CAPS);
  assert.match(macHtml, /⌘R/);
  assert.match(macHtml, /⌘O/);
  assert.match(macHtml, /⌘K/);
  assert.match(macHtml, /Cmd\+1/);

  for (const caps of [LINUX_CAPS, WINDOWS_CAPS]) {
    const html = makeToolbar(caps);
    assert.doesNotMatch(html, FORBIDDEN_NON_MAC_RE);
    assert.match(html, /Ctrl\+R/);
    assert.match(html, /Ctrl\+O/);
    assert.match(html, /Ctrl\+K/);
    assert.match(html, /Ctrl\+1/);
  }
});

test('BusConfigPanel shows per-OS labels and backend notes without Mac-only text on Linux/Windows', async () => {
  const { BusConfigPanel } = await loadTsModule('src/components/BusConfigPanel.tsx');
  const noop = async () => {};
  const sampleIfaces = [
    {
      interface: 'virtual',
      title: 'Virtual CAN Bus',
      macos_supported: true,
      driver_available: true,
      supports_fd: true,
      detected_channels: ['vcan_bus_1'],
      notes: 'Loopback bus',
    },
    {
      interface: 'pcan',
      title: 'PEAK-System PCAN-USB / PCAN-USB FD',
      macos_supported: true,
      driver_available: false,
      supports_fd: true,
      detected_channels: [],
      notes: 'Install PEAK PCAN-Basic (PCANBasic.dll) and the PEAK Windows driver.',
    },
    {
      interface: 'socketcan',
      title: 'SocketCAN',
      macos_supported: false,
      driver_available: false,
      supports_fd: true,
      detected_channels: [],
      notes: 'SocketCAN is Linux-only and not supported on Windows.',
    },
  ];

  const html = renderToStaticMarkup(
    React.createElement(BusConfigPanel, {
      channels: {
        CAN1: {
          id: 'CAN1',
          enabled: true,
          interface: 'pcan',
          hardware_channel: 'PCAN_USBBUS1',
          bitrate: 500000,
          fd: false,
          data_bitrate: 2000000,
          protocol_hint: 'can',
          dbc_ids: [],
          simulator_profile: 'none',
        },
      },
      status: {
        running: false,
        recording: false,
        replaying: false,
        channels: {},
        platform_capabilities: WINDOWS_CAPS,
      },
      interfaces: sampleIfaces,
      dbcs: [],
      onSaveChannel: noop,
      onLoadSampleDbc: noop,
      onUploadDbc: noop,
      onDeleteDbc: noop,
      onInspectDbc: () => {},
      onRefreshHardware: noop,
      onReconnect: async () => ({
        running: false,
        recording: false,
        replaying: false,
        channels: {},
      }),
    }),
  );

  assert.doesNotMatch(html, FORBIDDEN_NON_MAC_RE);
  assert.ok(html.includes('Windows python-can Drivers'));
  assert.ok(html.includes('PCAN Driver Unavailable'));
  assert.ok(html.includes('PCANBasic.dll'));
  assert.ok(html.includes('Linux only'));
});

test('App data path: fetches platform_capabilities from /api/health and preserves it across bare status updates', async () => {
  const appPath = process.env.MACVECTOR_TEST_APP_PATH
    ? path.resolve(process.env.MACVECTOR_TEST_APP_PATH)
    : fileURLToPath(new URL('../src/App.tsx', import.meta.url));
  const appSource = fs.readFileSync(appPath, 'utf8');

  assert.match(appSource, /api\.getHealth\(\)/, 'App.tsx must call api.getHealth() to load platform_capabilities');
  assert.match(
    appSource,
    /const\s+\[platformCapabilities,\s*setPlatformCapabilities\]\s*=\s*useState/,
    'App.tsx must store platformCapabilities separately from status',
  );
  assert.match(
    appSource,
    /mergeStatusWithCapabilities\(status,\s*platformCapabilities\)/,
    'App.tsx must merge platformCapabilities into effectiveStatus',
  );
  assert.doesNotMatch(
    appSource,
    /status=\{status\}/,
    'App.tsx must pass effectiveStatus (not bare status) to child components',
  );

  // Verify the merge behavior when bare coordinator snapshots arrive (WS, /api/channels, start/stop)
  const { mergeStatusWithCapabilities } = await loadTsModule('src/utils/platformGuidance.ts');
  const { PulseSidebar } = await loadTsModule('src/components/PulseSidebar.tsx');
  const { PulseHeader } = await loadTsModule('src/components/PulseHeader.tsx');
  const { ScriptEditorPanel } = await loadTsModule('src/components/ScriptEditorPanel.tsx');
  const { Ets2TelemetryPanel } = await loadTsModule('src/components/Ets2TelemetryPanel.tsx');

  const bareWsSnapshot = { running: true, recording: false, replaying: false, channels: {} };
  const bareStoppedSnapshot = { running: false, recording: false, replaying: false, channels: {} };

  for (const snapshot of [bareWsSnapshot, bareStoppedSnapshot]) {
    const merged = mergeStatusWithCapabilities(snapshot, WINDOWS_CAPS);
    assert.deepEqual(merged.platform_capabilities, WINDOWS_CAPS);
    assert.equal(merged.running, snapshot.running);

    const sidebarHtml = renderToStaticMarkup(
      React.createElement(PulseSidebar, {
        ...makeSidebarProps(undefined),
        status: merged,
      }),
    );
    assert.doesNotMatch(sidebarHtml, FORBIDDEN_NON_MAC_RE);
    assert.match(sidebarHtml, /Ctrl\+R/);

    const headerHtml = renderToStaticMarkup(
      React.createElement(PulseHeader, {
        ...makeHeaderProps('ets2', undefined),
        status: merged,
      }),
    );
    assert.ok(headerHtml.includes(WINDOWS_CAPS.ets2.reason));

    const scriptsHtml = renderToStaticMarkup(
      React.createElement(ScriptEditorPanel, {
        platformCapabilities: merged.platform_capabilities,
        initialScripts: [],
        initialTemplates: [],
        initialLogFiles: [],
      }),
    );
    assert.match(scriptsHtml, /id="btn-script-run"[^>]*disabled=""/);
    assert.ok(scriptsHtml.includes(WINDOWS_CAPS.scripts.reason));

    const ets2Html = renderToStaticMarkup(
      React.createElement(Ets2TelemetryPanel, {
        isVisible: true,
        platformCapabilities: merged.platform_capabilities,
      }),
    );
    assert.match(ets2Html, /id="btn-ets2-start"[^>]*disabled=""/);
    assert.ok(ets2Html.includes(WINDOWS_CAPS.ets2.reason));
  }
});
