import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const FRONTEND_DIR = resolve(__dirname, '..');

const compiledCache = new Map();

async function loadTsModule(entryRelPath) {
  if (compiledCache.has(entryRelPath)) return compiledCache.get(entryRelPath);

  const res = await esbuild.build({
    absWorkingDir: FRONTEND_DIR,
    entryPoints: [entryRelPath],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    external: ['react', 'react-dom', 'react/jsx-runtime'],
  });

  const pkgUrl = (rel) => pathToFileURL(resolve(FRONTEND_DIR, 'node_modules', rel)).href;
  const code = res.outputFiles[0].text
    .replace(/from\s*["']react\/jsx-runtime["']/g, `from "${pkgUrl('react/jsx-runtime.js')}"`)
    .replace(/from\s*["']react-dom["']/g, `from "${pkgUrl('react-dom/index.js')}"`)
    .replace(/from\s*["']react["']/g, `from "${pkgUrl('react/index.js')}"`);

  const mod = await import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);
  compiledCache.set(entryRelPath, mod);
  return mod;
}

let nextSeq = 1;
function makeFrame({
  channel = 'CAN1',
  direction = 'Rx',
  arbitration_id = 0x110,
  id_hex = '0x110',
  message_name = 'Inverter_Status',
  rel_time = 1.0,
  timestamp = 1700000001.0,
  is_remote = false,
  is_error = false,
  signals = {},
} = {}) {
  return {
    seq: nextSeq++,
    timestamp,
    rel_time,
    dt: 0.02,
    channel,
    direction,
    arbitration_id,
    id_hex,
    frame_type: is_error ? 'ERR' : is_remote ? 'RTR' : 'Std',
    is_extended: false,
    is_fd: false,
    is_remote,
    is_error,
    dlc: 8,
    data_hex: '00 00 00 00 00 00 00 00',
    data_ascii: '........',
    message_name,
    sender: 'ECU',
    signals,
    j1939: null,
  };
}

const CHANNELS = {
  CAN1: {
    id: 'CAN1',
    enabled: true,
    interface: 'virtual',
    hardware_channel: 'vcan_bus_1',
    bitrate: 500000,
    fd: false,
    data_bitrate: 2000000,
    protocol_hint: 'can',
    dbc_ids: ['dbc_ev'],
    simulator_profile: 'none',
  },
  CAN2: {
    id: 'CAN2',
    enabled: true,
    interface: 'pcan',
    hardware_channel: 'PCAN_USBBUS1',
    bitrate: 500000,
    fd: false,
    data_bitrate: 2000000,
    protocol_hint: 'can',
    dbc_ids: ['dbc_ev'],
    simulator_profile: 'none',
  },
  CAN3: {
    id: 'CAN3',
    enabled: true,
    interface: 'udp_multicast',
    hardware_channel: '239.74.163.2',
    bitrate: 500000,
    fd: false,
    data_bitrate: 2000000,
    protocol_hint: 'can',
    dbc_ids: ['dbc_ev'],
    simulator_profile: 'none',
  },
};

const SAMPLE_DBC_DETAILS = {
  dbc_ev: {
    dbc_id: 'dbc_ev',
    filename: 'powertrain_ev.dbc',
    version: '1.0',
    comment: '',
    attributes: {},
    nodes: [],
    value_tables: [],
    messages: [
      {
        frame_id: 0x110,
        id_hex: '0x110',
        name: 'Inverter_Status',
        dlc: 8,
        is_extended: false,
        is_fd: false,
        protocol: 'CAN',
        pgn: null,
        pgn_hex: null,
        senders: ['INV'],
        cycle_time: 20,
        comment: '',
        attributes: {},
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
            maximum: 10000,
            unit: 'rpm',
            receivers: [],
            is_multiplexer: false,
            multiplexer_ids: null,
            multiplexer_signal: null,
            spn: null,
            choices: null,
            comment: '',
          },
        ],
        bit_matrix: { num_bytes: 8, total_bytes: 8, cells: [], signals: [] },
      },
    ],
  },
};

test('shouldCountFrameForActiveCatalog enforces snapshot, stopped state, physical TX, unknown TX channel, and concurrent live+replay rules', async () => {
  const { shouldCountFrameForActiveCatalog } = await loadTsModule('src/utils/activeSignalCatalog.ts');

  const rxPhys = makeFrame({ channel: 'CAN2', direction: 'Rx' });
  const txPhys = makeFrame({ channel: 'CAN2', direction: 'Tx' });
  const txVirt = makeFrame({ channel: 'CAN1', direction: 'Tx' });
  const txBridge = makeFrame({ channel: 'CAN3', direction: 'Tx' });
  const txUnknownChannel = makeFrame({ channel: 'CAN9', direction: 'Tx' });
  const rxUnknownChannel = makeFrame({ channel: 'CAN9', direction: 'Rx' });

  // Historical WebSocket snapshots, error frames, and remote (RTR) frames are always excluded
  assert.equal(
    shouldCountFrameForActiveCatalog(rxPhys, {
      packetType: 'snapshot',
      running: true,
      replaying: false,
      channels: CHANNELS,
    }),
    false
  );
  assert.equal(
    shouldCountFrameForActiveCatalog(makeFrame({ is_error: true }), {
      packetType: 'frames',
      running: true,
      replaying: false,
      channels: CHANNELS,
    }),
    false
  );
  assert.equal(
    shouldCountFrameForActiveCatalog(makeFrame({ is_remote: true }), {
      packetType: 'frames',
      running: true,
      replaying: false,
      channels: CHANNELS,
    }),
    false
  );

  // When both measurement and replay are stopped (ctx.running === false && !ctx.replaying), ignore trailing packets
  assert.equal(
    shouldCountFrameForActiveCatalog(rxPhys, {
      packetType: 'frames',
      running: false,
      replaying: false,
      channels: CHANNELS,
    }),
    false
  );

  // Live measurement (running: true, replaying: false):
  // - Rx counts on physical, virtual, and even before channel metadata arrives
  // - Virtual & UDP bridge Tx count
  // - Physical Tx is rejected (driver submission != confirmed bus activity)
  // - Unknown TX channel (e.g. before channel metadata arrives) is rejected safely
  const liveCtx = { packetType: 'frames', running: true, replaying: false, channels: CHANNELS };
  assert.equal(shouldCountFrameForActiveCatalog(rxPhys, liveCtx), true);
  assert.equal(shouldCountFrameForActiveCatalog(rxUnknownChannel, liveCtx), true);
  assert.equal(shouldCountFrameForActiveCatalog(txVirt, liveCtx), true);
  assert.equal(shouldCountFrameForActiveCatalog(txBridge, liveCtx), true);
  assert.equal(shouldCountFrameForActiveCatalog(txPhys, liveCtx), false);
  assert.equal(shouldCountFrameForActiveCatalog(txUnknownChannel, liveCtx), false);
  assert.equal(
    shouldCountFrameForActiveCatalog(txPhys, {
      packetType: 'frames',
      running: true,
      replaying: false,
      channels: {},
    }),
    false
  );

  // Offline replay while measurement is stopped (running: false, replaying: true):
  // Both logged Rx and logged Tx frames count regardless of channel interface or metadata timing
  const offlineReplayCtx = {
    packetType: 'frames',
    running: false,
    replaying: true,
    channels: CHANNELS,
  };
  assert.equal(shouldCountFrameForActiveCatalog(rxPhys, offlineReplayCtx), true);
  assert.equal(shouldCountFrameForActiveCatalog(txPhys, offlineReplayCtx), true);
  assert.equal(
    shouldCountFrameForActiveCatalog(txUnknownChannel, {
      packetType: 'frames',
      running: false,
      replaying: true,
      channels: {},
    }),
    true
  );

  // Concurrent live measurement + replay (running: true, replaying: true):
  // Physical TX and unknown-channel TX must still be rejected so live physical TX submissions
  // are not misclassified as active bus traffic based on global replay state
  const concurrentCtx = {
    packetType: 'frames',
    running: true,
    replaying: true,
    channels: CHANNELS,
  };
  assert.equal(shouldCountFrameForActiveCatalog(rxPhys, concurrentCtx), true);
  assert.equal(shouldCountFrameForActiveCatalog(txVirt, concurrentCtx), true);
  assert.equal(shouldCountFrameForActiveCatalog(txPhys, concurrentCtx), false);
  assert.equal(shouldCountFrameForActiveCatalog(txUnknownChannel, concurrentCtx), false);
});

test('ingestActiveSignalsFromBatch, pruneExpiredActiveSignals, snapshotActiveCatalogSignals, and filterActiveCatalogSignals handle 5s window, unchanged zero, channel/message keys, expiry, and reappearance', async () => {
  const {
    ACTIVE_SIGNAL_WINDOW_MS,
    ingestActiveSignalsFromBatch,
    pruneExpiredActiveSignals,
    snapshotActiveCatalogSignals,
    filterActiveCatalogSignals,
  } = await loadTsModule('src/utils/activeSignalCatalog.ts');

  assert.equal(ACTIVE_SIGNAL_WINDOW_MS, 5000);
  const tracker = new Map();
  const ctx = { packetType: 'frames', running: true, replaying: false, channels: CHANNELS };

  // Non-numeric / non-finite values and unconfirmed physical TX do not enter tracker
  assert.equal(
    ingestActiveSignalsFromBatch(
      tracker,
      [
        makeFrame({
          channel: 'CAN1',
          direction: 'Rx',
          signals: {
            GearLabel: { raw: 'DRIVE', value: 'DRIVE', unit: '' },
            BadNaN: { raw: 0, value: Number.NaN, unit: '' },
            BadInf: { raw: 0, value: Number.NEGATIVE_INFINITY, unit: '' },
          },
        }),
        makeFrame({
          channel: 'CAN2',
          direction: 'Tx',
          signals: { TorqueRequestNm: { raw: 40, value: 40, unit: 'Nm' } },
        }),
      ],
      1000,
      ctx
    ),
    false
  );
  assert.equal(tracker.size, 0);

  // Fresh numeric values (including unchanged zero) across distinct channels and messages
  const added = ingestActiveSignalsFromBatch(
    tracker,
    [
      makeFrame({
        channel: 'CAN1',
        direction: 'Rx',
        message_name: 'Inverter_Status',
        signals: { MotorRPM: { raw: 0, value: 0, unit: 'rpm' } },
      }),
      makeFrame({
        channel: 'CAN1',
        direction: 'Rx',
        message_name: 'Rear_Inverter',
        signals: { MotorRPM: { raw: 0, value: 0, unit: 'rpm' } },
      }),
      makeFrame({
        channel: 'CAN2',
        direction: 'Rx',
        message_name: 'Inverter_Status',
        signals: { MotorRPM: { raw: 750, value: 750, unit: 'rpm' } },
      }),
      makeFrame({
        channel: 'CAN1',
        direction: 'Rx',
        message_name: null,
        id_hex: '0x7DF',
        signals: { RawDiagZero: { raw: 0, value: 0, unit: '' } },
      }),
    ],
    2000,
    ctx
  );
  assert.equal(added, true);
  assert.deepEqual(
    snapshotActiveCatalogSignals(tracker).map((s) => s.key),
    [
      'CAN1.0x7DF.RawDiagZero',
      'CAN1.Inverter_Status.MotorRPM',
      'CAN1.Rear_Inverter.MotorRPM',
      'CAN2.Inverter_Status.MotorRPM',
    ]
  );

  // Search filtering matches channel, message, signal, unit, or full key
  assert.deepEqual(
    filterActiveCatalogSignals(snapshotActiveCatalogSignals(tracker), 'CAN2').map((s) => s.key),
    ['CAN2.Inverter_Status.MotorRPM']
  );
  assert.deepEqual(
    filterActiveCatalogSignals(snapshotActiveCatalogSignals(tracker), 'Rear_Inverter').map(
      (s) => s.key
    ),
    ['CAN1.Rear_Inverter.MotorRPM']
  );

  // Repeated unchanged 0 at t=5500ms refreshes lastSeenMonoMs without triggering membership churn
  const refreshedZero = ingestActiveSignalsFromBatch(
    tracker,
    [
      makeFrame({
        channel: 'CAN1',
        direction: 'Rx',
        message_name: 'Inverter_Status',
        signals: { MotorRPM: { raw: 0, value: 0, unit: 'rpm' } },
      }),
    ],
    5500,
    ctx
  );
  assert.equal(refreshedZero, false);

  // At t=7000ms (exact 5000ms boundary for t=2000ms entries), nothing expires yet (> windowMs)
  assert.equal(pruneExpiredActiveSignals(tracker, 7000, ACTIVE_SIGNAL_WINDOW_MS), false);
  assert.equal(tracker.size, 4);

  // At t=7001ms, the unrefreshed t=2000ms signals expire while the refreshed zero signal remains active
  assert.equal(pruneExpiredActiveSignals(tracker, 7001, ACTIVE_SIGNAL_WINDOW_MS), true);
  assert.deepEqual(
    snapshotActiveCatalogSignals(tracker).map((s) => s.key),
    ['CAN1.Inverter_Status.MotorRPM']
  );

  // At t=10501ms (>5s after 5500ms), the remaining signal expires too
  assert.equal(pruneExpiredActiveSignals(tracker, 10501, ACTIVE_SIGNAL_WINDOW_MS), true);
  assert.deepEqual(snapshotActiveCatalogSignals(tracker), []);

  // Reappears cleanly when new traffic arrives later
  assert.equal(
    ingestActiveSignalsFromBatch(
      tracker,
      [
        makeFrame({
          channel: 'CAN2',
          direction: 'Rx',
          message_name: 'Inverter_Status',
          signals: { MotorRPM: { raw: 1200, value: 1200, unit: 'rpm' } },
        }),
      ],
      12000,
      ctx
    ),
    true
  );
  assert.deepEqual(
    snapshotActiveCatalogSignals(tracker).map((s) => s.key),
    ['CAN2.Inverter_Status.MotorRPM']
  );
});

test('GraphicsWindow SSR render: bound DBC without active traffic renders 0 catalog entries while preserving existing plotted signals and active "+ Plot" / "Plotted" states', async () => {
  const { GraphicsWindow } = await loadTsModule('src/components/GraphicsWindow.tsx');

  const preservedSelection = [
    {
      key: 'CAN1.Inverter_Status.MotorRPM',
      label: 'CAN1 · MotorRPM',
      unit: 'rpm',
      color: '#38bdf8',
      axis: 'Y1',
      pane: 1,
      visible: true,
    },
  ];

  // 1) DBC loaded & bound, 0 active signals -> Signal Catalog (0), empty state shown, Active Plots (1) preserved
  const idleHtml = renderToStaticMarkup(
    React.createElement(GraphicsWindow, {
      signalBuffersRef: { current: new Map() },
      availableSignals: [],
      dbcDetails: SAMPLE_DBC_DETAILS,
      channels: CHANNELS,
      status: { running: true, recording: false, replaying: false, channels: {} },
      wsConnected: true,
      selectedSignals: preservedSelection,
      onToggleSignal: () => {},
      onChangeAxis: () => {},
      onChangeColor: () => {},
      onToggleVisible: () => {},
      onChangeYBounds: () => {},
    })
  );

  assert.match(idleHtml, /Signal Catalog \(0\)/);
  assert.match(idleHtml, /id="graphics-catalog-empty-state"/);
  assert.match(idleHtml, /Active Plots \(1\)/);
  assert.match(idleHtml, /CAN1 · MotorRPM/);
  assert.doesNotMatch(idleHtml, /btn-toggle-plot-/);

  // 2) Active signals present across CAN1 & CAN2 -> catalog lists only active items with channel/message labels and Plotted / + Plot buttons
  const activeHtml = renderToStaticMarkup(
    React.createElement(GraphicsWindow, {
      signalBuffersRef: { current: new Map() },
      availableSignals: [
        {
          key: 'CAN1.Inverter_Status.MotorRPM',
          channel: 'CAN1',
          message: 'Inverter_Status',
          signal: 'MotorRPM',
          unit: 'rpm',
        },
        {
          key: 'CAN2.Inverter_Status.MotorRPM',
          channel: 'CAN2',
          message: 'Inverter_Status',
          signal: 'MotorRPM',
          unit: 'rpm',
        },
      ],
      dbcDetails: SAMPLE_DBC_DETAILS,
      channels: CHANNELS,
      status: { running: true, recording: false, replaying: false, channels: {} },
      wsConnected: true,
      selectedSignals: preservedSelection,
      onToggleSignal: () => {},
      onChangeAxis: () => {},
      onChangeColor: () => {},
      onToggleVisible: () => {},
      onChangeYBounds: () => {},
    })
  );

  assert.match(activeHtml, /Signal Catalog \(2\)/);
  assert.match(activeHtml, /id="btn-toggle-plot-CAN1-Inverter_Status-MotorRPM"[^>]*>Plotted</);
  assert.match(activeHtml, /id="btn-toggle-plot-CAN2-Inverter_Status-MotorRPM"[^>]*>\+ Plot</);
});
