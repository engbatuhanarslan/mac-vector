import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
    keys() {
      return Array.from(map.keys());
    },
    raw(key) {
      return map.get(key);
    },
  };
}

const sampleChannelsA = {
  CAN1: {
    id: 'CAN1',
    enabled: true,
    interface: 'virtual',
    hardware_channel: 'vcan0',
    bitrate: 500000,
    fd: false,
    data_bitrate: 2000000,
    protocol_hint: 'can',
    dbc_ids: ['dbc_ev'],
    simulator_profile: 'ev_powertrain',
  },
  CAN2: {
    id: 'CAN2',
    enabled: true,
    interface: 'virtual',
    hardware_channel: 'vcan1',
    bitrate: 250000,
    fd: false,
    data_bitrate: 2000000,
    protocol_hint: 'j1939',
    dbc_ids: ['dbc_j1939'],
    simulator_profile: 'j1939_fleet',
  },
};

const sampleChannelsB = {
  CAN1: {
    ...sampleChannelsA.CAN1,
    dbc_ids: ['dbc_body'],
  },
};

const sampleDbcDetails = {
  dbc_ev: {
    dbc_id: 'dbc_ev',
    filename: 'ev_powertrain.dbc',
    version: '1.0',
    comment: '',
    attributes: {},
    nodes: [],
    value_tables: [],
    messages: [
      {
        frame_id: 0x120,
        id_hex: '0x120',
        name: 'Inverter_Status',
        dlc: 8,
        is_extended: false,
        is_fd: false,
        protocol: 'can',
        pgn: null,
        pgn_hex: null,
        senders: ['INV'],
        cycle_time: 20,
        comment: '',
        attributes: {},
        bit_matrix: { num_bytes: 8, total_bytes: 8, cells: [], signals: [] },
        signals: [
          {
            name: 'MotorRPM',
            start_bit: 0,
            length: 16,
            byte_order: 'little_endian',
            value_type: 'unsigned',
            scale: 1,
            offset: 0,
            minimum: 0,
            maximum: 12000,
            unit: 'rpm',
            receivers: [],
            is_multiplexer: false,
            multiplexer_ids: null,
            multiplexer_signal: null,
            spn: null,
            choices: null,
            comment: '',
          },
          {
            name: 'CoolantTemp',
            start_bit: 16,
            length: 8,
            byte_order: 'little_endian',
            value_type: 'signed',
            scale: 1,
            offset: -40,
            minimum: -40,
            maximum: 215,
            unit: '°C',
            receivers: [],
            is_multiplexer: false,
            multiplexer_ids: null,
            multiplexer_signal: null,
            spn: null,
            choices: null,
            comment: '',
          },
        ],
      },
    ],
  },
  dbc_j1939: {
    dbc_id: 'dbc_j1939',
    filename: 'j1939_heavy_duty.dbc',
    version: '1.0',
    comment: '',
    attributes: {},
    nodes: [],
    value_tables: [],
    messages: [
      {
        frame_id: 0x0cf00400,
        id_hex: '0x0CF00400',
        name: 'EEC1',
        dlc: 8,
        is_extended: true,
        is_fd: false,
        protocol: 'j1939',
        pgn: 61444,
        pgn_hex: '0xF004',
        senders: ['ENG'],
        cycle_time: 20,
        comment: '',
        attributes: {},
        bit_matrix: { num_bytes: 8, total_bytes: 8, cells: [], signals: [] },
        signals: [
          {
            name: 'EngineSpeed',
            start_bit: 24,
            length: 16,
            byte_order: 'little_endian',
            value_type: 'unsigned',
            scale: 0.125,
            offset: 0,
            minimum: 0,
            maximum: 8031.875,
            unit: 'rpm',
            receivers: [],
            is_multiplexer: false,
            multiplexer_ids: null,
            multiplexer_signal: null,
            spn: 190,
            choices: null,
            comment: '',
          },
          {
            name: 'CoolantTemp',
            start_bit: 0,
            length: 8,
            byte_order: 'little_endian',
            value_type: 'unsigned',
            scale: 1,
            offset: -40,
            minimum: -40,
            maximum: 210,
            unit: '°C',
            receivers: [],
            is_multiplexer: false,
            multiplexer_ids: null,
            multiplexer_signal: null,
            spn: 110,
            choices: null,
            comment: '',
          },
        ],
      },
    ],
  },
  dbc_body: {
    dbc_id: 'dbc_body',
    filename: 'body_comfort.dbc',
    version: '1.0',
    comment: '',
    attributes: {},
    nodes: [],
    value_tables: [],
    messages: [],
  },
};

test('scoped layout persistence saves and restores card order/labels across reopen and never persists live values', async () => {
  const {
    computeDashboardScope,
    loadScopedDashboardLayout,
    saveScopedDashboardLayout,
    serializeDashboardLayout,
    DASHBOARD_SCHEMA_VERSION,
    MAX_PERSISTED_SCOPES,
  } = await loadTsModule('src/utils/liveSignalDashboard.ts');

  const storage = createMemoryStorage();
  const scopeA = computeDashboardScope(sampleChannelsA, sampleDbcDetails);
  const scopeB = computeDashboardScope(sampleChannelsB, sampleDbcDetails);
  assert.notEqual(scopeA.storageKey, scopeB.storageKey);

  // Attempt to serialize an object polluted with live telemetry fields
  const pollutedLayout = {
    version: DASHBOARD_SCHEMA_VERSION,
    density: 'compact',
    liveValues: { 'CAN1.Inverter_Status.MotorRPM': 3210 },
    cards: [
      {
        key: 'CAN1.Inverter_Status.MotorRPM',
        channel: 'CAN1',
        message: 'Inverter_Status',
        signal: 'MotorRPM',
        unit: 'rpm',
        customLabel: 'Drive Motor Speed',
        value: 3210,
        formattedValue: '3210',
        status: 'live',
        lastSeenMonoMs: 99999,
        sparkline: [100, 200, 3210],
      },
      {
        key: 'CAN2.EEC1.EngineSpeed',
        channel: 'CAN2',
        message: 'EEC1',
        signal: 'EngineSpeed',
        unit: 'rpm',
        value: 1450,
      },
    ],
  };

  const serialized = serializeDashboardLayout(pollutedLayout);
  const parsedRaw = JSON.parse(serialized);
  assert.equal(parsedRaw.liveValues, undefined);
  assert.equal(parsedRaw.cards.length, 2);
  assert.deepEqual(Object.keys(parsedRaw.cards[0]).sort(), [
    'channel',
    'customLabel',
    'key',
    'message',
    'signal',
    'unit',
  ]);
  assert.equal(parsedRaw.cards[0].value, undefined);
  assert.equal(parsedRaw.cards[0].status, undefined);
  assert.equal(parsedRaw.cards[0].lastSeenMonoMs, undefined);
  assert.equal(parsedRaw.cards[0].sparkline, undefined);

  assert.equal(saveScopedDashboardLayout(storage, scopeA, pollutedLayout), true);

  // Reopen with identical scope A restores order, custom label, and density cleanly
  const scopeAReopen = computeDashboardScope(sampleChannelsA, sampleDbcDetails);
  const restoredA = loadScopedDashboardLayout(storage, scopeAReopen);
  assert.equal(restoredA.found, true);
  assert.equal(restoredA.layout.density, 'compact');
  assert.deepEqual(
    restoredA.layout.cards.map((c) => c.key),
    ['CAN1.Inverter_Status.MotorRPM', 'CAN2.EEC1.EngineSpeed']
  );
  assert.equal(restoredA.layout.cards[0].customLabel, 'Drive Motor Speed');
  assert.equal(restoredA.layout.cards[0].value, undefined);

  // Project B scope is isolated and does not inherit Project A cards
  const restoredB = loadScopedDashboardLayout(storage, scopeB);
  assert.equal(restoredB.found, false);
  assert.deepEqual(restoredB.layout.cards, []);

  // Corrupted or wrong-version JSON degrades safely to empty layout
  storage.setItem(scopeB.storageKey, '{bad-json');
  assert.equal(loadScopedDashboardLayout(storage, scopeB).found, false);
  storage.setItem(scopeB.storageKey, JSON.stringify({ version: 99, cards: [] }));
  assert.equal(loadScopedDashboardLayout(storage, scopeB).found, false);

  // Bounded LRU eviction prevents unbounded localStorage growth
  const lruStorage = createMemoryStorage();
  const createdKeys = [];
  for (let i = 0; i < MAX_PERSISTED_SCOPES + 4; i++) {
    const sc = computeDashboardScope(
      { CAN1: { ...sampleChannelsA.CAN1, dbc_ids: [`dbc_${i}`] } },
      {}
    );
    createdKeys.push(sc.storageKey);
    saveScopedDashboardLayout(lruStorage, sc, {
      version: DASHBOARD_SCHEMA_VERSION,
      density: 'standard',
      cards: [],
    });
  }
  const persistedScopes = lruStorage
    .keys()
    .filter((k) => k.startsWith('macvector.signalDashboard.v1.') && !k.endsWith('__index__'));
  assert.equal(persistedScopes.length, MAX_PERSISTED_SCOPES);
  assert.equal(lruStorage.getItem(createdKeys[0]), null);
  assert.notEqual(lruStorage.getItem(createdKeys[createdKeys.length - 1]), null);
});

test('card add, remove, reorder, rename, and catalog search preserve source identity across channels', async () => {
  const {
    addDashboardCard,
    removeDashboardCard,
    reorderDashboardCards,
    moveDashboardCardByKey,
    renameDashboardCard,
    buildDashboardSignalCatalog,
    filterDashboardCatalog,
  } = await loadTsModule('src/utils/liveSignalDashboard.ts');

  const { items } = buildDashboardSignalCatalog({
    activeSignals: [
      {
        key: 'CAN1.Inverter_Status.CoolantTemp',
        channel: 'CAN1',
        message: 'Inverter_Status',
        signal: 'CoolantTemp',
        unit: '°C',
        lastSeenMonoMs: 1000,
      },
    ],
    channels: sampleChannelsA,
    dbcDetails: sampleDbcDetails,
    derivedSignals: [
      {
        id: 'd1',
        key: 'MATH.Power_1',
        name: 'PackPower',
        operandAKey: 'CAN1.Inverter_Status.MotorRPM',
        operator: '*',
        operandBKey: 'CAN2.EEC1.EngineSpeed',
        unit: 'W',
      },
    ],
  });

  // Same signal name CoolantTemp on CAN1 vs CAN2 stays distinct by channel+message key
  const coolantItems = filterDashboardCatalog(items, { query: 'CoolantTemp' });
  assert.equal(coolantItems.length, 2);
  assert.deepEqual(
    coolantItems.map((i) => i.key),
    ['CAN1.Inverter_Status.CoolantTemp', 'CAN2.EEC1.CoolantTemp']
  );
  assert.equal(coolantItems[0].isActive, true);
  assert.equal(coolantItems[1].isActive, false);

  // activeOnly filter isolates live signal
  assert.equal(filterDashboardCatalog(items, { activeOnly: true }).length, 1);
  // channel filter isolates MATH derived signal
  assert.deepEqual(
    filterDashboardCatalog(items, { channel: 'MATH' }).map((i) => i.key),
    ['MATH.Power_1']
  );

  // Add, prevent duplicates, reorder via drag & keyboard, rename, remove
  let cards = [];
  cards = addDashboardCard(cards, coolantItems[0]);
  cards = addDashboardCard(cards, coolantItems[1]);
  cards = addDashboardCard(cards, coolantItems[0]); // duplicate ignored
  assert.equal(cards.length, 2);

  cards = moveDashboardCardByKey(cards, 'CAN2.EEC1.CoolantTemp', -1);
  assert.deepEqual(
    cards.map((c) => c.key),
    ['CAN2.EEC1.CoolantTemp', 'CAN1.Inverter_Status.CoolantTemp']
  );

  cards = reorderDashboardCards(cards, 0, 1);
  assert.deepEqual(
    cards.map((c) => c.key),
    ['CAN1.Inverter_Status.CoolantTemp', 'CAN2.EEC1.CoolantTemp']
  );

  cards = renameDashboardCard(cards, 'CAN1.Inverter_Status.CoolantTemp', '  Inverter Temp  ');
  assert.equal(cards[0].customLabel, 'Inverter Temp');
  cards = renameDashboardCard(cards, 'CAN1.Inverter_Status.CoolantTemp', 'CoolantTemp');
  assert.equal(cards[0].customLabel, undefined);

  cards = removeDashboardCard(cards, 'CAN1.Inverter_Status.CoolantTemp');
  assert.deepEqual(
    cards.map((c) => c.key),
    ['CAN2.EEC1.CoolantTemp']
  );
});

test('reading evaluator handles zero, missing, stale, disconnect, stop, replay, channel faults and derived signals without showing stale as live', async () => {
  const { evaluateDashboardCardReading, formatDashboardValue } = await loadTsModule(
    'src/utils/liveSignalDashboard.ts'
  );

  // Zero and -0 must format as '0', never '—'
  assert.equal(formatDashboardValue(0), '0');
  assert.equal(formatDashboardValue(-0), '0');
  assert.equal(formatDashboardValue(null), '—');
  assert.equal(formatDashboardValue(Number.NaN), '—');

  const cardZero = {
    key: 'CAN1.Inverter_Status.MotorRPM',
    channel: 'CAN1',
    message: 'Inverter_Status',
    signal: 'MotorRPM',
    unit: 'rpm',
  };
  const cardMissing = {
    key: 'CAN1.Inverter_Status.CoolantTemp',
    channel: 'CAN1',
    message: 'Inverter_Status',
    signal: 'CoolantTemp',
    unit: '°C',
  };
  const cardCan2 = {
    key: 'CAN2.EEC1.EngineSpeed',
    channel: 'CAN2',
    message: 'EEC1',
    signal: 'EngineSpeed',
    unit: 'rpm',
  };
  const derivedDef = {
    id: 'd1',
    key: 'MATH.Delta_1',
    name: 'SpeedDelta',
    operandAKey: cardZero.key,
    operator: '-',
    operandBKey: cardCan2.key,
    unit: 'rpm',
  };
  const cardDerived = {
    key: derivedDef.key,
    channel: 'MATH',
    message: 'MotorRPM - EngineSpeed',
    signal: 'SpeedDelta',
    unit: 'rpm',
  };

  const buffers = new Map([
    [cardZero.key, [{ t: 1.0, v: 500 }, { t: 2.0, v: -0 }]],
    [cardCan2.key, [{ t: 2.0, v: 1200 }]],
    [cardDerived.key, [{ t: 2.0, v: -1200 }]],
  ]);
  const activeTracker = new Map([
    [
      cardZero.key,
      {
        key: cardZero.key,
        channel: 'CAN1',
        message: 'Inverter_Status',
        signal: 'MotorRPM',
        unit: 'rpm',
        lastSeenMonoMs: 10000,
      },
    ],
    [
      cardCan2.key,
      {
        key: cardCan2.key,
        channel: 'CAN2',
        message: 'EEC1',
        signal: 'EngineSpeed',
        unit: 'rpm',
        lastSeenMonoMs: 10000,
      },
    ],
  ]);

  const runningStatus = {
    running: true,
    recording: false,
    replaying: false,
    channels: {
      CAN1: { id: 'CAN1', status: 'connected', bus_load_pct: 12, fps: 50, rx_count: 100, tx_count: 0, error_count: 0 },
      CAN2: { id: 'CAN2', status: 'connected', bus_load_pct: 10, fps: 40, rx_count: 80, tx_count: 0, error_count: 0 },
    },
  };

  const baseCtx = {
    signalBuffers: buffers,
    activeTracker,
    channels: sampleChannelsA,
    status: runningStatus,
    wsConnected: true,
    nowMonoMs: 10500,
    staleAfterMs: 5000,
    derivedByKey: new Map([[derivedDef.key, derivedDef]]),
  };

  // 1. Live zero value renders as live '0' (not missing!)
  const zeroReading = evaluateDashboardCardReading(cardZero, baseCtx);
  assert.equal(zeroReading.status, 'live');
  assert.equal(zeroReading.isLive, true);
  assert.equal(zeroReading.value, 0);
  assert.equal(zeroReading.formattedValue, '0');
  assert.equal(zeroReading.unit, 'rpm');

  // 2. Missing signal renders as waiting / '—'
  const missingReading = evaluateDashboardCardReading(cardMissing, baseCtx);
  assert.equal(missingReading.status, 'missing');
  assert.equal(missingReading.isLive, false);
  assert.equal(missingReading.formattedValue, '—');

  // 3. Stale when age exceeds staleAfterMs (or pruned from activeTracker after snapshot/silence)
  const staleReading = evaluateDashboardCardReading(cardZero, {
    ...baseCtx,
    nowMonoMs: 16200,
  });
  assert.equal(staleReading.status, 'stale');
  assert.equal(staleReading.isLive, false);
  assert.equal(staleReading.statusLabel, 'STALE');

  const snapshotOnlyReading = evaluateDashboardCardReading(cardZero, {
    ...baseCtx,
    activeTracker: new Map(), // historical snapshot in buffer but never seen live
  });
  assert.equal(snapshotOnlyReading.status, 'stale');
  assert.equal(snapshotOnlyReading.isLive, false);

  // 4. Disconnect never shows stale value as live
  const disconnectedReading = evaluateDashboardCardReading(cardZero, {
    ...baseCtx,
    wsConnected: false,
  });
  assert.equal(disconnectedReading.status, 'disconnected');
  assert.equal(disconnectedReading.isLive, false);
  assert.equal(disconnectedReading.formattedValue, '—');

  // 5. Intentional stop never shows stale value as live
  const stoppedReading = evaluateDashboardCardReading(cardZero, {
    ...baseCtx,
    status: { ...runningStatus, running: false, replaying: false },
  });
  assert.equal(stoppedReading.status, 'stopped');
  assert.equal(stoppedReading.isLive, false);
  assert.equal(stoppedReading.formattedValue, '—');

  // 6. Offline replay displays REPLAY status
  const replayReading = evaluateDashboardCardReading(cardZero, {
    ...baseCtx,
    status: { ...runningStatus, running: false, replaying: true },
  });
  assert.equal(replayReading.status, 'replay');
  assert.equal(replayReading.isLive, true);
  assert.equal(replayReading.statusLabel, 'REPLAY');

  // 7. Per-channel error affects ONLY failed channel while sibling channel stays live
  const can2ErrorStatus = {
    ...runningStatus,
    channels: {
      ...runningStatus.channels,
      CAN2: {
        ...runningStatus.channels.CAN2,
        status: 'error',
        error_message: 'PCAN adapter unplugged',
      },
    },
  };
  const can1StillLive = evaluateDashboardCardReading(cardZero, {
    ...baseCtx,
    status: can2ErrorStatus,
  });
  const can2Failed = evaluateDashboardCardReading(cardCan2, {
    ...baseCtx,
    status: can2ErrorStatus,
  });
  assert.equal(can1StillLive.status, 'live');
  assert.equal(can2Failed.status, 'channel_error');
  assert.equal(can2Failed.isLive, false);
  assert.equal(can2Failed.formattedValue, '—');
  assert.match(can2Failed.detailText, /PCAN adapter unplugged/);

  // 8. Missing channel after project change
  const missingChannelReading = evaluateDashboardCardReading(cardCan2, {
    ...baseCtx,
    channels: sampleChannelsB,
  });
  assert.equal(missingChannelReading.status, 'channel_missing');
  assert.equal(missingChannelReading.isLive, false);
  assert.equal(missingChannelReading.formattedValue, '—');

  // 9. Derived signal is live while both operands are fresh, and goes stale when one operand goes stale
  assert.equal(evaluateDashboardCardReading(cardDerived, baseCtx).status, 'live');
  const oneOperandStale = new Map(activeTracker);
  oneOperandStale.set(cardCan2.key, { ...activeTracker.get(cardCan2.key), lastSeenMonoMs: 2000 });
  const derivedStale = evaluateDashboardCardReading(cardDerived, {
    ...baseCtx,
    activeTracker: oneOperandStale,
  });
  assert.equal(derivedStale.status, 'stale');
  assert.equal(derivedStale.isLive, false);
});

test('high-rate buffer updates keep sparklines bounded and short-circuit identical snapshots', async () => {
  const {
    evaluateDashboardReadings,
    areDashboardReadingsEqual,
    DASHBOARD_REFRESH_INTERVAL_MS,
    SPARKLINE_SAMPLE_LIMIT,
  } = await loadTsModule('src/utils/liveSignalDashboard.ts');

  assert.ok(DASHBOARD_REFRESH_INTERVAL_MS >= 100, 'refresh interval must be bounded to <= 10 Hz');

  const highRatePoints = [];
  for (let i = 0; i < 3600; i++) {
    highRatePoints.push({ t: i * 0.002, v: Math.sin(i / 50) * 1000 });
  }
  const key = 'CAN1.Inverter_Status.MotorRPM';
  const cards = [
    { key, channel: 'CAN1', message: 'Inverter_Status', signal: 'MotorRPM', unit: 'rpm' },
  ];
  const ctx = {
    signalBuffers: new Map([[key, highRatePoints]]),
    activeTracker: new Map([
      [key, { key, channel: 'CAN1', message: 'Inverter_Status', signal: 'MotorRPM', unit: 'rpm', lastSeenMonoMs: 5000 }],
    ]),
    channels: sampleChannelsA,
    status: {
      running: true,
      recording: false,
      replaying: false,
      channels: {
        CAN1: { id: 'CAN1', status: 'connected', bus_load_pct: 40, fps: 1000, rx_count: 3600, tx_count: 0, error_count: 0 },
      },
    },
    wsConnected: true,
    nowMonoMs: 5050,
  };

  const snap1 = evaluateDashboardReadings(cards, ctx);
  const snap2 = evaluateDashboardReadings(cards, ctx);
  assert.equal(snap1[0].sparkline.length, SPARKLINE_SAMPLE_LIMIT);
  assert.equal(areDashboardReadingsEqual(snap1, snap2), true);

  // Mutating latest sample changes snapshot equality
  highRatePoints.push({ t: 7.5, v: 9999 });
  const snap3 = evaluateDashboardReadings(cards, ctx);
  assert.equal(areDashboardReadingsEqual(snap1, snap3), false);
});

test('Pulse navigation and LiveSignalDashboard render discoverable entry, cards, zero/stale/stopped/disconnected states and keyboard controls', async () => {
  const { PulseSidebar } = await loadTsModule('src/components/PulseSidebar.tsx');
  const { PulseHeader } = await loadTsModule('src/components/PulseHeader.tsx');
  const { LiveSignalDashboard } = await loadTsModule('src/components/LiveSignalDashboard.tsx');

  const sidebarHtml = renderToStaticMarkup(
    React.createElement(PulseSidebar, {
      collapsed: false,
      onToggleCollapsed: () => {},
      theme: 'dark',
      onToggleTheme: () => {},
      status: {
        running: true,
        recording: false,
        replaying: false,
        channels: {},
        platform_capabilities: {
          platform: 'macos',
          scripts: { available: true, reason: null },
          ets2: { available: true, reason: null },
        },
      },
      activeTab: 'dashboard',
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
      dbcCount: 2,
    })
  );
  assert.match(sidebarHtml, /id="tab-dashboard"[^>]*aria-current="page"/);
  assert.match(sidebarHtml, /Signal Dashboard/);
  assert.match(sidebarHtml, /⌘6/);

  const headerHtml = renderToStaticMarkup(
    React.createElement(PulseHeader, {
      activeTab: 'dashboard',
      status: {
        running: true,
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
  assert.match(headerHtml, /<h1 class="pulse-header-title">Signal Dashboard<\/h1>/);

  const now = performance.now();
  const buffersRef = {
    current: new Map([
      ['CAN1.Inverter_Status.MotorRPM', [{ t: 1, v: 0 }]],
      ['CAN2.EEC1.EngineSpeed', [{ t: 1, v: 1850 }]],
    ]),
  };
  const trackerRef = {
    current: new Map([
      [
        'CAN1.Inverter_Status.MotorRPM',
        {
          key: 'CAN1.Inverter_Status.MotorRPM',
          channel: 'CAN1',
          message: 'Inverter_Status',
          signal: 'MotorRPM',
          unit: 'rpm',
          lastSeenMonoMs: now,
        },
      ],
      [
        'CAN2.EEC1.EngineSpeed',
        {
          key: 'CAN2.EEC1.EngineSpeed',
          channel: 'CAN2',
          message: 'EEC1',
          signal: 'EngineSpeed',
          unit: 'rpm',
          lastSeenMonoMs: now - 12000,
        },
      ],
    ]),
  };

  const initialLayout = {
    version: 1,
    density: 'standard',
    cards: [
      {
        key: 'CAN1.Inverter_Status.MotorRPM',
        channel: 'CAN1',
        message: 'Inverter_Status',
        signal: 'MotorRPM',
        unit: 'rpm',
        customLabel: 'Traction Motor',
      },
      {
        key: 'CAN2.EEC1.EngineSpeed',
        channel: 'CAN2',
        message: 'EEC1',
        signal: 'EngineSpeed',
        unit: 'rpm',
      },
    ],
  };

  const runningStatus = {
    running: true,
    recording: false,
    replaying: false,
    channels: {
      CAN1: { id: 'CAN1', status: 'connected', bus_load_pct: 12, fps: 50, rx_count: 10, tx_count: 0, error_count: 0 },
      CAN2: { id: 'CAN2', status: 'connected', bus_load_pct: 8, fps: 20, rx_count: 10, tx_count: 0, error_count: 0 },
    },
  };

  // Live + Stale cards rendered with source identity, unit, zero value, and keyboard controls
  const liveHtml = renderToStaticMarkup(
    React.createElement(LiveSignalDashboard, {
      signalBuffersRef: buffersRef,
      activeSignalsTrackerRef: trackerRef,
      availableSignals: [],
      channels: sampleChannelsA,
      dbcDetails: sampleDbcDetails,
      status: runningStatus,
      wsConnected: true,
      initialLayout,
      storage: createMemoryStorage(),
    })
  );
  assert.match(liveHtml, /Traction Motor/);
  assert.match(liveHtml, /Inverter_Status/);
  assert.match(liveHtml, /data-card-status="live"/);
  assert.match(liveHtml, /data-card-status="stale"/);
  assert.match(liveHtml, />0<\/span>/);
  assert.match(liveHtml, />rpm<\/span>/);
  assert.match(liveHtml, /aria-label="Move Traction Motor earlier"/);
  assert.match(liveHtml, /aria-label="Move Traction Motor later"/);
  assert.match(liveHtml, /aria-label="Remove Traction Motor"/);
  assert.match(liveHtml, /aria-label="Rename Traction Motor"/);

  // Disconnected state renders disconnect banner and suppresses live state
  const disconnectedHtml = renderToStaticMarkup(
    React.createElement(LiveSignalDashboard, {
      signalBuffersRef: buffersRef,
      activeSignalsTrackerRef: trackerRef,
      availableSignals: [],
      channels: sampleChannelsA,
      dbcDetails: sampleDbcDetails,
      status: runningStatus,
      wsConnected: false,
      initialLayout,
      storage: createMemoryStorage(),
    })
  );
  assert.match(disconnectedHtml, /id="lsd-disconnected-banner"/);
  assert.match(disconnectedHtml, /data-card-status="disconnected"/);
  assert.doesNotMatch(disconnectedHtml, /data-card-status="live"/);

  // Stopped state renders stopped banner and suppresses live state
  const stoppedHtml = renderToStaticMarkup(
    React.createElement(LiveSignalDashboard, {
      signalBuffersRef: buffersRef,
      activeSignalsTrackerRef: trackerRef,
      availableSignals: [],
      channels: sampleChannelsA,
      dbcDetails: sampleDbcDetails,
      status: { ...runningStatus, running: false, replaying: false },
      wsConnected: true,
      initialLayout,
      storage: createMemoryStorage(),
    })
  );
  assert.match(stoppedHtml, /id="lsd-stopped-banner"/);
  assert.match(stoppedHtml, /data-card-status="stopped"/);
  assert.doesNotMatch(stoppedHtml, /data-card-status="live"/);

  // Empty state renders onboarding CTA and opens catalog picker
  const emptyHtml = renderToStaticMarkup(
    React.createElement(LiveSignalDashboard, {
      signalBuffersRef: { current: new Map() },
      activeSignalsTrackerRef: { current: new Map() },
      availableSignals: [],
      channels: sampleChannelsA,
      dbcDetails: sampleDbcDetails,
      status: runningStatus,
      wsConnected: true,
      initialLayout: { version: 1, density: 'standard', cards: [] },
      storage: createMemoryStorage(),
    })
  );
  assert.match(emptyHtml, /id="lsd-empty-state"/);
  assert.match(emptyHtml, /id="dashboard-signal-picker"/);
  assert.match(emptyHtml, /id="btn-lsd-quick-add"/);
});
