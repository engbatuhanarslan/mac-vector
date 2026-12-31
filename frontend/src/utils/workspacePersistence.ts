import type { PlottedSignalConfig } from '../components/GraphicsWindow';
import {
  DEFAULT_GRAPHICS_SETTINGS,
  type GraphicsDisplaySettings,
} from '../components/graphicsConfig';
import {
  getDefaultTraceColumns,
  TRACE_COLUMN_DEFINITIONS,
  type TraceColumnId,
  type TraceColumnState,
  type TraceSortDirection,
  type TraceSortField,
} from '../components/traceConfig';
import type { TraceFilters } from '../components/TraceWindow';
import type { DbcVssMapping } from '../components/vssMapping';
import type { WorkspaceTab } from '../components/TopToolbar';
import type { DerivedSignalDefinition, DerivedSignalOperator } from './derivedSignals';
import {
  createEmptyDashboardLayout,
  DASHBOARD_SCHEMA_VERSION,
  sanitizeDashboardLayout,
  type DashboardLayoutConfig,
  type StorageLike,
} from './liveSignalDashboard';
import type { SignalLimitRule } from './signalLimits';
import {
  createInitialGraphicsViewCollection,
  createInitialTraceViewCollection,
  getActiveView,
  type GraphicsViewState,
  type TraceViewState,
  type ViewCollectionState,
} from './workspaceViews';

export const WORKSPACE_AUTOSAVE_STORAGE_KEY = 'macvector.workspaceAutosave.v2';
export const WORKSPACE_AUTOSAVE_VERSION = 2;

const VALID_SORT_FIELDS = new Set<TraceSortField>([
  'time',
  'dt',
  'cycle',
  'channel',
  'dir',
  'can_id',
  'type',
  'j1939',
  'dlc',
  'count',
]);

const VALID_DERIVED_OPERATORS = new Set<DerivedSignalOperator>(['+', '-', '*', '/']);

const VALID_WORKSPACE_TABS = new Set<WorkspaceTab>([
  'trace',
  'graphics',
  'split_trace_graphics',
  'dashboard',
  'candb',
  'vss',
  'transmit',
  'scripts',
  'statistics',
  'ets2',
  'bus_config',
]);

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

export interface FullWorkspaceState {
  traceViews: ViewCollectionState<TraceViewState>;
  graphicsViews: ViewCollectionState<GraphicsViewState>;
  derivedSignals: DerivedSignalDefinition[];
  limitRules: Record<string, SignalLimitRule>;
  alarmsMuted: boolean;
  dashboardLayout: DashboardLayoutConfig;
  vssMappings: DbcVssMapping[];
}

export interface ProjectViewV1 {
  plots: PlottedSignalConfig[];
  display: 'overwrite' | 'scroll';
  query: string;
  channel: string;
  filters: TraceFilters;
  graphics: GraphicsDisplaySettings;
}

export interface ProjectView extends ProjectViewV1 {
  traceViews?: ViewCollectionState<TraceViewState>;
  graphicsViews?: ViewCollectionState<GraphicsViewState>;
  derivedSignals?: DerivedSignalDefinition[];
  limitRules?: Record<string, SignalLimitRule>;
  alarmsMuted?: boolean;
  dashboardLayout?: DashboardLayoutConfig;
  vssMappings?: DbcVssMapping[];
}

export interface WorkspaceAutosaveSnapshot extends FullWorkspaceState {
  version: typeof WORKSPACE_AUTOSAVE_VERSION;
  activeTab?: WorkspaceTab;
  savedAtMs: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && HEX_COLOR_RE.test(value);
}

function isValidTraceFilters(value: unknown): value is TraceFilters {
  if (!isPlainObject(value)) return false;
  return (
    ['ALL', 'Rx', 'Tx'].includes(String(value.dirFilter)) &&
    typeof value.canIdFilter === 'string' &&
    typeof value.pgnFilter === 'string' &&
    ['ALL', 'FAST', 'MEDIUM', 'SLOW', 'VERY_SLOW', 'CUSTOM'].includes(String(value.cycleFilter)) &&
    typeof value.customCycleMin === 'string' &&
    typeof value.customCycleMax === 'string'
  );
}

function isValidGraphicsSettings(value: unknown): value is GraphicsDisplaySettings {
  if (!isPlainObject(value)) return false;
  const matchesSchema = Object.entries(DEFAULT_GRAPHICS_SETTINGS).every(
    ([key, val]) => typeof value[key] === typeof val
  );
  if (!matchesSchema) return false;
  return [
    value.gridColor,
    value.canvasBgColor,
    value.cursorAColor,
    value.cursorBColor,
  ].every(isHexColor);
}

function isValidPlottedSignal(value: unknown): value is PlottedSignalConfig {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.key === 'string' &&
    typeof value.label === 'string' &&
    typeof value.unit === 'string' &&
    isHexColor(value.color) &&
    (value.axis === 'Y1' || value.axis === 'Y2') &&
    (value.visible == null || typeof value.visible === 'boolean') &&
    (value.pane == null || (Number.isInteger(value.pane) && Number(value.pane) >= 1)) &&
    (value.yMin == null || (typeof value.yMin === 'number' && Number.isFinite(value.yMin))) &&
    (value.yMax == null || (typeof value.yMax === 'number' && Number.isFinite(value.yMax)))
  );
}

function isValidTraceColumns(value: unknown): value is TraceColumnState[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  const seen = new Set<string>();
  let anyVisible = false;
  for (const item of value) {
    if (!isPlainObject(item)) return false;
    const id = item.id;
    if (typeof id !== 'string' || !(id in TRACE_COLUMN_DEFINITIONS) || seen.has(id)) {
      return false;
    }
    if (typeof item.visible !== 'boolean') return false;
    if (typeof item.width !== 'number' || !Number.isFinite(item.width) || item.width <= 0) {
      return false;
    }
    seen.add(id);
    if (item.visible) anyVisible = true;
  }
  return anyVisible;
}

function isValidTraceView(value: unknown): value is TraceViewState {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.id === 'string' &&
    value.id.trim().length > 0 &&
    typeof value.name === 'string' &&
    value.name.trim().length > 0 &&
    (value.displayMode === 'overwrite' || value.displayMode === 'scroll') &&
    typeof value.filterText === 'string' &&
    typeof value.channelFilter === 'string' &&
    isValidTraceFilters(value.filters) &&
    isValidTraceColumns(value.columns) &&
    VALID_SORT_FIELDS.has(value.sortField as TraceSortField) &&
    (value.sortDir === 'asc' || value.sortDir === 'desc') &&
    (value.idFormat === 'hex' || value.idFormat === 'dec') &&
    (value.timeFormat === 'rel' || value.timeFormat === 'abs' || value.timeFormat === 'dt') &&
    typeof value.showAscii === 'boolean'
  );
}

function isValidGraphicsView(value: unknown): value is GraphicsViewState {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.id === 'string' &&
    value.id.trim().length > 0 &&
    typeof value.name === 'string' &&
    value.name.trim().length > 0 &&
    Array.isArray(value.selectedSignals) &&
    value.selectedSignals.every(isValidPlottedSignal) &&
    typeof value.timeWindowSec === 'number' &&
    Number.isFinite(value.timeWindowSec) &&
    value.timeWindowSec > 0 &&
    typeof value.panOffsetSec === 'number' &&
    Number.isFinite(value.panOffsetSec) &&
    typeof value.autoScale === 'boolean' &&
    typeof value.paused === 'boolean' &&
    typeof value.cursorsEnabled === 'boolean' &&
    typeof value.cursorAPct === 'number' &&
    Number.isFinite(value.cursorAPct) &&
    value.cursorAPct >= 0 &&
    value.cursorAPct <= 100 &&
    typeof value.cursorBPct === 'number' &&
    Number.isFinite(value.cursorBPct) &&
    value.cursorBPct >= 0 &&
    value.cursorBPct <= 100 &&
    isValidGraphicsSettings(value.settings)
  );
}

function isValidViewCollection<T extends { id: string; name: string }>(
  value: unknown,
  validateItem: (item: unknown) => item is T
): value is ViewCollectionState<T> {
  if (!isPlainObject(value)) return false;
  if (!Array.isArray(value.views) || value.views.length === 0) return false;
  const ids = new Set<string>();
  for (const item of value.views) {
    if (!validateItem(item)) return false;
    if (ids.has(item.id)) return false;
    ids.add(item.id);
  }
  if (typeof value.activeId !== 'string' || !ids.has(value.activeId)) return false;
  if (
    typeof value.nextSequence !== 'number' ||
    !Number.isInteger(value.nextSequence) ||
    value.nextSequence < 1
  ) {
    return false;
  }
  return true;
}

function isValidDerivedSignal(value: unknown): value is DerivedSignalDefinition {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.id === 'string' &&
    value.id.trim().length > 0 &&
    typeof value.key === 'string' &&
    value.key.trim().length > 0 &&
    typeof value.name === 'string' &&
    value.name.trim().length > 0 &&
    typeof value.operandAKey === 'string' &&
    value.operandAKey.trim().length > 0 &&
    VALID_DERIVED_OPERATORS.has(value.operator as DerivedSignalOperator) &&
    typeof value.operandBKey === 'string' &&
    value.operandBKey.trim().length > 0 &&
    typeof value.unit === 'string' &&
    (value.scale == null || (typeof value.scale === 'number' && Number.isFinite(value.scale))) &&
    (value.offset == null || (typeof value.offset === 'number' && Number.isFinite(value.offset))) &&
    (value.maxTimeSkewSec == null ||
      (typeof value.maxTimeSkewSec === 'number' &&
        Number.isFinite(value.maxTimeSkewSec) &&
        value.maxTimeSkewSec > 0))
  );
}

function isValidLimitRules(value: unknown): value is Record<string, SignalLimitRule> {
  if (!isPlainObject(value)) return false;
  for (const [entryKey, rule] of Object.entries(value)) {
    if (!isPlainObject(rule)) return false;
    if (typeof rule.key !== 'string' || rule.key !== entryKey || !rule.key.trim()) return false;
    if (typeof rule.enabled !== 'boolean') return false;
    if (rule.min !== null && (typeof rule.min !== 'number' || !Number.isFinite(rule.min))) {
      return false;
    }
    if (rule.max !== null && (typeof rule.max !== 'number' || !Number.isFinite(rule.max))) {
      return false;
    }
  }
  return true;
}

function isValidDashboardLayout(value: unknown): value is DashboardLayoutConfig {
  if (!isPlainObject(value)) return false;
  if (value.version !== DASHBOARD_SCHEMA_VERSION) return false;
  if (value.density !== 'standard' && value.density !== 'compact') return false;
  if (!Array.isArray(value.cards)) return false;
  for (const card of value.cards) {
    if (!isPlainObject(card)) return false;
    if (
      typeof card.key !== 'string' ||
      !card.key.trim() ||
      typeof card.channel !== 'string' ||
      typeof card.message !== 'string' ||
      typeof card.signal !== 'string' ||
      typeof card.unit !== 'string' ||
      (card.customLabel !== undefined && typeof card.customLabel !== 'string')
    ) {
      return false;
    }
  }
  return true;
}

function isValidVssMapping(value: unknown): value is DbcVssMapping {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.dbc_message === 'string' &&
    value.dbc_message.trim().length > 0 &&
    typeof value.dbc_signal === 'string' &&
    value.dbc_signal.trim().length > 0 &&
    typeof value.source_unit === 'string' &&
    value.source_unit.trim().length > 0 &&
    typeof value.vss_path === 'string' &&
    value.vss_path.trim().length > 0
  );
}

function normalizeTraceColumns(columns: ReadonlyArray<TraceColumnState>): TraceColumnState[] {
  const defaults = getDefaultTraceColumns();
  const seen = new Set<TraceColumnId>();
  const out: TraceColumnState[] = [];
  for (const col of columns) {
    const def = TRACE_COLUMN_DEFINITIONS[col.id];
    if (!def || seen.has(col.id)) continue;
    seen.add(col.id);
    out.push({
      id: col.id,
      visible: col.visible,
      width: Math.max(def.minWidth, Math.min(def.maxWidth, Math.round(col.width))),
    });
  }
  for (const def of defaults) {
    if (!seen.has(def.id)) out.push(def);
  }
  return out.some((c) => c.visible) ? out : defaults;
}

function cloneTraceCollection(
  collection: ViewCollectionState<TraceViewState>
): ViewCollectionState<TraceViewState> {
  return {
    activeId: collection.activeId,
    nextSequence: Math.max(collection.nextSequence, collection.views.length + 1),
    views: collection.views.map((view) => ({
      ...view,
      filters: { ...view.filters },
      columns: normalizeTraceColumns(view.columns),
    })),
  };
}

function cloneGraphicsCollection(
  collection: ViewCollectionState<GraphicsViewState>
): ViewCollectionState<GraphicsViewState> {
  return {
    activeId: collection.activeId,
    nextSequence: Math.max(collection.nextSequence, collection.views.length + 1),
    views: collection.views.map((view) => ({
      ...view,
      selectedSignals: view.selectedSignals.map((sig) => ({ ...sig })),
      settings: { ...view.settings },
    })),
  };
}

function cloneLimitRules(
  rules: Readonly<Record<string, SignalLimitRule>>
): Record<string, SignalLimitRule> {
  const out: Record<string, SignalLimitRule> = {};
  for (const [key, rule] of Object.entries(rules)) {
    out[key] = {
      key,
      enabled: Boolean(rule.enabled),
      min: rule.min,
      max: rule.max,
    };
  }
  return out;
}

export function validateProjectView(view: ProjectView): void {
  if (
    !isPlainObject(view) ||
    !['scroll', 'overwrite'].includes(view.display) ||
    typeof view.query !== 'string' ||
    typeof view.channel !== 'string' ||
    !isValidTraceFilters(view.filters) ||
    !isValidGraphicsSettings(view.graphics) ||
    !Array.isArray(view.plots) ||
    !view.plots.every(isValidPlottedSignal)
  ) {
    throw new Error('Invalid plot or filter settings. Project was not opened.');
  }

  if (
    view.traceViews !== undefined &&
    !isValidViewCollection(view.traceViews, isValidTraceView)
  ) {
    throw new Error('Invalid Trace views in project file. Project was not opened.');
  }

  if (
    view.graphicsViews !== undefined &&
    !isValidViewCollection(view.graphicsViews, isValidGraphicsView)
  ) {
    throw new Error('Invalid Graphics views in project file. Project was not opened.');
  }

  if (
    view.derivedSignals !== undefined &&
    (!Array.isArray(view.derivedSignals) || !view.derivedSignals.every(isValidDerivedSignal))
  ) {
    throw new Error('Invalid derived signals in project file. Project was not opened.');
  }

  if (view.limitRules !== undefined && !isValidLimitRules(view.limitRules)) {
    throw new Error('Invalid signal limits in project file. Project was not opened.');
  }

  if (view.alarmsMuted !== undefined && typeof view.alarmsMuted !== 'boolean') {
    throw new Error('Invalid alarm mute setting in project file. Project was not opened.');
  }

  if (view.dashboardLayout !== undefined && !isValidDashboardLayout(view.dashboardLayout)) {
    throw new Error('Invalid dashboard layout in project file. Project was not opened.');
  }

  if (
    view.vssMappings !== undefined &&
    (!Array.isArray(view.vssMappings) || !view.vssMappings.every(isValidVssMapping))
  ) {
    throw new Error('Invalid VSS mappings in project file. Project was not opened.');
  }
}

export function buildProjectView(workspace: FullWorkspaceState): ProjectView {
  const activeTrace = getActiveView(workspace.traceViews);
  const activeGraphics = getActiveView(workspace.graphicsViews);
  return {
    // Version-1 summary fields for active views
    plots: activeGraphics.selectedSignals.map((sig) => ({ ...sig })),
    display: activeTrace.displayMode,
    query: activeTrace.filterText,
    channel: activeTrace.channelFilter,
    filters: { ...activeTrace.filters },
    graphics: { ...activeGraphics.settings },
    // Version-2 complete workspace state
    traceViews: cloneTraceCollection(workspace.traceViews),
    graphicsViews: cloneGraphicsCollection(workspace.graphicsViews),
    derivedSignals: workspace.derivedSignals.map((d) => ({ ...d })),
    limitRules: cloneLimitRules(workspace.limitRules),
    alarmsMuted: Boolean(workspace.alarmsMuted),
    dashboardLayout:
      sanitizeDashboardLayout(workspace.dashboardLayout) ?? createEmptyDashboardLayout(),
    vssMappings: workspace.vssMappings.map((m) => ({ ...m })),
  };
}

/**
 * Normalizes either a v1 or v2 validated ProjectView into a complete workspace snapshot.
 * Legacy v1 projects cleanly expand into single Trace/Graphics views with empty defaults
 * for v2-only fields (never retaining stale state from a previous workspace).
 */
export function normalizeProjectViewToWorkspace(view: ProjectView): FullWorkspaceState {
  validateProjectView(view);

  const traceViews = view.traceViews
    ? cloneTraceCollection(view.traceViews)
    : (() => {
        const base = createInitialTraceViewCollection({
          displayMode: view.display,
          columns: getDefaultTraceColumns(),
        });
        base.views[0] = {
          ...base.views[0],
          displayMode: view.display,
          filterText: view.query,
          channelFilter: view.channel,
          filters: { ...view.filters },
        };
        return base;
      })();

  const graphicsViews = view.graphicsViews
    ? cloneGraphicsCollection(view.graphicsViews)
    : createInitialGraphicsViewCollection({
        initialSignals: view.plots,
        settings: view.graphics,
        timeWindowSec: 15,
      });

  return {
    traceViews,
    graphicsViews,
    derivedSignals: view.derivedSignals ? view.derivedSignals.map((d) => ({ ...d })) : [],
    limitRules: view.limitRules ? cloneLimitRules(view.limitRules) : {},
    alarmsMuted: view.alarmsMuted === true,
    dashboardLayout:
      (view.dashboardLayout && sanitizeDashboardLayout(view.dashboardLayout)) ||
      createEmptyDashboardLayout(),
    vssMappings: view.vssMappings ? view.vssMappings.map((m) => ({ ...m })) : [],
  };
}

export function serializeWorkspaceAutosave(
  workspace: FullWorkspaceState,
  activeTab?: WorkspaceTab,
  nowMs = Date.now()
): string {
  const payload: WorkspaceAutosaveSnapshot = {
    version: WORKSPACE_AUTOSAVE_VERSION,
    traceViews: cloneTraceCollection(workspace.traceViews),
    graphicsViews: cloneGraphicsCollection(workspace.graphicsViews),
    derivedSignals: workspace.derivedSignals.map((d) => ({ ...d })),
    limitRules: cloneLimitRules(workspace.limitRules),
    alarmsMuted: Boolean(workspace.alarmsMuted),
    dashboardLayout:
      sanitizeDashboardLayout(workspace.dashboardLayout) ?? createEmptyDashboardLayout(),
    vssMappings: workspace.vssMappings.map((m) => ({ ...m })),
    savedAtMs: nowMs,
  };
  if (activeTab && VALID_WORKSPACE_TABS.has(activeTab)) {
    payload.activeTab = activeTab;
  }
  return JSON.stringify(payload);
}

export function parseWorkspaceAutosave(raw: string | null): WorkspaceAutosaveSnapshot | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) return null;
    if (parsed.version !== WORKSPACE_AUTOSAVE_VERSION) return null;
    if (!isValidViewCollection(parsed.traceViews, isValidTraceView)) return null;
    if (!isValidViewCollection(parsed.graphicsViews, isValidGraphicsView)) return null;
    if (
      !Array.isArray(parsed.derivedSignals) ||
      !parsed.derivedSignals.every(isValidDerivedSignal)
    ) {
      return null;
    }
    if (!isValidLimitRules(parsed.limitRules)) return null;
    if (typeof parsed.alarmsMuted !== 'boolean') return null;
    if (!isValidDashboardLayout(parsed.dashboardLayout)) return null;
    if (!Array.isArray(parsed.vssMappings) || !parsed.vssMappings.every(isValidVssMapping)) {
      return null;
    }
    const activeTab =
      typeof parsed.activeTab === 'string' &&
      VALID_WORKSPACE_TABS.has(parsed.activeTab as WorkspaceTab)
        ? (parsed.activeTab as WorkspaceTab)
        : undefined;
    const savedAtMs =
      typeof parsed.savedAtMs === 'number' && Number.isFinite(parsed.savedAtMs)
        ? parsed.savedAtMs
        : Date.now();
    return {
      version: WORKSPACE_AUTOSAVE_VERSION,
      traceViews: cloneTraceCollection(parsed.traceViews),
      graphicsViews: cloneGraphicsCollection(parsed.graphicsViews),
      derivedSignals: parsed.derivedSignals.map((d) => ({ ...d })),
      limitRules: cloneLimitRules(parsed.limitRules),
      alarmsMuted: parsed.alarmsMuted,
      dashboardLayout:
        sanitizeDashboardLayout(parsed.dashboardLayout) ?? createEmptyDashboardLayout(),
      vssMappings: parsed.vssMappings.map((m) => ({ ...m })),
      activeTab,
      savedAtMs,
    };
  } catch {
    return null;
  }
}

export function loadWorkspaceAutosave(
  storage: StorageLike | null | undefined
): WorkspaceAutosaveSnapshot | null {
  if (!storage) return null;
  try {
    return parseWorkspaceAutosave(storage.getItem(WORKSPACE_AUTOSAVE_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function saveWorkspaceAutosave(
  storage: StorageLike | null | undefined,
  workspace: FullWorkspaceState,
  activeTab?: WorkspaceTab,
  nowMs = Date.now()
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(
      WORKSPACE_AUTOSAVE_STORAGE_KEY,
      serializeWorkspaceAutosave(workspace, activeTab, nowMs)
    );
    return true;
  } catch {
    return false;
  }
}
