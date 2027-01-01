import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

const CHANNEL = {
  id: 'CAN1', name: 'CAN1', enabled: true, interface: 'pcan', hardware_channel: 'PCAN_USBBUS1', bitrate: 500000, fd: false,
  data_bitrate: 2000000, protocol_hint: 'can', dbc_ids: ['d1'], simulator_profile: 'none',
};
const BUSY = 'Hardware scan: the PCAN driver did not answer.';
const source = (refreshHardware) => ({
  getChannels: async () => ({ configs: { CAN1: CHANNEL }, status: { running: false, channels: {} } }),
  listDbcs: async () => [{ dbc_id: 'd1' }],
  getDbcDetail: async (id) => ({ dbc_id: id, messages: [] }),
  refreshHardware,
});

async function start(from) {
  const { loadInitialMetadata } = await loadTsModule('src/utils/initialMetadata.ts');
  const seen = { workspaces: [], failures: [] };
  seen.done = loadInitialMetadata(from, (w) => seen.workspaces.push(w), (m) => seen.failures.push(m));
  return seen;
}

test('a failed hardware scan keeps channels and DBCs and is reported', async () => {
  const seen = await start(source(async () => { throw new Error(BUSY); }));
  await seen.done;
  assert.deepEqual(seen.workspaces.map((w) => [Object.keys(w.channels), Object.keys(w.dbcDetails)]), [[['CAN1'], ['d1']]]);
  assert.deepEqual(seen.failures, [BUSY]);
});

test('a slow hardware scan does not delay channels and DBCs', async () => {
  let finishScan;
  const seen = await start(source(() => new Promise((resolve) => { finishScan = resolve; })));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen.workspaces.length, 1);
  finishScan();
  await seen.done;
  assert.deepEqual([seen.workspaces.length, seen.failures], [1, []]);
});

test('a workspace that cannot load is not applied in part, and the scan still runs', async () => {
  let scans = 0;
  const seen = await start({ ...source(async () => { scans += 1; }), listDbcs: async () => { throw new Error('starting'); } });
  await seen.done;
  assert.deepEqual([seen.workspaces, seen.failures, scans], [[], [], 1]);
});

test('App does not load the hardware scan together with channels and DBCs', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /loadInitialMetadata\(\{ \.\.\.api, refreshHardware \}/);
  assert.equal(app.match(/api\.getHardwareInterfaces\(\)/g).length, 1);
  assert.match(app, /hardwareScanError=\{hardwareScanError\}/);
});

test('the hardware screen shows a failed scan, also before the first good one', async () => {
  const { BusConfigPanel } = await loadTsModule('src/components/BusConfigPanel.tsx');
  const render = (over) => renderToStaticMarkup(React.createElement(BusConfigPanel, {
    channels: { CAN1: CHANNEL }, interfaces: [], dbcs: [], status: { running: false, channels: {} }, ...over,
  }));
  const failed = render({ hardwareScanError: BUSY });
  assert.match(failed, /id="hardware-scan-error" role="alert"/);
  assert.ok(failed.includes(BUSY));
  assert.match(failed, /No adapter information is available yet/);
  assert.match(failed, /Unknown, the hardware scan failed\./);
  // Without a scan the interface of the channel still shows, and nothing says "none detected".
  assert.match(failed, /<option value="pcan" selected="">pcan \[not scanned\]<\/option>/);
  assert.match(failed, /Hardware channels are not known/);
  assert.doesNotMatch(failed, /none detected|No hardware channels detected/);
  assert.doesNotMatch(render({}), /hardware-scan-error/);
  const pcan = { interface: 'pcan', title: 'PEAK', driver_available: true, detected_channels: [], supports_fd: false, notes: '' };
  assert.match(render({ hardwareScanError: BUSY, interfaces: [pcan] }), /from the last successful scan/);
});
