import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

const scope = await loadTsModule('src/utils/logReadScope.ts');
const source = await loadTsModule('src/utils/recordingSource.ts');
const cycle = await loadTsModule('src/utils/cycleCheck.ts');
const { describeLogAnalysisError } = await loadTsModule('src/utils/logAnalysisError.ts');
const { TrafficAnalysisPanel, createTrafficAnalysisSession } = await loadTsModule('src/components/TrafficAnalysisPanel.tsx');
const { UdsLogViewerPanel } = await loadTsModule('src/components/UdsLogViewerPanel.tsx');
const { LogCompareReadNotices } = await loadTsModule('src/components/LogComparisonPanel.tsx');
const { ReplayNoticeBanner } = await loadTsModule('src/components/ReplayNoticeBanner.tsx');

// Synthetic data. The shape follows TextReport.as_dict in backend/macvector/logging_io/text_formats.py.
const READING = {
  incomplete: false, incomplete_reason: null, skipped_line_count: 0, first_skipped_line: null,
  relative_times: false, recording_pause_count: 0,
};
const NOTE = 'This format has no end marker.';
const text = (over = {}, details = {}) => ({
  ...READING,
  ...over,
  source: {
    layout: 'candump log', time_base: 'epoch', recording_start: null, channel_names: { CAN1: 'can0', CAN2: 'vcan7' },
    undirected_frame_count: 0, other_line_count: 0, unsupported_frame_count: 0, loss_report_count: 0, notes: [NOTE],
    ...details,
  },
});
const LOSS = text({}, { loss_report_count: 2 });
const XL = text({}, { unsupported_frame_count: 1 });
const limits = (reading, frame_limit_reached = false) => ({ reading, frame_limit_reached });
const html = (type, props) => renderToStaticMarkup(React.createElement(type, props)).replace(/<!-- -->/g, '');

test('a file with a loss report or an unsupported frame is never read completely', () => {
  assert.equal(scope.isReadCompletely(limits(READING)), true);
  assert.equal(scope.isReadCompletely(limits(text())), true);
  assert.equal(scope.isReadCompletely(limits(LOSS)), false);
  assert.equal(scope.isReadCompletely(limits(XL)), false);
  // The end of the file was read, so these causes are not an unread rest.
  assert.equal(scope.hasUnreadRest(limits(LOSS)), false);
});

test('each cause names the part that was read', () => {
  for (const [reading, part] of [
    [text(), ''],
    [LOSS, 'the recorded frames'],
    [XL, 'the readable frames'],
    [text({ skipped_line_count: 1 }), 'the readable lines'],
    [text({ skipped_line_count: 1 }, { loss_report_count: 1 }), 'the readable frames'],
    [text({ incomplete: true }, { loss_report_count: 1 }), 'the recorded frames of the part that was read'],
  ]) assert.equal(scope.describeReadPart(limits(reading)), part);
  const file = { filename: 'a.log', channel_filter: 'CAN1' };
  assert.equal(scope.describeReadScope({ ...file, ...limits(LOSS) }), 'on CAN1 in the recorded frames of “a.log”');
  assert.equal(scope.describeReadScope({ ...file, ...limits(XL, true) }), 'on CAN1 in the readable frames of the part of “a.log” that was read');
});

test('lost data: a loss report is a number of times and an unsupported frame is no damaged line', () => {
  const lost = (reading) => scope.describeLostData({ reading });
  assert.equal(lost(text()), '');
  assert.equal(lost(LOSS), 'The file says 2 times that frames were lost during the recording. Which frames were lost is unknown.');
  assert.match(lost(text({}, { loss_report_count: 1 })), /says 1 time that/);
  assert.equal(lost(XL), '1 CAN XL or long J1939 frame was not read, because MacVector does not support them.');
  for (const reading of [LOSS, XL]) assert.doesNotMatch(lost(reading), /damaged|\bline/);
  const all = lost(text({ skipped_line_count: 3 }, { unsupported_frame_count: 2, loss_report_count: 1 }));
  assert.match(all, /^3 damaged lines were skipped\. .* 2 CAN XL or long J1939 frames were not read, .* says 1 time /);
  // A second recording in the file is not a missing end.
  const second = lost(text({ incomplete: true, incomplete_reason: 'a second recording starts at line 9. Only the first one was read.' }));
  assert.equal(second, 'The recording is incomplete: a second recording starts at line 9. Only the first one was read.');
});

test('the texts for ASC, BLF and CSV stay the same', () => {
  const reading = { ...READING, incomplete: true, incomplete_reason: 'The file is cut.', skipped_line_count: 2 };
  assert.equal(
    scope.describeLostData({ reading }),
    'The end of the recording is missing, so what came later is unknown. 2 damaged lines were skipped. What they contained is unknown.'
  );
  assert.equal(scope.describeReadPart(limits(reading)), 'the readable lines of the part that was read');
});

const trafficResult = (reading, { summary = {}, check = {} } = {}) => ({
  summary: {
    filename: 'a.log', channel_filter: null, bitrate: null, duration_s: 1, total_frames: 10, rx_frames: 10, tx_frames: 0,
    error_frames: 0, remote_frames: 0, fd_frames: 0, unique_ids: 1, avg_fps: 10, peak_1s_fps: 10, estimated_bus_load_pct: null,
    peak_bucket_bus_load_pct: null, truncated: true, frame_limit_reached: false, truncation_reason: 'The reason.',
    channels_seen: [{ channel: 'CAN1', frame_count: 10, share_pct: 100 }], reading, ...summary,
  },
  timeline: [], id_stats: [], anomalies: [],
  cycle_check: {
    tolerance_pct: 20, note: '', dbc_loaded: true, stream_limit_reached: false, late_uncertain: true,
    counts: { late: 0, missing: 0, not_checked: 0, within_limits: 1 },
    channels: [{ channel: 'CAN1', dbc_message_count: 1, dbc_messages_received: 1 }], messages: [], ...check,
  },
});
const notices = (reading) => {
  const r = trafficResult(reading);
  return Object.fromEntries(cycle.buildCycleNotices(r.cycle_check, r.summary).map((n) => [n.id, n]));
};

test('cycle check: uncertain results name the real cause and are not “ok”', () => {
  for (const [reading, cause] of [[LOSS, /says 2 times that frames were lost/], [XL, /1 CAN XL or long J1939 frame was not read/]]) {
    const { 'late-uncertain': late, 'within-limits': within } = notices(reading);
    assert.match(late.detail, cause);
    assert.doesNotMatch(late.detail, /damaged|line/i);
    assert.equal(within.tone, 'info');
    assert.match(within.title, /in the (recorded|readable) frames\.$/);
  }
  assert.equal(
    notices({ ...READING, skipped_line_count: 1 })['late-uncertain'].detail,
    'Damaged lines were skipped. A frame in a skipped line leaves a long interval that was not on the bus.'
  );
});

test('cycle check: the reason of a message does not name damaged lines for other causes', () => {
  const m = { reason: 'lines_skipped', reason_text: 'Damaged lines of the recording were skipped.' };
  assert.equal(cycle.describeCycleReason(m, LOSS), 'Frames are missing in the recording, and the message can be one of them.');
  assert.equal(cycle.describeCycleReason(m, { ...READING, skipped_line_count: 1 }), m.reason_text);
  assert.equal(cycle.describeCycleReason(m, text({ skipped_line_count: 1 })), m.reason_text);
  const other = { reason: 'never_seen', reason_text: 'Never received.' };
  assert.equal(cycle.describeCycleReason(other, LOSS), 'Never received.');
});

test('a file describes itself: start time, time base and interface names', () => {
  assert.deepEqual(source.describeRecordingSource(READING), []);
  assert.deepEqual(source.describeRecordingSource(undefined), []);
  assert.deepEqual(source.describeRecordingSource(text()), [
    'Absolute times are seconds since 1 January 1970 UTC.', 'Channels: CAN1 = can0, CAN2 = vcan7.',
  ]);
  const trc = text({}, { time_base: 'recording_start', recording_start: '2026-12-31T10:00:00.000', channel_names: { CAN1: null } });
  assert.deepEqual(source.describeRecordingSource(trc), ['Started 2026-12-31 10:00:00.000, local time of the recording computer.']);
  assert.equal(source.formatSourceChannel('CAN2', text()), 'CAN2 (vcan7)');
  assert.equal(source.formatSourceChannel('CAN1', trc), 'CAN1');
  assert.equal(source.formatSourceChannel('CAN1', undefined), 'CAN1');
});

test('traffic: direction totals, facts and missing frames are shown, and a loss-only empty file is not “empty”', () => {
  const render = (reading, options) => html(TrafficAnalysisPanel, {
    session: createTrafficAnalysisSession(trafficResult(reading, options), null, 'a.log'), initialFiles: [],
  });
  const page = render(text({}, { undirected_frame_count: 10, loss_report_count: 1 }));
  assert.match(page, /id="traffic-unknown-directions"[^>]*>RX and TX are not reliable: the file gives no direction for 10 frames/);
  assert.match(page, /id="traffic-source-info" class="notice-banner text-xs"><strong>candump log\.<\/strong>.*CAN2 = vcan7.*no end marker/);
  assert.match(page, /The result for “a\.log” is not complete: <strong>The reason\./);
  assert.doesNotMatch(render(text()), /traffic-unknown-directions/);
  const asc = render(READING);
  assert.doesNotMatch(asc, /traffic-source-info|traffic-unknown-directions/);
  assert.match(asc, /Analysis of “a\.log” bounded\/truncated: <strong>/);
  const empty = render(LOSS, { summary: { total_frames: 0, rx_frames: 0, channels_seen: [] } });
  assert.match(empty, /id="traffic-empty-frames"[^>]*>There are no CAN frames in the recorded frames of “a\.log”\./);
});

test('UDS: no match in a file with missing frames is not proof, and a limit text is only for a limit', () => {
  const render = (reading, truncation_reason) => html(UdsLogViewerPanel, {
    channels: {}, initialFiles: [], initialResult: {
      filename: 'a.log', channel: 'CAN1', request_id: 0x7e0, request_id_hex: '0x7E0', response_id: 0x7e8, response_id_hex: '0x7E8',
      is_extended: false, truncated: Boolean(truncation_reason), truncation_reason, reading, limits: { max_frames: 1000, max_records: 100 },
      summary: {
        scanned_frames: 5, matched_frames: 0, flow_control_frames: 0, decoded_count: 0, negative_response_count: 0,
        unsupported_count: 0, malformed_count: 0, incomplete_count: 0, skipped_non_classic_frames: 0,
      },
      records: [],
    },
  });
  const lossy = render(LOSS, 'The file says 2 time(s) that frames were lost.');
  assert.match(lossy, /The result is not complete: <strong>The file says 2/);
  assert.match(lossy, /there may have been UDS messages/);
  assert.match(lossy, /id="uds-source-info"/);
  assert.doesNotMatch(lossy, /\(Limit:/);
  const limited = render(undefined, 'Scan limited to 1000 CAN frames.');
  assert.match(limited, /Output truncated for bounded analysis: .*\(Limit: 1,000 frames/);
  assert.doesNotMatch(limited, /uds-source-info|may have been/);
});

test('comparison: each log has its own missing frames and facts', () => {
  const page = html(LogCompareReadNotices, {
    logs: [{ filename: 'a.asc', series: [], truncated: false }, { filename: 'b.log', series: [], truncated: false, reading: LOSS }],
  });
  assert.doesNotMatch(page, /a\.asc/);
  assert.match(page, /id="compare-lost-data-1"[^>]*><strong>b\.log: frames are missing\.<\/strong> The file says 2 times/);
  assert.match(page, /id="compare-source-info-1"[^>]*><strong>b\.log: candump log\./);
});

test('replay: the warning is shown, and a refusal is shown as the server wrote it', () => {
  const ok = html(ReplayNoticeBanner, { notice: { kind: 'info', text: 'Replaying a.log', warning: '1 damaged line was skipped.' } });
  assert.match(ok, /id="replay-warning".*The replay is not complete\.<\/strong> 1 damaged line was skipped\./);
  assert.doesNotMatch(html(ReplayNoticeBanner, { notice: { kind: 'info', text: 'Replaying a.log', warning: null } }), /replay-warning/);
  const detail = 'The recording uses channels that are not set up: CAN2. Add them, or choose one channel for the whole replay.';
  assert.match(html(ReplayNoticeBanner, { notice: { kind: 'error', text: detail } }), new RegExp(`role="alert"[^>]*>${detail}<`));
});

test('clear reasons of the text readers are not called a damaged file', () => {
  for (const reason of [
    'The file is not a candump recording. MacVector reads .log files only in the candump log format.',
    'This file holds the screen output of candump and not its log format.',
    'The recording has 17 interfaces. MacVector can read up to 16.',
    'The recording has more than 1000 interfaces. MacVector can read up to 16.',
    "PEAK TRC version '9.9' is not supported. MacVector reads versions 1.0.",
    'The TRC file has no valid $COLUMNS line, so its columns are not known.',
    'The lines of this file do not have the columns of TRC 1.1.',
    'The file is not a readable PEAK TRC recording. It has no version line and no version 1.0 lines.',
    'The recording is empty.',
  ]) {
    const info = describeLogAnalysisError(Object.assign(new Error(reason), { status: 400 }), 'a.log');
    assert.equal(info.hint, reason);
  }
  const parser = describeLogAnalysisError(Object.assign(new Error('unpack requires a buffer'), { status: 400 }), 'a.blf');
  assert.match(parser.hint, /probably damaged/);
});
