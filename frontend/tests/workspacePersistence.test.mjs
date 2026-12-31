import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTsModule } from './loadTsModule.mjs';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

test('v2 .mvproj round-trips all Trace/Graphics views, derived signals, limits, dashboard layout, and VSS mappings', async () => {
  const {
    buildProjectView,
    normalizeProjectViewToWorkspace,
    validateProjectView,
  } = await loadTsModule('src/utils/workspacePersistence.ts');
  const {
    createGraphicsView,
    createInitialGraphicsViewCollection,
    createInitialTraceViewCollection,
    createTraceView,
    renameViewById,
  } = await loadTsModule('src/utils/workspaceViews.ts');
  const { DEFAULT_GRAPHICS_SETTINGS } = await loadTsModule('src/components/graphicsConfig.ts');

  let traceViews = createInitialTraceViewCollection({ displayMode: 'overwrite' });
  traceViews = createTraceView(traceViews, { displayMode: 'scroll' });
  traceViews = renameViewById(traceViews, 'trace-2', 'Powertrain Scroll');
  traceViews.views[1].filterText = 'Inverter';
  traceViews.views[1].channelFilter = 'CAN1';

  let graphicsViews = createInitialGraphicsViewCollection({
    initialSignals: [
      {
        key: 'CAN1.Inverter_Status.MotorRPM',
        label: 'CAN1 · MotorRPM',
        unit: 'rpm',
        color: '#38bdf8',
        axis: 'Y1',
        pane: 1,
        visible: true,
      },
    ],
    settings: DEFAULT_GRAPHICS_SETTINGS,
  });
  graphicsViews = createGraphicsView(graphicsViews, {
    settings: DEFAULT_GRAPHICS_SETTINGS,
    timeWindowSec: 30,
  });
  graphicsViews = renameViewById(graphicsViews, 'graphics-2', 'Thermal Plot');
  graphicsViews.views[1].selectedSignals = [
    {
      key: 'MATH.PackPower',
      label: 'PackPower',
      unit: 'W',
      color: '#22c55e',
      axis: 'Y1',
      pane: 1,
      visible: true,
    },
  ];

  const fullWorkspace = {
    traceViews,
    graphicsViews,
    derivedSignals: [
      {
        id: 'drv-1',
        key: 'MATH.PackPower',
        name: 'PackPower',
        operandAKey: 'CAN1.BMS.Voltage',
        operator: '*',
        operandBKey: 'CAN1.BMS.Current',
        scale: 1,
        offset: 0,
        unit: 'W',
        maxTimeSkewSec: 1.5,
      },
    ],
    limitRules: {
      'MATH.PackPower': { key: 'MATH.PackPower', enabled: true, min: 0, max: 50000 },
    },
    alarmsMuted: true,
    dashboardLayout: {
      version: 1,
      density: 'compact',
      cards: [
        {
          key: 'CAN1.Inverter_Status.MotorRPM',
          channel: 'CAN1',
          message: 'Inverter_Status',
          signal: 'MotorRPM',
          unit: 'rpm',
          customLabel: 'Drive RPM',
        },
      ],
    },
    vssMappings: [
      {
        dbc_message: 'EEC1',
        dbc_signal: 'EngineSpeed',
        source_unit: 'rpm',
        vss_path: 'Vehicle.Powertrain.CombustionEngine.Speed',
      },
    ],
  };

  const view = buildProjectView(fullWorkspace);
  validateProjectView(view);

  const roundTripped = normalizeProjectViewToWorkspace(JSON.parse(JSON.stringify(view)));
  assert.equal(roundTripped.traceViews.views.length, 2);
  assert.equal(roundTripped.traceViews.activeId, 'trace-2');
  assert.equal(roundTripped.traceViews.views[1].name, 'Powertrain Scroll');
  assert.equal(roundTripped.traceViews.views[1].filterText, 'Inverter');
  assert.equal(roundTripped.graphicsViews.views.length, 2);
  assert.equal(roundTripped.graphicsViews.activeId, 'graphics-2');
  assert.equal(roundTripped.graphicsViews.views[1].name, 'Thermal Plot');
  assert.equal(roundTripped.graphicsViews.views[1].timeWindowSec, 30);
  assert.deepEqual(roundTripped.derivedSignals, fullWorkspace.derivedSignals);
  assert.deepEqual(roundTripped.limitRules, fullWorkspace.limitRules);
  assert.equal(roundTripped.alarmsMuted, true);
  assert.deepEqual(roundTripped.dashboardLayout, fullWorkspace.dashboardLayout);
  assert.deepEqual(roundTripped.vssMappings, fullWorkspace.vssMappings);
});

test('legacy v1 .mvproj view still validates and normalizes cleanly without stale v2 data', async () => {
  const { normalizeProjectViewToWorkspace, validateProjectView } = await loadTsModule(
    'src/utils/workspacePersistence.ts'
  );
  const { DEFAULT_GRAPHICS_SETTINGS } = await loadTsModule('src/components/graphicsConfig.ts');
  const { initialFilters } = await loadTsModule('src/components/TraceWindow.tsx');

  const v1View = {
    display: 'scroll',
    query: 'Motor',
    channel: 'CAN1',
    filters: { ...initialFilters, canIdFilter: '0x120' },
    plots: [
      {
        key: 'CAN1.Motor.Speed',
        label: 'Speed',
        unit: 'rpm',
        color: '#38bdf8',
        axis: 'Y1',
        pane: 1,
        visible: true,
      },
    ],
    graphics: DEFAULT_GRAPHICS_SETTINGS,
  };

  validateProjectView(v1View);
  const workspace = normalizeProjectViewToWorkspace(v1View);
  assert.equal(workspace.traceViews.views.length, 1);
  assert.equal(workspace.traceViews.views[0].displayMode, 'scroll');
  assert.equal(workspace.traceViews.views[0].filterText, 'Motor');
  assert.equal(workspace.traceViews.views[0].filters.canIdFilter, '0x120');
  assert.equal(workspace.graphicsViews.views.length, 1);
  assert.equal(workspace.graphicsViews.views[0].selectedSignals.length, 1);
  assert.deepEqual(workspace.derivedSignals, []);
  assert.deepEqual(workspace.limitRules, {});
  assert.equal(workspace.alarmsMuted, false);
  assert.deepEqual(workspace.dashboardLayout.cards, []);
  assert.deepEqual(workspace.vssMappings, []);
});

test('v2 .mvproj validation rejects malformed views, derived signals, limits, dashboard, and VSS mappings', async () => {
  const { buildProjectView, validateProjectView } = await loadTsModule(
    'src/utils/workspacePersistence.ts'
  );
  const {
    createInitialGraphicsViewCollection,
    createInitialTraceViewCollection,
  } = await loadTsModule('src/utils/workspaceViews.ts');

  const base = buildProjectView({
    traceViews: createInitialTraceViewCollection(),
    graphicsViews: createInitialGraphicsViewCollection(),
    derivedSignals: [],
    limitRules: {},
    alarmsMuted: false,
    dashboardLayout: { version: 1, density: 'standard', cards: [] },
    vssMappings: [],
  });

  assert.throws(() =>
    validateProjectView({ ...base, traceViews: { views: [], activeId: 'x', nextSequence: 1 } })
  );
  assert.throws(() =>
    validateProjectView({
      ...base,
      derivedSignals: [{ id: '1', key: 'MATH.A', name: 'A', operandAKey: 'a', operator: '^', operandBKey: 'b', unit: '' }],
    })
  );
  assert.throws(() =>
    validateProjectView({
      ...base,
      limitRules: { 'CAN1.A.B': { key: 'CAN1.A.B', enabled: true, min: 'bad', max: 10 } },
    })
  );
  assert.throws(() =>
    validateProjectView({
      ...base,
      dashboardLayout: { version: 99, density: 'standard', cards: [] },
    })
  );
  assert.throws(() =>
    validateProjectView({
      ...base,
      vssMappings: [{ dbc_message: 'EEC1', dbc_signal: '', source_unit: 'rpm', vss_path: 'Vehicle.Speed' }],
    })
  );
});

test('workspace autosave persists and restores all views and config without live run flags', async () => {
  const {
    loadWorkspaceAutosave,
    saveWorkspaceAutosave,
    WORKSPACE_AUTOSAVE_STORAGE_KEY,
  } = await loadTsModule('src/utils/workspacePersistence.ts');
  const {
    createGraphicsView,
    createInitialGraphicsViewCollection,
    createInitialTraceViewCollection,
    createTraceView,
  } = await loadTsModule('src/utils/workspaceViews.ts');

  const storage = createMemoryStorage();
  const workspace = {
    traceViews: createTraceView(createInitialTraceViewCollection()),
    graphicsViews: createGraphicsView(createInitialGraphicsViewCollection()),
    derivedSignals: [
      {
        id: 'drv-2',
        key: 'MATH.NetTorque',
        name: 'NetTorque',
        operandAKey: 'CAN1.Inv.Torque',
        operator: '-',
        operandBKey: 'CAN1.Inv.Loss',
        unit: 'Nm',
      },
    ],
    limitRules: {
      'MATH.NetTorque': { key: 'MATH.NetTorque', enabled: true, min: -100, max: 500 },
    },
    alarmsMuted: true,
    dashboardLayout: {
      version: 1,
      density: 'compact',
      cards: [
        {
          key: 'MATH.NetTorque',
          channel: 'MATH',
          message: 'Derived',
          signal: 'NetTorque',
          unit: 'Nm',
        },
      ],
    },
    vssMappings: [
      {
        dbc_message: 'CCVS1',
        dbc_signal: 'WheelBasedVehicleSpeed',
        source_unit: 'km/h',
        vss_path: 'Vehicle.Speed',
      },
    ],
  };

  assert.equal(saveWorkspaceAutosave(storage, workspace, 'graphics', 1700000000), true);
  const raw = storage.getItem(WORKSPACE_AUTOSAVE_STORAGE_KEY);
  assert.ok(raw);
  // Autosave must never persist runtime execution state
  assert.equal(raw.includes('"running"'), false);
  assert.equal(raw.includes('"recording"'), false);
  assert.equal(raw.includes('"replaying"'), false);

  const restored = loadWorkspaceAutosave(storage);
  assert.ok(restored);
  assert.equal(restored.traceViews.views.length, 2);
  assert.equal(restored.graphicsViews.views.length, 2);
  assert.equal(restored.derivedSignals.length, 1);
  assert.equal(restored.limitRules['MATH.NetTorque'].max, 500);
  assert.equal(restored.alarmsMuted, true);
  assert.equal(restored.dashboardLayout.cards.length, 1);
  assert.equal(restored.vssMappings.length, 1);
  assert.equal(restored.activeTab, 'graphics');

  // Corrupt storage safely falls back to null
  storage.setItem(WORKSPACE_AUTOSAVE_STORAGE_KEY, '{not json');
  assert.equal(loadWorkspaceAutosave(storage), null);
});

test('dashboard autosave never overwrites an existing scoped layout after an offline load or across DBC scopes', async () => {
  const {
    loadWorkspaceAutosave,
    reconcileAutosavedDashboardForScope,
    saveWorkspaceAutosave,
  } = await loadTsModule('src/utils/workspacePersistence.ts');
  const {
    computeDashboardScope,
    createEmptyDashboardLayout,
    loadScopedDashboardLayout,
    saveScopedDashboardLayout,
  } = await loadTsModule('src/utils/liveSignalDashboard.ts');
  const {
    createInitialGraphicsViewCollection,
    createInitialTraceViewCollection,
  } = await loadTsModule('src/utils/workspaceViews.ts');

  const storage = createMemoryStorage();
  const scopeA = computeDashboardScope(
    { CAN1: { id: 'CAN1', dbc_ids: ['dbc_a'] } },
    { dbc_a: { dbc_id: 'dbc_a', filename: 'powertrain.dbc' } }
  );
  const scopeB = computeDashboardScope(
    { CAN1: { id: 'CAN1', dbc_ids: ['dbc_b'] } },
    { dbc_b: { dbc_id: 'dbc_b', filename: 'chassis.dbc' } }
  );

  const layoutA = {
    version: 1,
    density: 'standard',
    cards: [
      {
        key: 'CAN1.Inverter.MotorRPM',
        channel: 'CAN1',
        message: 'Inverter',
        signal: 'MotorRPM',
        unit: 'rpm',
      },
    ],
  };
  const layoutB = {
    version: 1,
    density: 'compact',
    cards: [
      {
        key: 'CAN1.Brake.Pressure',
        channel: 'CAN1',
        message: 'Brake',
        signal: 'Pressure',
        unit: 'bar',
      },
    ],
  };

  // Existing saved layout for scopeA, no autosave yet
  saveScopedDashboardLayout(storage, scopeA, layoutA);

  // Defect 3: First load with backend unreachable (dashboardScopeKey = null) must not persist an empty dashboard
  saveWorkspaceAutosave(
    storage,
    {
      traceViews: createInitialTraceViewCollection(),
      graphicsViews: createInitialGraphicsViewCollection(),
      derivedSignals: [],
      limitRules: {},
      alarmsMuted: false,
      dashboardLayout: createEmptyDashboardLayout(),
      vssMappings: [],
    },
    'trace',
    1700000001,
    null
  );
  const offlineAutosave = loadWorkspaceAutosave(storage);
  assert.ok(offlineAutosave);
  assert.equal(offlineAutosave.dashboardLayout, undefined);
  assert.equal(offlineAutosave.dashboardScopeKey, undefined);

  // Second load with backend up reconciles scopeA -> preserves layoutA
  const afterOfflineReconcile = reconcileAutosavedDashboardForScope({
    storage,
    scope: scopeA,
    autosavedDashboard: offlineAutosave.dashboardLayout,
    autosavedDashboardScopeKey: offlineAutosave.dashboardScopeKey,
  });
  assert.deepEqual(afterOfflineReconcile, layoutA);
  assert.deepEqual(loadScopedDashboardLayout(storage, scopeA).layout, layoutA);

  // Even an explicit empty autosave for the same scope must never clobber an existing non-empty layout
  const guardedEmpty = reconcileAutosavedDashboardForScope({
    storage,
    scope: scopeA,
    autosavedDashboard: createEmptyDashboardLayout(),
    autosavedDashboardScopeKey: scopeA.storageKey,
  });
  assert.deepEqual(guardedEmpty, layoutA);

  // Defect 4: Autosaving layoutB under scopeB must NOT overwrite scopeA's layout on relaunch under scopeA
  saveWorkspaceAutosave(
    storage,
    {
      traceViews: createInitialTraceViewCollection(),
      graphicsViews: createInitialGraphicsViewCollection(),
      derivedSignals: [],
      limitRules: {},
      alarmsMuted: false,
      dashboardLayout: layoutB,
      vssMappings: [],
    },
    'dashboard',
    1700000002,
    scopeB.storageKey
  );
  const scopeBAutosave = loadWorkspaceAutosave(storage);
  assert.equal(scopeBAutosave.dashboardScopeKey, scopeB.storageKey);

  const relaunchUnderA = reconcileAutosavedDashboardForScope({
    storage,
    scope: scopeA,
    autosavedDashboard: scopeBAutosave.dashboardLayout,
    autosavedDashboardScopeKey: scopeBAutosave.dashboardScopeKey,
  });
  assert.deepEqual(relaunchUnderA, layoutA);
  assert.deepEqual(loadScopedDashboardLayout(storage, scopeA).layout, layoutA);

  // Relaunching under scopeB DOES restore layoutB
  const relaunchUnderB = reconcileAutosavedDashboardForScope({
    storage,
    scope: scopeB,
    autosavedDashboard: scopeBAutosave.dashboardLayout,
    autosavedDashboardScopeKey: scopeBAutosave.dashboardScopeKey,
  });
  assert.deepEqual(relaunchUnderB, layoutB);
  assert.deepEqual(loadScopedDashboardLayout(storage, scopeB).layout, layoutB);
});

test('partial autosave parsing keeps valid fields when one field or entry is invalid', async () => {
  const {
    parseWorkspaceAutosave,
    serializeWorkspaceAutosave,
  } = await loadTsModule('src/utils/workspacePersistence.ts');
  const {
    createGraphicsView,
    createInitialGraphicsViewCollection,
    createInitialTraceViewCollection,
    createTraceView,
  } = await loadTsModule('src/utils/workspaceViews.ts');

  const validJson = serializeWorkspaceAutosave(
    {
      traceViews: createTraceView(createInitialTraceViewCollection()),
      graphicsViews: createGraphicsView(createInitialGraphicsViewCollection()),
      derivedSignals: [
        {
          id: 'drv-1',
          key: 'MATH.Power',
          name: 'Power',
          operandAKey: 'CAN1.BMS.V',
          operator: '*',
          operandBKey: 'CAN1.BMS.I',
          unit: 'W',
        },
      ],
      limitRules: {
        'MATH.Power': { key: 'MATH.Power', enabled: true, min: 0, max: 1000 },
      },
      alarmsMuted: true,
      dashboardLayout: {
        version: 1,
        density: 'compact',
        cards: [
          {
            key: 'MATH.Power',
            channel: 'MATH',
            message: 'Derived',
            signal: 'Power',
            unit: 'W',
          },
        ],
      },
      vssMappings: [
        {
          dbc_message: 'CCVS1',
          dbc_signal: 'WheelBasedVehicleSpeed',
          source_unit: 'km/h',
          vss_path: 'Vehicle.Speed',
        },
      ],
    },
    'graphics',
    1700000010
  );

  // Corrupt vssMappings completely, corrupt one limit rule, and corrupt one derived signal entry
  const corrupted = JSON.parse(validJson);
  corrupted.vssMappings = 'not-an-array';
  corrupted.limitRules.BAD = { key: 'BAD', enabled: true, min: 'nan', max: 10 };
  corrupted.derivedSignals.push({ id: 'bad', operator: '^' });
  corrupted.activeTab = 'nonexistent_tab';

  const recovered = parseWorkspaceAutosave(JSON.stringify(corrupted));
  assert.ok(recovered, 'Autosave with one invalid field must still recover valid fields');
  assert.equal(recovered.traceViews?.views.length, 2);
  assert.equal(recovered.graphicsViews?.views.length, 2);
  assert.equal(recovered.derivedSignals?.length, 1);
  assert.equal(recovered.derivedSignals?.[0].key, 'MATH.Power');
  assert.deepEqual(Object.keys(recovered.limitRules || {}), ['MATH.Power']);
  assert.equal(recovered.alarmsMuted, true);
  assert.equal(recovered.dashboardLayout?.cards.length, 1);
  assert.equal(recovered.vssMappings, undefined);
  assert.equal(recovered.activeTab, undefined);
});

test('dashboard scope transitions handle A->B, B->A->relaunch, empty new scope C, and project open without cross-scope overwrite', async () => {
  const fs = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const {
    loadWorkspaceAutosave,
    reconcileAutosavedDashboardForScope,
    saveWorkspaceAutosave,
    transitionDashboardLayoutForScope,
  } = await loadTsModule('src/utils/workspacePersistence.ts');
  const {
    computeDashboardScope,
    loadScopedDashboardLayout,
    saveScopedDashboardLayout,
  } = await loadTsModule('src/utils/liveSignalDashboard.ts');
  const {
    createInitialGraphicsViewCollection,
    createInitialTraceViewCollection,
  } = await loadTsModule('src/utils/workspaceViews.ts');

  const storage = createMemoryStorage();
  const scopeA = computeDashboardScope(
    { CAN1: { id: 'CAN1', dbc_ids: ['dbc_def'] } },
    { dbc_def: { dbc_id: 'dbc_def', filename: 'default.dbc' } }
  );
  const scopeB = computeDashboardScope(
    { CAN1: { id: 'CAN1', dbc_ids: ['dbc_def', 'dbc_extra'] } },
    {
      dbc_def: { dbc_id: 'dbc_def', filename: 'default.dbc' },
      dbc_extra: { dbc_id: 'dbc_extra', filename: 'extra.dbc' },
    }
  );
  const scopeC = computeDashboardScope(
    { CAN1: { id: 'CAN1', dbc_ids: ['dbc_def', 'dbc_new'] } },
    {
      dbc_def: { dbc_id: 'dbc_def', filename: 'default.dbc' },
      dbc_new: { dbc_id: 'dbc_new', filename: 'new.dbc' },
    }
  );

  const layoutA = {
    version: 1,
    density: 'standard',
    cards: [
      {
        key: 'CAN1.Inverter.MotorRPM',
        channel: 'CAN1',
        message: 'Inverter',
        signal: 'MotorRPM',
        unit: 'rpm',
      },
    ],
  };
  const layoutB = {
    version: 1,
    density: 'standard',
    cards: [
      { key: 'CAN1.Extra.B_ONE', channel: 'CAN1', message: 'Extra', signal: 'B_ONE', unit: 'V' },
      { key: 'CAN1.Extra.B_TWO', channel: 'CAN1', message: 'Extra', signal: 'B_TWO', unit: 'A' },
    ],
  };
  const layoutBEdited = {
    version: 1,
    density: 'compact',
    cards: [
      ...layoutB.cards,
      { key: 'CAN1.Extra.B_THREE', channel: 'CAN1', message: 'Extra', signal: 'B_THREE', unit: 'W' },
    ],
  };

  saveScopedDashboardLayout(storage, scopeA, layoutA);
  saveScopedDashboardLayout(storage, scopeB, layoutB);

  // 1) A -> B (B already has a saved layout): must load B and leave B untouched
  const stepAB = transitionDashboardLayoutForScope({
    storage,
    nextScope: scopeB,
    prevScopeKey: scopeA.storageKey,
    prevLayout: layoutA,
  });
  assert.equal(stepAB.loadedFromStorage, true);
  assert.deepEqual(stepAB.layout, layoutB);
  assert.deepEqual(loadScopedDashboardLayout(storage, scopeB).layout, layoutB);
  assert.deepEqual(loadScopedDashboardLayout(storage, scopeA).layout, layoutA);

  // 2) Edit cards in B, then B -> A followed by relaunch: must load A and never overwrite A with B
  saveScopedDashboardLayout(storage, scopeB, layoutBEdited);
  const stepBA = transitionDashboardLayoutForScope({
    storage,
    nextScope: scopeA,
    prevScopeKey: scopeB.storageKey,
    prevLayout: layoutBEdited,
  });
  assert.equal(stepBA.loadedFromStorage, true);
  assert.deepEqual(stepBA.layout, layoutA);

  saveWorkspaceAutosave(
    storage,
    {
      traceViews: createInitialTraceViewCollection(),
      graphicsViews: createInitialGraphicsViewCollection(),
      derivedSignals: [],
      limitRules: {},
      alarmsMuted: false,
      dashboardLayout: stepBA.layout,
      vssMappings: [],
    },
    'trace',
    1700000100,
    scopeA.storageKey
  );
  const autosaveAfterBA = loadWorkspaceAutosave(storage);
  const relaunchedA = reconcileAutosavedDashboardForScope({
    storage,
    scope: scopeA,
    autosavedDashboard: autosaveAfterBA.dashboardLayout,
    autosavedDashboardScopeKey: autosaveAfterBA.dashboardScopeKey,
  });
  assert.deepEqual(relaunchedA, layoutA);
  assert.deepEqual(loadScopedDashboardLayout(storage, scopeA).layout, layoutA);
  assert.deepEqual(loadScopedDashboardLayout(storage, scopeB).layout, layoutBEdited);

  // 3) A -> C (C has no saved layout): carries A's active cards over into C without mutating A
  const stepAC = transitionDashboardLayoutForScope({
    storage,
    nextScope: scopeC,
    prevScopeKey: scopeA.storageKey,
    prevLayout: layoutA,
  });
  assert.equal(stepAC.loadedFromStorage, false);
  assert.deepEqual(stepAC.layout, layoutA);
  assert.deepEqual(loadScopedDashboardLayout(storage, scopeC).layout, layoutA);
  assert.deepEqual(loadScopedDashboardLayout(storage, scopeA).layout, layoutA);

  // 4) Opening a project applies the project's own dashboard layout to the project scope
  const projectLayout = {
    version: 1,
    density: 'compact',
    cards: [
      { key: 'CAN1.Proj.Speed', channel: 'CAN1', message: 'Proj', signal: 'Speed', unit: 'km/h' },
    ],
  };
  saveScopedDashboardLayout(storage, scopeA, projectLayout);
  assert.deepEqual(loadScopedDashboardLayout(storage, scopeA).layout, projectLayout);

  // 5) App.tsx & LiveSignalDashboard.tsx invariants prevent stale cross-scope initialLayout & autosave
  const appSource = fs.readFileSync(
    fileURLToPath(new URL('../src/App.tsx', import.meta.url)),
    'utf-8'
  );
  assert.match(appSource, /transitionDashboardLayoutForScope\(/);
  assert.match(appSource, /isDashboardScopeSynced\s*=\s*\n?\s*activeDashboardScopeKey\s*!==\s*null\s*&&\s*\n?\s*dashboardState\.scopeKey\s*===\s*activeDashboardScopeKey/);
  assert.match(appSource, /initialLayout=\{isDashboardScopeSynced\s*\?\s*dashboardLayout\s*:\s*undefined\}/);

  const dashSource = fs.readFileSync(
    fileURLToPath(new URL('../src/components/LiveSignalDashboard.tsx', import.meta.url)),
    'utf-8'
  );
  assert.match(dashSource, /if \(found\)\s*\{[\s\S]*?onLayoutChange\?\.\(loaded,\s*scope\.storageKey\)/);
});
