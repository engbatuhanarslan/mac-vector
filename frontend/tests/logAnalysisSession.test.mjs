import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

const load = () => loadTsModule('src/utils/logAnalysisSession.ts');
const file = (filename) => ({ filename, format: 'asc', size_bytes: 1, modified_at: 1 });
const FILES = [file('new.asc'), file('old.asc')];
const text = (html) => html.replace(/<select.*?<\/select>/gs, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');

// Synthetic results with the fields that the panels read.
const READING = {
  incomplete: false, incomplete_reason: null, skipped_line_count: 0, first_skipped_line: null,
  relative_times: false, recording_pause_count: 0,
};
const j1939Result = (filename, channel = null) => ({
  summary: {
    filename, channel_filter: channel, duration_s: 1, total_frames: 1, j1939_frames: 1, control_unit_count: 0,
    dm1_message_count: 0, valid_dm1_message_count: 0, dm2_message_count: 0, malformed_message_count: 0,
    incomplete_transfer_count: 0, channels_seen: ['CAN1', 'CAN2'], truncated: false, frame_limit_reached: false, truncation_reason: null,
    reading: READING,
  },
  control_units: [], faults: [], timeline: [], malformed_messages: [],
});
const trafficResult = (filename, channel = null, over = {}) => ({
  summary: {
    filename, channel_filter: channel, bitrate: 250000, duration_s: 1, total_frames: 1, rx_frames: 1, tx_frames: 0,
    error_frames: 0, remote_frames: 0, fd_frames: 0, unique_ids: 1, avg_fps: 1, peak_1s_fps: 1,
    estimated_bus_load_pct: 1, peak_bucket_bus_load_pct: 1, truncated: false, frame_limit_reached: false, truncation_reason: null,
    reading: READING,
    channels_seen: [{ channel: 'CAN1', frame_count: 1, share_pct: 100 }], ...over,
  },
  timeline: [], id_stats: [], anomalies: [],
  cycle_check: {
    tolerance_pct: 20, note: 'Receive times.', dbc_loaded: false, stream_limit_reached: false, late_uncertain: false,
    counts: { late: 0, missing: 0, not_checked: 0, within_limits: 0 }, channels: [], messages: [],
  },
});

const PANELS = [
  { id: 'j1939', path: 'src/components/J1939DiagnosticsPanel.tsx', name: 'J1939DiagnosticsPanel', make: j1939Result, create: 'createJ1939AnalysisSession' },
  { id: 'traffic', path: 'src/components/TrafficAnalysisPanel.tsx', name: 'TrafficAnalysisPanel', make: trafficResult, create: 'createTrafficAnalysisSession' },
];

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

for (const { id, path, name, make, create } of PANELS) {
  const render = async (props) =>
    renderToStaticMarkup(React.createElement((await loadTsModule(path))[name], { initialFiles: FILES, ...props }));

  test(`${name}: a result of another recording is labelled and the selection is "not analyzed yet"`, async () => {
    const html = await render({ initialResult: make('old.asc') });
    assert.match(html, new RegExp(`id="${id}-not-analyzed"`));
    assert.match(text(html), /“new\.asc” · all channels is not analyzed yet\. The result below is for “old\.asc” · all channels\./);
    assert.match(text(html), /Result for “old\.asc” · all channels/);
  });

  test(`${name}: a result of another channel is labelled too`, async () => {
    const html = await render({ initialResult: make('new.asc', 'CAN2') });
    assert.match(text(html), /“new\.asc” · all channels is not analyzed yet\. The result below is for “new\.asc” · CAN2\./);
  });

  test(`${name}: a result of the selection carries its name and no notice`, async () => {
    const html = await render({ initialResult: make('new.asc') });
    assert.match(text(html), /Result for “new\.asc” · all channels/);
    assert.doesNotMatch(html, /not analyzed yet/);
  });

  test(`${name}: the selection changes while an analysis runs, and the user leaves and returns`, async () => {
    const session = (await loadTsModule(path))[create]();
    session.update({ file: 'old.asc', channel: 'CAN2' });
    const request = deferred();
    const done = session.run((scope) => {
      assert.deepEqual(scope, { filename: 'old.asc', channel: 'CAN2' });
      return request.promise;
    });
    session.update({ file: 'new.asc', channel: '' });
    // Rendering with the kept session is what a return to the tab does.
    const busy = await render({ session });
    assert.match(text(busy), /Analyzing “old\.asc” · CAN2… “new\.asc” · all channels is not analyzed yet\./);
    assert.match(busy, new RegExp(`id="btn-run-${id}-analysis"[^>]*disabled`));
    request.resolve(make('old.asc', 'CAN2'));
    await done;
    const html = await render({ session });
    assert.match(text(html), /“new\.asc” · all channels is not analyzed yet\. The result below is for “old\.asc” · CAN2\./);
  });

  test(`${name}: an analysis that fails after the user left removes the older result`, async () => {
    const session = (await loadTsModule(path))[create](make('old.asc'), null, 'new.asc');
    await session.run(() => Promise.reject(Object.assign(new Error('bad'), { status: 500 })));
    session.update({ channel: 'CAN1' });
    const html = await render({ session });
    assert.match(text(html), /Could not analyze “new\.asc”/);
    assert.match(text(html), /“new\.asc” · CAN1 is not analyzed yet\. The error below is for “new\.asc” · all channels\./);
    assert.doesNotMatch(html, /old\.asc<\/strong>/);
  });
}

test('a refreshed file list that changes the selection leaves the result with its recording', async () => {
  const { createLogAnalysisSession, describeAnalysisScope } = await load();
  const session = createLogAnalysisSession({ file: 'old.asc' });
  await session.run(async () => 'result');
  session.syncFiles(['new.asc', 'old.asc']);
  assert.equal(describeAnalysisScope(session.get()), null);
  session.syncFiles(['new.asc']);
  assert.equal(session.get().file, 'new.asc');
  assert.match(describeAnalysisScope(session.get()).title, /“new\.asc” · all channels is not analyzed yet/);
  session.syncFiles([]);
  assert.deepEqual(describeAnalysisScope(session.get()), {
    id: 'not-analyzed', title: 'No recording is selected.', detail: 'The result below is for “old.asc” · all channels.',
  });
});

test('one analysis at a time, and the older result keeps its own name meanwhile', async () => {
  const { createLogAnalysisSession, describeAnalysisScope } = await load();
  const session = createLogAnalysisSession({ file: 'a.asc', unit: '' });
  await session.run(async () => 'A');
  session.update({ file: 'b.asc' });
  const request = deferred();
  const done = session.run(() => request.promise, { unit: '' });
  await session.run(() => assert.fail('a second analysis must not start'));
  assert.deepEqual(describeAnalysisScope(session.get()), {
    id: 'analyzing', title: 'Analyzing “b.asc” · all channels…', detail: 'The result below is for “a.asc” · all channels.',
  });
  // A unit chosen in the older result must not filter the new one.
  session.update({ unit: 'CAN1:16' });
  request.resolve('B');
  await done;
  assert.deepEqual([session.get().result, session.get().analyzed.filename, session.get().unit], ['B', 'b.asc', '']);
});

test('moments and exports use the analyzed recording, and empty texts name it', async () => {
  const fault = {
    channel: 'CAN1', source_address: 0, sa_hex: '0x00', dm_type: 'DM1', spn: 1, spn_name: null, spn_ambiguous: false,
    conversion_method: 0, fmi: 1, raw_dtc_hex: '', first_seen: 5, last_seen: 5, first_rel_s: 0, last_rel_s: 0,
    message_count: 1, occurrence_count: 1, occurrence_changes: [], state: 'last_seen', cleared_at: null,
    cleared_rel_s: null, lamps: {}, first_seen_name: null, device_name_hex: null,
  };
  const { J1939DiagnosticsPanel } = await loadTsModule(PANELS[0].path);
  const { TrafficAnalysisPanel } = await loadTsModule(PANELS[1].path);
  const render = (Panel, initialResult) =>
    renderToStaticMarkup(React.createElement(Panel, { initialFiles: FILES, initialResult, onOpenMoment: () => {} }));
  assert.match(text(render(J1939DiagnosticsPanel, j1939Result('old.asc'))), /No faults listed in “old\.asc”\./);
  assert.match(render(J1939DiagnosticsPanel, { ...j1939Result('old.asc'), faults: [fault] }), /in “old\.asc”/);
  const empty = render(TrafficAnalysisPanel, trafficResult('old.asc', 'CAN1', { total_frames: 0 }));
  assert.match(text(empty), /“old\.asc” has no CAN frames on CAN1\./);
  assert.doesNotMatch(empty, /Selected log/);
  assert.match(empty, /title="Export the IDs of “old\.asc”"/);
  assert.match(text(render(TrafficAnalysisPanel, trafficResult('old.asc'))), /at 250 kbps/);
});
