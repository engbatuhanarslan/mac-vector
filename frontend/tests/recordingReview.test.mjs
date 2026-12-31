import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTsModule } from './loadTsModule.mjs';

const mod = await loadTsModule('src/utils/recordingReview.ts');

test('clampCursorTime and formatting preserve missing values as em-dash', () => {
  assert.equal(mod.clampCursorTime(-5, 10), 0);
  assert.equal(mod.clampCursorTime(15, 10), 10);
  assert.equal(mod.clampCursorTime(4.25, 10), 4.25);
  assert.equal(mod.clampCursorTime(Number.NaN, 10), 0);
  assert.equal(mod.clampCursorTime(2, 0), 0);

  assert.equal(mod.formatReviewTime(null), '—');
  assert.equal(mod.formatReviewTime(undefined), '—');
  assert.equal(mod.formatReviewTime(Number.NaN), '—');
  assert.equal(mod.formatReviewTime(12.3456), '12.346 s');
  assert.equal(mod.formatReviewTime(65.5), '1:05.500');
  assert.equal(mod.formatReviewValue(null), '—');
  assert.equal(mod.formatReviewValue(Number.POSITIVE_INFINITY), '—');
  assert.equal(mod.formatReviewValue(1500.25), '1500.3');
});

test('timeline keyboard navigation steps and clamps across recording bounds', () => {
  assert.equal(mod.computeTimelineKeyboardTime('Home', false, 5, 10), 0);
  assert.equal(mod.computeTimelineKeyboardTime('End', false, 5, 10), 10);
  assert.equal(mod.computeTimelineKeyboardTime('ArrowRight', false, 5, 10), 5.05);
  assert.equal(mod.computeTimelineKeyboardTime('ArrowRight', true, 5, 10), 5.5);
  assert.equal(mod.computeTimelineKeyboardTime('ArrowLeft', false, 0.01, 10), 0);
  assert.equal(mod.computeTimelineKeyboardTime('PageUp', false, 5, 10), 6);
  assert.equal(mod.computeTimelineKeyboardTime('PageDown', false, 0.5, 10), 0);
  assert.equal(mod.computeTimelineKeyboardTime('Enter', false, 5, 10), null);
});

test('findCursorFrameIndex uses last frame at or before cursor (matching backend exact readout)', () => {
  const frames = [{ rel_time: 1.0 }, { rel_time: 2.0 }, { rel_time: 3.0 }, { rel_time: 4.0 }];
  // Even at 2.99 s, last frame <= cursor is 2.0 s (index 1), NOT nearest 3.0 s!
  assert.equal(mod.findCursorFrameIndex(frames, 2.99), 1);
  assert.equal(mod.findCursorFrameIndex(frames, 2.0), 1);
  assert.equal(mod.findCursorFrameIndex(frames, 0.2), 0);
  assert.equal(mod.findCursorFrameIndex(frames, 9.9), 3);
  assert.equal(mod.findCursorFrameIndex([], 1.0), -1);
});

test('formatCursorReadout never fabricates values for missing or bounded samples', () => {
  assert.deepEqual(
    mod.formatCursorReadout(
      { value: 1200, unit: 'rpm', timestamp: 10, rel_time: 2.5, seq: 10, status: 'ok' },
      'rpm'
    ),
    { valueText: '1200.0 rpm', note: '@ 2.500 s' }
  );
  assert.deepEqual(
    mod.formatCursorReadout(
      { value: null, unit: 'rpm', timestamp: null, rel_time: null, seq: null, status: 'not_found' },
      'rpm'
    ),
    { valueText: '—', note: 'no sample ≤ cursor' }
  );
  assert.deepEqual(
    mod.formatCursorReadout(
      {
        value: null,
        unit: 'rpm',
        timestamp: null,
        rel_time: null,
        seq: null,
        status: 'not_in_scan_limit',
      },
      'rpm'
    ),
    { valueText: '—', note: 'outside backscan limit' }
  );
});

test('createSingleFlightFrameScheduler enforces single in-flight request, coalesces drag, and cancels pending timers', async () => {
  const started = [];
  const resolvers = [];
  let maxConcurrent = 0;
  let active = 0;

  const scheduler = mod.createSingleFlightFrameScheduler(async (target) => {
    active += 1;
    maxConcurrent = Math.max(maxConcurrent, active);
    started.push(`${target.filename}@${target.timeS}`);
    await new Promise((resolve) => resolvers.push(resolve));
    active -= 1;
  });

  // Immediate request #1 starts immediately.
  scheduler.requestImmediate({ filename: 'a.csv', timeS: 1, signalKeys: [] });
  assert.equal(started.length, 1);
  assert.equal(scheduler.isInFlight(), true);

  // Rapid drag events while #1 is in flight coalesce to the latest position (5).
  scheduler.schedule({ filename: 'a.csv', timeS: 2, signalKeys: [] }, 0);
  scheduler.schedule({ filename: 'a.csv', timeS: 3, signalKeys: [] }, 0);
  scheduler.schedule({ filename: 'a.csv', timeS: 5, signalKeys: [] }, 0);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(started.length, 1, 'must not overlap requests');

  // Finishing #1 dispatches only the latest coalesced position (5).
  resolvers.shift()();
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(started, ['a.csv@1', 'a.csv@5']);
  assert.equal(maxConcurrent, 1);

  // Finish #2.
  resolvers.shift()();
  await new Promise((r) => setTimeout(r, 10));

  // Cancel clears a queued debounced timer so opening a new file never fires the old file's timer.
  scheduler.schedule({ filename: 'old.csv', timeS: 9, signalKeys: [] }, 25);
  assert.equal(scheduler.hasPending(), true, 'queued debounce timer must report hasPending()');
  scheduler.cancel();
  assert.equal(scheduler.hasPending(), false);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(started, ['a.csv@1', 'a.csv@5']);
});

test('createRequestGate rejects stale responses when newer cursor requests finish first', async () => {
  const gate = mod.createRequestGate();
  const applied = [];

  const req1 = gate.next();
  const req2 = gate.next();
  if (gate.isLatest(req2)) applied.push('pos-2');
  if (gate.isLatest(req1)) applied.push('pos-1');
  assert.deepEqual(applied, ['pos-2']);

  gate.invalidate();
  assert.equal(gate.isLatest(req2), false);
});

test('computeSeriesYBounds handles flat, varying, and empty series', () => {
  assert.equal(mod.computeSeriesYBounds([]), null);
  const flat = mod.computeSeriesYBounds([{ points: [{ t: 0, v: 5 }, { t: 1, v: 5 }] }]);
  assert.ok(flat && flat.min < 5 && flat.max > 5);
  const varying = mod.computeSeriesYBounds([
    { points: [{ t: 0, v: 0 }, { t: 1, v: 100 }] },
  ]);
  assert.ok(varying && varying.min < 0 && varying.max > 100);
});

test('computeRecordingReviewDbcSignature detects every decoding/display field and stays stable on identical content', () => {
  const baseSig = {
    name: 'LateSig',
    start_bit: 0,
    length: 16,
    byte_order: 'little_endian',
    value_type: 'unsigned',
    scale: 1,
    offset: 0,
    minimum: 0,
    maximum: 65535,
    unit: 'rpm',
    receivers: ['ECU'],
    is_multiplexer: false,
    multiplexer_ids: null,
    multiplexer_signal: null,
    spn: null,
    choices: null,
    comment: '',
  };
  const makeInputs = (sigOverride = {}, chOverride = ['dbc_1']) => ({
    dbcs: [{ dbc_id: 'dbc_1', message_count: 1, signal_count: 1 }],
    dbcDetails: {
      dbc_1: {
        messages: [
          {
            frame_id: 1792,
            is_extended: false,
            name: 'LateMsg',
            signals: [{ ...baseSig, ...sigOverride }],
          },
        ],
      },
    },
    channels: { CAN1: { dbc_ids: chOverride } },
  });

  const base = makeInputs();
  const baseHash = mod.computeRecordingReviewDbcSignature(base.dbcs, base.dbcDetails, base.channels);
  const same = makeInputs();
  assert.equal(
    mod.computeRecordingReviewDbcSignature(same.dbcs, same.dbcDetails, same.channels),
    baseHash
  );

  const mutations = [
    { name: 'RenamedSig' },
    { start_bit: 8 },
    { length: 8 },
    { byte_order: 'big_endian' },
    { value_type: 'signed' },
    { scale: 10 },
    { offset: 5 },
    { minimum: -10 },
    { maximum: 1000 },
    { unit: 'km/h' },
    { is_multiplexer: true },
    { multiplexer_ids: [1, 2] },
    { multiplexer_signal: 'Mux' },
    { spn: 190 },
    { choices: { 0: 'Off', 1: 'On' } },
  ];
  for (const patch of mutations) {
    const modInput = makeInputs(patch);
    const nextHash = mod.computeRecordingReviewDbcSignature(
      modInput.dbcs,
      modInput.dbcDetails,
      modInput.channels
    );
    assert.notEqual(nextHash, baseHash, `Expected signature change for ${JSON.stringify(patch)}`);
  }

  // Channel binding change
  const rebound = makeInputs({}, ['dbc_2']);
  assert.notEqual(
    mod.computeRecordingReviewDbcSignature(rebound.dbcs, rebound.dbcDetails, rebound.channels),
    baseHash
  );
});
