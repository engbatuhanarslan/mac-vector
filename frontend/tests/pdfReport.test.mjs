import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

const sampleStatus = {
  running: false,
  recording: false,
  replaying: false,
  channels: {
    CAN1: {
      id: 'CAN1',
      status: 'disconnected',
      bus_load_pct: 0,
      fps: 0,
      rx_count: 0,
      tx_count: 0,
      error_count: 0,
    },
  },
};

const sampleChannels = {
  CAN1: {
    id: 'CAN1',
    enabled: true,
    interface: 'virtual',
    hardware_channel: 'vcan_bus_1',
    bitrate: 500000,
    fd: false,
    data_bitrate: 2000000,
    protocol_hint: 'can',
    dbc_ids: [],
    simulator_profile: 'ev_powertrain',
  },
};

test('pdfReport helpers validate form inputs and build clean API requests', async () => {
  const {
    buildPdfReportRequest,
    createDefaultPdfReportForm,
    filterReportableLogFiles,
    formatLogFileSize,
    PDF_REPORT_MAX_NOTES_LENGTH,
    PDF_REPORT_MAX_TITLE_LENGTH,
    validatePdfReportForm,
  } = await loadTsModule('src/utils/pdfReport.ts');

  const empty = createDefaultPdfReportForm();
  assert.match(validatePdfReportForm(empty) ?? '', /Select a recorded/);

  const badTraversal = { ...empty, filename: '../secret.asc' };
  assert.match(validatePdfReportForm(badTraversal) ?? '', /valid \.asc, \.blf, \.csv, \.trc or \.log/);

  const badExt = { ...empty, filename: 'notes.txt' };
  assert.match(validatePdfReportForm(badExt) ?? '', /valid \.asc, \.blf, \.csv, \.trc or \.log/);

  const longTitle = {
    ...empty,
    filename: 'run.asc',
    title: 'A'.repeat(PDF_REPORT_MAX_TITLE_LENGTH + 1),
  };
  assert.match(validatePdfReportForm(longTitle) ?? '', /120 characters/);

  const longNotes = {
    ...empty,
    filename: 'run.blf',
    notes: 'N'.repeat(PDF_REPORT_MAX_NOTES_LENGTH + 1),
  };
  assert.match(validatePdfReportForm(longNotes) ?? '', /500 characters/);

  const badBitrate = { ...empty, filename: 'run.csv', bitrateStr: '-500000' };
  assert.match(validatePdfReportForm(badBitrate) ?? '', /positive integer/);

  const zeroBitrate = { ...empty, filename: 'run.csv', bitrateStr: '0' };
  assert.match(validatePdfReportForm(zeroBitrate) ?? '', /positive integer/);

  const validOmitted = {
    ...empty,
    filename: 'bench_run.asc',
    title: '  Bench Run 1  ',
    notes: '',
    channel: '  CAN1 ',
    bitrateStr: '',
    includeTimeline: true,
    includeTopIds: false,
    includeAnomalies: true,
  };
  assert.equal(validatePdfReportForm(validOmitted), null);
  assert.deepEqual(buildPdfReportRequest(validOmitted), {
    filename: 'bench_run.asc',
    title: 'Bench Run 1',
    notes: null,
    channel: 'CAN1',
    bitrate: null,
    include_timeline: true,
    include_top_ids: false,
    include_anomalies: true,
  });

  const validBitrate = { ...validOmitted, bitrateStr: '500000' };
  assert.equal(validatePdfReportForm(validBitrate), null);
  assert.equal(buildPdfReportRequest(validBitrate).bitrate, 500000);

  const filtered = filterReportableLogFiles([
    { filename: 'a.asc', format: 'asc', size_bytes: 100, modified_at: 1 },
    { filename: 'b.BLF', format: 'blf', size_bytes: 2048, modified_at: 2 },
    { filename: 'c.csv', format: 'csv', size_bytes: 3000, modified_at: 3 },
    { filename: 'd.trc', format: 'trc', size_bytes: 3000, modified_at: 3 },
    { filename: 'e.log', format: 'log', size_bytes: 3000, modified_at: 3 },
    { filename: 'ignore.txt', format: 'txt', size_bytes: 10, modified_at: 4 },
    { filename: '../escape.asc', format: 'asc', size_bytes: 10, modified_at: 5 },
  ]);
  assert.deepEqual(
    filtered.map((f) => f.filename),
    ['a.asc', 'b.BLF', 'c.csv', 'd.trc', 'e.log']
  );

  assert.equal(formatLogFileSize(512), '512 B');
  assert.equal(formatLogFileSize(2048), '2.0 KB');
  assert.equal(formatLogFileSize(2 * 1024 * 1024), '2.00 MB');
});

test('buildPdfReportFilename produces sanitized Electron-safe PDF basenames', async () => {
  const { buildPdfReportFilename } = await loadTsModule('src/utils/pdfReport.ts');
  const electronPdfRe = /^[^\\/\x00-\x1f]+\.(png|csv|pdf)$/i;

  const cases = [
    ['macvector_capture_20261231.asc', 'macvector_capture_20261231_report.pdf'],
    ['road test (EV) #2.blf', 'road_test_EV_2_report.pdf'],
    ['../../nested/path/Şarj Ölçümü.CSV', 'arj_l_m_report.pdf'],
    ['peak.trc', 'peak_report.pdf'],
    ['candump-2026-12-31.log', 'candump-2026-12-31_report.pdf'],
    ['   .csv', 'macvector_log_report.pdf'],
  ];

  for (const [input, expected] of cases) {
    const out = buildPdfReportFilename(input);
    assert.equal(out, expected);
    assert.match(out, electronPdfRe);
  }
});

test('PdfReportDialog SSR renders closed, empty, ready, error, and status states', async () => {
  const { PdfReportDialog } = await loadTsModule('src/components/PdfReportDialog.tsx');

  // Closed renders nothing
  const closedHtml = renderToStaticMarkup(
    React.createElement(PdfReportDialog, {
      open: false,
      onClose: () => {},
    })
  );
  assert.equal(closedHtml, '');

  // Empty recordings state
  const emptyHtml = renderToStaticMarkup(
    React.createElement(PdfReportDialog, {
      open: true,
      onClose: () => {},
      initialFiles: [],
    })
  );
  assert.match(emptyHtml, /role="dialog"/);
  assert.match(emptyHtml, /Export PDF Analysis Report/);
  assert.match(emptyHtml, /id="pdf-report-empty-notice"/);
  assert.match(emptyHtml, /No recorded logs available/);
  assert.match(emptyHtml, /id="btn-pdf-report-generate"[^>]*disabled=""/);

  // Ready state with recordings
  const readyHtml = renderToStaticMarkup(
    React.createElement(PdfReportDialog, {
      open: true,
      onClose: () => {},
      channelOptions: ['CAN1', 'CAN2'],
      initialFiles: [
        { filename: 'ev_capture.asc', format: 'asc', size_bytes: 16384, modified_at: 100 },
        { filename: 'j1939_run.blf', format: 'blf', size_bytes: 8192, modified_at: 90 },
      ],
    })
  );
  assert.match(readyHtml, /ev_capture\.asc \(ASC/);
  assert.match(readyHtml, /j1939_run\.blf \(BLF/);
  assert.match(readyHtml, /None \(omit load %\)/);
  assert.match(readyHtml, /125k/);
  assert.match(readyHtml, /250k/);
  assert.match(readyHtml, /500k/);
  assert.match(readyHtml, /1M/);
  assert.match(readyHtml, /Traffic Timeline Chart/);
  assert.match(readyHtml, /Top CAN IDs &amp; Timing/);
  assert.match(readyHtml, /Factual Anomalies/);
  assert.match(readyHtml, /Generate &amp; Save PDF/);
  assert.match(readyHtml, /Output: ev_capture_report\.pdf/);
  assert.doesNotMatch(readyHtml, /id="pdf-report-empty-notice"/);

  // Error + status feedback state
  const errHtml = renderToStaticMarkup(
    React.createElement(PdfReportDialog, {
      open: true,
      onClose: () => {},
      initialFiles: [{ filename: 'ev_capture.csv', format: 'csv', size_bytes: 1024, modified_at: 100 }],
      initialError: 'Recording exceeds size limit',
      initialStatus: { kind: 'ok', message: 'Saved PDF report: ev_capture_report.pdf' },
    })
  );
  assert.match(errHtml, /id="pdf-report-error"[^>]*role="alert"/);
  assert.match(errHtml, /Recording exceeds size limit/);
  assert.match(errHtml, /id="pdf-report-status"[^>]*role="status"/);
  assert.match(errHtml, /Saved PDF report: ev_capture_report\.pdf/);
});

test('PulseHeader and TopToolbar render discoverable PDF Report entry button', async () => {
  const { PulseHeader } = await loadTsModule('src/components/PulseHeader.tsx');
  const { TopToolbar } = await loadTsModule('src/components/TopToolbar.tsx');

  const headerHtml = renderToStaticMarkup(
    React.createElement(PulseHeader, {
      activeTab: 'trace',
      status: sampleStatus,
      onToggleMeasurement: () => {},
      onClearBuffers: () => {},
      graphicsWindowSec: 15,
      onChangeGraphicsWindowSec: () => {},
      activeLimitAlertCount: 0,
      timingAlertCount: 0,
      alarmsMuted: false,
      onToggleAlarmsMuted: () => {},
      onOpenLimits: () => {},
      onOpenPdfReport: () => {},
      railCollapsed: false,
      onToggleRail: () => {},
    })
  );
  assert.match(headerHtml, /id="btn-open-pdf-report"/);
  assert.match(headerHtml, /PDF Report/);

  const toolbarHtml = renderToStaticMarkup(
    React.createElement(TopToolbar, {
      status: sampleStatus,
      channels: sampleChannels,
      activeTab: 'trace',
      onSelectTab: () => {},
      onToggleMeasurement: () => {},
      onClearBuffers: () => {},
      onUploadDbc: () => {},
      onOpenPdfReport: () => {},
    })
  );
  assert.match(toolbarHtml, /id="btn-toolbar-pdf-report"/);
  assert.match(toolbarHtml, /PDF Report/);
});
