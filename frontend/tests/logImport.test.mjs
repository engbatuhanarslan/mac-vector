import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

test('logImport validation accepts every readable format and rejects unsupported types and oversized files', async () => {
  const { validateLogImportFile, MAX_LOG_UPLOAD_BYTES } = await loadTsModule(
    'src/utils/logImport.ts'
  );

  for (const okName of ['drive.asc', 'TRACE.BLF', 'bench_01.csv', 'path/to/log.CSV', 'peak.TRC', 'candump-2026-12-31_101500.log']) {
    assert.deepEqual(validateLogImportFile({ name: okName, size: 1024 }), { valid: true });
  }

  for (const badName of ['', 'noext', '.csv', 'script.sh', 'page.html', 'trip.csv.exe', 'notes.txt', '.log']) {
    const res = validateLogImportFile({ name: badName, size: 128 });
    assert.equal(res.valid, false, `Expected ${badName} to fail`);
    assert.equal(res.kind, 'unsupported_type');
    assert.match(res.error, /\.asc, \.blf, \.csv, \.trc or \.log/);
  }

  const tooBig = validateLogImportFile(
    { name: 'huge.blf', size: MAX_LOG_UPLOAD_BYTES + 1 },
    MAX_LOG_UPLOAD_BYTES
  );
  assert.equal(tooBig.valid, false);
  assert.equal(tooBig.kind, 'too_large');
  assert.match(tooBig.error, /exceeds the 2048 MB/i);
});

test('formatLogUploadHttpError produces clear messages for 409 conflict, 400 unsupported type, and 413 size limit', async () => {
  const { formatLogUploadHttpError } = await loadTsModule('src/utils/logImport.ts');

  const conflict = formatLogUploadHttpError(
    409,
    "A recording named 'trip.csv' already exists. Choose another name.",
    'trip.csv'
  );
  assert.equal(conflict.kind, 'conflict');
  assert.equal(conflict.status, 409);
  assert.match(conflict.message, /Name conflict/i);
  assert.match(conflict.message, /trip\.csv/);
  assert.match(conflict.message, /never overwritten/i);

  const unsupported = formatLogUploadHttpError(
    400,
    "Invalid recording filename: 'run.sh'",
    'run.sh'
  );
  assert.equal(unsupported.kind, 'unsupported_type');
  assert.equal(unsupported.status, 400);
  assert.equal(unsupported.message, `"run.sh" was not imported: Invalid recording filename: 'run.sh'`);

  // A .log file is an allowed type, so only the reason of the server is true.
  const reason = 'The file is not a candump recording. MacVector reads .log files only in the candump log format.';
  assert.equal(formatLogUploadHttpError(400, reason, 'app.log').message, `"app.log" was not imported: ${reason}`);
  assert.match(formatLogUploadHttpError(400, null, 'run.sh').message, /\.asc, \.blf, \.csv, \.trc or \.log/);

  const tooLarge = formatLogUploadHttpError(
    413,
    'Log file is larger than 2048 MB',
    'massive.blf'
  );
  assert.equal(tooLarge.kind, 'too_large');
  assert.equal(tooLarge.status, 413);
  assert.match(tooLarge.message, /File too large/i);
  assert.match(tooLarge.message, /2048 MB/);
});

test('TransmitReplay SSR renders external log import button and file input for every readable format', async () => {
  const { TransmitReplay } = await loadTsModule('src/components/TransmitReplay.tsx');
  const html = renderToStaticMarkup(
    React.createElement(TransmitReplay, {
      channels: {
        CAN1: {
          id: 'CAN1',
          interface: 'virtual',
          hardware_channel: 'vcan0',
          enabled: true,
          bitrate: 500000,
          fd: false,
          data_bitrate: 2000000,
          protocol_hint: 'can',
          dbc_ids: [],
          simulator_profile: 'ev_powertrain',
        },
      },
      dbcDetails: {},
      status: { running: false, recording: false, replaying: false, channels: {} },
      onStatusChange: async () => {},
    })
  );

  assert.match(html, /id="btn-import-log-file"/);
  assert.match(html, /id="input-import-log-file"/);
  assert.match(html, /accept="\.asc,\.blf,\.csv,\.trc,\.log"/);
  assert.match(html, /Import Log/);
  // Recording writes three formats only.
  const output = html.match(/<select[^>]*id="sel-log-format".*?<\/select>/s)?.[0] ?? '';
  assert.match(output, /asc.*blf.*csv/is);
  assert.doesNotMatch(output, /trc|value="log"/i);
  // The channel choice for a recording with channels that are not set up.
  assert.match(html, /id="sel-replay-channel".*As recorded.*All on (<!-- -->)?CAN1/s);
});

test('api.uploadLogFile posts multipart FormData to /api/logging/upload and maps 409/400/413 responses', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  const requests = [];
  globalThis.window = {
    macvectorDesktop: { apiBaseUrl: 'http://127.0.0.1:18999' },
  };
  let nextResponse = { status: 200, ok: true, json: async () => ({ filename: 'trip.csv', size_bytes: 64 }) };
  globalThis.fetch = async (url, init) => {
    requests.push({ url, init });
    return nextResponse;
  };

  try {
    const { api } = await loadTsModule('src/api/client.ts');
    const file = new File(['timestamp,channel,direction,arbitration_id_hex,data_hex\n'], 'trip.csv', {
      type: 'text/csv',
    });

    const uploaded = await api.uploadLogFile(file);
    assert.deepEqual(uploaded, { filename: 'trip.csv', size_bytes: 64 });
    assert.equal(requests[0].url, 'http://127.0.0.1:18999/api/logging/upload');
    assert.equal(requests[0].init.method, 'POST');
    assert.equal(requests[0].init.body instanceof FormData, true);
    assert.equal(requests[0].init.headers, undefined);

    nextResponse = {
      status: 409,
      ok: false,
      statusText: 'Conflict',
      json: async () => ({ detail: "A recording named 'trip.csv' already exists. Choose another name." }),
    };
    await assert.rejects(() => api.uploadLogFile(file), (err) => {
      assert.equal(err.kind, 'conflict');
      assert.equal(err.status, 409);
      return true;
    });

    nextResponse = {
      status: 413,
      ok: false,
      statusText: 'Payload Too Large',
      json: async () => ({ detail: 'Log file is larger than 2048 MB' }),
    };
    await assert.rejects(() => api.uploadLogFile(file), (err) => {
      assert.equal(err.kind, 'too_large');
      assert.equal(err.status, 413);
      return true;
    });

    nextResponse = {
      status: 400,
      ok: false,
      statusText: 'Bad Request',
      json: async () => ({ detail: "Invalid recording filename: 'bad.sh'" }),
    };
    await assert.rejects(() => api.uploadLogFile(file), (err) => {
      assert.equal(err.kind, 'unsupported_type');
      assert.equal(err.status, 400);
      return true;
    });
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  }
});
