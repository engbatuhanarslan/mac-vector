import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

test('Trace views create numbered instances, isolate filters and columns, rename cleanly, and preserve siblings on close', async () => {
  const {
    createInitialTraceViewCollection,
    createTraceView,
    getActiveView,
    selectViewById,
    renameViewById,
    closeViewById,
    updateViewById,
  } = await loadTsModule('src/utils/workspaceViews.ts');

  let state = createInitialTraceViewCollection();
  assert.equal(state.views.length, 1);
  assert.equal(getActiveView(state).name, 'Trace 1');

  // Create Trace 2 and verify focus moves to it
  state = createTraceView(state);
  assert.equal(state.views.length, 2);
  assert.equal(getActiveView(state).name, 'Trace 2');
  const trace1Id = state.views[0].id;
  const trace2Id = state.views[1].id;

  // Customize Trace 2 filters & columns independently
  state = updateViewById(state, trace2Id, (view) => ({
    ...view,
    displayMode: 'scroll',
    channelFilter: 'CAN2',
    filterText: 'EEC1',
    filters: { ...view.filters, dirFilter: 'Rx', canIdFilter: '0x18FEF100' },
    columns: view.columns.map((c) =>
      c.id === 'dlc' ? { ...c, visible: false } : c.id === 'data' ? { ...c, width: 420 } : c
    ),
  }));

  // Trace 1 must remain completely untouched
  const t1 = state.views.find((v) => v.id === trace1Id);
  const t2 = state.views.find((v) => v.id === trace2Id);
  assert.equal(t1.displayMode, 'overwrite');
  assert.equal(t1.channelFilter, 'ALL');
  assert.equal(t1.filterText, '');
  assert.equal(t1.filters.canIdFilter, '');
  assert.equal(t1.columns.find((c) => c.id === 'dlc').visible, true);
  assert.notEqual(t1.columns.find((c) => c.id === 'data').width, 420);

  assert.equal(t2.displayMode, 'scroll');
  assert.equal(t2.channelFilter, 'CAN2');
  assert.equal(t2.filterText, 'EEC1');
  assert.equal(t2.filters.canIdFilter, '0x18FEF100');
  assert.equal(t2.columns.find((c) => c.id === 'dlc').visible, false);
  assert.equal(t2.columns.find((c) => c.id === 'data').width, 420);

  // Switch back to Trace 1 and verify Trace 2 stays preserved
  state = selectViewById(state, trace1Id);
  assert.equal(getActiveView(state).id, trace1Id);
  state = selectViewById(state, trace2Id);
  assert.equal(getActiveView(state).filterText, 'EEC1');

  // Rename Trace 2 (valid name commits, blank is ignored)
  state = renameViewById(state, trace2Id, '  J1939 Rx Only  ');
  assert.equal(getActiveView(state).name, 'J1939 Rx Only');
  state = renameViewById(state, trace2Id, '   ');
  assert.equal(getActiveView(state).name, 'J1939 Rx Only');

  // Create third view; since "Trace 2" name is free after rename, lowest unused numbered name works cleanly
  state = createTraceView(state);
  assert.equal(state.views.length, 3);
  const trace3Id = state.views[2].id;
  assert.equal(state.views[2].name, 'Trace 2');

  // Closing inactive Trace 1 leaves active Trace 3 and renamed J1939 view intact
  state = closeViewById(state, trace1Id);
  assert.equal(state.views.length, 2);
  assert.equal(getActiveView(state).id, trace3Id);
  assert.equal(state.views.find((v) => v.id === trace2Id).filterText, 'EEC1');
  assert.equal(state.views.find((v) => v.id === trace2Id).columns.find((c) => c.id === 'dlc').visible, false);

  // Closing active view falls back cleanly; cannot close the very last view
  state = closeViewById(state, trace3Id);
  assert.equal(state.views.length, 1);
  assert.equal(getActiveView(state).id, trace2Id);
  const unchanged = closeViewById(state, trace2Id);
  assert.equal(unchanged.views.length, 1);
});

test('Graphics Plotter views isolate signal choices and time range and keep other plots intact when one closes', async () => {
  const {
    createInitialGraphicsViewCollection,
    createGraphicsView,
    getActiveView,
    selectViewById,
    renameViewById,
    closeViewById,
    updateViewById,
  } = await loadTsModule('src/utils/workspaceViews.ts');

  const initialSignals = [
    {
      key: 'CAN1.Inverter_Status.MotorRPM',
      label: 'CAN1 · MotorRPM',
      unit: 'rpm',
      color: '#38bdf8',
      axis: 'Y1',
      pane: 1,
      visible: true,
    },
  ];

  let state = createInitialGraphicsViewCollection({ initialSignals, timeWindowSec: 15 });
  assert.equal(getActiveView(state).name, 'Plot 1');
  assert.equal(getActiveView(state).timeWindowSec, 15);
  assert.equal(getActiveView(state).selectedSignals.length, 1);

  // Create Plot 2 — starts clean and focused
  state = createGraphicsView(state, { timeWindowSec: 15 });
  const plot1Id = state.views[0].id;
  const plot2Id = state.views[1].id;
  assert.equal(getActiveView(state).id, plot2Id);
  assert.equal(getActiveView(state).name, 'Plot 2');
  assert.equal(getActiveView(state).selectedSignals.length, 0);

  // Configure Plot 2 with distinct signal choice and 45s time range
  state = updateViewById(state, plot2Id, (view) => ({
    ...view,
    timeWindowSec: 45,
    panOffsetSec: 10,
    selectedSignals: [
      {
        key: 'CAN2.EEC1.EngineSpeed',
        label: 'CAN2 · EngineSpeed',
        unit: 'rpm',
        color: '#34d399',
        axis: 'Y1',
        pane: 1,
        visible: true,
      },
    ],
  }));

  // Plot 1 remains isolated
  state = selectViewById(state, plot1Id);
  assert.equal(getActiveView(state).timeWindowSec, 15);
  assert.equal(getActiveView(state).panOffsetSec, 0);
  assert.deepEqual(
    getActiveView(state).selectedSignals.map((s) => s.key),
    ['CAN1.Inverter_Status.MotorRPM']
  );

  // Switch back to Plot 2 — state preserved
  state = selectViewById(state, plot2Id);
  assert.equal(getActiveView(state).timeWindowSec, 45);
  assert.equal(getActiveView(state).panOffsetSec, 10);
  assert.deepEqual(
    getActiveView(state).selectedSignals.map((s) => s.key),
    ['CAN2.EEC1.EngineSpeed']
  );

  // Rename Plot 1 and close Plot 2 -> Plot 1 survives unchanged
  state = renameViewById(state, plot1Id, 'Inverter Scope');
  state = closeViewById(state, plot2Id);
  assert.equal(state.views.length, 1);
  assert.equal(getActiveView(state).id, plot1Id);
  assert.equal(getActiveView(state).name, 'Inverter Scope');
  assert.equal(getActiveView(state).timeWindowSec, 15);
  assert.equal(getActiveView(state).selectedSignals[0].key, 'CAN1.Inverter_Status.MotorRPM');
});

test('PulseSidebar exposes obvious collapse/expand toggle in both states and uncluttered multi-view controls', async () => {
  const { PulseSidebar } = await loadTsModule('src/components/PulseSidebar.tsx');
  const baseProps = {
    collapsed: false,
    onToggleCollapsed: () => {},
    theme: 'dark',
    onToggleTheme: () => {},
    status: { running: false, recording: false, replaying: false, channels: {} },
    activeTab: 'graphics',
    onSelectTab: () => {},
    onToggleMeasurement: () => {},
    onOpenDbc: () => {},
    onClearBuffers: () => {},
    searchInputRef: { current: null },
    searchValue: '',
    onSearchChange: () => {},
    onSearchSubmit: () => {},
    activePlotCount: 2,
    activeLimitAlertCount: 0,
    timingAlertCount: 0,
    errorFrameCount: 0,
    dbcCount: 1,
    traceViews: [{ id: 'trace-1', name: 'Trace 1' }],
    activeTraceViewId: 'trace-1',
    onSelectTraceView: () => {},
    onCreateTraceView: () => {},
    onRenameTraceView: () => {},
    onCloseTraceView: () => {},
    graphicsViews: [{ id: 'graphics-1', name: 'Plot 1', count: 2 }],
    activeGraphicsViewId: 'graphics-1',
    onSelectGraphicsView: () => {},
    onCreateGraphicsView: () => {},
    onRenameGraphicsView: () => {},
    onCloseGraphicsView: () => {},
  };

  // Expanded with single default views: uncluttered (no sub-list yet), + buttons and Collapse toggle visible
  const expandedSingle = renderToStaticMarkup(React.createElement(PulseSidebar, baseProps));
  assert.match(expandedSingle, /id="btn-toggle-sidebar"[^>]*aria-label="Collapse sidebar"[^>]*aria-expanded="true"/);
  assert.match(expandedSingle, /id="btn-add-trace-view"[^>]*aria-label="New Trace view"/);
  assert.match(expandedSingle, /id="btn-add-graphics-view"[^>]*aria-label="New Graphics Plotter view"/);
  assert.doesNotMatch(expandedSingle, /nav-view-trace-1/);
  assert.doesNotMatch(expandedSingle, /nav-view-graphics-1/);

  // Expanded with 2 traces & 2 plots: lists views with switch, rename, and close controls
  const multiProps = {
    ...baseProps,
    traceViews: [
      { id: 'trace-1', name: 'Trace 1' },
      { id: 'trace-2', name: 'Trace 2' },
    ],
    graphicsViews: [
      { id: 'graphics-1', name: 'Plot 1', count: 2 },
      { id: 'graphics-2', name: 'Plot 2', count: 1 },
    ],
    activeGraphicsViewId: 'graphics-2',
  };
  const expandedMulti = renderToStaticMarkup(React.createElement(PulseSidebar, multiProps));
  for (const id of ['trace-1', 'trace-2', 'graphics-1', 'graphics-2']) {
    assert.match(expandedMulti, new RegExp(`id="nav-view-${id}"`));
    assert.match(expandedMulti, new RegExp(`id="btn-rename-view-${id}"`));
    assert.match(expandedMulti, new RegExp(`id="btn-close-view-${id}"`));
  }
  assert.match(expandedMulti, /id="nav-view-graphics-2"[^>]*aria-current="page"/);

  // Collapsed state: prominent Expand sidebar toggle + compact numbered view pills when multiple views exist
  const collapsedMulti = renderToStaticMarkup(
    React.createElement(PulseSidebar, { ...multiProps, collapsed: true })
  );
  assert.match(collapsedMulti, /id="btn-toggle-sidebar"[^>]*is-expand[^>]*aria-label="Expand sidebar"[^>]*aria-expanded="false"/);
  assert.match(collapsedMulti, /id="nav-view-collapsed-trace-1"/);
  assert.match(collapsedMulti, /id="nav-view-collapsed-trace-2"/);
  assert.match(collapsedMulti, /id="nav-view-collapsed-graphics-1"/);
  assert.match(collapsedMulti, /id="nav-view-collapsed-graphics-2"/);
});

test('PulseHeader, TraceWindow, and GraphicsWindow render active multi-view identity and split-pane view selectors', async () => {
  const { PulseHeader } = await loadTsModule('src/components/PulseHeader.tsx');
  const { TraceWindow } = await loadTsModule('src/components/TraceWindow.tsx');
  const { GraphicsWindow } = await loadTsModule('src/components/GraphicsWindow.tsx');
  const { getDefaultTraceColumns } = await loadTsModule('src/components/traceConfig.ts');

  const headerHtml = renderToStaticMarkup(
    React.createElement(PulseHeader, {
      activeTab: 'split_trace_graphics',
      activeViewBadge: 'Trace 2 + Plot 2',
      status: { running: false, recording: false, replaying: false, channels: {} },
      onToggleMeasurement: () => {},
      onClearBuffers: () => {},
      graphicsWindowSec: 30,
      onChangeGraphicsWindowSec: () => {},
      activeLimitAlertCount: 0,
      timingAlertCount: 0,
      alarmsMuted: false,
      onToggleAlarmsMuted: () => {},
      onOpenLimits: () => {},
      railCollapsed: false,
      onToggleRail: () => {},
    })
  );
  assert.match(headerHtml, /id="pulse-header-view-badge"[^>]*>Trace 2 \+ Plot 2<\/span>/);

  const customCols = getDefaultTraceColumns().map((c) =>
    c.id === 'j1939' ? { ...c, visible: false } : c
  );
  const traceHtml = renderToStaticMarkup(
    React.createElement(TraceWindow, {
      scrollFrames: [],
      overwriteMap: new Map(),
      columns: customCols,
      onChangeColumns: () => {},
      viewOptions: [
        { id: 'trace-1', name: 'Trace 1' },
        { id: 'trace-2', name: 'Trace 2' },
      ],
      activeViewId: 'trace-2',
      onSelectView: () => {},
    })
  );
  assert.match(traceHtml, /id="sel-trace-view"/);
  assert.match(traceHtml, /<option value="trace-2" selected="">Trace 2<\/option>/);
  assert.doesNotMatch(traceHtml, /id="th-trace-j1939"/);

  const graphicsHtml = renderToStaticMarkup(
    React.createElement(GraphicsWindow, {
      signalBuffersRef: { current: new Map() },
      availableSignals: [],
      selectedSignals: [],
      onToggleSignal: () => {},
      onChangeAxis: () => {},
      onChangeColor: () => {},
      onToggleVisible: () => {},
      onChangeYBounds: () => {},
      timeWindowSec: 45,
      onChangeTimeWindowSec: () => {},
      viewOptions: [
        { id: 'graphics-1', name: 'Plot 1' },
        { id: 'graphics-2', name: 'Plot 2' },
      ],
      activeViewId: 'graphics-2',
      onSelectView: () => {},
      theme: 'dark',
    })
  );
  assert.match(graphicsHtml, /id="sel-graphics-view"/);
  assert.match(graphicsHtml, /<option value="graphics-2" selected="">Plot 2<\/option>/);
  assert.match(graphicsHtml, /<option value="45" selected="">Span: 45s<\/option>/);
});
