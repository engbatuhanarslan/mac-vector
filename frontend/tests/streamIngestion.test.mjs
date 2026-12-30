import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTsModule } from './loadTsModule.mjs';

const {
  MAX_SCROLL_BUFFER,
  MAX_SIGNAL_SAMPLES,
  parseStreamWsPacket,
  areEngineStatusesEqual,
  hasVisibleLimitStateChanged,
  appendScrollFramesBuffer,
  computeChangedByteMask,
  updateOverwriteMapBatch,
  ingestFrameBatchSignals,
} = await loadTsModule('src/utils/streamIngestion.ts');

const { vssPlot, appendMappedFrame, appendMappedFramesBatch } = await loadTsModule(
  'src/components/vssPlot.ts'
);
const { computeDerivedSeriesFromBuffers } = await loadTsModule('src/utils/derivedSignals.ts');
const { evaluateSignalLimits } = await loadTsModule('src/utils/signalLimits.ts');
const { ingestActiveSignalsFromBatch } = await loadTsModule('src/utils/activeSignalCatalog.ts');

function makeFrame(overrides = {}) {
  const seq = overrides.seq ?? 1;
  const rel = overrides.rel_time ?? seq * 0.004;
  return {
    seq,
    timestamp: overrides.timestamp ?? 1730000000 + rel,
    rel_time: rel,
    dt: overrides.dt ?? 0.004,
    channel: overrides.channel ?? 'CAN1',
    direction: overrides.direction ?? 'Rx',
    arbitration_id: overrides.arbitration_id ?? 0x100,
    id_hex: overrides.id_hex ?? '0x100',
    frame_type: overrides.frame_type ?? 'Std',
    is_extended: overrides.is_extended ?? false,
    is_fd: overrides.is_fd ?? false,
    is_remote: overrides.is_remote ?? false,
    is_error: overrides.is_error ?? false,
    dlc: overrides.dlc ?? 8,
    data_hex: overrides.data_hex ?? '01 02 03 04 05 06 07 08',
    data_ascii: overrides.data_ascii ?? '........',
    message_name: overrides.message_name !== undefined ? overrides.message_name : 'Inverter_Status',
    sender: overrides.sender !== undefined ? overrides.sender : 'INV',
    signals:
      overrides.signals ?? {
        MotorRPM: { raw: 1500, value: 1500, unit: 'rpm', label: null, spn: null },
        MotorTemp: { raw: 55, value: 55, unit: 'C', label: null, spn: null },
      },
    j1939: overrides.j1939 ?? null,
  };
}

function makeStats(overrides = {}) {
  return {
    running: true,
    recording: false,
    recording_file: null,
    recording_frames: 0,
    replaying: false,
    replay_file: null,
    replay_progress: '',
    channels: {
      CAN1: {
        id: 'CAN1',
        status: 'connected',
        error_message: null,
        bus_warning: null,
        last_tx_error: null,
        bus_load_pct: 22.5,
        fps: 2500,
        rx_count: 1000,
        tx_count: 0,
        tx_attempt_count: 0,
        tx_failed_count: 0,
        error_count: 0,
      },
    },
    ...overrides,
  };
}

test('parseStreamWsPacket validates Rust serde_json snapshot/frame_batch envelopes and safely ignores malformed packets', () => {
  const validSnapshot = parseStreamWsPacket(
    JSON.stringify({
      type: 'snapshot',
      server_time: 1730000001.25,
      stats: makeStats(),
      frames: [makeFrame({ seq: 1 })],
    })
  );
  assert.ok(validSnapshot);
  assert.equal(validSnapshot.type, 'snapshot');
  assert.equal(validSnapshot.frames.length, 1);
  assert.equal(validSnapshot.stats?.running, true);

  const emptyBatch = parseStreamWsPacket(
    JSON.stringify({
      type: 'frame_batch',
      server_time: 1730000001.28,
      stats: makeStats({ running: false }),
      frames: [],
    })
  );
  assert.ok(emptyBatch);
  assert.equal(emptyBatch.type, 'frame_batch');
  assert.equal(emptyBatch.frames.length, 0);

  // Mixed valid + malformed frames filters out malformed items safely
  const mixedBatch = parseStreamWsPacket(
    JSON.stringify({
      type: 'frame_batch',
      stats: makeStats(),
      frames: [makeFrame({ seq: 2 }), null, { bad: true }, makeFrame({ seq: 3 })],
    })
  );
  assert.ok(mixedBatch);
  assert.deepEqual(
    mixedBatch.frames.map((f) => f.seq),
    [2, 3]
  );

  // Malformed payloads are ignored cleanly
  const invalidPayloads = [
    '',
    null,
    undefined,
    123,
    '{not json',
    'null',
    '[]',
    JSON.stringify({ type: 'unknown', frames: [] }),
    JSON.stringify({ type: 'frame_batch', stats: { running: true }, frames: [] }),
    JSON.stringify({ type: 'frame_batch', stats: makeStats(), frames: 'oops' }),
  ];
  for (const raw of invalidPayloads) {
    assert.equal(parseStreamWsPacket(raw), null);
  }
});

test('areEngineStatusesEqual skips redundant React state churn on identical idle/empty batches', () => {
  const a = makeStats();
  const b = makeStats();
  assert.equal(areEngineStatusesEqual(a, b), true);

  const rxChanged = makeStats({
    channels: {
      CAN1: { ...a.channels.CAN1, rx_count: 1001 },
    },
  });
  assert.equal(areEngineStatusesEqual(a, rxChanged), false);

  const runningChanged = makeStats({ running: false });
  assert.equal(areEngineStatusesEqual(a, runningChanged), false);

  const recErrChanged = makeStats({ recording_error: 'disk full' });
  assert.equal(areEngineStatusesEqual(a, recErrChanged), false);

  const extraChannel = makeStats({
    channels: {
      ...a.channels,
      CAN2: { ...a.channels.CAN1, id: 'CAN2' },
    },
  });
  assert.equal(areEngineStatusesEqual(a, extraChannel), false);
});

test('appendScrollFramesBuffer preserves exact bounded FIFO semantics with single allocation', () => {
  const empty = [];
  const f1 = makeFrame({ seq: 1 });
  const f2 = makeFrame({ seq: 2 });
  const f3 = makeFrame({ seq: 3 });
  const f4 = makeFrame({ seq: 4 });
  const f5 = makeFrame({ seq: 5 });

  // Empty incoming preserves reference identity
  const existing = [f1, f2];
  assert.equal(appendScrollFramesBuffer(existing, [], 3), existing);

  // Under capacity
  assert.deepEqual(appendScrollFramesBuffer(empty, [f1, f2], 4), [f1, f2]);

  // Crossing capacity
  assert.deepEqual(appendScrollFramesBuffer([f1, f2, f3], [f4, f5], 4), [f2, f3, f4, f5]);

  // Incoming >= capacity drops prev completely
  assert.deepEqual(appendScrollFramesBuffer([f1], [f2, f3, f4, f5], 3), [f3, f4, f5]);
  assert.equal(MAX_SCROLL_BUFFER, 3000);
});

test('computeChangedByteMask matches regex split byte diff across edge cases', () => {
  const refDiff = (prevHex, currHex) => {
    const prevBytes = prevHex.trim() ? prevHex.trim().split(/\s+/) : [];
    const currBytes = currHex.trim() ? currHex.trim().split(/\s+/) : [];
    return currBytes.map((b, idx) => prevBytes[idx] !== b);
  };

  const pairs = [
    ['', ''],
    ['   ', '   '],
    ['', '0A 1B'],
    ['0A 1B', ''],
    ['0A 1B 2C 3D 4E 5F 60 71', '0A 1B 2C 3D 4E 5F 60 71'],
    ['0A 1B 2C 3D 4E 5F 60 71', '0A FF 2C 3D 00 5F 60 72'],
    ['01 02', '01 02 03 04'],
    ['01 02 03 04', '01 FF'],
    ['  01   02\t03  ', '01 02 04'],
  ];

  for (const [prevHex, currHex] of pairs) {
    assert.deepEqual(computeChangedByteMask(prevHex, currHex), refDiff(prevHex, currHex));
  }
});

test('updateOverwriteMapBatch matches per-frame semantics, keeps channels/directions distinct, and never mutates prev entries', () => {
  const initialFrame = makeFrame({
    seq: 1,
    timestamp: 100.0,
    rel_time: 0.0,
    channel: 'CAN1',
    direction: 'Rx',
    id_hex: '0x100',
    data_hex: '01 02 03 04',
  });
  const map1 = updateOverwriteMapBatch(new Map(), [initialFrame]);
  const prevEntry = map1.get('CAN1:Rx:0x100');
  assert.ok(prevEntry);
  assert.equal(prevEntry.count, 1);
  assert.deepEqual(prevEntry.changedByteMask, []);

  // Second batch has 3 updates to same key + same ID on CAN2 + J1939 PGN frame
  const f2 = makeFrame({
    seq: 2,
    timestamp: 100.01,
    rel_time: 0.01,
    channel: 'CAN1',
    direction: 'Rx',
    id_hex: '0x100',
    data_hex: '01 FF 03 04',
  });
  const f3 = makeFrame({
    seq: 3,
    timestamp: 100.03,
    rel_time: 0.03,
    channel: 'CAN1',
    direction: 'Rx',
    id_hex: '0x100',
    data_hex: '01 FF 99 04',
  });
  const f4 = makeFrame({
    seq: 4,
    timestamp: 100.05,
    rel_time: 0.05,
    channel: 'CAN2',
    direction: 'Rx',
    id_hex: '0x100',
    data_hex: 'AA BB',
  });
  const j1939A = makeFrame({
    seq: 5,
    timestamp: 100.05,
    rel_time: 0.05,
    channel: 'CAN2',
    direction: 'Rx',
    id_hex: '0x0CF00400',
    data_hex: '10 20',
    j1939: { pgn: 61444, sa: 0 },
  });
  const j1939B = makeFrame({
    seq: 6,
    timestamp: 100.07,
    rel_time: 0.07,
    channel: 'CAN2',
    direction: 'Rx',
    id_hex: '0x0CF00400',
    data_hex: '10 21',
    j1939: { pgn: 61444, sa: 0 },
  });

  const map2 = updateOverwriteMapBatch(map1, [f2, f3, f4, j1939A, j1939B]);

  // Previous entry was NOT mutated
  assert.equal(prevEntry.count, 1);
  assert.equal(prevEntry.frame.seq, 1);

  // CAN1:Rx:0x100 received 2 frames: delta 10ms then 20ms -> avg = 10*0.75 + 20*0.25 = 12.5ms
  const updatedCan1 = map2.get('CAN1:Rx:0x100');
  assert.equal(updatedCan1.count, 3);
  assert.equal(updatedCan1.frame.seq, 3);
  assert.ok(Math.abs(updatedCan1.lastCycleMs - 20) < 1e-6);
  assert.ok(Math.abs(updatedCan1.avgCycleMs - 12.5) < 1e-6);
  assert.ok(Math.abs(updatedCan1.minCycleMs - 10) < 1e-6);
  assert.ok(Math.abs(updatedCan1.maxCycleMs - 20) < 1e-6);
  // Final mask compares f3 ('01 FF 99 04') vs f2 ('01 FF 03 04')
  assert.deepEqual(updatedCan1.changedByteMask, [false, false, true, false]);

  // Equal ID on CAN2 stays distinct with brand-new empty mask
  const can2Entry = map2.get('CAN2:Rx:0x100');
  assert.equal(can2Entry.count, 1);
  assert.deepEqual(can2Entry.changedByteMask, []);

  // Brand-new J1939 key with 2 frames in one batch computes diff between frame 2 and frame 1
  const jEntry = map2.get('CAN2:Rx:PGN_61444_SA_0');
  assert.equal(jEntry.count, 2);
  assert.deepEqual(jEntry.changedByteMask, [false, true]);
});

test('ingestFrameBatchSignals trims once per batch, preserves VSS mapped plots, derived rollover alarms, and skips unmonitored work', () => {
  const signalBuffers = new Map();
  const limit = 10;

  const vssRow = {
    dbc_message: 'EEC1',
    dbc_signal: 'EngineSpeed',
    source_unit: 'rpm',
    vss_path: 'Vehicle.Powertrain.CombustionEngine.Speed',
  };
  const vssNode = { path: vssRow.vss_path, datatype: 'float', unit: 'rpm' };
  const plot = vssPlot('CAN2', vssRow, vssNode);
  const mappedPlots = new Map([[plot.key, plot]]);

  const powerDef = {
    id: 'derived_power',
    key: 'MATH.PackPower_1',
    name: 'PackPower',
    operandAKey: 'CAN1.BMS_Pack.Voltage',
    operator: '*',
    operandBKey: 'CAN1.BMS_Pack.Current',
    unit: 'W',
    maxTimeSkewSec: 2.0,
  };

  // Pre-fill 10 samples at t = 0..9 with V = 100, I = 29 (2900 W)
  const preV = [];
  const preI = [];
  for (let t = 0; t < limit; t++) {
    preV.push({ t, v: 100 });
    preI.push({ t, v: 29 });
  }
  signalBuffers.set(powerDef.operandAKey, preV);
  signalBuffers.set(powerDef.operandBKey, preI);
  signalBuffers.set(
    powerDef.key,
    computeDerivedSeriesFromBuffers(powerDef, preV, preI, limit)
  );

  // Batch with transient 3100 W spike across rollover + EEC1 valid & reserved SPN 190 samples + zero value + error frame
  const batch = [
    makeFrame({
      seq: 10,
      rel_time: 10,
      channel: 'CAN1',
      message_name: 'BMS_Pack',
      signals: {
        Voltage: { raw: 100, value: 100, unit: 'V' },
        Current: { raw: 29, value: 29, unit: 'A' },
      },
    }),
    makeFrame({
      seq: 11,
      rel_time: 11,
      channel: 'CAN1',
      message_name: 'BMS_Pack',
      signals: {
        Voltage: { raw: 100, value: 100, unit: 'V' },
        Current: { raw: 31, value: 31, unit: 'A' },
      },
    }),
    makeFrame({
      seq: 12,
      rel_time: 12,
      channel: 'CAN1',
      message_name: 'BMS_Pack',
      signals: {
        Voltage: { raw: 100, value: 100, unit: 'V' },
        Current: { raw: 29, value: 29, unit: 'A' },
      },
    }),
    makeFrame({
      seq: 13,
      rel_time: 13,
      channel: 'CAN1',
      message_name: 'BMS_Pack',
      is_error: true,
      signals: {
        Voltage: { raw: 999, value: 999, unit: 'V' },
        Current: { raw: 999, value: 999, unit: 'A' },
      },
    }),
    makeFrame({
      seq: 14,
      rel_time: 10,
      channel: 'CAN2',
      message_name: 'EEC1',
      signals: {
        EngineSpeed: { raw: 0, value: 0, unit: 'rpm' },
      },
    }),
    makeFrame({
      seq: 15,
      rel_time: 11,
      channel: 'CAN2',
      message_name: 'EEC1',
      signals: {
        EngineSpeed: { raw: 8191.875, value: 8191.875, unit: 'rpm' }, // SPN 190 reserved -> skipped in VSS plot
      },
    }),
    makeFrame({
      seq: 16,
      rel_time: 12,
      channel: 'CAN2',
      message_name: 'EEC1',
      signals: {
        EngineSpeed: { raw: 1850, value: 1850, unit: 'rpm' },
      },
    }),
  ];

  const rules = {
    [powerDef.key]: { key: powerDef.key, enabled: true, min: 0, max: 3000 },
  };

  const res = ingestFrameBatchSignals({
    incoming: batch,
    signalBuffers,
    mappedPlots,
    derivedSignals: [powerDef],
    limitRules: rules,
    packetType: 'frame_batch',
    maxSignalSamples: limit,
  });

  // Trimmed once to exact limit=10 (t = 3..12)
  assert.equal(signalBuffers.get(powerDef.operandAKey).length, limit);
  assert.equal(signalBuffers.get(powerDef.operandAKey)[0].t, 3);
  assert.equal(signalBuffers.get(powerDef.operandAKey)[limit - 1].t, 12);

  // VSS mapped plot kept real zero (0 rpm) and 1850 rpm while skipping reserved 8191.875 rpm
  assert.deepEqual(signalBuffers.get(plot.key), [
    { t: 10, v: 0 },
    { t: 12, v: 1850 },
  ]);

  // Derived transient spike captured for alarm evaluation
  assert.deepEqual(res.validAlarmBatches.get(powerDef.key), [2900, 3100, 2900]);
  const evalRes = evaluateSignalLimits({
    rules,
    sampleBatches: res.validAlarmBatches,
    prevStates: {},
    nowMs: 5000,
    muted: false,
    lastBeepAtMs: 0,
  });
  assert.equal(evalRes.states[powerDef.key].transientBreach, true);
  assert.equal(evalRes.states[powerDef.key].transientPeakValue, 3100);
  assert.equal(hasVisibleLimitStateChanged({}, evalRes.states), true);

  // Snapshot packet never collects alarm samples
  const snapRes = ingestFrameBatchSignals({
    incoming: batch,
    signalBuffers: new Map(),
    limitRules: rules,
    packetType: 'snapshot',
    maxSignalSamples: limit,
  });
  assert.equal(snapRes.validAlarmBatches.size, 0);

  // Single-frame vs batch VSS append parity
  const singleBufs = new Map();
  const batchBufs = new Map();
  for (const f of batch) appendMappedFrame(plot, f, singleBufs, 1);
  appendMappedFramesBatch([plot], batch, batchBufs, 1);
  assert.deepEqual(batchBufs.get(plot.key), singleBufs.get(plot.key));
});

test('high-traffic 33 Hz x 250-frame batch ingestion stays well under 16.67 ms budget', () => {
  const signalBuffers = new Map();
  let scrollFrames = [];
  let overwriteMap = new Map();
  const activeTracker = new Map();
  const channels = {
    CAN1: {
      id: 'CAN1',
      enabled: true,
      interface: 'virtual',
      hardware_channel: 'vcan0',
      bitrate: 500000,
      fd: false,
      data_bitrate: 2000000,
      protocol_hint: 'can',
      dbc_ids: [],
      simulator_profile: 'ev_powertrain',
    },
  };

  // Pre-fill buffers to full steady-state capacity (3000 scroll, 3600 per signal across 10 IDs x 5 signals)
  for (let idIdx = 0; idIdx < 10; idIdx++) {
    for (let sigIdx = 0; sigIdx < 5; sigIdx++) {
      const key = `CAN1.Msg_${idIdx}.Sig_${sigIdx}`;
      const arr = new Array(MAX_SIGNAL_SAMPLES);
      for (let k = 0; k < MAX_SIGNAL_SAMPLES; k++) {
        arr[k] = { t: k * 0.004, v: k % 100 };
      }
      signalBuffers.set(key, arr);
    }
  }
  const seedFrames = [];
  for (let i = 0; i < MAX_SCROLL_BUFFER; i++) {
    const idIdx = i % 10;
    seedFrames.push(
      makeFrame({
        seq: i + 1,
        rel_time: i * 0.0004,
        timestamp: 1730000000 + i * 0.0004,
        arbitration_id: 0x100 + idIdx,
        id_hex: `0x${(0x100 + idIdx).toString(16).toUpperCase()}`,
        message_name: `Msg_${idIdx}`,
        data_hex: '01 02 03 04 05 06 07 08',
        signals: {
          Sig_0: { raw: i, value: i % 100, unit: 'rpm' },
          Sig_1: { raw: i, value: (i * 2) % 100, unit: 'V' },
          Sig_2: { raw: i, value: (i * 3) % 100, unit: 'A' },
          Sig_3: { raw: i, value: (i * 4) % 100, unit: 'C' },
          Sig_4: { raw: i, value: (i * 5) % 100, unit: 'Nm' },
        },
      })
    );
  }
  scrollFrames = appendScrollFramesBuffer([], seedFrames, MAX_SCROLL_BUFFER);
  overwriteMap = updateOverwriteMapBatch(overwriteMap, seedFrames.slice(-50));

  // Build realistic 250-frame batch (~8,333 fps @ 33 Hz)
  const batch = seedFrames.slice(0, 250).map((f, idx) => ({
    ...f,
    seq: MAX_SCROLL_BUFFER + idx + 1,
    rel_time: 15 + idx * 0.00012,
    timestamp: 1730000015 + idx * 0.00012,
    data_hex: `01 02 ${(idx & 0xff).toString(16).padStart(2, '0').toUpperCase()} 04 05 06 07 08`,
  }));

  const durationsMs = [];
  for (let round = 0; round < 65; round++) {
    const t0 = performance.now();
    scrollFrames = appendScrollFramesBuffer(scrollFrames, batch, MAX_SCROLL_BUFFER);
    overwriteMap = updateOverwriteMapBatch(overwriteMap, batch);
    ingestFrameBatchSignals({
      incoming: batch,
      signalBuffers,
      packetType: 'frame_batch',
      maxSignalSamples: MAX_SIGNAL_SAMPLES,
    });
    ingestActiveSignalsFromBatch(activeTracker, batch, t0, {
      packetType: 'frame_batch',
      running: true,
      replaying: false,
      channels,
    });
    if (round >= 5) {
      durationsMs.push(performance.now() - t0);
    }
  }

  durationsMs.sort((a, b) => a - b);
  const medianMs = durationsMs[Math.floor(durationsMs.length / 2)];
  const p95Ms = durationsMs[Math.floor(durationsMs.length * 0.95)];
  const p95BudgetMs = process.env.CI ? 50 : 16.67;

  assert.equal(scrollFrames.length, MAX_SCROLL_BUFFER);
  assert.equal(overwriteMap.size, 10);
  assert.equal(signalBuffers.get('CAN1.Msg_0.Sig_0').length, MAX_SIGNAL_SAMPLES);
  assert.ok(medianMs < 16.67, `Expected median ingestion < 16.67 ms, got ${medianMs.toFixed(3)} ms`);
  assert.ok(
    p95Ms < p95BudgetMs,
    `Expected p95 ingestion < ${p95BudgetMs} ms, got ${p95Ms.toFixed(3)} ms`
  );
});
