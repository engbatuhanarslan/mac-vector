import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { mountRealGraphicsWindow, VIRTUAL_SIGNAL_SPECS } from './graphicsBenchmarkHarness.mjs';
import { loadTsModule } from './loadTsModule.mjs';

const scale = await loadTsModule('src/utils/plotScale.ts');
const cursor = await loadTsModule('src/utils/cursorMode.ts');

const texts = (view) => view.ctx.recorded.texts.map((t) => t.text);

function drawFrame(view) {
  view.ctx.setCaptureGeometry(true);
  view.ctx.resetFrameMetrics();
  view.env.stepAnimationFrame();
}

async function fire(view, type, init = {}) {
  view.container.dispatchEvent({
    type, target: view.canvas, button: 0, pointerId: 1, pointerType: 'mouse', bubbles: true,
    timeStamp: Date.now(), preventDefault() {}, stopPropagation() {}, ...init,
  });
  await view.flushReactWork();
  drawFrame(view);
}

const click = async (view, clientX, init = {}) => {
  await fire(view, 'pointerdown', { clientX, clientY: 60, ...init });
  await fire(view, 'pointerup', { clientX, clientY: 60, ...init });
  // A tap on the trace would show the hover readout as well. Keep only the cursors.
  await fire(view, 'pointerout', { clientX, clientY: 60, relatedTarget: null });
};

/** Which cursors the last frame drew. */
function drawnCursors(view) {
  const seen = texts(view);
  return {
    one: seen.some((t) => /^\d+\.\d{3} s, \d+\.\d s ago$/.test(t)),
    a: seen.includes('A'),
    b: seen.includes('B'),
    delta: seen.some((t) => t.startsWith('Δt ')),
    markers: view.ctx.recorded.arcs.filter((arc) => Math.abs(arc.r - 4.2) < 1e-9).length,
  };
}

const NO_CURSOR = { one: false, a: false, b: false, delta: false, markers: 0 };
const N = VIRTUAL_SIGNAL_SPECS.length;
const ONE_CURSOR = { ...NO_CURSOR, one: true, markers: N };
const TWO_CURSORS = { one: false, a: true, b: true, delta: true, markers: 2 * N };

const leftAxisCount = (layoutMode) =>
  layoutMode === 'overlay' ? 1 : layoutMode === 'separate' ? N : new Set(VIRTUAL_SIGNAL_SPECS.map((s) => s.pane)).size;

/** Numbers on the left Y axis of every plot, top to bottom. */
function laneRanges(view) {
  const ticks = view.ctx.recorded.texts
    .filter((t) => t.x < 68 && /^-?\d+(\.\d+)?k?$/.test(t.text.trim()))
    .sort((p, q) => p.y - q.y);
  return { first: ticks[0]?.text.trim(), last: ticks.at(-1)?.text.trim(), all: ticks.map((t) => t.text.trim()) };
}

test('every plot has the same height for each plot size, and the chart grows when it does not fit', () => {
  for (const { value: size } of scale.PLOT_SIZE_OPTIONS) {
    for (const lanes of [1, 2, 4, 9]) {
      for (const containerH of [200, 480, 900]) {
        const { laneH, totalPlotH, height } = scale.computeLaneLayout(lanes, size, containerH);
        assert.ok(laneH >= scale.MIN_FIT_LANE_HEIGHT);
        assert.ok(Math.abs(totalPlotH - (lanes * laneH + (lanes - 1) * scale.LANE_GAP)) < 1e-9);
        assert.ok(height >= containerH);
        assert.ok(height + 1e-9 >= totalPlotH + scale.PAD_TOP + scale.PAD_BOTTOM);
      }
    }
  }
  const heightOf = (size) => scale.computeLaneLayout(4, size, 480).laneH;
  assert.ok(heightOf('small') < heightOf('medium') && heightOf('medium') < heightOf('large'));
  const fit = scale.computeLaneLayout(4, 'fit', 600);
  assert.equal(fit.height, 600, 'four plots fit without scrolling');
});

test('Y labels keep their distance and always name both ends of the axis', () => {
  for (const divs of [4, 5, 8, 10]) {
    for (const laneH of [72, 90, 124, 220]) {
      const idx = scale.yLabelIndexes(divs, laneH);
      assert.equal(idx[0], 0);
      assert.equal(idx.at(-1), divs);
      for (let i = 1; i < idx.length; i++) assert.ok((idx[i] - idx[i - 1]) * (laneH / divs) >= 15);
    }
  }
});

test('an unusable range is explained, a usable one is accepted', () => {
  const message = (a, b) => scale.checkRangeInput(a, b).message;
  assert.match(message('5', ''), /max/i);
  assert.match(message('', '5'), /min/i);
  assert.match(message('5', '5'), /below/);
  assert.match(message('0', '-5'), /below/);
  assert.match(message('abc', '5'), /not a number/);
  assert.deepEqual(scale.checkRangeInput(' -1,5 ', '0'), { ok: true, range: { min: -1.5, max: 0 } });
});

test('the axis scaler shares, sets, holds and refits ranges', () => {
  const a = { key: 'a' };
  const b = { key: 'b' };
  const data = { a: [0, 10], b: [-50, 5] };
  const measure = (sigs) =>
    sigs.length
      ? [Math.min(...sigs.map((s) => data[s.key][0])), Math.max(...sigs.map((s) => data[s.key][1]))]
      : null;
  const cache = new Map();
  const scaler = (o) =>
    scale.createAxisScaler({
      mode: 'auto', setRange: null, visibleSignals: [a, b], held: false, refit: false, cache, measure, ...o,
    });

  assert.deepEqual(scaler({})('A', [a]), [0, 10]);
  const common = scaler({ mode: 'common' });
  assert.deepEqual(common('A', [a]), [-50, 10]);
  assert.deepEqual(common('B', [b]), [-50, 10]);
  const set = scaler({ mode: 'range', setRange: { min: 1, max: 2 } });
  assert.deepEqual(set('A', [a]), [1, 2]);
  assert.deepEqual(set('B', [{ ...b, yMin: -9, yMax: 9 }]), [-9, 9], 'own limits are the exception');
  assert.deepEqual(set('B', [{ ...b, yMin: 9, yMax: -9 }]), [1, 2], 'unusable own limits are not used');

  data.a = [0, 99];
  assert.deepEqual(scaler({ held: true })('A', [a]), [0, 10]);
  assert.deepEqual(scaler({ held: true, refit: true })('A', [a]), [0, 99]);
  // MV-BUG-011: an axis that was never measured before the hold showed 0..100.
  assert.deepEqual(scaler({ held: true, cache: new Map() })('Y1', [b]), [-50, 5]);
});

test('the auto range ignores missing samples instead of reading them as zero', () => {
  assert.equal(scale.computeAutoRange([[]], 0, 10), null);
  assert.equal(scale.computeAutoRange([[{ t: 20, v: 5 }]], 0, 10), null);
  const [lo, hi] = scale.computeAutoRange([[{ t: 1, v: 500 }, { t: 2, v: 600 }], []], 0, 10);
  assert.ok(lo > 400 && hi < 700);
  const r = scale.roundRangeOutward([-102.34, 9871.2]);
  assert.ok(r.min <= -102.34 && r.max >= 9871.2);
});

for (const layoutMode of ['separate', 'grouped', 'overlay']) {
  test(`MV-BUG-011: one set range applies to every axis in the ${layoutMode} layout`, async () => {
    const view = await mountRealGraphicsWindow({
      layoutMode,
      props: { yScaleMode: 'range', yRange: { min: -1234, max: 4321 }, cursorMode: 'off' },
    });
    try {
      drawFrame(view);
      const { all } = laneRanges(view);
      const axes = leftAxisCount(layoutMode);
      assert.equal(all.filter((t) => t === '4321.0').length, axes, all.join(' '));
      assert.equal(all.filter((t) => t === '-1234.0').length, axes, all.join(' '));
    } finally {
      await view.unmount();
    }
  });

  test(`one common range covers all signals in the ${layoutMode} layout`, async () => {
    const view = await mountRealGraphicsWindow({
      layoutMode, props: { yScaleMode: 'common', cursorMode: 'off' },
    });
    try {
      drawFrame(view);
      const { first, last, all } = laneRanges(view);
      const axes = leftAxisCount(layoutMode);
      assert.equal(all.filter((t) => t === first).length, axes, all.join(' '));
      assert.equal(all.filter((t) => t === last).length, axes, all.join(' '));
    } finally {
      await view.unmount();
    }
  });
}

test('one click places one cursor, Shift+click adds the second, Esc removes both', async () => {
  const view = await mountRealGraphicsWindow({ props: { cursorMode: undefined } });
  view.canvas.setPointerCapture = () => {};
  view.canvas.hasPointerCapture = () => false;
  try {
    drawFrame(view);
    assert.deepEqual(drawnCursors(view), NO_CURSOR, 'a new view starts without cursors');
    await click(view, 500);
    assert.deepEqual(drawnCursors(view), ONE_CURSOR);
    const time = () => texts(view).find((t) => t.endsWith(' s ago'));
    const before = time();
    await click(view, 800);
    assert.deepEqual(drawnCursors(view), ONE_CURSOR, 'a click elsewhere moves the cursor');
    assert.notEqual(time(), before);
    await click(view, 400, { shiftKey: true });
    assert.deepEqual(drawnCursors(view), TWO_CURSORS);
    await fire(view, 'keydown', { key: 'Escape' });
    assert.deepEqual(drawnCursors(view), NO_CURSOR);
  } finally {
    await view.unmount();
  }
});

test('the cursor readout says how old the point is only while data arrives', () => {
  assert.equal(cursor.formatCursorTime(12.345, 15.545), '12.345 s, 3.2 s ago');
  assert.equal(cursor.formatCursorTime(12.345, null), '12.345 s');
  for (const [a, b] of [[30, 30], [90, 91], [0, 0], [100, 100]]) {
    const moved = cursor.secondCursorPct(a, b);
    assert.ok(Math.abs(moved - a) >= 2 && moved >= 0 && moved <= 100);
  }
  assert.equal(cursor.secondCursorPct(30, 75), 75);
});

test('the cursor tab explains cursors when they are off and has no second column with one', async () => {
  const { CursorReadoutPanel } = await loadTsModule('src/components/CursorReadoutPanel.tsx');
  const render = (mode) =>
    renderToStaticMarkup(
      React.createElement(CursorReadoutPanel, {
        mode, onChangeMode() {}, layoutMode: 'separate', rows: [], tA: 1, tB: 3, newest: 5,
        aPct: 10, bPct: 20, onChangeAPct() {}, onChangeBPct() {}, colorA: '#fff', colorB: '#000',
        snapToSamples: false, onChangeSnap() {},
      })
    );
  const off = render('off');
  assert.match(off, /id="cursors-off-help"/);
  assert.match(off, /id="btn-cursors-start-one"/);
  assert.match(off, /id="btn-cursors-start-two"/);
  const one = render('one');
  assert.match(one, /id="btn-cursors-remove"/);
  assert.match(one, /1\.000 s, 4\.0 s ago/);
  assert.doesNotMatch(one, /Δt|inp-cursor-b-pos/);
  assert.match(render('two'), /Δt/);
});

test('a preset shows only when all its signals exist, and its name says what it adds', async () => {
  const { availablePlotPresets, listDatabaseSignals } = await loadTsModule('src/utils/plotPresets.ts');
  const motor = { key: 'CAN1.Inverter_Status.MotorRPM' };
  const torque = { key: 'CAN1.VCU_DriveCommand.TorqueRequestNm' };
  assert.deepEqual(availablePlotPresets([], []), []);
  assert.deepEqual(availablePlotPresets([motor]), []);
  assert.deepEqual(
    availablePlotPresets([motor], [torque]).map((p) => p.label),
    ['Motor speed + torque request']
  );
  const dbc = { messages: [{ name: 'M', signals: [{ name: 'S', unit: 'V' }] }] };
  const channels = { CAN1: { id: 'CAN1', dbc_ids: ['x', 'missing'] }, CAN2: { id: 'CAN2', dbc_ids: [] } };
  assert.deepEqual(listDatabaseSignals(channels, { x: dbc }), [{ key: 'CAN1.M.S', unit: 'V' }]);
});

test('a workspace of an older version opens, and a damaged new field costs only its own value', async () => {
  const { createInitialGraphicsViewCollection } = await loadTsModule('src/utils/workspaceViews.ts');
  const { loadWorkspaceAutosave, saveWorkspaceAutosave, WORKSPACE_AUTOSAVE_STORAGE_KEY: KEY } =
    await loadTsModule('src/utils/workspacePersistence.ts');
  const { createInitialTraceViewCollection } = await loadTsModule('src/utils/workspaceViews.ts');
  const items = new Map();
  const storage = {
    getItem: (k) => items.get(k) ?? null, setItem: (k, v) => items.set(k, v), removeItem: (k) => items.delete(k),
  };
  const signal = {
    key: 'CAN1.M.S', label: 'S', unit: 'V', color: '#38bdf8', axis: 'Y1', pane: 1, visible: true, yMin: -3, yMax: 7,
  };
  const workspace = {
    traceViews: createInitialTraceViewCollection(),
    graphicsViews: createInitialGraphicsViewCollection({ initialSignals: [signal] }),
    derivedSignals: [], limitRules: {}, alarmsMuted: false,
    dashboardLayout: { version: 1, density: 'compact', cards: [] }, vssMappings: [],
  };
  const reload = (change) => {
    assert.equal(saveWorkspaceAutosave(storage, workspace, 'graphics', 1), true);
    const file = JSON.parse(items.get(KEY));
    change(file.graphicsViews.views[0]);
    items.set(KEY, JSON.stringify(file));
    return loadWorkspaceAutosave(storage).graphicsViews.views[0];
  };
  const older = (cursorsEnabled) => (view) => {
    for (const k of ['cursorMode', 'plotSize', 'yScaleMode', 'yRange']) delete view[k];
    view.cursorsEnabled = cursorsEnabled;
  };

  const on = reload(older(true));
  assert.deepEqual([on.cursorMode, on.cursorsEnabled], ['one', true]);
  assert.deepEqual([on.plotSize, on.yScaleMode, on.yRange], ['fit', 'auto', null]);
  assert.deepEqual([on.selectedSignals[0].yMin, on.selectedSignals[0].yMax], [-3, 7]);
  const off = reload(older(false));
  assert.deepEqual([off.cursorMode, off.cursorsEnabled], ['off', false]);

  const damaged = reload((view) =>
    Object.assign(view, { cursorsEnabled: true, cursorMode: 7, plotSize: 'huge', yScaleMode: null, yRange: { min: 5, max: 1 } })
  );
  assert.equal(damaged.selectedSignals.length, 1);
  assert.deepEqual(
    [damaged.cursorMode, damaged.plotSize, damaged.yScaleMode, damaged.yRange],
    ['one', 'fit', 'auto', null]
  );

  const kept = reload((view) =>
    Object.assign(view, { cursorsEnabled: true, cursorMode: 'two', plotSize: 'large', yScaleMode: 'range', yRange: { min: 1, max: 5 } })
  );
  assert.deepEqual(
    [kept.cursorMode, kept.cursorsEnabled, kept.plotSize, kept.yScaleMode, kept.yRange],
    ['two', true, 'large', 'range', { min: 1, max: 5 }]
  );
});
