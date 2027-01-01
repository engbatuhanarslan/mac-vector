import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

function resolveBackendPython(backendDir) {
  const candidates = process.platform === 'win32'
    ? [
        path.join(backendDir, '.venv', 'Scripts', 'python.exe'),
        path.join(backendDir, '.venv', 'bin', 'python'),
      ]
    : [
        path.join(backendDir, '.venv', 'bin', 'python'),
        path.join(backendDir, '.venv', 'Scripts', 'python.exe'),
      ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

test('real ETS2 socket and FastAPI status drive panel SSR, gauges and history', async (t) => {
  if (process.platform === 'win32') {
    t.skip('ETS2 AF_UNIX datagram receiver is not available on Windows yet');
    return;
  }
  const backend = fileURLToPath(new URL('../../backend/', import.meta.url));
  const python = resolveBackendPython(backend);
  const samples = JSON.parse(execFileSync(python,
    ['tests/test_ets2_e2e_validation.py'], { cwd: backend, encoding: 'utf8', timeout: 30000 }));
  const { Ets2TelemetryPanel } = await loadTsModule('src/components/Ets2TelemetryPanel.tsx');
  const { formatEts2Speed, formatEts2Rpm, computeSpeedGauge, computeRpmGauge, buildEts2Sparkline } =
    await loadTsModule('src/utils/ets2Telemetry.ts');

  for (const [name, label, speedText, rpmText] of [
    ['stopped', 'Stopped', '—', '—'],
    ['waiting', 'Waiting for ETS2', '—', '—'],
    ['drive', 'Live', '80.0', '1400'],
    ['paused', 'Paused', '—', '—'],
    ['reverse', 'Live', '-9.0', '1451'],
    ['zero', 'Live', '0.0', '0'],
    ['missing', 'Live', '—', '—'],
    ['stale', 'Disconnected', '—', '—'],
    ['reconnected', 'Live', '36.0', '1451'],
    ['reset', 'Waiting for ETS2', '—', '—'],
    ['ended', 'Stopped', '—', '—'],
  ]) {
    const initialStatus = samples[name];
    const { signals, state } = initialStatus;
    const speed = signals['Vehicle.Speed'];
    const rpm = signals['Vehicle.Powertrain.CombustionEngine.Speed'];
    assert.equal(formatEts2Speed(speed, state), speedText, name);
    assert.equal(formatEts2Rpm(rpm, state), rpmText, name);
    const gauge = computeSpeedGauge(speed, state);
    assert.equal(gauge.isReverse, name === 'reverse', name);
    assert.equal(gauge.hasValue, speedText !== '—', name);
    assert.equal(computeRpmGauge(rpm, state).hasValue, rpmText !== '—', name);
    if (gauge.hasValue) {
      assert.equal(gauge.ratio, Math.abs(speed.value) / 160);
      assert.equal(computeRpmGauge(rpm, state).ratio, rpm.value / 3000);
    }

    const html = renderToStaticMarkup(
      React.createElement(Ets2TelemetryPanel, { isVisible: false, initialStatus })
    );
    assert.ok(html.includes(label), name);
    assert.equal(html.includes('FIXTURE DATA'), name === 'drive', name);
    assert.equal(html.includes('>REV<'), name === 'reverse', name);
    assert.equal(html.match(/id="ets2-speed-value"[^>]*>([^<]*)</)?.[1], speedText, name);
    assert.equal(html.match(/id="ets2-rpm-value"[^>]*>([^<]*)</)?.[1], rpmText, name);
  }

  // Four CLI samples, pause, reverse, zero, null gap, resume, then a new segment.
  for (const [field, max] of [['speed_kmh', 160], ['rpm', 3000]]) {
    const spark = buildEts2Sparkline(samples.reconnected.history, field, {
      width: 360, height: 56, max,
    });
    assert.equal(spark.pointCount, 9);
    assert.equal(spark.segmentCount, 3);
    assert.equal(spark.minValue, field === 'speed_kmh' ? -9 : 0);
  }
});
