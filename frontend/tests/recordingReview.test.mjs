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

test('cursor sync maps between timeline ratio, plot area, nearest frame, and nearest signal point', () => {
  assert.equal(mod.ratioToCursorTime(0, 0, 20, 20), 0);
  assert.equal(mod.ratioToCursorTime(0.5, 0, 20, 20), 10);
  assert.equal(mod.ratioToCursorTime(1.5, 0, 20, 20), 20);
  assert.equal(mod.cursorTimeToRatio(5, 0, 20), 0.25);

  const frames = [{ rel_time: 0.0 }, { rel_time: 1.0 }, { rel_time: 2.0 }, { rel_time: 3.0 }];
  assert.equal(mod.findNearestFrameIndex(frames, 0.2), 0);
  assert.equal(mod.findNearestFrameIndex(frames, 1.8), 2);
  assert.equal(mod.findNearestFrameIndex(frames, 9.9), 3);
  assert.equal(mod.findNearestFrameIndex([], 1.0), -1);

  const points = [
    { t: 0.0, v: 10 },
    { t: 1.0, v: 20 },
    { t: 2.0, v: 99 },
    { t: 3.0, v: 15 },
  ];
  assert.deepEqual(mod.findNearestPointValue(points, 1.9), { t: 2.0, v: 99 });
  assert.deepEqual(mod.findNearestPointValue(points, 0.4), { t: 0.0, v: 10 });
  assert.equal(mod.findNearestPointValue([], 1.0), null);
});

test('createRequestGate rejects stale responses when newer cursor requests finish first', async () => {
  const gate = mod.createRequestGate();
  const applied = [];

  const req1 = gate.next();
  const req2 = gate.next();

  // Simulate req2 finishing before req1 (out-of-order network response).
  if (gate.isLatest(req2)) applied.push('pos-2');
  if (gate.isLatest(req1)) applied.push('pos-1');

  assert.deepEqual(applied, ['pos-2']);

  // Invalidate (e.g. user opens a different recording) cancels in-flight req2 too.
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
