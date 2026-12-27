import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTsModule } from './loadTsModule.mjs';

function makePowerFrame(rel_time, signals) {
  return {
    seq: Math.floor(rel_time * 10) + 1,
    timestamp: 1700000000 + rel_time,
    rel_time,
    dt: 1.0,
    channel: 'CAN1',
    direction: 'Rx',
    arbitration_id: 0x120,
    id_hex: '0x120',
    frame_type: 'Std',
    is_extended: false,
    is_fd: false,
    is_remote: false,
    is_error: false,
    dlc: 8,
    data_hex: '00 00 00 00 00 00 00 00',
    data_ascii: '........',
    message_name: 'BMS_Pack',
    sender: 'BMS',
    signals,
    j1939: null,
  };
}

test('Derived signal limit alarms catch transient 3100 W spike across 3600-sample buffer rollover, handle replaced same-timestamp points, and skip stale reprocessing when no new valid sample arrives', async () => {
  const {
    computeDerivedSeriesFromBuffers,
    extractFreshDerivedAlarmValues,
    evaluateIncomingBatchDerivedAlarmValues,
  } = await loadTsModule('src/utils/derivedSignals.ts');
  const { evaluateSignalLimits } = await loadTsModule('src/utils/signalLimits.ts');

  const MAX_SAMPLES = 3600;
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

  const rules = {
    [powerDef.key]: {
      key: powerDef.key,
      enabled: true,
      min: 0,
      max: 3000,
    },
  };

  // 1) Pre-fill 3600 samples at t = 0..3599 with V = 100, I = 29 => 2900 W (below 3000 W limit)
  const ptsA = [];
  const ptsB = [];
  for (let t = 0; t < MAX_SAMPLES; t++) {
    ptsA.push({ t, v: 100 });
    ptsB.push({ t, v: 29 });
  }
  const preRolloverSeries = computeDerivedSeriesFromBuffers(powerDef, ptsA, ptsB, MAX_SAMPLES);
  assert.equal(preRolloverSeries.length, MAX_SAMPLES);
  assert.equal(preRolloverSeries[preRolloverSeries.length - 1].t, 3599);
  assert.equal(preRolloverSeries[preRolloverSeries.length - 1].v, 2900);

  const baselineEval = evaluateSignalLimits({
    rules,
    sampleBatches: new Map([[powerDef.key, [2900]]]),
    prevStates: {},
    nowMs: 1000,
    muted: false,
    lastBeepAtMs: 0,
  });
  assert.equal(baselineEval.activeBreaches.length, 0);
  assert.equal(baselineEval.shouldPlaySound, false);

  // 2) Rollover batch: 3 new frames at t = 3600..3602 with V = 100 and I = [29, 31, 29] -> [2900, 3100, 2900] W
  const preBatchA = [...ptsA];
  const preBatchB = [...ptsB];
  const rolloverBatchFrames = [
    makePowerFrame(3600, {
      Voltage: { raw: 100, value: 100, unit: 'V' },
      Current: { raw: 29, value: 29, unit: 'A' },
    }),
    makePowerFrame(3601, {
      Voltage: { raw: 100, value: 100, unit: 'V' },
      Current: { raw: 31, value: 31, unit: 'A' },
    }),
    makePowerFrame(3602, {
      Voltage: { raw: 100, value: 100, unit: 'V' },
      Current: { raw: 29, value: 29, unit: 'A' },
    }),
  ];

  for (const f of rolloverBatchFrames) {
    ptsA.push({ t: f.rel_time, v: f.signals.Voltage.value });
    ptsB.push({ t: f.rel_time, v: f.signals.Current.value });
  }
  ptsA.splice(0, ptsA.length - MAX_SAMPLES);
  ptsB.splice(0, ptsB.length - MAX_SAMPLES);

  const postRolloverSeries = computeDerivedSeriesFromBuffers(powerDef, ptsA, ptsB, MAX_SAMPLES);
  // Both pre and post rollover series have capped length 3600!
  assert.equal(preRolloverSeries.length, 3600);
  assert.equal(postRolloverSeries.length, 3600);

  const freshDelta = extractFreshDerivedAlarmValues(preRolloverSeries, postRolloverSeries);
  const seqBatchValues = evaluateIncomingBatchDerivedAlarmValues(
    powerDef,
    preBatchA,
    preBatchB,
    rolloverBatchFrames
  );
  assert.deepEqual(freshDelta, [2900, 3100, 2900]);
  assert.deepEqual(seqBatchValues, [2900, 3100, 2900]);

  const rolloverEval = evaluateSignalLimits({
    rules,
    sampleBatches: new Map([[powerDef.key, seqBatchValues]]),
    prevStates: baselineEval.states,
    nowMs: 5000,
    muted: false,
    lastBeepAtMs: baselineEval.nextLastBeepAtMs,
  });
  assert.deepEqual(rolloverEval.newlyBreachedKeys, [powerDef.key]);
  assert.deepEqual(rolloverEval.recoveredKeys, [powerDef.key]);
  assert.equal(rolloverEval.shouldPlaySound, true);
  assert.equal(rolloverEval.states[powerDef.key].breached, false);
  assert.equal(rolloverEval.states[powerDef.key].transientBreach, true);
  assert.equal(rolloverEval.states[powerDef.key].transientPeakValue, 3100);
  assert.equal(rolloverEval.visibleAlerts.length, 1);

  // 3) Replaced same-timestamp point: second frame arrives at exact t = 3602 updating Current from 29 A to 32 A (3200 W)
  const preSameTsA = [...ptsA];
  const preSameTsB = [...ptsB];
  const sameTimestampBatch = [
    makePowerFrame(3602, {
      Current: { raw: 32, value: 32, unit: 'A' },
    }),
  ];
  ptsB.push({ t: 3602, v: 32 });
  ptsB.splice(0, ptsB.length - MAX_SAMPLES);
  const replacedSameTsSeries = computeDerivedSeriesFromBuffers(powerDef, ptsA, ptsB, MAX_SAMPLES);
  assert.ok(replacedSameTsSeries.length >= 3599);
  assert.equal(replacedSameTsSeries[replacedSameTsSeries.length - 1].t, 3602);
  assert.equal(replacedSameTsSeries[replacedSameTsSeries.length - 1].v, 3200);

  assert.deepEqual(extractFreshDerivedAlarmValues(postRolloverSeries, replacedSameTsSeries), [3200]);
  assert.deepEqual(
    evaluateIncomingBatchDerivedAlarmValues(powerDef, preSameTsA, preSameTsB, sameTimestampBatch),
    [3200]
  );

  // 4) Stale / invalid incoming sample (beyond maxTimeSkewSec or NaN): produces NO new valid derived sample
  // and must return [] so previous 3200 W sample is not reprocessed as a fresh breach after recovery/clear
  const preStaleA = [...ptsA];
  const preStaleB = [...ptsB];
  const outOfSkewFrame = [
    makePowerFrame(3610, {
      // Voltage is 8s behind Current (maxTimeSkewSec = 2.0s), so no valid derived point at t=3610
      Current: { raw: 35, value: 35, unit: 'A' },
    }),
  ];
  ptsB.push({ t: 3610, v: 35 });
  ptsB.splice(0, ptsB.length - MAX_SAMPLES);
  const unchangedSeries = computeDerivedSeriesFromBuffers(powerDef, ptsA, ptsB, MAX_SAMPLES);

  assert.deepEqual(extractFreshDerivedAlarmValues(replacedSameTsSeries, unchangedSeries), []);
  assert.deepEqual(
    evaluateIncomingBatchDerivedAlarmValues(powerDef, preStaleA, preStaleB, outOfSkewFrame),
    []
  );
});
