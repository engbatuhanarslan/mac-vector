import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

const { formatFrameId, describeFrameId } = await loadTsModule('src/utils/frameId.ts');
const { updateOverwriteMapBatch } = await loadTsModule('src/utils/streamIngestion.ts');
const { TraceWindow } = await loadTsModule('src/components/TraceWindow.tsx');
const { cursorForTimestamp } = await loadTsModule('src/utils/recordingReview.ts');

const frame = (over = {}) => ({
  seq: 1, timestamp: 1, rel_time: 1, dt: 0, channel: 'CAN1', direction: 'Rx', arbitration_id: 0,
  id_hex: '0x00000000', frame_type: 'Ext', is_extended: true, is_fd: false, is_remote: false, is_error: false,
  dlc: 0, data_hex: '', data_ascii: '', signals: {}, ...over,
});
const error = (over = {}) => frame({ is_error: true, frame_type: 'ERR', ...over });

test('an error frame without an ID shows a dash, a real frame with ID 0 keeps its ID', () => {
  assert.equal(formatFrameId(error()), '—');
  assert.equal(formatFrameId(error(), 'dec'), '—');
  assert.doesNotMatch(describeFrameId(error()), /0x0/);

  assert.equal(formatFrameId(frame()), '0x00000000');
  assert.equal(formatFrameId(frame(), 'dec'), '0');
  assert.equal(formatFrameId(frame({ id_hex: '0x000', is_remote: true })), '0x000');
  // Same rule as the backend: an ID or data means that the error frame is identified.
  assert.equal(formatFrameId(error({ data_hex: '01' })), '0x00000000');
  assert.equal(formatFrameId(error({ arbitration_id: 0x123, id_hex: '0x123' })), '0x123');
});

test('Trace keeps error frames and a real message 0x0 in separate rows with the right ID', () => {
  const frames = [frame({ seq: 1, timestamp: 1 }), error({ seq: 2, timestamp: 2 }), error({ seq: 3, timestamp: 3 })];
  const map = updateOverwriteMapBatch(new Map(), frames);
  assert.deepEqual([...map.values()].map((e) => [e.count, formatFrameId(e.frame)]), [[1, '0x00000000'], [2, '—']]);

  const html = renderToStaticMarkup(
    React.createElement(TraceWindow, {
      overwriteMap: map, scrollFrames: frames, channels: {}, displayMode: 'overwrite', paused: false,
      running: false, onClear: () => {}, onTogglePause: () => {}, onDisplayModeChange: () => {},
    })
  );
  const cells = [...html.matchAll(/title="([^"]*)">(—|0x00000000)<\/td>/g)].map((m) => m.slice(1, 3));
  assert.deepEqual(cells.sort(), [['0x00000000 (0)', '0x00000000'], ['Error frame without a CAN ID', '—']].sort());
});

test('an absolute log time becomes a cursor that includes the frame at that time', () => {
  const start = 1_700_000_000.123456;
  for (const rel of [0, 0.1, 1.234567, 9.999999]) {
    const { cursorS, inRange } = cursorForTimestamp(start + rel, start, 10);
    assert.equal(inRange, true);
    assert.ok(cursorS >= rel, `${cursorS} must reach ${rel}`);
  }
  assert.deepEqual(cursorForTimestamp(start + 20, start, 10), { cursorS: 10, inRange: false });
  assert.deepEqual(cursorForTimestamp(start - 1, start, 10), { cursorS: 0, inRange: false });
  assert.deepEqual(cursorForTimestamp(start, null, 0), { cursorS: 0, inRange: false });
});
