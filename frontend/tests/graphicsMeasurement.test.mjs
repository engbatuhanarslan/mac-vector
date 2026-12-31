import assert from 'node:assert/strict';
import test from 'node:test';
import {
  appendDeterministicBatch, BENCHMARK_SAMPLE_COUNT, generateDeterministicDataset,
  mountRealGraphicsWindow, VIRTUAL_SIGNAL_SPECS,
} from './graphicsBenchmarkHarness.mjs';
import { loadTsModule } from './loadTsModule.mjs';

const texts = (view) => view.ctx.recorded.texts.map((t) => t.text);

function drawFrame(view) {
  view.ctx.setCaptureGeometry(true);
  view.ctx.resetFrameMetrics();
  return view.env.stepAnimationFrame();
}

function pointer(view, type, clientX, clientY) {
  view.container.dispatchEvent({
    type, target: view.canvas, clientX, clientY, button: 0, pointerId: 1, pointerType: 'mouse',
    bubbles: true, timeStamp: Date.now(), preventDefault() {}, stopPropagation() {},
  });
}

test('trace value is null where nothing was recorded and held briefly at the live edge', async () => {
  const { traceValueAt } = await loadTsModule('src/utils/plotInspect.ts');
  const pts = [{ t: 1, v: 0 }, { t: 2, v: 10 }, { t: 2, v: 20 }, { t: 3, v: 30 }];
  assert.equal(traceValueAt([], 1), null);
  assert.equal(traceValueAt(pts, 0.5), null);
  assert.equal(traceValueAt(pts, 1), 0);
  assert.equal(traceValueAt(pts, 1.5), 5);
  assert.equal(traceValueAt(pts, 2.5), 25);
  assert.equal(traceValueAt(pts, 4), 30);
  assert.equal(traceValueAt(pts, 5.1), null);
  assert.equal(traceValueAt(pts, NaN), null);
});

test('interval statistics and sample snapping use recorded samples only', async () => {
  const { computeIntervalStats, nearestSampleTime } = await loadTsModule('src/utils/plotInspect.ts');
  const pts = [1, 2, 3, 4].map((t) => ({ t, v: t * 10 }));
  assert.deepEqual(computeIntervalStats(pts, 3.5, 1.5), { count: 2, min: 20, max: 30, mean: 25 });
  assert.equal(computeIntervalStats(pts, 2.1, 2.9), null);
  assert.equal(nearestSampleTime([pts, [{ t: 2.4, v: 0 }]], 2.45), 2.4);
  assert.equal(nearestSampleTime([pts], 99), 4);
  assert.equal(nearestSampleTime([[]], 1), null);
});

test('time difference and readings are formatted without hiding small or missing values', async () => {
  const m = await loadTsModule('src/utils/plotInspect.ts');
  assert.equal(m.formatDeltaTime(0.0205), '20.5 ms');
  assert.equal(m.formatDeltaTime(-6.75), '-6.750 s');
  assert.equal(m.formatDeltaRate(-0.02), '50.00 Hz');
  assert.equal(m.formatDeltaRate(0), null);
  assert.equal(m.formatReading(null, 'V'), '—');
  assert.equal(m.formatReading(0, 'V'), '0.00 V');
  assert.equal(m.formatReading(0.0004), '4.00e-4');
  assert.equal(m.formatSignedReading(2), '+2.00');
  assert.equal(m.formatSignedReading(null), '—');
});

test('dock height keeps the tab row and leaves room for the chart', async () => {
  const { clampDockHeight, DOCK_MIN_HEIGHT, DOCK_RESERVED_HEIGHT } = await loadTsModule('src/utils/dockHeight.ts');
  assert.equal(clampDockHeight(300, 800), 300);
  assert.equal(clampDockHeight(-50, 800), DOCK_MIN_HEIGHT);
  assert.equal(clampDockHeight(Infinity, 800), 800 - DOCK_RESERVED_HEIGHT);
  assert.equal(clampDockHeight(300, 0), DOCK_MIN_HEIGHT);
});

for (const layoutMode of ['separate', 'overlay']) {
  test(`${layoutMode} chart shows Δt, ΔY and the values under the mouse`, async () => {
    const view = await mountRealGraphicsWindow({ layoutMode });
    try {
      drawFrame(view);
      // Cursors sit at 30% and 75% of a 15 s window.
      assert.ok(texts(view).includes('Δt 6.750 s · 0.15 Hz'));
      assert.ok(texts(view).some((t) => /rpm {2}Δ [+-]/.test(t)));
      assert.ok(!texts(view).some((t) => t.startsWith('t = ')));

      pointer(view, 'pointermove', 640, 60);
      drawFrame(view);
      const seen = texts(view);
      assert.ok(seen.some((t) => /^t = \d+\.\d{3} s$/.test(t)));
      assert.ok(seen.some((t) => t.startsWith('from A ')));
      for (const { label } of VIRTUAL_SIGNAL_SPECS) assert.ok(seen.includes(label), label);
    } finally {
      await view.unmount();
    }
  });
}

test('a paused chart keeps its samples when new data arrives and a cursor moves', async () => {
  const dataset = generateDeterministicDataset();
  const view = await mountRealGraphicsWindow({ dataset });
  const axis = () => texts(view).filter((t) => /^\d+\.\ds$/.test(t));
  try {
    const find = (node, id) => {
      if (node.getAttribute?.('id') === id || node.id === id) return node;
      for (const child of node.childNodes) {
        const hit = find(child, id);
        if (hit) return hit;
      }
      return null;
    };
    const button = find(view.container, 'btn-graphics-pause');
    view.container.dispatchEvent({ type: 'click', target: button, button: 0, bubbles: true, timeStamp: Date.now() });
    await view.flushReactWork();
    drawFrame(view);
    const before = axis();
    assert.ok(before.length > 2);

    appendDeterministicBatch(dataset.buffers, BENCHMARK_SAMPLE_COUNT, 2000);
    pointer(view, 'pointermove', 640, 60);
    assert.equal(drawFrame(view).callbackCount, 1);
    assert.ok(texts(view).some((t) => t.startsWith('t = ')));
    assert.deepEqual(axis(), before);
  } finally {
    await view.unmount();
  }
});

test('a chart that is paused before the first sample does not stay empty', async () => {
  const dataset = generateDeterministicDataset();
  const samples = Array.from(dataset.buffers, ([key, pts]) => [key, pts.splice(0)]);
  const view = await mountRealGraphicsWindow({ dataset });
  try {
    const find = (node) =>
      node.getAttribute?.('id') === 'btn-graphics-pause' || node.id === 'btn-graphics-pause'
        ? node
        : node.childNodes.map(find).find(Boolean);
    view.container.dispatchEvent({ type: 'click', target: find(view.container), button: 0, bubbles: true, timeStamp: Date.now() });
    await view.flushReactWork();
    drawFrame(view);

    for (const [key, pts] of samples) dataset.buffers.get(key).push(...pts);
    pointer(view, 'pointermove', 640, 60);
    drawFrame(view);
    assert.ok(texts(view).some((t) => t.startsWith('t = ')));
    assert.ok(!texts(view).includes('—'));
  } finally {
    await view.unmount();
  }
});

test('dragging the dock edge saves the final height and a plain click saves nothing', async () => {
  const KEY = 'macvector.graphicsDockHeight.v1';
  const view = await mountRealGraphicsWindow();
  try {
    const find = (node) => {
      if (node.getAttribute?.('role') === 'separator') return node;
      for (const child of node.childNodes) {
        const hit = find(child);
        if (hit) return hit;
      }
      return null;
    };
    const handle = find(view.container);
    handle.setPointerCapture = () => {};
    // The mini DOM has no layout, so give the dock the two sizes it reads.
    const dock = handle.nextSibling;
    assert.equal(dock.getAttribute('role'), 'region');
    dock.offsetHeight = 270;
    dock.parentElement = { clientHeight: 720 };
    const fire = (type, clientY) =>
      view.container.dispatchEvent({
        type, target: handle, clientX: 5, clientY, button: 0, pointerId: 1, pointerType: 'mouse',
        bubbles: true, timeStamp: Date.now(), preventDefault() {}, stopPropagation() {},
      });
    fire('pointerdown', 500);
    fire('pointerup', 500);
    assert.equal(view.env.window.localStorage.getItem(KEY), null);

    fire('pointerdown', 500);
    fire('pointermove', 450);
    fire('pointermove', 420);
    fire('pointerup', 420);
    assert.equal(view.env.window.localStorage.getItem(KEY), '350');
  } finally {
    await view.unmount();
  }
});
