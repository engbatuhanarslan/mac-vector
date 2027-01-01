import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTsModule } from './loadTsModule.mjs';

test('Feature 7 (Signal Watch): computes current/min/max/mean accurately and handles empty buffers and per-signal/global resets', async () => {
  const {
    computeSignalWatchStats,
    computeSignalWatchTable,
    latestSignalBufferTime,
  } = await loadTsModule('src/utils/signalWatch.ts');

  const rpmInput = {
    key: 'CAN1.Inverter_Status.MotorRPM',
    label: 'CAN1 · MotorRPM',
    unit: 'rpm',
    color: '#38bdf8',
  };
  const tempInput = {
    key: 'CAN1.Inverter_Status.InverterTempC',
    label: 'CAN1 · InverterTempC',
    unit: 'degC',
  };

  // Empty buffer returns null statistics and 0 sampleCount
  const emptyStats = computeSignalWatchStats(rpmInput, []);
  assert.equal(emptyStats.sampleCount, 0);
  assert.equal(emptyStats.current, null);
  assert.equal(emptyStats.min, null);
  assert.equal(emptyStats.max, null);
  assert.equal(emptyStats.mean, null);
  assert.equal(emptyStats.latestTime, null);

  // Valid + non-finite samples: ignores NaN/Infinity and computes exact current, min, max, mean
  const points = [
    { t: 1.0, v: 1000 },
    { t: 2.0, v: Number.NaN },
    { t: 2.5, v: -200 },
    { t: 3.0, v: 3400 },
    { t: 4.0, v: 1800 },
  ];
  const fullStats = computeSignalWatchStats(rpmInput, points, 'buffered_all');
  assert.equal(fullStats.sampleCount, 4);
  assert.equal(fullStats.current, 1800);
  assert.equal(fullStats.min, -200);
  assert.equal(fullStats.max, 3400);
  assert.equal(fullStats.mean, (1000 - 200 + 3400 + 1800) / 4);
  assert.equal(fullStats.latestTime, 4.0);

  // Visible window scope restricts to [tMin, tMax]
  const winStats = computeSignalWatchStats(rpmInput, points, 'visible_window', {
    windowBounds: { tMin: 2.2, tMax: 3.5 },
  });
  assert.equal(winStats.sampleCount, 2);
  assert.equal(winStats.min, -200);
  assert.equal(winStats.max, 3400);
  assert.equal(winStats.current, 3400);
  assert.equal(winStats.mean, 1600);

  // Reset behavior: resetting at latestTime clears stats until newer samples arrive (t > resetRelTime)
  const buffers = new Map([
    [rpmInput.key, points],
    [
      tempInput.key,
      [
        { t: 1.5, v: 40 },
        { t: 3.5, v: 50 },
      ],
    ],
  ]);

  const resetT = latestSignalBufferTime(buffers, [rpmInput.key]);
  assert.equal(resetT, 4.0);

  // Per-signal reset clears only RPM while preserving Temp
  const afterRpmReset = computeSignalWatchTable([rpmInput, tempInput], buffers, 'since_reset', {
    resetAtByKey: { [rpmInput.key]: 4.0 },
  });
  assert.equal(afterRpmReset[0].sampleCount, 0);
  assert.equal(afterRpmReset[0].current, null);
  assert.equal(afterRpmReset[1].sampleCount, 2);
  assert.equal(afterRpmReset[1].mean, 45);

  // New sample after reset populates fresh stats from post-reset samples only
  buffers.set(rpmInput.key, [...points, { t: 4.5, v: 2100 }, { t: 5.0, v: 2300 }]);
  const postResetTable = computeSignalWatchTable([rpmInput, tempInput], buffers, 'since_reset', {
    resetAtByKey: { [rpmInput.key]: 4.0 },
  });
  assert.equal(postResetTable[0].sampleCount, 2);
  assert.equal(postResetTable[0].min, 2100);
  assert.equal(postResetTable[0].max, 2300);
  assert.equal(postResetTable[0].mean, 2200);
  assert.equal(postResetTable[0].current, 2300);

  // Global reset supersedes older per-key reset
  const afterGlobalReset = computeSignalWatchTable([rpmInput, tempInput], buffers, 'since_reset', {
    resetAtByKey: { [rpmInput.key]: 4.0 },
    globalResetRelTime: 5.0,
  });
  assert.equal(afterGlobalReset[0].sampleCount, 0);
  assert.equal(afterGlobalReset[1].sampleCount, 0);
});

test('Feature 8 UI utilities (Triggered Logging): validates channel.message.signal keys, operators, formats, status badges, and DBC pre-measurement options', async () => {
  const {
    isValidSignalKeyTriple,
    validateRecordingTriggerDraft,
    buildTriggerPayload,
    describeTriggerStatusBadge,
    collectAvailableTriggerSignalOptions,
  } = await loadTsModule('src/utils/recordingTrigger.ts');

  assert.equal(isValidSignalKeyTriple('CAN1.Inverter_Status.MotorRPM'), true);
  assert.equal(isValidSignalKeyTriple('CAN1.MotorRPM'), false);
  assert.equal(isValidSignalKeyTriple('CAN1..MotorRPM'), false);
  assert.equal(isValidSignalKeyTriple(''), false);

  assert.equal(
    validateRecordingTriggerDraft({
      key: 'CAN1.Inverter_Status.MotorRPM',
      op: '>',
      threshold: 3000,
      format: 'asc',
    }),
    null
  );
  assert.match(
    validateRecordingTriggerDraft({
      key: 'MotorRPM',
      op: '>',
      threshold: 3000,
      format: 'asc',
    }) || '',
    /channel\.message\.signal/
  );
  assert.match(
    validateRecordingTriggerDraft({
      key: 'CAN1.Inverter_Status.MotorRPM',
      op: '>=',
      threshold: 3000,
      format: 'asc',
    }) || '',
    /Operator/
  );
  assert.match(
    validateRecordingTriggerDraft({
      key: 'CAN1.Inverter_Status.MotorRPM',
      op: '>',
      threshold: Number.NaN,
      format: 'asc',
    }) || '',
    /Threshold/
  );
  assert.match(
    validateRecordingTriggerDraft({
      key: 'CAN1.Inverter_Status.MotorRPM',
      op: '>',
      threshold: 3000,
      format: 'txt',
    }) || '',
    /format/
  );

  const payload = buildTriggerPayload(
    { key: '  CAN1.Inverter_Status.MotorRPM ', op: '>', threshold: 3000, format: 'blf' },
    true
  );
  assert.deepEqual(payload, {
    enabled: true,
    key: 'CAN1.Inverter_Status.MotorRPM',
    op: '>',
    threshold: 3000,
    format: 'blf',
  });

  assert.equal(
    describeTriggerStatusBadge({ ...payload, fired: false, error: null }, false).label,
    'ARMED'
  );
  assert.equal(
    describeTriggerStatusBadge({ ...payload, fired: true, error: null }, true).label,
    'FIRED · RECORDING'
  );
  assert.equal(
    describeTriggerStatusBadge({ ...payload, enabled: false, fired: false, error: null }, false)
      .label,
    'DISARMED'
  );

  const opts = collectAvailableTriggerSignalOptions(
    [
      {
        key: 'CAN2.EEC1.EngineSpeed',
        channel: 'CAN2',
        message: 'EEC1',
        signal: 'EngineSpeed',
        unit: 'rpm',
      },
    ],
    {
      CAN1: {
        id: 'CAN1',
        enabled: true,
        interface: 'virtual',
        hardware_channel: 'vcan_1',
        bitrate: 500000,
        fd: false,
        data_bitrate: 2000000,
        protocol_hint: 'can',
        dbc_ids: ['dbc_ev'],
        simulator_profile: 'none',
      },
    },
    {
      dbc_ev: {
        dbc_id: 'dbc_ev',
        filename: 'ev.dbc',
        version: '1.0',
        comment: '',
        attributes: {},
        nodes: [],
        value_tables: [],
        messages: [
          {
            frame_id: 272,
            id_hex: '0x110',
            name: 'Inverter_Status',
            dlc: 8,
            is_extended: false,
            is_fd: false,
            protocol: 'CAN',
            pgn: null,
            pgn_hex: null,
            senders: [],
            cycle_time: 10,
            comment: '',
            attributes: {},
            signals: [
              {
                name: 'MotorRPM',
                start_bit: 0,
                length: 16,
                byte_order: 'little_endian',
                value_type: 'signed',
                scale: 1,
                offset: 0,
                minimum: -12000,
                maximum: 18000,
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
    }
  );
  assert.deepEqual(
    opts.map((o) => o.key),
    ['CAN1.Inverter_Status.MotorRPM', 'CAN2.EEC1.EngineSpeed']
  );
});

test('Feature 9 (Signal Alarms): triggers visual + audible alarms on high/low breach, suppresses repeated sound while breached, respects mute, and recovers cleanly', async () => {
  const {
    validateSignalLimitBounds,
    evaluateSignalLimits,
  } = await loadTsModule('src/utils/signalLimits.ts');

  assert.equal(validateSignalLimitBounds(10, 90), null);
  assert.match(validateSignalLimitBounds(90, 90) || '', /strictly less/);
  assert.match(validateSignalLimitBounds(100, 50) || '', /strictly less/);

  const sigKey = 'CAN1.Inverter_Status.InverterTempC';
  const rules = {
    [sigKey]: { key: sigKey, enabled: true, min: 0, max: 85 },
  };

  // 1) Normal in-bounds sample (including exact boundary 85) -> no visual or audible alarm
  const step1 = evaluateSignalLimits({
    rules,
    latestValues: new Map([[sigKey, 85]]),
    prevStates: {},
    nowMs: 1000,
    muted: false,
    lastBeepAtMs: 0,
    beepCooldownMs: 500,
  });
  assert.equal(step1.activeBreaches.length, 0);
  assert.equal(step1.shouldPlaySound, false);

  // 2) Crosses above max (90 > 85) -> visual breach active + audible sound plays once
  const step2 = evaluateSignalLimits({
    rules,
    latestValues: new Map([[sigKey, 90]]),
    prevStates: step1.states,
    nowMs: 2000,
    muted: false,
    lastBeepAtMs: step1.nextLastBeepAtMs,
    beepCooldownMs: 500,
  });
  assert.equal(step2.activeBreaches.length, 1);
  assert.equal(step2.activeBreaches[0].direction, 'high');
  assert.equal(step2.activeBreaches[0].threshold, 85);
  assert.deepEqual(step2.newlyBreachedKeys, [sigKey]);
  assert.equal(step2.shouldPlaySound, true);
  assert.equal(step2.nextLastBeepAtMs, 2000);

  // 3) Remains breached well past cooldown (95 > 85 at t=6000ms) -> visual stays breached, NO repeated sound
  const step3 = evaluateSignalLimits({
    rules,
    latestValues: new Map([[sigKey, 95]]),
    prevStates: step2.states,
    nowMs: 6000,
    muted: false,
    lastBeepAtMs: step2.nextLastBeepAtMs,
    beepCooldownMs: 500,
  });
  assert.equal(step3.activeBreaches.length, 1);
  assert.equal(step3.activeBreaches[0].breachedSinceMs, 2000);
  assert.deepEqual(step3.newlyBreachedKeys, []);
  assert.equal(step3.shouldPlaySound, false);

  // 4) Recovery back within limits (70 <= 85) -> visual breach clears immediately, no sound
  const step4 = evaluateSignalLimits({
    rules,
    latestValues: new Map([[sigKey, 70]]),
    prevStates: step3.states,
    nowMs: 7000,
    muted: false,
    lastBeepAtMs: step3.nextLastBeepAtMs,
    beepCooldownMs: 500,
  });
  assert.equal(step4.activeBreaches.length, 0);
  assert.equal(step4.states[sigKey].breached, false);
  assert.deepEqual(step4.recoveredKeys, [sigKey]);
  assert.equal(step4.shouldPlaySound, false);

  // 5) Low limit breach (-5 < 0) while muted -> visual alarm triggers, audible sound suppressed
  const step5Muted = evaluateSignalLimits({
    rules,
    latestValues: new Map([[sigKey, -5]]),
    prevStates: step4.states,
    nowMs: 9000,
    muted: true,
    lastBeepAtMs: step4.nextLastBeepAtMs,
    beepCooldownMs: 500,
  });
  assert.equal(step5Muted.activeBreaches.length, 1);
  assert.equal(step5Muted.activeBreaches[0].direction, 'low');
  assert.deepEqual(step5Muted.newlyBreachedKeys, [sigKey]);
  assert.equal(step5Muted.shouldPlaySound, false);

  // 6) Recovery then fresh breach unmuted -> audible alarm fires again
  const step6Rec = evaluateSignalLimits({
    rules,
    latestValues: new Map([[sigKey, 20]]),
    prevStates: step5Muted.states,
    nowMs: 10000,
    muted: false,
    lastBeepAtMs: step5Muted.nextLastBeepAtMs,
    beepCooldownMs: 500,
  });
  const step7Rebreach = evaluateSignalLimits({
    rules,
    latestValues: new Map([[sigKey, 100]]),
    prevStates: step6Rec.states,
    nowMs: 11000,
    muted: false,
    lastBeepAtMs: step6Rec.nextLastBeepAtMs,
    beepCooldownMs: 500,
  });
  assert.equal(step7Rebreach.activeBreaches.length, 1);
  assert.equal(step7Rebreach.shouldPlaySound, true);
});

test('Feature 10 (Graph PNG & Signal CSV Export): formats time/value/escaping accurately, extracts PNG bytes, and routes browser fallback cleanly', async () => {
  const {
    escapeCsvCell,
    buildPlottedSignalsCsv,
    encodeUtf8Bytes,
    canvasToPngBytes,
    saveExportBytes,
  } = await loadTsModule('src/utils/signalExport.ts');

  // RFC-4180 CSV escaping for commas, quotes, and newlines
  assert.equal(escapeCsvCell('rpm'), 'rpm');
  assert.equal(escapeCsvCell('V, "peak"'), '"V, ""peak"""');
  assert.equal(escapeCsvCell('line1\nline2'), '"line1\nline2"');

  const signals = [
    { key: 'CAN1.Inverter_Status.MotorRPM', unit: 'rpm' },
    { key: 'MATH.PackPower, "Net"', unit: 'W, "calc"' },
  ];
  const buffers = new Map([
    [
      'CAN1.Inverter_Status.MotorRPM',
      [
        { t: 1.5, v: 2400 },
        { t: 0.25, v: 1200.5 },
        { t: 2.0, v: Number.NaN },
      ],
    ],
    [
      'MATH.PackPower, "Net"',
      [{ t: 1.0, v: 48000 }],
    ],
  ]);

  const csv = buildPlottedSignalsCsv(signals, buffers);
  const lines = csv.split('\n');
  assert.equal(lines[0], 'rel_time_s,signal_key,channel,message,signal,value,unit');
  // Sorted chronologically by rel_time_s, skipping NaN, escaping special chars
  assert.deepEqual(lines.slice(1), [
    '0.250000,CAN1.Inverter_Status.MotorRPM,CAN1,Inverter_Status,MotorRPM,1200.5,rpm',
    '1.000000,"MATH.PackPower, ""Net""",MATH,Derived,"PackPower, ""Net""",48000,"W, ""calc"""',
    '1.500000,CAN1.Inverter_Status.MotorRPM,CAN1,Inverter_Status,MotorRPM,2400,rpm',
  ]);

  // PNG bytes from canvas (1x1 PNG header signature 0x89 0x50 0x4E 0x47)
  const samplePngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const fakeCanvasDataUrlOnly = {
    toDataURL: (mime) => {
      assert.equal(mime, 'image/png');
      return `data:image/png;base64,${samplePngBase64}`;
    },
  };
  const pngBytes = await canvasToPngBytes(fakeCanvasDataUrlOnly);
  assert.ok(pngBytes instanceof Uint8Array);
  assert.deepEqual(Array.from(pngBytes.slice(0, 4)), [0x89, 0x50, 0x4e, 0x47]);

  // Browser path when desktopSave is absent
  const downloads = [];
  const csvBytes = encodeUtf8Bytes(csv);
  const browserCsvRes = await saveExportBytes('signals.csv', csvBytes, 'text/csv;charset=utf-8', {
    desktopSave: undefined,
    browserTriggerDownload: (filename, bytes, mimeType) => {
      downloads.push({ filename, bytes, mimeType });
    },
  });
  assert.deepEqual(browserCsvRes, { saved: true, cancelled: false, method: 'browser' });

  const browserPngRes = await saveExportBytes('graph.png', pngBytes, 'image/png', {
    desktopSave: undefined,
    browserTriggerDownload: (filename, bytes, mimeType) => {
      downloads.push({ filename, bytes, mimeType });
    },
  });
  assert.deepEqual(browserPngRes, { saved: true, cancelled: false, method: 'browser' });
  assert.equal(downloads.length, 2);
  assert.equal(downloads[0].filename, 'signals.csv');
  assert.equal(new TextDecoder().decode(downloads[0].bytes), csv);
  assert.equal(downloads[1].filename, 'graph.png');
  assert.deepEqual(Array.from(downloads[1].bytes.slice(0, 4)), [0x89, 0x50, 0x4e, 0x47]);
});

test('Feature 11 (Derived Math Signals): computes live arithmetic including volts × amps -> W and skips invalid/divide-by-zero/skewed samples safely', async () => {
  const {
    evaluateDerivedArithmetic,
    inferDerivedUnit,
    computeDerivedSeriesFromBuffers,
  } = await loadTsModule('src/utils/derivedSignals.ts');

  // Volts × Amps unit inference and live multiplication
  assert.equal(inferDerivedUnit('V', '*', 'A'), 'W');
  assert.equal(inferDerivedUnit('A', '*', 'V'), 'W');
  assert.equal(evaluateDerivedArithmetic(400, '*', 125.5), 50200);
  assert.equal(evaluateDerivedArithmetic(400, '*', 125.5, 0.001, 0), 50.2); // kW scaling

  // Invalid samples: NaN, Infinity, null, undefined, and division by zero return null
  assert.equal(evaluateDerivedArithmetic(Number.NaN, '*', 10), null);
  assert.equal(evaluateDerivedArithmetic(400, '*', Number.POSITIVE_INFINITY), null);
  assert.equal(evaluateDerivedArithmetic(null, '+', 10), null);
  assert.equal(evaluateDerivedArithmetic(100, '/', 0), null);
  assert.equal(evaluateDerivedArithmetic(100, '/', -1e-15), null);

  // Asynchronous Volts & Amps buffers with sample-and-hold, invalid samples, and skew gap
  const powerDef = {
    id: 'math_1',
    key: 'MATH.PackPower',
    name: 'PackPower',
    operandAKey: 'CAN1.BMS_PackTelemetry.PackVoltageV',
    operator: '*',
    operandBKey: 'CAN1.BMS_PackTelemetry.PackCurrentA',
    unit: 'W',
    maxTimeSkewSec: 0.5,
  };

  const volts = [
    { t: 1.0, v: 400 },
    { t: 1.2, v: Number.NaN }, // invalid sample must be skipped cleanly
    { t: 1.4, v: 390 },
    { t: 3.0, v: 410 }, // > 0.5s after last amps sample at 1.5s unless amps updates
  ];
  const amps = [
    { t: 1.1, v: 50 }, // holds 400 V -> 20,000 W
    { t: 1.5, v: 100 }, // holds 390 V -> 39,000 W
    { t: 3.1, v: -20 }, // holds 410 V -> -8,200 W (regen)
  ];

  const series = computeDerivedSeriesFromBuffers(powerDef, volts, amps);
  assert.deepEqual(series, [
    { t: 1.1, v: 20000 },
    { t: 1.4, v: 19500 },
    { t: 1.5, v: 39000 },
    { t: 3.1, v: -8200 },
  ]);
});

test('Feature 12 (Signal Catalog Enhancements): favorites, channel grouping, last seen age, configurable expiry (default 5s), and retained active catalog filters', async () => {
  const {
    ACTIVE_SIGNAL_WINDOW_MS,
    ACTIVE_SIGNAL_WINDOW_SECONDS,
    ingestActiveSignalsFromBatch,
    pruneExpiredActiveSignals,
    snapshotActiveCatalogSignals,
    normalizeActiveWindowSeconds,
    formatSignalLastSeenAge,
    filterAndSortCatalogSignals,
    groupCatalogSignalsByChannel,
  } = await loadTsModule('src/utils/activeSignalCatalog.ts');

  // Default window is 5s (5000ms), configurable bounds normalized cleanly
  assert.equal(ACTIVE_SIGNAL_WINDOW_MS, 5000);
  assert.equal(ACTIVE_SIGNAL_WINDOW_SECONDS, 5);
  assert.equal(normalizeActiveWindowSeconds(Number.NaN), 5);
  assert.equal(normalizeActiveWindowSeconds(0), 1);
  assert.equal(normalizeActiveWindowSeconds(15.2), 15);
  assert.equal(normalizeActiveWindowSeconds(999), 120);

  const channels = {
    CAN1: {
      id: 'CAN1',
      enabled: true,
      interface: 'virtual',
      hardware_channel: 'vcan_1',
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
      interface: 'virtual',
      hardware_channel: 'vcan_2',
      bitrate: 250000,
      fd: false,
      data_bitrate: 2000000,
      protocol_hint: 'j1939',
      dbc_ids: ['dbc_j1939'],
      simulator_profile: 'none',
    },
  };

  const makeRx = (channel, message_name, rel_time, signals) => ({
    seq: 1,
    timestamp: 1700000000 + rel_time,
    rel_time,
    dt: 0.02,
    channel,
    direction: 'Rx',
    arbitration_id: 0x110,
    id_hex: '0x110',
    frame_type: 'Std',
    is_extended: false,
    is_fd: false,
    is_remote: false,
    is_error: false,
    dlc: 8,
    data_hex: '00 00 00 00 00 00 00 00',
    data_ascii: '........',
    message_name,
    sender: 'ECU',
    signals,
    j1939: null,
  });

  const tracker = new Map();
  const ctx = { packetType: 'frame_batch', running: true, replaying: false, channels };

  ingestActiveSignalsFromBatch(
    tracker,
    [
      makeRx('CAN2', 'EEC1', 1.0, {
        EngineSpeed: { raw: 1500, value: 1500, unit: 'rpm' },
      }),
      makeRx('CAN1', 'BMS_PackTelemetry', 1.0, {
        PackVoltageV: { raw: 400, value: 400, unit: 'V' },
      }),
    ],
    1000,
    ctx
  );
  ingestActiveSignalsFromBatch(
    tracker,
    [
      makeRx('CAN1', 'Inverter_Status', 4.0, {
        MotorRPM: { raw: 2800, value: 2800, unit: 'rpm' },
      }),
    ],
    4000,
    ctx
  );

  // Last seen age formatting
  const snapAt4200 = snapshotActiveCatalogSignals(tracker, 4200, 5000);
  const rpmEntry = snapAt4200.find((s) => s.key === 'CAN1.Inverter_Status.MotorRPM');
  const voltEntry = snapAt4200.find((s) => s.key === 'CAN1.BMS_PackTelemetry.PackVoltageV');
  assert.equal(formatSignalLastSeenAge(rpmEntry.lastSeenMonoMs, 4200), 'just now');
  assert.equal(formatSignalLastSeenAge(voltEntry.lastSeenMonoMs, 4200), '3.2s ago');

  // Configurable expiry: with custom 2s (2000ms) window at t=4200ms, t=1000ms signals are hidden,
  // while widening the window to 10s (10000ms) at t=8000ms still retains them before hard prune!
  assert.deepEqual(
    snapshotActiveCatalogSignals(tracker, 4200, 2000).map((s) => s.key),
    ['CAN1.Inverter_Status.MotorRPM']
  );
  assert.equal(snapshotActiveCatalogSignals(tracker, 8000, 10000).length, 3);

  // Favorites sorting + favoritesOnly + retained active catalog search filter
  const allActive = snapshotActiveCatalogSignals(tracker, 4200, 5000);
  const favorites = new Set(['CAN2.EEC1.EngineSpeed']);

  const favSorted = filterAndSortCatalogSignals(allActive, {
    searchQuery: '',
    favorites,
    favoritesOnly: false,
  });
  assert.equal(favSorted[0].key, 'CAN2.EEC1.EngineSpeed');

  // Search filter + favorites retained across active catalog updates
  const filteredRpm = filterAndSortCatalogSignals(allActive, {
    searchQuery: 'rpm',
    favorites,
    favoritesOnly: false,
  });
  assert.deepEqual(
    filteredRpm.map((s) => s.key),
    ['CAN2.EEC1.EngineSpeed', 'CAN1.Inverter_Status.MotorRPM']
  );

  const favOnlyFiltered = filterAndSortCatalogSignals(allActive, {
    searchQuery: 'rpm',
    favorites,
    favoritesOnly: true,
  });
  assert.deepEqual(
    favOnlyFiltered.map((s) => s.key),
    ['CAN2.EEC1.EngineSpeed']
  );

  // Channel grouping orders channels numerically and lifts favorites within each channel group
  const can1Favs = new Set(['CAN1.Inverter_Status.MotorRPM']);
  const groups = groupCatalogSignalsByChannel(allActive, can1Favs);
  assert.deepEqual(
    groups.map((g) => g.channel),
    ['CAN1', 'CAN2']
  );
  assert.deepEqual(
    groups[0].signals.map((s) => s.key),
    ['CAN1.Inverter_Status.MotorRPM', 'CAN1.BMS_PackTelemetry.PackVoltageV']
  );

  // Hard prune respects custom configured expiry window (e.g. 10s = 10000ms)
  assert.equal(pruneExpiredActiveSignals(tracker, 9500, 10000), false);
  assert.equal(pruneExpiredActiveSignals(tracker, 11001, 10000), true);
  assert.deepEqual(
    snapshotActiveCatalogSignals(tracker).map((s) => s.key),
    ['CAN1.Inverter_Status.MotorRPM']
  );
});

test('Feature 13 UI utilities (Log Compare Overlay): enforces distinct recording files and overlays traces by relative elapsed time', async () => {
  const {
    validateLogCompareSelection,
    extractComparableSignals,
    buildLogCompareOverlayTraces,
    computeCompareBounds,
  } = await loadTsModule('src/utils/logCompare.ts');

  // Distinct file validation
  assert.match(validateLogCompareSelection('', 'run_b.asc') || '', /Select both/);
  assert.match(validateLogCompareSelection('run_a.asc', 'run_a.asc') || '', /two different/);
  assert.equal(validateLogCompareSelection('run_a.asc', 'run_b.asc'), null);

  const compareResponse = {
    logs: [
      {
        filename: 'run_a.csv',
        truncated: false,
        series: [
          {
            key: 'CAN1.Inverter_Status.MotorRPM',
            unit: 'rpm',
            points: [
              { t: 0.0, v: 1000 },
              { t: 1.5, v: 2600 },
            ],
          },
        ],
      },
      {
        filename: 'run_b.asc',
        truncated: false,
        series: [
          {
            key: 'CAN1.Inverter_Status.MotorRPM',
            unit: 'rpm',
            points: [
              { t: 0.0, v: 1100 },
              { t: 2.0, v: 3200 },
            ],
          },
          {
            key: 'CAN1.BMS_PackTelemetry.PackVoltageV',
            unit: 'V',
            points: [{ t: 0.0, v: 398 }],
          },
        ],
      },
    ],
  };

  // Signals present in both logs sort ahead of single-log signals
  const options = extractComparableSignals(compareResponse);
  assert.equal(options[0].key, 'CAN1.Inverter_Status.MotorRPM');
  assert.equal(options[0].presentInLogA, true);
  assert.equal(options[0].presentInLogB, true);
  assert.equal(options[1].key, 'CAN1.BMS_PackTelemetry.PackVoltageV');
  assert.equal(options[1].presentInLogA, false);
  assert.equal(options[1].presentInLogB, true);

  // Overlay traces preserve distinct Log A vs Log B identity, dash style, and relative time points
  const traces = buildLogCompareOverlayTraces(compareResponse.logs, [
    'CAN1.Inverter_Status.MotorRPM',
  ]);
  assert.equal(traces.length, 2);
  assert.equal(traces[0].logIndex, 0);
  assert.equal(traces[0].filename, 'run_a.csv');
  assert.deepEqual(traces[0].dash, []);
  assert.deepEqual(traces[0].points, [
    { t: 0, v: 1000 },
    { t: 1.5, v: 2600 },
  ]);

  assert.equal(traces[1].logIndex, 1);
  assert.equal(traces[1].filename, 'run_b.asc');
  assert.ok(traces[1].dash.length > 0);
  assert.deepEqual(traces[1].points, [
    { t: 0, v: 1100 },
    { t: 2.0, v: 3200 },
  ]);

  const bounds = computeCompareBounds(traces);
  assert.equal(bounds.tMin, 0);
  assert.equal(bounds.tMax, 2.0);
  assert.ok(bounds.yMin < 1000);
  assert.ok(bounds.yMax > 3200);
});

test('Features 7–13 Component SSR Integration: GraphicsWindow, RecordingTriggerControl, and LogComparisonPanel render watch stats, default 5s/custom catalog controls, trigger controls, and isolated log compare', async () => {
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { GraphicsWindow } = await loadTsModule('src/components/GraphicsWindow.tsx');
  const { RecordingTriggerControl } = await loadTsModule(
    'src/components/RecordingTriggerControl.tsx'
  );
  const { LogComparisonPanel } = await loadTsModule('src/components/LogComparisonPanel.tsx');
  const { DEFAULT_GRAPHICS_SETTINGS } = await loadTsModule('src/components/graphicsConfig.ts');

  const buffers = new Map([
    [
      'CAN1.Inverter_Status.MotorRPM',
      [
        { t: 0.5, v: 1200 },
        { t: 1.0, v: 2400 },
        { t: 1.5, v: 3000 },
      ],
    ],
  ]);

  const nowMono = typeof performance !== 'undefined' ? performance.now() : 1000;
  const graphicsHtml = renderToStaticMarkup(
    React.createElement(GraphicsWindow, {
      signalBuffersRef: { current: buffers },
      availableSignals: [
        {
          key: 'CAN1.Inverter_Status.MotorRPM',
          channel: 'CAN1',
          message: 'Inverter_Status',
          signal: 'MotorRPM',
          unit: 'rpm',
          lastSeenMonoMs: nowMono - 1500,
        },
      ],
      activeWindowSeconds: 5,
      selectedSignals: [
        {
          key: 'CAN1.Inverter_Status.MotorRPM',
          label: 'CAN1 · MotorRPM',
          unit: 'rpm',
          color: '#38bdf8',
          axis: 'Y1',
          pane: 1,
          visible: true,
        },
      ],
      status: { running: true, recording: false, replaying: false, channels: {} },
      wsConnected: true,
      onToggleSignal: () => {},
      onChangeAxis: () => {},
      onChangeColor: () => {},
      onToggleVisible: () => {},
      onChangeYBounds: () => {},
    })
  );

  // Feature 7: Watch table shows live Current (3000.000), Min (1200.000), Max (3000.000), Mean (2200.000), unit, sample count, and Reset button
  assert.match(graphicsHtml, /Signal Watch Statistics Table/);
  assert.match(graphicsHtml, /3000\.000/);
  assert.match(graphicsHtml, /1200\.000/);
  assert.match(graphicsHtml, /2200\.000/);
  assert.match(graphicsHtml, /id="btn-watch-reset-all"/);

  // Feature 12: received-in-the-last-N-seconds option, favorites star & filter, channel group toggle, and last-seen indicator
  assert.match(graphicsHtml, /Show signals received in the last/);
  assert.match(graphicsHtml, /id="inp-active-window-sec"/);
  assert.match(graphicsHtml, /id="btn-catalog-favorites-only"/);
  assert.match(graphicsHtml, /id="btn-catalog-group-channel"/);
  assert.match(graphicsHtml, /id="btn-fav-CAN1-Inverter_Status-MotorRPM"/);
  assert.match(graphicsHtml, /seen /);

  // Feature 10: PNG and CSV export controls rendered
  assert.match(graphicsHtml, /id="btn-graphics-export-png"/);
  assert.match(graphicsHtml, /id="btn-graphics-export-csv"/);

  // Feature 8: RecordingTriggerControl renders arming controls for channel.message.signal, >/< operator, threshold, and format
  const triggerHtml = renderToStaticMarkup(
    React.createElement(RecordingTriggerControl, {
      status: { running: false, recording: false, replaying: false, channels: {} },
      availableSignals: [],
    })
  );
  assert.match(triggerHtml, /Auto-Record Signal Trigger/);
  assert.match(triggerHtml, /id="btn-trigger-arm"/);
  assert.match(triggerHtml, /id="inp-trigger-key"/);
  assert.match(triggerHtml, /id="sel-trigger-op"/);
  assert.match(triggerHtml, /id="inp-trigger-threshold"/);
  assert.match(triggerHtml, /id="sel-trigger-format"/);

  // Feature 13: LogComparisonPanel renders isolated Recording A & B selectors and Compare action
  const compareHtml = renderToStaticMarkup(
    React.createElement(LogComparisonPanel, {
      settings: DEFAULT_GRAPHICS_SETTINGS,
    })
  );
  assert.match(compareHtml, /Log A vs Log B Relative-Time Overlay/);
  assert.match(compareHtml, /Isolated from Live Stream/);
  assert.match(compareHtml, /id="sel-compare-file-a"/);
  assert.match(compareHtml, /id="sel-compare-file-b"/);
  assert.match(compareHtml, /id="btn-run-log-compare"/);
});

test('Review Regression (1): Signal Watch scopes with points t=1 and t=2 and reset t=1 retain 2 samples in buffered_all and visible_window [0,3], and 1 sample in since_reset', async () => {
  const {
    resolveWatchSampleSlice,
    computeSignalWatchStats,
    computeSignalWatchTable,
  } = await loadTsModule('src/utils/signalWatch.ts');

  const sig = {
    key: 'CAN1.Inverter_Status.MotorRPM',
    label: 'CAN1 · MotorRPM',
    unit: 'rpm',
  };
  const points = [
    { t: 1, v: 1500 },
    { t: 2, v: 2500 },
  ];
  const buffers = new Map([[sig.key, points]]);
  const watchOpts = {
    windowBounds: { tMin: 0, tMax: 3 },
    resetRelTime: 1,
  };
  const tableOpts = {
    windowBounds: { tMin: 0, tMax: 3 },
    resetAtByKey: { [sig.key]: 1 },
    globalResetRelTime: 1,
  };

  // buffered_all retains BOTH samples [t=1, t=2] regardless of reset t=1
  assert.equal(resolveWatchSampleSlice(points, 'buffered_all', watchOpts).length, 2);
  const allStats = computeSignalWatchStats(sig, points, 'buffered_all', watchOpts);
  assert.equal(allStats.sampleCount, 2);
  assert.equal(allStats.min, 1500);
  assert.equal(allStats.max, 2500);
  assert.equal(allStats.mean, 2000);
  assert.equal(allStats.current, 2500);
  assert.equal(computeSignalWatchTable([sig], buffers, 'buffered_all', tableOpts)[0].sampleCount, 2);

  // visible_window [0, 3] retains BOTH samples [t=1, t=2] regardless of reset t=1
  assert.equal(resolveWatchSampleSlice(points, 'visible_window', watchOpts).length, 2);
  const winStats = computeSignalWatchStats(sig, points, 'visible_window', watchOpts);
  assert.equal(winStats.sampleCount, 2);
  assert.equal(winStats.min, 1500);
  assert.equal(winStats.max, 2500);
  assert.equal(winStats.mean, 2000);
  assert.equal(winStats.current, 2500);
  assert.equal(
    computeSignalWatchTable([sig], buffers, 'visible_window', tableOpts)[0].sampleCount,
    2
  );

  // since_reset retains ONLY the post-reset sample [t=2] (1 sample)
  assert.equal(resolveWatchSampleSlice(points, 'since_reset', watchOpts).length, 1);
  const sinceResetStats = computeSignalWatchStats(sig, points, 'since_reset', watchOpts);
  assert.equal(sinceResetStats.sampleCount, 1);
  assert.equal(sinceResetStats.min, 2500);
  assert.equal(sinceResetStats.max, 2500);
  assert.equal(sinceResetStats.mean, 2500);
  assert.equal(sinceResetStats.current, 2500);
  assert.equal(
    computeSignalWatchTable([sig], buffers, 'since_reset', tableOpts)[0].sampleCount,
    1
  );
});

test('Review Regression (2): Same-key signal refresh with unchanged unit/value updates latest last-seen timestamp across several updates without membership change', async () => {
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');

  const activeCatalogMod = await loadTsModule('src/utils/activeSignalCatalog.ts');
  const {
    ingestActiveSignalsFromBatch,
    pruneExpiredActiveSignals,
    snapshotActiveCatalogSignals,
    formatSignalLastSeenAge,
  } = activeCatalogMod;
  const { GraphicsWindow } = await loadTsModule('src/components/GraphicsWindow.tsx');

  const channels = {
    CAN1: {
      id: 'CAN1',
      enabled: true,
      interface: 'virtual',
      hardware_channel: 'vcan_1',
      bitrate: 500000,
      fd: false,
      data_bitrate: 2000000,
      protocol_hint: 'can',
      dbc_ids: ['dbc_ev'],
      simulator_profile: 'none',
    },
  };

  let seq = 1;
  const makeIdenticalRpmFrame = (rel_time) => ({
    seq: seq++,
    timestamp: 1700000000 + rel_time,
    rel_time,
    dt: 0.2,
    channel: 'CAN1',
    direction: 'Rx',
    arbitration_id: 272,
    id_hex: '0x110',
    frame_type: 'Std',
    is_extended: false,
    is_fd: false,
    is_remote: false,
    is_error: false,
    dlc: 8,
    data_hex: 'DC 05 00 00 00 00 00 00',
    data_ascii: '........',
    message_name: 'Inverter_Status',
    sender: 'INV',
    signals: {
      MotorRPM: { raw: 1500, value: 1500, unit: 'rpm' },
    },
    j1939: null,
  });

  // 1) Initial arrival at t=1000ms inserts entry (membership change = true)
  const tracker = new Map();
  const ctx = { packetType: 'frame_batch', running: true, replaying: false, channels };

  assert.equal(
    ingestActiveSignalsFromBatch(tracker, [makeIdenticalRpmFrame(1.0)], 1000, ctx),
    true
  );
  const initialSnap = snapshotActiveCatalogSignals(tracker, 1000, 5000);
  assert.equal(initialSnap.length, 1);
  assert.equal(initialSnap[0].lastSeenMonoMs, 1000);

  // 2) Several subsequent updates for the exact same key with unchanged unit ('rpm') and unchanged value (1500)
  //    return changed=false AND pruned=false (no membership or metadata change), while updating lastSeenMonoMs
  //    past the initial 5000ms window (up to t=7400ms) so the signal neither expires nor shows stale age.
  for (const [relT, monoMs] of [
    [1.8, 1800],
    [3.2, 3200],
    [5.1, 5100],
    [7.4, 7400],
  ]) {
    const changed = ingestActiveSignalsFromBatch(
      tracker,
      [makeIdenticalRpmFrame(relT)],
      monoMs,
      ctx
    );
    const pruned = pruneExpiredActiveSignals(tracker, monoMs, 5000);
    assert.equal(changed, false);
    assert.equal(pruned, false);

    const snap = snapshotActiveCatalogSignals(tracker, monoMs, 5000);
    assert.equal(snap.length, 1);
    assert.equal(snap[0].key, 'CAN1.Inverter_Status.MotorRPM');
    assert.equal(snap[0].lastSeenMonoMs, monoMs);
  }

  // If a helper `shouldRefreshActiveCatalogSnapshot` is exposed by activeSignalCatalog, verify it triggers refresh too
  if (typeof activeCatalogMod.shouldRefreshActiveCatalogSnapshot === 'function') {
    assert.equal(activeCatalogMod.shouldRefreshActiveCatalogSnapshot(tracker, 1000, 1200, 500), false);
    assert.equal(activeCatalogMod.shouldRefreshActiveCatalogSnapshot(tracker, 1000, 1600, 500), true);
  }

  // 3) At t=7500ms (6.5s after initial t=1000ms, 100ms after latest t=7400ms refresh):
  //    Snapshot retains the signal with lastSeenMonoMs === 7400 and formats age as 'just now' (not expired / not 6.5s ago)
  const latestSnap = snapshotActiveCatalogSignals(tracker, 7500, 5000);
  assert.equal(latestSnap.length, 1);
  assert.equal(latestSnap[0].lastSeenMonoMs, 7400);
  assert.equal(formatSignalLastSeenAge(latestSnap[0].lastSeenMonoMs, 7500), 'just now');
  assert.notEqual(
    formatSignalLastSeenAge(latestSnap[0].lastSeenMonoMs, 7500),
    formatSignalLastSeenAge(initialSnap[0].lastSeenMonoMs, 7500)
  );

  // 4) GraphicsWindow renders the refreshed catalog snapshot's latest lastSeenMonoMs timestamp accurately
  const origPerfNow = performance.now.bind(performance);
  try {
    performance.now = () => 7500;
    const staleHtml = renderToStaticMarkup(
      React.createElement(GraphicsWindow, {
        signalBuffersRef: { current: new Map() },
        availableSignals: initialSnap,
        selectedSignals: [],
        status: { running: true, recording: false, replaying: false, channels: {} },
        wsConnected: true,
        onToggleSignal: () => {},
        onChangeAxis: () => {},
        onChangeColor: () => {},
        onToggleVisible: () => {},
        onChangeYBounds: () => {},
      })
    );
    assert.match(staleHtml, /seen 6\.5s ago/);

    const refreshedHtml = renderToStaticMarkup(
      React.createElement(GraphicsWindow, {
        signalBuffersRef: { current: new Map() },
        availableSignals: latestSnap,
        selectedSignals: [],
        status: { running: true, recording: false, replaying: false, channels: {} },
        wsConnected: true,
        onToggleSignal: () => {},
        onChangeAxis: () => {},
        onChangeColor: () => {},
        onToggleVisible: () => {},
        onChangeYBounds: () => {},
      })
    );
    assert.match(refreshedHtml, /seen just now/);
  } finally {
    performance.now = origPerfNow;
  }
});

test('Review Regression (3): 2900 -> 3100 -> 2900 batch detects max=3000 breach, invalid limits never alarm, and mute suppresses sound without hiding visual events', async () => {
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const {
    collectValidAlarmSamplesFromFrames,
    evaluateSignalLimits,
  } = await loadTsModule('src/utils/signalLimits.ts');
  const { GraphicsWindow } = await loadTsModule('src/components/GraphicsWindow.tsx');

  const rpmKey = 'CAN1.Inverter_Status.MotorRPM';
  const makeRpmFrame = (seq, rel_time, rpm) => ({
    seq,
    timestamp: 1700000000 + rel_time,
    rel_time,
    dt: 0.01,
    channel: 'CAN1',
    direction: 'Rx',
    arbitration_id: 272,
    id_hex: '0x110',
    frame_type: 'Std',
    is_extended: false,
    is_fd: false,
    is_remote: false,
    is_error: false,
    dlc: 8,
    data_hex: '00 00 00 00 00 00 00 00',
    data_ascii: '........',
    message_name: 'Inverter_Status',
    sender: 'INV',
    signals: {
      MotorRPM: { raw: rpm, value: rpm, unit: 'rpm' },
    },
    j1939: null,
  });

  // Extract sequential batch samples [2900, 3100, 2900] via production frame collector
  const framesBatch = [
    makeRpmFrame(1, 1.0, 2900),
    makeRpmFrame(2, 1.01, 3100),
    makeRpmFrame(3, 1.02, 2900),
  ];
  const sampleBatches = collectValidAlarmSamplesFromFrames(framesBatch, 'frame_batch');
  assert.deepEqual(sampleBatches.get(rpmKey), [2900, 3100, 2900]);

  // 1) Transient 2900 -> 3100 -> 2900 batch against max=3000 (unmuted):
  //    Must NOT silently miss the breach: records newlyBreachedKeys, recoveredKeys, transient visual alert, and plays sound once!
  const validRules = {
    [rpmKey]: { key: rpmKey, enabled: true, min: 0, max: 3000 },
  };
  const spikeUnmuted = evaluateSignalLimits({
    rules: validRules,
    sampleBatches,
    prevStates: {},
    nowMs: 5000,
    muted: false,
    lastBeepAtMs: 0,
  });
  assert.deepEqual(spikeUnmuted.newlyBreachedKeys, [rpmKey]);
  assert.deepEqual(spikeUnmuted.recoveredKeys, [rpmKey]);
  assert.equal(spikeUnmuted.shouldPlaySound, true);
  assert.equal(spikeUnmuted.states[rpmKey].breached, false); // recovered to 2900 at end of batch
  assert.equal(spikeUnmuted.states[rpmKey].transientBreach, true);
  assert.equal(spikeUnmuted.states[rpmKey].transientDirection, 'high');
  assert.equal(spikeUnmuted.states[rpmKey].transientPeakValue, 3100);
  assert.equal(spikeUnmuted.states[rpmKey].transientThreshold, 3000);
  assert.equal(spikeUnmuted.visibleAlerts.length, 1);

  // 2) Invalid limits (min >= max, or NaN bounds) MUST NEVER alarm visually or audibly even on extreme values
  const invalidRules = {
    [rpmKey]: { key: rpmKey, enabled: true, min: 3500, max: 3000 }, // min > max
    'CAN1.EqualBounds.Sig': { key: 'CAN1.EqualBounds.Sig', enabled: true, min: 100, max: 100 }, // min === max
    'CAN1.NaNBounds.Sig': { key: 'CAN1.NaNBounds.Sig', enabled: true, min: Number.NaN, max: 3000 },
  };
  const invalidEval = evaluateSignalLimits({
    rules: invalidRules,
    sampleBatches: new Map([
      [rpmKey, [2900, 3100, 5000, -100]],
      ['CAN1.EqualBounds.Sig', [50, 100, 150]],
      ['CAN1.NaNBounds.Sig', [5000]],
    ]),
    prevStates: {},
    nowMs: 6000,
    muted: false,
    lastBeepAtMs: 0,
  });
  assert.equal(invalidEval.activeBreaches.length, 0);
  assert.equal(invalidEval.visibleAlerts.length, 0);
  assert.deepEqual(invalidEval.newlyBreachedKeys, []);
  assert.equal(invalidEval.shouldPlaySound, false);

  // 3) Mute MUST NOT hide visual events (neither transient batch spikes nor sustained breaches), while suppressing audible sound
  const spikeMuted = evaluateSignalLimits({
    rules: validRules,
    sampleBatches,
    prevStates: {},
    nowMs: 10000,
    muted: true,
    lastBeepAtMs: 0,
  });
  assert.equal(spikeMuted.shouldPlaySound, false);
  assert.deepEqual(spikeMuted.newlyBreachedKeys, [rpmKey]);
  assert.equal(spikeMuted.visibleAlerts.length, 1);
  assert.equal(spikeMuted.states[rpmKey].transientBreach, true);
  assert.equal(spikeMuted.states[rpmKey].transientPeakValue, 3100);

  // Render GraphicsWindow while alarmsMuted=true with the muted transient spike state -> visual alert count & SPIKE badge remain visible!
  const mutedTransientHtml = renderToStaticMarkup(
    React.createElement(GraphicsWindow, {
      signalBuffersRef: {
        current: new Map([
          [
            rpmKey,
            [
              { t: 1.0, v: 2900 },
              { t: 1.01, v: 3100 },
              { t: 1.02, v: 2900 },
            ],
          ],
        ]),
      },
      availableSignals: [],
      selectedSignals: [
        {
          key: rpmKey,
          label: 'CAN1 · MotorRPM',
          unit: 'rpm',
          color: '#38bdf8',
          axis: 'Y1',
          pane: 1,
          visible: true,
        },
      ],
      limitRules: validRules,
      limitStates: spikeMuted.states,
      alarmsMuted: true,
      status: { running: true, recording: false, replaying: false, channels: {} },
      wsConnected: true,
      onToggleSignal: () => {},
      onChangeAxis: () => {},
      onChangeColor: () => {},
      onToggleVisible: () => {},
      onChangeYBounds: () => {},
    })
  );
  // Limits & Alarms tab badge shows "(1!)" and Watch row shows visual spike alert even when muted
  assert.match(mutedTransientHtml, /Limits &amp; Alarms \(1!\)/);

  // Sustained breach while muted also keeps visual breach indicator in Watch table & Limits tab badge
  const sustainedMuted = evaluateSignalLimits({
    rules: validRules,
    sampleBatches: new Map([[rpmKey, [2900, 3200]]]),
    prevStates: {},
    nowMs: 12000,
    muted: true,
    lastBeepAtMs: 0,
  });
  assert.equal(sustainedMuted.shouldPlaySound, false);
  assert.equal(sustainedMuted.activeBreaches.length, 1);
  assert.equal(sustainedMuted.visibleAlerts.length, 1);

  const mutedSustainedHtml = renderToStaticMarkup(
    React.createElement(GraphicsWindow, {
      signalBuffersRef: {
        current: new Map([
          [
            rpmKey,
            [
              { t: 1.0, v: 2900 },
              { t: 1.01, v: 3200 },
            ],
          ],
        ]),
      },
      availableSignals: [],
      selectedSignals: [
        {
          key: rpmKey,
          label: 'CAN1 · MotorRPM',
          unit: 'rpm',
          color: '#38bdf8',
          axis: 'Y1',
          pane: 1,
          visible: true,
        },
      ],
      limitRules: validRules,
      limitStates: sustainedMuted.states,
      alarmsMuted: true,
      status: { running: true, recording: false, replaying: false, channels: {} },
      wsConnected: true,
      onToggleSignal: () => {},
      onChangeAxis: () => {},
      onChangeColor: () => {},
      onToggleVisible: () => {},
      onChangeYBounds: () => {},
    })
  );
  assert.match(mutedSustainedHtml, /Limits &amp; Alarms \(1!\)/);
  assert.match(mutedSustainedHtml, /HIGH/);
});
