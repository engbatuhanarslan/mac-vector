import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BENCHMARK_SAMPLE_COUNT,
  VIRTUAL_SIGNAL_SPECS,
  generateDeterministicDataset,
  runGraphicsBenchmarkScenario,
  verifyPlottedDataCorrectness,
} from './graphicsBenchmarkHarness.mjs';

test('Graphics Baseline: deterministic virtual signals generate exact reproducible 8x3600 dataset with embedded spikes', () => {
  const ds1 = generateDeterministicDataset();
  const ds2 = generateDeterministicDataset();

  assert.equal(ds1.selectedSignals.length, 8);
  assert.equal(ds1.buffers.size, 8);

  for (const spec of VIRTUAL_SIGNAL_SPECS) {
    const pts1 = ds1.buffers.get(spec.key);
    const pts2 = ds2.buffers.get(spec.key);
    assert.equal(pts1.length, BENCHMARK_SAMPLE_COUNT);
    assert.deepEqual(pts1, pts2);
    assert.equal(pts1[0].t, 0);
    assert.equal(pts1[pts1.length - 1].t, 35.99);

    for (const spike of spec.spikes) {
      const match = pts1.find((p) => Math.abs(p.t - spike.t) < 1e-6);
      assert.ok(match, `Missing spike sample at t=${spike.t} for ${spec.key}`);
      assert.equal(match.v, spike.v);
    }
  }
});

test('Graphics Baseline: real GraphicsWindow plotted-data correctness in separate and overlay layouts', async () => {
  for (const layoutMode of ['separate', 'overlay']) {
    const check = await verifyPlottedDataCorrectness({ layoutMode });
    assert.equal(
      check.ok,
      true,
      `Plotted-data correctness failed in ${layoutMode} mode:\n${check.errors.join('\n')}`
    );
    assert.equal(check.details.signalsVerified, VIRTUAL_SIGNAL_SPECS.length);
    assert.equal(check.details.spikesVerified, 4);
    assert.equal(check.details.cursorsVerified, VIRTUAL_SIGNAL_SPECS.length * 2);
    assert.ok(check.drawCounters.lineTo > 0, `Expected lineTo draw calls in ${layoutMode} mode`);
  }
});

test('Graphics Baseline: repeatable performance metrics execute cleanly on real GraphicsWindow render loop', async () => {
  const separate = await runGraphicsBenchmarkScenario({
    name: 'separate_sanity',
    layoutMode: 'separate',
    warmupFrames: 3,
    measuredFrames: 15,
    rounds: 2,
    streamLiveUpdates: false,
  });

  assert.equal(separate.frameTiming.count, 30);
  assert.ok(Number.isFinite(separate.frameTiming.medianMs) && separate.frameTiming.medianMs > 0);
  assert.ok(separate.drawOpsPerFrame.lineTo > 0);
  assert.ok(separate.drawOpsPerFrame.total > separate.drawOpsPerFrame.lineTo);

  const live = await runGraphicsBenchmarkScenario({
    name: 'live_rollover_sanity',
    layoutMode: 'separate',
    warmupFrames: 2,
    measuredFrames: 12,
    rounds: 1,
    streamLiveUpdates: true,
    batchSizePerFrame: 10,
  });

  assert.equal(live.frameTiming.count, 12);
  assert.ok(live.readoutUpdateTiming && live.readoutUpdateTiming.count >= 1);
  assert.ok(Number.isFinite(live.readoutUpdateTiming.medianMs) && live.readoutUpdateTiming.medianMs > 0);
});
