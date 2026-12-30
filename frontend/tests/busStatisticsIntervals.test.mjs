import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const cfg1 = {
  id: 'CAN1',
  interface: 'virtual',
  hardware_channel: 'vcan_1',
  enabled: true,
  bitrate: 500000,
  fd: false,
  dbc_ids: [],
  simulator_profile: 'none',
};
const cfg2 = { ...cfg1, id: 'CAN2', hardware_channel: 'vcan_2' };
const status = {
  running: true,
  channels: {
    CAN1: { status: 'connected', rx_count: 10, tx_count: 2, fps: 12 },
    CAN2: { status: 'connected', rx_count: 2, tx_count: 0, fps: 2 },
  },
};

test('formatRxIntervalMs distinguishes zero from unavailable and ignores TX/invalid values', async () => {
  const { formatRxIntervalMs } = await loadTsModule('src/components/BusStatistics.tsx');
  assert.equal(formatRxIntervalMs('Rx', 0), '0.0 ms');
  assert.equal(formatRxIntervalMs('Rx', 0.04), '0.04 ms');
  assert.equal(formatRxIntervalMs('Rx', 12.36), '12.4 ms');
  assert.equal(formatRxIntervalMs('Rx', 350), '350.0 ms');
  assert.equal(formatRxIntervalMs('Rx', null), null);
  assert.equal(formatRxIntervalMs('Rx', undefined), null);
  assert.equal(formatRxIntervalMs('Rx', Number.NaN), null);
  assert.equal(formatRxIntervalMs('Rx', Number.POSITIVE_INFINITY), null);
  assert.equal(formatRxIntervalMs('Rx', -1), null);
  assert.equal(formatRxIntervalMs('Tx', 0), null);
  assert.equal(formatRxIntervalMs('Tx', 25.5), null);
});

test('BusStatistics renders RX interval variation and max gap for mixed traffic, zero vs unavailable, and resets', async () => {
  const { BusStatistics } = await loadTsModule('src/components/BusStatistics.tsx');
  const messages = [
    {
      channel: 'CAN1',
      arbitration_id: 0x100,
      is_extended: false,
      direction: 'Rx',
      count: 6,
      hz: 10,
      age_ms: 40,
      period_ms: 100,
      interval_variation_ms: 108.25,
      max_gap_ms: 350,
      state: 'ok',
    },
    {
      channel: 'CAN1',
      arbitration_id: 0x100,
      is_extended: true,
      direction: 'Rx',
      count: 4,
      hz: 10,
      age_ms: 20,
      period_ms: 100,
      interval_variation_ms: 0,
      max_gap_ms: 100,
      state: 'ok',
    },
    {
      channel: 'CAN2',
      arbitration_id: 0x200,
      is_extended: false,
      direction: 'Rx',
      count: 2,
      hz: 2,
      age_ms: 15,
      period_ms: null,
      interval_variation_ms: null,
      max_gap_ms: 80,
      state: 'learning',
    },
    {
      channel: 'CAN1',
      arbitration_id: 0x100,
      is_extended: false,
      direction: 'Tx',
      count: 3,
      hz: 5,
      age_ms: 10,
      period_ms: null,
      interval_variation_ms: null,
      max_gap_ms: null,
      state: null,
    },
  ];

  const markup = renderToStaticMarkup(
    React.createElement(BusStatistics, {
      channels: { CAN1: cfg1, CAN2: cfg2 },
      status,
      error: '',
      snapshot: { messages, errors: [] },
    }),
  );

  for (const expected of [
    'RX variation (σ)',
    'Max RX gap',
    '108.3 ms',
    '350.0 ms',
    '0.0 ms',
    '100.0 ms',
    '80.0 ms',
    '0x100',
    '0x00000100',
    '0x200',
    'population standard deviation (ms)',
  ]) {
    assert.ok(markup.includes(expected), `Expected markup to include "${expected}"`);
  }

  // After reset (empty snapshot), no stale interval values remain
  const resetMarkup = renderToStaticMarkup(
    React.createElement(BusStatistics, {
      channels: { CAN1: cfg1, CAN2: cfg2 },
      status,
      error: '',
      snapshot: { messages: [], errors: [] },
    }),
  );
  assert.ok(resetMarkup.includes('Waiting for live traffic.'));
  assert.ok(!resetMarkup.includes('350.0 ms'));
  assert.ok(!resetMarkup.includes('108.3 ms'));
});

test('BusStatistics tolerates older API responses omitting interval_variation_ms and max_gap_ms', async () => {
  const { BusStatistics } = await loadTsModule('src/components/BusStatistics.tsx');
  const legacyMessage = {
    channel: 'CAN1',
    arbitration_id: 0x321,
    is_extended: false,
    direction: 'Rx',
    count: 5,
    hz: 10,
    age_ms: 180,
    period_ms: 100,
    state: 'late',
  };

  const markup = renderToStaticMarkup(
    React.createElement(BusStatistics, {
      channels: { CAN1: cfg1 },
      status,
      error: '',
      snapshot: { messages: [legacyMessage], errors: [] },
    }),
  );

  assert.ok(markup.includes('0x321'));
  assert.match(markup, /<th scope="row" class="stats-identity">0x321\s*<span[^>]*>CAN1 · Rx<\/span><\/th>/);
  assert.ok(markup.includes('aria-label="Message timing and frequency"'));
  assert.ok(markup.includes('LATE'));
  assert.ok(markup.includes('stats-unavailable'));
});

test('BusStatistics.css supports narrow layouts and uses theme tokens for dark and light modes', () => {
  const css = readFileSync(resolve(__dirname, '../src/components/BusStatistics.css'), 'utf8');
  assert.match(css, /@media\s*\(max-width:\s*1120px\)/);
  assert.match(css, /@media\s*\(max-width:\s*780px\)/);
  assert.match(css, /\.stats-metric-val[\s\S]*var\(--text-primary\)/);
  assert.match(css, /\.stats-unavailable[\s\S]*var\(--text-muted\)/);
  assert.match(css, /tabular-nums/);
});
