import assert from 'node:assert/strict';
import test from 'node:test';
import {
  appendDeterministicBatch, BENCHMARK_SAMPLE_COUNT, BENCHMARK_VIEWPORT,
  BENCHMARK_WINDOW_SEC, generateDeterministicDataset, mountRealGraphicsWindow,
  PLOT_CONSTANTS, VIRTUAL_SIGNAL_SPECS,
} from './graphicsBenchmarkHarness.mjs';

test('live plot seeks past old samples and retains every vertex at the clipping boundary', async () => {
  const dataset = generateDeterministicDataset();
  const { key, color } = VIRTUAL_SIGNAL_SPECS[0];
  const points = dataset.buffers.get(key);
  let reads = 0;
  dataset.buffers.set(key, new Proxy(points, {
    get(target, prop) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) reads++;
      return target[prop];
    },
  }));
  const view = await mountRealGraphicsWindow({ dataset, layoutMode: 'separate' });
  try {
    view.env.stepAnimationFrame();
    view.ctx.setCaptureGeometry(true);
    const width = BENCHMARK_VIEWPORT.width - PLOT_CONSTANTS.PAD_L - PLOT_CONSTANTS.PAD_R_SEPARATE;
    let next = BENCHMARK_SAMPLE_COUNT;
    for (const batch of [0, 10, BENCHMARK_SAMPLE_COUNT]) {
      appendDeterministicBatch(dataset.buffers, next, batch);
      next += batch;
      const tMin = points.at(-1).t - BENCHMARK_WINDOW_SEC;
      const edge = tMin - 0.5;
      const index = points.findIndex(p => p.t >= edge);
      points[index - 1].t = points[index].t = edge;
      const expected = points.filter(p => p.t >= edge);
      reads = 0;
      view.ctx.resetFrameMetrics();
      view.env.stepAnimationFrame();
      // Includes autoscaling, cursor lookups and drawing this signal.
      assert.ok(reads < points.length, `excessive sample reads: ${reads}`);
      const line = view.ctx.recorded.polylines.find(p => p.color === color);
      assert.equal(line.points.length, expected.length);
      expected.forEach(({ t }, i) => {
        const x = PLOT_CONSTANTS.PAD_L + ((t - tMin) / BENCHMARK_WINDOW_SEC) * width;
        assert.ok(Math.abs(line.points[i].x - x) < 1e-8);
      });
    }
  } finally {
    await view.unmount();
  }
});
