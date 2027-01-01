import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

const READING = {
  incomplete: false, incomplete_reason: null, skipped_line_count: 0, first_skipped_line: null,
  relative_times: false, recording_pause_count: 0,
};
const NO_CHECK = {
  tolerance_pct: 20, note: 'Receive times.', dbc_loaded: false, stream_limit_reached: false, late_uncertain: false,
  counts: { late: 0, missing: 0, not_checked: 0, within_limits: 0 }, channels: [], messages: [],
};

test('Traffic Analysis utils: distinguishes 0.0 ms from unavailable, sorts/filters IDs, and escapes CSV cleanly', async () => {
  const {
    buildTimelineSvgPath,
    buildTrafficIdsCsv,
    filterAndSortTrafficIds,
    formatBusLoadPct,
    formatIntervalMs,
    selectTopTalkers,
  } = await loadTsModule('src/utils/trafficAnalysis.ts');

  assert.equal(formatIntervalMs(0), '0.0 ms');
  assert.equal(formatIntervalMs(0.04), '0.04 ms');
  assert.equal(formatIntervalMs(12.34), '12.3 ms');
  assert.equal(formatIntervalMs(null), '—');
  assert.equal(formatIntervalMs(undefined), '—');
  assert.equal(formatIntervalMs(-1), '—');

  assert.equal(formatBusLoadPct(0), '0.00%');
  assert.equal(formatBusLoadPct(23.456), '23.46%');
  assert.equal(formatBusLoadPct(null), '—');

  const rows = [
    {
      channel: 'CAN1',
      arbitration_id: 0x100,
      id_hex: '0x100',
      is_extended: false,
      direction: 'Rx',
      dbc_message_name: 'Inverter, "Status"',
      frame_count: 100,
      share_pct: 66.67,
      avg_hz: 50.0,
      min_dlc: 8,
      max_dlc: 8,
      dlc_varied: false,
      changing_byte_count: 3,
      min_interval_ms: 19.5,
      mean_interval_ms: 20.0,
      p95_interval_ms: 21.0,
      max_interval_ms: 25.0,
      interval_variation_ms: 0.0,
      anomaly_flags: [],
    },
    {
      channel: 'CAN1',
      arbitration_id: 0x201,
      id_hex: '0x201',
      is_extended: false,
      direction: 'Tx',
      dbc_message_name: null,
      frame_count: 50,
      share_pct: 33.33,
      avg_hz: 25.0,
      min_dlc: 4,
      max_dlc: 8,
      dlc_varied: true,
      changing_byte_count: 1,
      min_interval_ms: null,
      mean_interval_ms: null,
      p95_interval_ms: null,
      max_interval_ms: null,
      interval_variation_ms: null,
      anomaly_flags: ['dlc_change'],
    },
  ];

  // Filter by anomaly flag
  const flagged = filterAndSortTrafficIds(rows, {
    query: '',
    direction: 'all',
    onlyAnomalies: true,
    sortField: 'frame_count',
    sortDir: 'desc',
  });
  assert.equal(flagged.length, 1);
  assert.equal(flagged[0].id_hex, '0x201');

  // Sort ascending by frame_count
  const asc = filterAndSortTrafficIds(rows, {
    query: '',
    direction: 'all',
    onlyAnomalies: false,
    sortField: 'frame_count',
    sortDir: 'asc',
  });
  assert.deepEqual(
    asc.map((r) => r.id_hex),
    ['0x201', '0x100']
  );

  // Top talkers
  assert.equal(selectTopTalkers(rows, 1)[0].id_hex, '0x100');

  // CSV escaping
  const csv = buildTrafficIdsCsv(rows);
  assert.match(csv, /"Inverter, ""Status"""/);
  assert.match(csv, /dlc_change/);

  // Timeline SVG path
  const path = buildTimelineSvgPath(
    [
      { start_rel_s: 0, end_rel_s: 1, frame_count: 10, fps: 10, error_count: 0, unique_ids: 1, estimated_bus_load_pct: null },
      { start_rel_s: 1, end_rel_s: 2, frame_count: 30, fps: 30, error_count: 1, unique_ids: 2, estimated_bus_load_pct: null },
    ],
    540,
    130,
    40
  );
  assert.match(path, /^M /);
  assert.match(path, / L /);
});

test('Traffic Analysis SSR integration: renders empty, populated/truncated TrafficAnalysisPanel and BusStatistics tab switcher', async () => {
  const { TrafficAnalysisPanel } = await loadTsModule('src/components/TrafficAnalysisPanel.tsx');
  const { BusStatistics } = await loadTsModule('src/components/BusStatistics.tsx');

  // 1. Empty logs state
  const emptyHtml = renderToStaticMarkup(
    React.createElement(TrafficAnalysisPanel, {
      initialFiles: [],
    })
  );
  assert.match(emptyHtml, /Offline Log Traffic Profiler/);
  assert.match(emptyHtml, /id="sel-traffic-log-file"/);
  assert.match(emptyHtml, /id="sel-traffic-bitrate"/);
  assert.match(emptyHtml, /id="traffic-empty-logs"/);

  // 2. Populated + truncated state
  const populatedHtml = renderToStaticMarkup(
    React.createElement(TrafficAnalysisPanel, {
      initialFiles: [{ filename: 'road.asc', format: 'asc', size_bytes: 4096, modified_at: 1 }],
      initialResult: {
        summary: {
          filename: 'road.asc',
          channel_filter: null,
          bitrate: 500000,
          duration_s: 2.0,
          total_frames: 150,
          rx_frames: 100,
          tx_frames: 50,
          error_frames: 2,
          remote_frames: 0,
          fd_frames: 0,
          unique_ids: 2,
          avg_fps: 75.0,
          peak_1s_fps: 110.0,
          estimated_bus_load_pct: 1.68,
          peak_bucket_bus_load_pct: 3.12,
          truncated: true,
          frame_limit_reached: false,
          reading: READING,
          truncation_reason: 'Anomalies capped at 200 events.',
          channels_seen: [{ channel: 'CAN1', frame_count: 150, share_pct: 100.0 }],
        },
        cycle_check: NO_CHECK,
        timeline: [
          { start_rel_s: 0, end_rel_s: 1, frame_count: 50, fps: 50, error_count: 0, unique_ids: 2, estimated_bus_load_pct: 1.1 },
          { start_rel_s: 1, end_rel_s: 2, frame_count: 100, fps: 100, error_count: 2, unique_ids: 2, estimated_bus_load_pct: 3.12 },
        ],
        id_stats: [
          {
            channel: 'CAN1',
            arbitration_id: 0x100,
            id_hex: '0x100',
            is_extended: false,
            direction: 'Rx',
            dbc_message_name: 'Inverter_Status',
            frame_count: 100,
            share_pct: 66.67,
            avg_hz: 50.0,
            min_dlc: 8,
            max_dlc: 8,
            dlc_varied: false,
            changing_byte_count: 3,
            min_interval_ms: 20.0,
            mean_interval_ms: 20.0,
            p95_interval_ms: 20.0,
            max_interval_ms: 20.0,
            interval_variation_ms: 0.0,
            anomaly_flags: [],
          },
        ],
        anomalies: [
          {
            type: 'error_cluster',
            timestamp: 101.0,
            relative_time: 1.0,
            channel: 'CAN1',
            arbitration_id: null,
            id_hex: null,
            summary: 'Error frames observed: 2 error frame(s)',
            details: 'Bucket contained 2 error frame(s).',
          },
        ],
      },
    })
  );
  assert.match(populatedHtml, /id="traffic-truncation-banner"/);
  assert.match(populatedHtml, /1\.68%/);
  assert.match(populatedHtml, /Inverter_Status/);
  assert.match(populatedHtml, /0\.0 ms/);
  assert.match(populatedHtml, /Error Cluster/);

  // 3. BusStatistics segmented tab switcher renders both Live and Traffic views cleanly
  const mockStatus = {
    running: false,
    recording: false,
    replaying: false,
    channels: {},
  };
  const liveStatsHtml = renderToStaticMarkup(
    React.createElement(BusStatistics, {
      channels: {},
      status: mockStatus,
      snapshot: { messages: [], errors: [] },
      error: '',
    })
  );
  assert.match(liveStatsHtml, /id="tab-stats-live"/);
  assert.match(liveStatsHtml, /id="tab-stats-traffic"/);
  assert.match(liveStatsHtml, /Live Bus Statistics/);
  assert.match(liveStatsHtml, /Log Traffic Analysis/);

  const trafficTabHtml = renderToStaticMarkup(
    React.createElement(BusStatistics, {
      channels: {},
      status: mockStatus,
      snapshot: { messages: [], errors: [] },
      error: '',
      initialTab: 'traffic',
    })
  );
  assert.match(trafficTabHtml, /Offline Log Traffic Profiler/);
});

test('item 8: a channel without frames in a partly read log does not read as "has no CAN frames"', async () => {
  const { TrafficAnalysisPanel } = await loadTsModule('src/components/TrafficAnalysisPanel.tsx');
  const html = (over) =>
    renderToStaticMarkup(
      React.createElement(TrafficAnalysisPanel, {
        initialFiles: [{ filename: 'road.blf', format: 'blf', size_bytes: 1, modified_at: 1 }],
        initialResult: {
          summary: {
            filename: 'road.blf', channel_filter: 'CAN2', bitrate: null, duration_s: 0, total_frames: 0, rx_frames: 0,
            tx_frames: 0, error_frames: 0, remote_frames: 0, fd_frames: 0, unique_ids: 0, avg_fps: 0, peak_1s_fps: 0,
            estimated_bus_load_pct: null, peak_bucket_bus_load_pct: null, truncated: false, frame_limit_reached: false, reading: READING,
            truncation_reason: null, channels_seen: [], ...over,
          },
          timeline: [], id_stats: [], anomalies: [], cycle_check: NO_CHECK,
        },
      })
    ).replace(/<!-- -->/g, '');
  const limited = { truncated: true, frame_limit_reached: true, truncation_reason: 'Scan limited to 500000 CAN frames.' };
  assert.match(html(limited), /There are no CAN frames on CAN2 in the part of “road\.blf” that was read\./);
  assert.doesNotMatch(html(limited), /has no CAN frames/);
  assert.match(html({}), /“road\.blf” has no CAN frames on CAN2\./);
  // The other negative statements of the panel follow the same rule.
  assert.match(html({ ...limited, total_frames: 1 }), /DLC changes observed on CAN2 in the part of “road\.blf” that was read\./);
  assert.match(html({ total_frames: 1, truncated: true }), /DLC changes observed on CAN2 in “road\.blf”\./);
});
