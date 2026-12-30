import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

test('UDS Log Viewer utils: validates channel, 11-bit/29-bit CAN IDs, and prevents same req/resp IDs', async () => {
  const { parseUdsCanId, validateUdsInspectForm } = await loadTsModule(
    'src/utils/udsLogViewer.ts'
  );

  // Valid 11-bit hex & decimal
  assert.deepEqual(parseUdsCanId('0x7E0', false, 'Request CAN ID'), {
    value: 0x7e0,
    error: null,
  });
  assert.deepEqual(parseUdsCanId('2024', false, 'Response CAN ID'), {
    value: 2024,
    error: null,
  });

  // Out of 11-bit range
  const outOfRange11 = parseUdsCanId('0x800', false, 'Request CAN ID');
  assert.equal(outOfRange11.value, null);
  assert.match(outOfRange11.error, /11-bit/);

  // Valid 29-bit extended
  assert.deepEqual(parseUdsCanId('0x18DA10F1', true, 'Request CAN ID'), {
    value: 0x18da10f1,
    error: null,
  });

  // Duplicate req/resp ID rejected
  const dup = validateUdsInspectForm({
    filename: 'capture.asc',
    channel: 'CAN1',
    requestIdText: '0x7E0',
    responseIdText: '0x7E0',
    isExtended: false,
  });
  assert.equal(dup.valid, false);
  assert.match(dup.error, /different/);

  // Missing channel rejected
  const noCh = validateUdsInspectForm({
    filename: 'capture.asc',
    channel: '   ',
    requestIdText: '0x7E0',
    responseIdText: '0x7E8',
    isExtended: false,
  });
  assert.equal(noCh.valid, false);
  assert.match(noCh.error, /channel/i);

  // Valid form
  const ok = validateUdsInspectForm({
    filename: 'capture.asc',
    channel: 'CAN1',
    requestIdText: '0x7E0',
    responseIdText: '0x7E8',
    isExtended: false,
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.requestId, 0x7e0);
  assert.equal(ok.responseId, 0x7e8);
});

test('UDS Log Viewer utils: filters records by query, status, and role and formats timestamps/badges', async () => {
  const {
    filterUdsRecords,
    formatIsoTpBadge,
    formatUdsStatusLabel,
    formatUdsTimestamp,
    getUdsStatusBadgeClass,
  } = await loadTsModule('src/utils/udsLogViewer.ts');

  const records = [
    {
      index: 1,
      timestamp: 1000.05,
      end_timestamp: 1000.075,
      relative_time: 0.05,
      channel: 'CAN1',
      direction: 'Rx',
      role: 'response',
      arbitration_id: 0x7e8,
      id_hex: '0x7E8',
      is_extended: false,
      isotp_type: 'multi_frame',
      frame_count: 3,
      status: 'decoded',
      record_type: 'positive_response',
      service_id: 0x22,
      service_hex: '0x22',
      service_name: 'ReadDataByIdentifier',
      response_sid: 0x62,
      subfunction: null,
      subfunction_name: null,
      did: 0xf190,
      did_hex: '0xF190',
      did_name: 'VIN',
      dids: ['0xF190'],
      nrc: null,
      nrc_hex: null,
      nrc_name: null,
      summary: 'PosResp ReadDataByIdentifier 0xF190 (VIN, 17 B)',
      issue: null,
      payload_length: 20,
      payload_hex: '62 F1 90 57 44 42',
      payload_truncated: false,
    },
    {
      index: 2,
      timestamp: 1000.11,
      end_timestamp: 1000.11,
      relative_time: 0.11,
      channel: 'CAN1',
      direction: 'Rx',
      role: 'response',
      arbitration_id: 0x7e8,
      id_hex: '0x7E8',
      is_extended: false,
      isotp_type: 'single_frame',
      frame_count: 1,
      status: 'negative_response',
      record_type: 'negative_response',
      service_id: 0x22,
      service_hex: '0x22',
      service_name: 'ReadDataByIdentifier',
      response_sid: 0x7f,
      subfunction: null,
      subfunction_name: null,
      did: null,
      did_hex: null,
      did_name: null,
      dids: [],
      nrc: 0x31,
      nrc_hex: '0x31',
      nrc_name: 'requestOutOfRange',
      summary: 'NRC 0x31 (requestOutOfRange) for ReadDataByIdentifier (0x22)',
      issue: null,
      payload_length: 3,
      payload_hex: '7F 22 31',
      payload_truncated: false,
    },
  ];

  assert.equal(filterUdsRecords(records, { query: 'F190', status: 'all', role: 'all' }).length, 1);
  assert.equal(
    filterUdsRecords(records, { query: 'requestOutOfRange', status: 'negative_response', role: 'response' }).length,
    1
  );
  assert.equal(filterUdsRecords(records, { query: '', status: 'all', role: 'request' }).length, 0);

  assert.equal(formatUdsTimestamp(1000.05, 0.05, 'rel'), '+0.050000s');
  assert.equal(formatUdsTimestamp(1000.05, 0.05, 'abs'), '1000.050000');
  assert.equal(formatIsoTpBadge('multi_frame', 3), 'MF (3)');
  assert.equal(formatUdsStatusLabel('negative_response'), 'Negative Resp');
  assert.equal(getUdsStatusBadgeClass('decoded'), 'badge-emerald');
  assert.equal(getUdsStatusBadgeClass('negative_response'), 'badge-coral');
  assert.equal(getUdsStatusBadgeClass('incomplete'), 'badge-amber');
});

test('UDS Log Viewer SSR integration: renders empty, decoded/NRC/truncated states, and integrates in log analysis UI', async () => {
  const { UdsLogViewerPanel } = await loadTsModule('src/components/UdsLogViewerPanel.tsx');

  // Empty log files state
  const emptyHtml = renderToStaticMarkup(
    React.createElement(UdsLogViewerPanel, {
      initialFiles: [],
    })
  );
  assert.match(emptyHtml, /Passive UDS Log Viewer/);
  assert.match(emptyHtml, /Read-Only/);
  assert.match(emptyHtml, /id="sel-uds-log-file"/);
  assert.match(emptyHtml, /id="inp-uds-channel"/);
  assert.match(emptyHtml, /id="sel-uds-id-format"/);
  assert.match(emptyHtml, /id="inp-uds-req-id"/);
  assert.match(emptyHtml, /id="inp-uds-res-id"/);
  assert.match(emptyHtml, /No recorded local log files/);

  // Populated & truncated result state
  const populatedHtml = renderToStaticMarkup(
    React.createElement(UdsLogViewerPanel, {
      initialFiles: [{ filename: 'uds.csv', format: 'csv', size_bytes: 1024, modified_at: 1 }],
      initialFilename: 'uds.csv',
      initialResult: {
        filename: 'uds.csv',
        channel: 'CAN1',
        request_id: 0x7e0,
        request_id_hex: '0x7E0',
        response_id: 0x7e8,
        response_id_hex: '0x7E8',
        is_extended: false,
        truncated: true,
        truncation_reason: 'Output limited to 1000 UDS records.',
        limits: { max_frames: 500000, max_records: 1000 },
        summary: {
          scanned_frames: 14,
          matched_frames: 12,
          ignored_channel_frames: 2,
          ignored_other_id_frames: 0,
          skipped_non_classic_frames: 0,
          skipped_error_or_remote_frames: 0,
          flow_control_frames: 1,
          total_records: 2,
          decoded_count: 1,
          negative_response_count: 1,
          unsupported_count: 0,
          malformed_count: 0,
          incomplete_count: 0,
        },
        records: [
          {
            index: 1,
            timestamp: 1000.06,
            end_timestamp: 1000.075,
            relative_time: 0.06,
            channel: 'CAN1',
            direction: 'Rx',
            role: 'response',
            arbitration_id: 0x7e8,
            id_hex: '0x7E8',
            is_extended: false,
            isotp_type: 'multi_frame',
            frame_count: 3,
            status: 'decoded',
            record_type: 'positive_response',
            service_id: 0x22,
            service_hex: '0x22',
            service_name: 'ReadDataByIdentifier',
            response_sid: 0x62,
            subfunction: null,
            subfunction_name: null,
            did: 0xf190,
            did_hex: '0xF190',
            did_name: 'VIN',
            dids: ['0xF190'],
            nrc: null,
            nrc_hex: null,
            nrc_name: null,
            summary: 'PosResp ReadDataByIdentifier 0xF190 (VIN, 17 B)',
            issue: null,
            payload_length: 20,
            payload_hex: '62 F1 90 57 44 42',
            payload_truncated: false,
          },
          {
            index: 2,
            timestamp: 1000.11,
            end_timestamp: 1000.11,
            relative_time: 0.11,
            channel: 'CAN1',
            direction: 'Rx',
            role: 'response',
            arbitration_id: 0x7e8,
            id_hex: '0x7E8',
            is_extended: false,
            isotp_type: 'single_frame',
            frame_count: 1,
            status: 'negative_response',
            record_type: 'negative_response',
            service_id: 0x22,
            service_hex: '0x22',
            service_name: 'ReadDataByIdentifier',
            response_sid: 0x7f,
            subfunction: null,
            subfunction_name: null,
            did: null,
            did_hex: null,
            did_name: null,
            dids: [],
            nrc: 0x31,
            nrc_hex: '0x31',
            nrc_name: 'requestOutOfRange',
            summary: 'NRC 0x31 (requestOutOfRange) for ReadDataByIdentifier (0x22)',
            issue: null,
            payload_length: 3,
            payload_hex: '7F 22 31',
            payload_truncated: false,
          },
        ],
      },
    })
  );
  assert.match(populatedHtml, /id="uds-truncation-banner"/);
  assert.match(populatedHtml, /Output limited to 1000 UDS records/);
  assert.match(populatedHtml, /PosResp ReadDataByIdentifier 0xF190/);
  assert.match(populatedHtml, /requestOutOfRange/);
  assert.match(populatedHtml, /MF \(3\)/);
});
