import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

const utils = await loadTsModule('src/utils/cycleCheck.ts');
const { locateGap } = await loadTsModule('src/utils/recordingReview.ts');
const { TrafficAnalysisPanel, createTrafficAnalysisSession } = await loadTsModule('src/components/TrafficAnalysisPanel.tsx');

// Synthetic data. The shape follows backend/macvector/logging_io/cycle_checks.py.
const T0 = 1_700_000_000;
const READING = {
  incomplete: false, incomplete_reason: null, skipped_line_count: 0, first_skipped_line: null,
  relative_times: false, recording_pause_count: 0,
};
const moment = (rel, ms) => ({ timestamp: T0 + rel, relative_time: rel, interval_ms: ms });
const message = (over = {}) => ({
  channel: 'CAN1', message_name: 'Engine', dbc_filename: 'demo.dbc', arbitration_id: 0x100, id_hex: '0x100',
  is_extended: false, pgn: null, source_address: null, destination_address: null, expected_ms: 100,
  expected_is_dbc_default: false, limit_ms: 120, frame_count: 100, median_interval_ms: 100, longest_interval_ms: 110,
  late_interval_count: 0, first_late: null, worst_late: null, silent_at_end_ms: null, result: 'within_limits',
  reason: null, reason_text: null, ...over,
});
const LATE = message({
  message_name: 'Brakes', result: 'late', late_interval_count: 2, longest_interval_ms: 500,
  first_late: moment(2, 120.01), worst_late: moment(5, 500),
});
const MISSING = message({
  message_name: 'Gearbox', arbitration_id: 0x18f00503, id_hex: '0x18F00503', is_extended: true, pgn: 61445, result: 'missing',
  frame_count: 0, median_interval_ms: null, longest_interval_ms: null, late_interval_count: null,
  reason: 'never_seen', reason_text: 'Never received.',
});
const NOT_CHECKED = message({
  message_name: 'Lights', result: 'not_checked', expected_ms: null, limit_ms: null, late_interval_count: null,
  reason: 'no_cycle_time', reason_text: 'The DBC gives no cycle time.',
});
const result = ({ messages = [], summary = {}, ...check } = {}) => {
  const counts = { late: 0, missing: 0, not_checked: 0, within_limits: 0 };
  for (const m of messages) counts[m.result] += 1;
  return {
    summary: {
      filename: 'drive.asc', channel_filter: null, bitrate: null, duration_s: 10, total_frames: 100, rx_frames: 100,
      tx_frames: 0, error_frames: 0, remote_frames: 0, fd_frames: 0, unique_ids: 1, avg_fps: 10, peak_1s_fps: 10,
      estimated_bus_load_pct: null, peak_bucket_bus_load_pct: null, truncated: false, frame_limit_reached: false,
      truncation_reason: null, channels_seen: [{ channel: 'CAN1', frame_count: 100, share_pct: 100 }], reading: READING,
      ...summary,
    },
    timeline: [], id_stats: [], anomalies: [],
    cycle_check: {
      tolerance_pct: 20, note: 'Uses receive times.', dbc_loaded: true, stream_limit_reached: false, late_uncertain: false,
      counts, channels: [{ channel: 'CAN1', dbc_message_count: 10, dbc_messages_received: 3 }], messages, ...check,
    },
  };
};
const render = (r, { change, props } = {}) => {
  const session = createTrafficAnalysisSession(r, null, 'drive.asc');
  if (change) session.update(change);
  return renderToStaticMarkup(
    React.createElement(TrafficAnalysisPanel, {
      session, initialFiles: [{ filename: 'drive.asc', format: 'asc', size_bytes: 1, modified_at: 1 }],
      onOpenMoment: () => {}, ...props,
    })
  ).replace(/<!-- -->/g, '');
};
const notices = (options) => {
  const r = result(options);
  return Object.fromEntries(utils.buildCycleNotices(r.cycle_check, r.summary).map((n) => [n.id, n]));
};

test('tolerance: comma, dot and the limits are accepted, everything else gives a reason', () => {
  for (const [text, value] of [['20', 20], [' 12,5 ', 12.5], ['12.5', 12.5], ['0', 0], ['1000', 1000]]) {
    assert.deepEqual(utils.parseCycleTolerance(text), { value, error: null });
  }
  for (const text of ['', ' ', 'abc', '-1', '1000.1', '1e2', '5%', '1,000.5', 'Infinity', '.']) {
    const parsed = utils.parseCycleTolerance(text);
    assert.equal(parsed.value, null, text);
    assert.ok(parsed.error, text);
  }
});

test('tolerance: an invalid value is named at the field and cannot be analyzed', () => {
  const html = render(result(), { change: { tolerance: '-1' } });
  assert.match(html, /aria-invalid="true" aria-describedby="traffic-tolerance-error"/);
  assert.match(html, /id="traffic-tolerance-error"[^>]*role="alert">The tolerance must be from 0 to 1000 %\./);
  assert.match(html, /id="btn-run-traffic-analysis"[^>]*disabled/);
  assert.match(html, /The tolerance field has no valid value/);
  assert.doesNotMatch(render(result()), /id="btn-run-traffic-analysis"[^>]*disabled/);
});

test('tolerance: the result names its own tolerance and does not look current after a change', () => {
  const r = result({ messages: [message()] });
  const same = render(r, { change: { tolerance: '20,0' } });
  assert.match(same, /checked with 20 % tolerance/);
  assert.doesNotMatch(same, /Not the entered tolerance|id="traffic-tolerance-/);
  const changed = render(r, { change: { tolerance: '50' } });
  assert.match(changed, /checked with 20 % tolerance/);
  assert.match(changed, /Not the entered tolerance/);
  assert.match(changed, /A tolerance of 50 % is not analyzed yet\.<\/strong> The cycle times below are checked with 20 %\./);
  const describe = (over) => utils.describeTolerance({ tolerance: '50', runningTolerance: 50, running: {}, result: r, ...over })?.id;
  assert.equal(describe({}), 'tolerance-analyzing');
  assert.equal(describe({ tolerance: '60' }), 'tolerance-not-analyzed');
  assert.equal(describe({ running: null }), 'tolerance-not-analyzed');
  assert.equal(describe({ result: null }), undefined);
  // A kept result brings its own tolerance back into the field.
  assert.equal(createTrafficAnalysisSession(result({ tolerance_pct: 35 })).get().tolerance, '35');
});

test('table: late and missing come first and stay apart, and the order of the analysis is kept', () => {
  const second = { ...LATE, message_name: 'Second' };
  const groups = utils.groupCycleMessages([message(), NOT_CHECKED, LATE, MISSING, second]);
  assert.deepEqual(groups.map((g) => g.result), ['late', 'missing', 'not_checked', 'within_limits']);
  assert.deepEqual(groups[0].messages.map((m) => m.message_name), ['Brakes', 'Second']);
  const html = render(result({ messages: [LATE, MISSING, NOT_CHECKED, message()] }));
  for (const r of ['late', 'missing', 'not_checked', 'within_limits']) {
    assert.match(html, new RegExp(`id="cycle-count-${r}"><strong>1</strong>`));
  }
  assert.match(html, /This is no fault if the DBC belongs to another network/);
  assert.match(html, /CAN1: 3 of 10 DBC messages received/);
  assert.match(html, /Uses receive times\./);
  assert.match(html, /The DBC gives no cycle time\./);
});

test('table: unknown values are dashes, and a value just over the limit does not look equal to it', () => {
  assert.equal(utils.formatCycleMs(null), '—');
  assert.equal(utils.formatCycleMs(120.01), '120.01 ms');
  assert.equal(utils.formatCycleMs(0), '0 ms');
  const html = render(result({ messages: [MISSING] }));
  const row = html.slice(html.indexOf('Gearbox'));
  assert.equal((row.match(/<td class="num">—<\/td>/g) ?? []).length, 3);
  assert.doesNotMatch(row.slice(0, row.indexOf('</tr>')), />0</);
});

test('table: J1939 rows show PGN, source and a destination only when present', () => {
  const j1939 = { ...MISSING, source_address: 3 };
  assert.equal(utils.describeCycleSource(j1939), 'CAN1 · PGN 61445 (0xF005) · SA 0x03');
  assert.equal(utils.describeCycleSource({ ...j1939, destination_address: 0xff }), 'CAN1 · PGN 61445 (0xF005) · SA 0x03 · DA 0xFF');
  assert.equal(utils.describeCycleSource(MISSING), 'CAN1 · PGN 61445 (0xF005) · SA —');
  assert.equal(utils.describeCycleSource(message()), 'CAN1 · 0x100');
});

test('table: a default cycle time of the DBC is marked and explained', () => {
  assert.match(render(result({ messages: [message({ expected_is_dbc_default: true })] })), /DBC default<\/div>.*“DBC default” means/);
  assert.doesNotMatch(render(result({ messages: [message()] })), /DBC default/);
});

test('jump: a late row opens the whole interval, not only its end', () => {
  const gap = utils.toRecordingGap(LATE, LATE.worst_late, 0);
  assert.equal(gap.end, T0 + 5);
  assert.equal(gap.start, T0 + 4.5);
  assert.match(gap.title, /Brakes \(CAN1 · 0x100\)/);
  assert.match(gap.note, /^500 ms, limit 120 ms\.$/);
  assert.equal(utils.describeCycleGap(LATE.worst_late), '4.500 s – 5.000 s');
  const html = render(result({ messages: [LATE] }));
  assert.match(html, /<button[^>]*aria-label="Open worst late interval of Brakes, [^"]*4\.500 s – 5\.000 s, in Recording Review"/);
  assert.match(html, /First: 1\.880 s – 2\.000 s/);
  assert.match(html, /class="cycle-row-link"/);
  const noJump = render(result({ messages: [LATE] }), { props: { onOpenMoment: undefined } });
  assert.doesNotMatch(noJump, /cycle-row-link|cycle-moment/);
  assert.match(noJump, /Worst: 4\.500 s – 5\.000 s/);
});

test('jump: a message that stopped may have no frame at the end, and a pause can limit the interval', () => {
  const stopped = { ...LATE, silent_at_end_ms: 500 };
  assert.match(utils.toRecordingGap(stopped, stopped.worst_late, 0).note, /there may be no frame of it at the end/);
  assert.doesNotMatch(utils.toRecordingGap(stopped, stopped.first_late, 0).note, /no frame/);
  assert.match(utils.toRecordingGap(LATE, LATE.worst_late, 1).note, /start or end at a pause/);
  assert.match(render(result({ messages: [stopped] })), /Silent for 500 ms until 10\.000 s, the end of what was read/);
  const paused = result({ messages: [stopped], summary: { reading: { ...READING, recording_pause_count: 1 } } });
  assert.match(render(paused), /Silent for 500 ms before the recording ended or paused/);
});

test('jump: both ends of the interval become cursor positions', () => {
  const inside = locateGap({ start: T0 + 4.5, end: T0 + 5 }, T0, 10);
  assert.ok(inside.startS >= 4.5 && inside.startS < 4.50001);
  assert.ok(Math.abs(inside.endS - 5) < 1e-5);
  assert.equal(inside.inRange, true);
  assert.equal(locateGap({ start: T0 + 9, end: T0 + 12 }, T0, 10).inRange, false);
});

test('states: no DBC names the channels and the next step', () => {
  const none = notices({ dbc_loaded: false, channels: [] });
  assert.equal(none['no-dbc'].title, 'No DBC is loaded for CAN1.');
  assert.match(none['no-dbc'].detail, /bind it to the channel in Bus & Hardware Config, then analyze again/);
  assert.equal(none['nothing-checked'], undefined);
  const two = [{ channel: 'CAN1', frame_count: 1, share_pct: 50 }, { channel: 'CAN2', frame_count: 1, share_pct: 50 }];
  assert.equal(notices({ messages: [message()], summary: { channels_seen: two } })['no-dbc'].title, 'No DBC is loaded for CAN2.');
  // The filter removes the other channel from the result.
  assert.equal(notices({ messages: [message()], summary: { channels_seen: two, channel_filter: 'CAN1' } })['no-dbc'], undefined);
  assert.match(notices({ dbc_loaded: false, channels: [], summary: { channels_seen: [] } })['no-dbc'].title, /any channel/);
});

test('states: nothing to check, the stream limit and uncertain late results', () => {
  assert.equal(notices({})['nothing-checked'].title, 'There is nothing to check.');
  assert.equal(notices({ messages: [NOT_CHECKED] })['nothing-checked'].title, 'No cycle time could be checked.');
  assert.equal(notices({ messages: [LATE] })['nothing-checked'], undefined);
  assert.equal(notices({ messages: [LATE], stream_limit_reached: true })['stream-limit'].tone, 'warn');
  assert.match(notices({ messages: [LATE], late_uncertain: true })['late-uncertain'].detail, /not on the bus/);
  assert.match(render(result({ summary: { total_frames: 0 }, messages: [MISSING] })), /id="cycle-check"/);
});

test('states: within limits is a good result only when nothing is open', () => {
  const ok = (options) => notices({ messages: [message()], ...options })['within-limits']?.tone;
  assert.equal(ok({}), 'ok');
  assert.equal(ok({ messages: [message(), NOT_CHECKED] }), 'info');
  assert.equal(ok({ stream_limit_reached: true }), 'info');
  assert.equal(ok({ summary: { frame_limit_reached: true } }), 'info');
  assert.equal(ok({ summary: { reading: { ...READING, incomplete: true } } }), 'info');
  assert.equal(ok({ summary: { reading: { ...READING, skipped_line_count: 1 } } }), 'info');
  const cut = notices({ messages: [message()], summary: { reading: { ...READING, incomplete: true } } });
  assert.equal(cut['within-limits'].title, 'No late or missing message among 1 message that could be checked in the part that was read.');
  assert.equal(ok({ messages: [message(), MISSING] }), undefined);
  assert.equal(ok({ messages: [message(), LATE] }), undefined);
  assert.equal(ok({ messages: [NOT_CHECKED] }), undefined);
});

test('states: pauses are announced without calling a listed gap a pause', () => {
  const summary = { reading: { ...READING, recording_pause_count: 1 } };
  const split = { ...NOT_CHECKED, reason: 'split_by_pauses' };
  assert.equal(notices({ summary, messages: [message()] }).pauses.tone, 'info');
  assert.match(notices({ summary, messages: [split] }).pauses.detail, /^1 message could not be checked/);
  const html = render(result({ summary }));
  assert.match(html, /The recording has 1 pause\./);
  assert.match(html, /can show a pause as an interval gap/);
  assert.match(html, /does not show which gap is a pause/);
  assert.doesNotMatch(render(result()), /traffic-recording-pauses/);
});

test('states: relative times warn for the whole traffic result', () => {
  const html = render(result({ summary: { total_frames: 5, reading: { ...READING, relative_times: true } } }));
  assert.match(html, /id="traffic-relative-times"[^>]*notice-banner-error/);
  assert.match(html, /Duration, rates, bus load, intervals, gaps, bursts and cycle times cannot be used/);
  assert.match(html, /Est\. Bus Load<span class="wrong-time-mark" role="img" aria-label="\(wrong time\)"/);
  assert.doesNotMatch(render(result()), /wrong-time-mark|relative-times/);
});

test('states: a file without frames is called empty only when it was read completely', () => {
  const empty = (reading) => render(result({ summary: { total_frames: 0, reading: { ...READING, ...reading } } }));
  assert.match(empty({}), /“drive\.asc” has no CAN frames/);
  assert.match(empty({ incomplete: true }), /no CAN frames in the part of “drive\.asc” that was read/);
  assert.match(empty({ skipped_line_count: 1 }), /no CAN frames in the readable lines of “drive\.asc”/);
});
