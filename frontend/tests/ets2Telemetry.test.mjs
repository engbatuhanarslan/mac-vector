import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

function makeStatus(overrides = {}) {
  return {
    running: false,
    state: 'stopped',
    socket_path: '/Users/test/.macvector/ets2-telemetry.sock',
    is_fixture_data: false,
    source: null,
    sequence: null,
    segment_id: 0,
    paused: false,
    paused_simulation_us: null,
    sample_interval_ms: null,
    sample_count: 0,
    dropped_count: 0,
    last_received_age_ms: null,
    signals: {
      'Vehicle.Speed': {
        path: 'Vehicle.Speed',
        value: null,
        raw_mps: null,
        unit: 'km/h',
        available: false,
      },
      'Vehicle.Powertrain.CombustionEngine.Speed': {
        path: 'Vehicle.Powertrain.CombustionEngine.Speed',
        value: null,
        unit: 'rpm',
        available: false,
      },
    },
    history: [],
    error: null,
    ...overrides,
  };
}

function makeSample(overrides = {}) {
  return {
    sequence: 1,
    segment_id: 1,
    paused: false,
    paused_simulation_us: 100000,
    sample_interval_ms: 50,
    timer_restart: false,
    is_fixture_data: false,
    received_monotonic_s: 1.0,
    speed_kmh: 60,
    speed_mps: 16.67,
    rpm: 1400,
    ...overrides,
  };
}

test('formatEts2Speed and formatEts2Rpm handle zero, reverse, null, non-finite, and non-live states strictly', async () => {
  const {
    formatEts2Speed,
    formatEts2Rpm,
    formatEts2RawMps,
    isEts2ReverseSpeed,
    getEts2StateMeta,
  } = await loadTsModule('src/utils/ets2Telemetry.ts');

  // State labels
  assert.equal(getEts2StateMeta('stopped').label, 'Stopped');
  assert.equal(getEts2StateMeta('waiting').label, 'Waiting for ETS2');
  assert.equal(getEts2StateMeta('live').label, 'Live');
  assert.equal(getEts2StateMeta('paused').label, 'Paused');
  assert.equal(getEts2StateMeta('disconnected').label, 'Disconnected');
  assert.equal(getEts2StateMeta('error').label, 'Error');

  // Legitimate zero preserved as 0.0 / 0 (never -0.0 or dash)
  const zeroSpeed = { path: 'Vehicle.Speed', value: 0, raw_mps: 0, unit: 'km/h', available: true };
  assert.equal(formatEts2Speed(zeroSpeed, 'live'), '0.0');
  assert.equal(formatEts2RawMps(zeroSpeed, 'live'), '0.00');
  assert.equal(isEts2ReverseSpeed(zeroSpeed, 'live'), false);

  const negZeroSpeed = { path: 'Vehicle.Speed', value: -0.0001, raw_mps: -0.00002, unit: 'km/h', available: true };
  assert.equal(formatEts2Speed(negZeroSpeed, 'live'), '0.0');
  assert.equal(formatEts2RawMps(negZeroSpeed, 'live'), '0.00');

  const zeroRpm = {
    path: 'Vehicle.Powertrain.CombustionEngine.Speed',
    value: 0,
    unit: 'rpm',
    available: true,
  };
  assert.equal(formatEts2Rpm(zeroRpm, 'live'), '0');

  // Signed negative reverse speed + REV flag
  const revSpeed = { path: 'Vehicle.Speed', value: -9.0, raw_mps: -2.5, unit: 'km/h', available: true };
  assert.equal(formatEts2Speed(revSpeed, 'live'), '-9.0');
  assert.equal(formatEts2RawMps(revSpeed, 'live'), '-2.50');
  assert.equal(isEts2ReverseSpeed(revSpeed, 'live'), true);

  // Missing / unavailable / non-finite -> "—"
  const nullSpeed = { path: 'Vehicle.Speed', value: null, raw_mps: null, unit: 'km/h', available: true };
  const unavailSpeed = { path: 'Vehicle.Speed', value: 80, raw_mps: 22.2, unit: 'km/h', available: false };
  const nanSpeed = { path: 'Vehicle.Speed', value: Number.NaN, raw_mps: null, unit: 'km/h', available: true };
  const infRpm = {
    path: 'Vehicle.Powertrain.CombustionEngine.Speed',
    value: Number.POSITIVE_INFINITY,
    unit: 'rpm',
    available: true,
  };
  assert.equal(formatEts2Speed(nullSpeed, 'live'), '—');
  assert.equal(formatEts2Speed(unavailSpeed, 'live'), '—');
  assert.equal(formatEts2Speed(nanSpeed, 'live'), '—');
  assert.equal(formatEts2Rpm(infRpm, 'live'), '—');

  // Non-live states NEVER display stale numbers
  const validSpeed = { path: 'Vehicle.Speed', value: 88.4, raw_mps: 24.56, unit: 'km/h', available: true };
  const validRpm = {
    path: 'Vehicle.Powertrain.CombustionEngine.Speed',
    value: 1350,
    unit: 'rpm',
    available: true,
  };
  for (const nonLive of ['stopped', 'waiting', 'paused', 'disconnected', 'error']) {
    assert.equal(formatEts2Speed(validSpeed, nonLive), '—', `speed should be — when ${nonLive}`);
    assert.equal(formatEts2Rpm(validRpm, nonLive), '—', `rpm should be — when ${nonLive}`);
    assert.equal(formatEts2RawMps(validSpeed, nonLive), '—', `raw_mps should be — when ${nonLive}`);
    assert.equal(isEts2ReverseSpeed(revSpeed, nonLive), false, `REV must be false when ${nonLive}`);
  }
});

test('computeSpeedGauge and computeRpmGauge clamp safely and respect reverse & non-live states', async () => {
  const {
    computeSpeedGauge,
    computeRpmGauge,
    ETS2_GAUGE_START_DEG,
    ETS2_GAUGE_SWEEP_DEG,
  } = await loadTsModule('src/utils/ets2Telemetry.ts');

  const endDeg = ETS2_GAUGE_START_DEG + ETS2_GAUGE_SWEEP_DEG;

  // 0 km/h -> start angle
  const g0 = computeSpeedGauge(
    { path: 'Vehicle.Speed', value: 0, unit: 'km/h', available: true },
    'live'
  );
  assert.equal(g0.hasValue, true);
  assert.equal(g0.ratio, 0);
  assert.equal(g0.angleDeg, ETS2_GAUGE_START_DEG);
  assert.equal(g0.isReverse, false);

  // Reverse -80 km/h uses abs magnitude (50% of 160) with isReverse=true
  const gRev = computeSpeedGauge(
    { path: 'Vehicle.Speed', value: -80, unit: 'km/h', available: true },
    'live'
  );
  assert.equal(gRev.hasValue, true);
  assert.equal(gRev.isReverse, true);
  assert.equal(gRev.ratio, 0.5);
  assert.equal(gRev.angleDeg, 0);

  // Over-range speed clamped to 1.0 / endDeg with isOverRange=true
  const gOver = computeSpeedGauge(
    { path: 'Vehicle.Speed', value: 210, unit: 'km/h', available: true },
    'live'
  );
  assert.equal(gOver.ratio, 1);
  assert.equal(gOver.angleDeg, endDeg);
  assert.equal(gOver.isOverRange, true);

  // RPM clamped to 0..3000
  const rOver = computeRpmGauge(
    { path: 'Vehicle.Powertrain.CombustionEngine.Speed', value: 4200, unit: 'rpm', available: true },
    'live'
  );
  assert.equal(rOver.ratio, 1);
  assert.equal(rOver.angleDeg, endDeg);
  assert.equal(rOver.isOverRange, true);

  // Paused -> inactive
  const gPaused = computeSpeedGauge(
    { path: 'Vehicle.Speed', value: 80, unit: 'km/h', available: true },
    'paused'
  );
  assert.equal(gPaused.hasValue, false);
  assert.equal(gPaused.angleDeg, ETS2_GAUGE_START_DEG);
});

test('buildEts2Sparkline splits cleanly across null gaps, segment_id changes, and timer_restart boundaries', async () => {
  const { buildEts2Sparkline } = await loadTsModule('src/utils/ets2Telemetry.ts');

  const history = [
    makeSample({ sequence: 1, segment_id: 1, speed_kmh: 20, rpm: 900 }),
    makeSample({ sequence: 2, segment_id: 1, speed_kmh: 40, rpm: 1100 }),
    makeSample({ sequence: 3, segment_id: 1, speed_kmh: null, rpm: null }), // null gap
    makeSample({ sequence: 4, segment_id: 1, speed_kmh: 55, rpm: 1300 }),
    makeSample({ sequence: 5, segment_id: 1, speed_kmh: 65, rpm: 1400 }),
    makeSample({ sequence: 6, segment_id: 2, speed_kmh: 10, rpm: 700 }), // segment change
    makeSample({ sequence: 7, segment_id: 2, speed_kmh: 15, rpm: 800 }),
    makeSample({ sequence: 8, segment_id: 2, timer_restart: true, speed_kmh: 0, rpm: 600 }), // timer restart
    makeSample({ sequence: 9, segment_id: 2, speed_kmh: 5, rpm: 750 }),
  ];

  const spark = buildEts2Sparkline(history, 'speed_kmh', {
    width: 360,
    height: 56,
    max: 160,
  });

  assert.equal(spark.pointCount, 8);
  assert.equal(spark.segmentCount, 4);
  assert.equal(spark.segments.length, 4);
  assert.equal(spark.minValue, 0);
  assert.equal(spark.maxValue, 65);
});

test('Ets2TelemetryPanel SSR renders stopped, waiting, live (normal, reverse, fixture), paused, disconnected, and error states', async () => {
  const { Ets2TelemetryPanel } = await loadTsModule('src/components/Ets2TelemetryPanel.tsx');

  // Stopped
  const stoppedHtml = renderToStaticMarkup(
    React.createElement(Ets2TelemetryPanel, {
      isVisible: false,
      initialStatus: makeStatus({ state: 'stopped', running: false }),
    })
  );
  assert.match(stoppedHtml, /Stopped/);
  assert.match(stoppedHtml, /Read-Only Local Socket · No CAN TX/);
  assert.match(stoppedHtml, /scripts\/ets2_fixture_sender\.py/);
  assert.doesNotMatch(stoppedHtml, /FIXTURE DATA/);

  // Waiting
  const waitingHtml = renderToStaticMarkup(
    React.createElement(Ets2TelemetryPanel, {
      isVisible: false,
      initialStatus: makeStatus({ state: 'waiting', running: true }),
    })
  );
  assert.match(waitingHtml, /Waiting for ETS2/);
  assert.match(waitingHtml, /ets2-setup-notice/);

  // Live normal with FIXTURE DATA badge
  const liveFixtureHtml = renderToStaticMarkup(
    React.createElement(Ets2TelemetryPanel, {
      isVisible: false,
      initialStatus: makeStatus({
        running: true,
        state: 'live',
        is_fixture_data: true,
        source: 'fixture-sender',
        sequence: 42,
        segment_id: 2,
        sample_interval_ms: 50,
        sample_count: 100,
        dropped_count: 1,
        last_received_age_ms: 35,
        signals: {
          'Vehicle.Speed': {
            path: 'Vehicle.Speed',
            value: 82.5,
            raw_mps: 22.92,
            unit: 'km/h',
            available: true,
          },
          'Vehicle.Powertrain.CombustionEngine.Speed': {
            path: 'Vehicle.Powertrain.CombustionEngine.Speed',
            value: 1420,
            unit: 'rpm',
            available: true,
          },
        },
        history: [
          makeSample({ sequence: 41, segment_id: 2, speed_kmh: 80, rpm: 1400 }),
          makeSample({ sequence: 42, segment_id: 2, speed_kmh: 82.5, rpm: 1420 }),
        ],
      }),
    })
  );
  assert.match(liveFixtureHtml, /Live/);
  assert.match(liveFixtureHtml, /FIXTURE DATA/);
  assert.match(liveFixtureHtml, /82\.5/);
  assert.match(liveFixtureHtml, /22\.92 m\/s/);
  assert.match(liveFixtureHtml, /1420/);
  assert.doesNotMatch(liveFixtureHtml, /ets2-speed-rev-badge/);

  // Live reverse speed shows signed value and REV badge
  const liveRevHtml = renderToStaticMarkup(
    React.createElement(Ets2TelemetryPanel, {
      isVisible: false,
      initialStatus: makeStatus({
        running: true,
        state: 'live',
        is_fixture_data: false,
        signals: {
          'Vehicle.Speed': {
            path: 'Vehicle.Speed',
            value: -9.0,
            raw_mps: -2.5,
            unit: 'km/h',
            available: true,
          },
          'Vehicle.Powertrain.CombustionEngine.Speed': {
            path: 'Vehicle.Powertrain.CombustionEngine.Speed',
            value: 780,
            unit: 'rpm',
            available: true,
          },
        },
      }),
    })
  );
  assert.match(liveRevHtml, /-9\.0/);
  assert.match(liveRevHtml, /REV/);
  assert.doesNotMatch(liveRevHtml, /FIXTURE DATA/);

  // Paused hides live numbers as —
  const pausedHtml = renderToStaticMarkup(
    React.createElement(Ets2TelemetryPanel, {
      isVisible: false,
      initialStatus: makeStatus({
        running: true,
        state: 'paused',
        paused: true,
        signals: {
          'Vehicle.Speed': { path: 'Vehicle.Speed', value: 75, raw_mps: 20.8, unit: 'km/h', available: true },
          'Vehicle.Powertrain.CombustionEngine.Speed': {
            path: 'Vehicle.Powertrain.CombustionEngine.Speed',
            value: 1500,
            unit: 'rpm',
            available: true,
          },
        },
      }),
    })
  );
  assert.match(pausedHtml, /Paused/);
  assert.match(pausedHtml, /id="ets2-speed-value"[^>]*>—</);
  assert.match(pausedHtml, /id="ets2-rpm-value"[^>]*>—</);

  // Disconnected
  const disconnectedHtml = renderToStaticMarkup(
    React.createElement(Ets2TelemetryPanel, {
      isVisible: false,
      initialStatus: makeStatus({ running: true, state: 'disconnected' }),
    })
  );
  assert.match(disconnectedHtml, /Disconnected/);
  assert.match(disconnectedHtml, /id="ets2-speed-value"[^>]*>—</);

  // Error
  const errorHtml = renderToStaticMarkup(
    React.createElement(Ets2TelemetryPanel, {
      isVisible: false,
      initialStatus: makeStatus({
        running: false,
        state: 'error',
        error: 'Permission denied binding socket',
      }),
    })
  );
  assert.match(errorHtml, /Error/);
  assert.match(errorHtml, /Permission denied binding socket/);
});

test('PulseSidebar and PulseHeader render #tab-ets2 and ETS2 Telemetry metadata', async () => {
  const { PulseSidebar } = await loadTsModule('src/components/PulseSidebar.tsx');
  const { PulseHeader } = await loadTsModule('src/components/PulseHeader.tsx');

  const sidebarHtml = renderToStaticMarkup(
    React.createElement(PulseSidebar, {
      collapsed: false,
      onToggleCollapsed: () => {},
      theme: 'dark',
      onToggleTheme: () => {},
      status: {
        running: false,
        recording: false,
        replaying: false,
        channels: {},
        platform_capabilities: {
          platform: 'macos',
          scripts: { available: true, reason: null },
          ets2: { available: true, reason: null },
        },
      },
      activeTab: 'ets2',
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
      dbcCount: 0,
    })
  );
  assert.match(sidebarHtml, /id="tab-ets2"/);
  assert.match(sidebarHtml, /ETS2 Telemetry/);
  assert.match(sidebarHtml, /⌘8/);

  const headerHtml = renderToStaticMarkup(
    React.createElement(PulseHeader, {
      activeTab: 'ets2',
      status: {
        running: false,
        recording: false,
        replaying: false,
        channels: {},
        platform_capabilities: {
          platform: 'macos',
          scripts: { available: true, reason: null },
          ets2: { available: true, reason: null },
        },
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
    })
  );
  assert.match(headerHtml, /ETS2 Telemetry/);
  assert.match(headerHtml, /local Unix socket/);
});

test('Ets2TelemetryPanel SSR: disables Start Receiver and shows backend reason when unavailable', async () => {
  const { Ets2TelemetryPanel } = await loadTsModule('src/components/Ets2TelemetryPanel.tsx');
  const reason = 'ETS2 live telemetry is available on macOS only until a Windows transport is added.';
  const html = renderToStaticMarkup(
    React.createElement(Ets2TelemetryPanel, {
      isVisible: true,
      platformCapabilities: {
        platform: 'windows',
        scripts: { available: false, reason: 'Scripts unavailable.' },
        ets2: { available: false, reason },
      },
    })
  );

  assert.match(html, /id="ets2-platform-unavailable-notice"/);
  assert.ok(html.includes(reason));
  assert.match(html, /id="btn-ets2-start"[^>]*disabled=""/);
  assert.doesNotMatch(html, /Unix socket/i);
});
