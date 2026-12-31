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
  DASHBOARD_STORAGE_PREFIX,
  loadScopedDashboardLayout,
  sanitizeDashboardLayout,
  saveScopedDashboardLayout,
  type DashboardLayoutConfig,
  type DashboardScopeSignature,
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

export interface WorkspaceAutosaveSnapshot {
  version: typeof WORKSPACE_AUTOSAVE_VERSION;
  traceViews?: ViewCollectionState<TraceViewState>;
  graphicsViews?: ViewCollectionState<GraphicsViewState>;
  derivedSignals?: DerivedSignalDefinition[];
  limitRules?: Record<string, SignalLimitRule>;
  alarmsMuted?: boolean;
  dashboardLayout?: DashboardLayoutConfig;
  dashboardScopeKey?: string;
  vssMappings?: DbcVssMapping[];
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

function sanitizePartialViewCollection<T extends { id: string; name: string }>(
  value: unknown,
  validateItem: (item: unknown) => item is T,
  cloneItem: (item: T) => T
): ViewCollectionState<T> | undefined {
  if (!isPlainObject(value) || !Array.isArray(value.views)) return undefined;
  const seen = new Set<string>();
  const views: T[] = [];
  for (const item of value.views) {
    if (!validateItem(item) || seen.has(item.id)) continue;
    seen.add(item.id);
    views.push(cloneItem(item));
  }
  if (views.length === 0) return undefined;
  const activeId =
    typeof value.activeId === 'string' && seen.has(value.activeId)
      ? value.activeId
      : views[0].id;
  const rawSeq = value.nextSequence;
  const nextSequence =
    typeof rawSeq === 'number' && Number.isInteger(rawSeq) && rawSeq >= 1
      ? Math.max(rawSeq, views.length + 1)
      : views.length + 1;
  return { views, activeId, nextSequence };
}

function sanitizePartialLimitRules(value: unknown): Record<string, SignalLimitRule> | undefined {
  if (!isPlainObject(value)) return undefined;
  const out: Record<string, SignalLimitRule> = {};
  let validCount = 0;
  let totalCount = 0;
  for (const [entryKey, rule] of Object.entries(value)) {
    totalCount += 1;
    if (!isPlainObject(rule)) continue;
    if (typeof rule.key !== 'string' || rule.key !== entryKey || !rule.key.trim()) continue;
    if (typeof rule.enabled !== 'boolean') continue;
    if (rule.min !== null && (typeof rule.min !== 'number' || !Number.isFinite(rule.min))) continue;
    if (rule.max !== null && (typeof rule.max !== 'number' || !Number.isFinite(rule.max))) continue;
    out[entryKey] = {
      key: entryKey,
      enabled: rule.enabled,
      min: rule.min,
      max: rule.max,
    };
    validCount += 1;
  }
  if (totalCount > 0 && validCount === 0) return undefined;
  return out;
}

export function serializeWorkspaceAutosave(
  workspace: FullWorkspaceState,
  activeTab?: WorkspaceTab,
  nowMs = Date.now(),
  dashboardScopeKey?: string | null
): string {
  const payload: WorkspaceAutosaveSnapshot = {
    version: WORKSPACE_AUTOSAVE_VERSION,
    traceViews: cloneTraceCollection(workspace.traceViews),
    graphicsViews: cloneGraphicsCollection(workspace.graphicsViews),
    derivedSignals: workspace.derivedSignals.map((d) => ({ ...d })),
    limitRules: cloneLimitRules(workspace.limitRules),
    alarmsMuted: Boolean(workspace.alarmsMuted),
    vssMappings: workspace.vssMappings.map((m) => ({ ...m })),
    savedAtMs: nowMs,
  };
  // Only persist dashboardLayout when not explicitly suppressed (dashboardScopeKey !== null).
  // When backend metadata has not loaded yet, callers pass null so an empty default never
  // poisons autosave or overwrites an existing scoped dashboard layout on relaunch.
  if (dashboardScopeKey !== null) {
    payload.dashboardLayout =
      sanitizeDashboardLayout(workspace.dashboardLayout) ?? createEmptyDashboardLayout();
    if (
      typeof dashboardScopeKey === 'string' &&
      dashboardScopeKey.startsWith(DASHBOARD_STORAGE_PREFIX)
    ) {
      payload.dashboardScopeKey = dashboardScopeKey;
    }
  }
  if (activeTab && VALID_WORKSPACE_TABS.has(activeTab)) {
    payload.activeTab = activeTab;
  }
  return JSON.stringify(payload);
}

/**
 * Parses workspace autosave resiliently field-by-field so a single corrupted field
 * never discards the rest of the user's autosaved workspace.
 */
export function parseWorkspaceAutosave(raw: string | null): WorkspaceAutosaveSnapshot | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) return null;
    if (parsed.version !== WORKSPACE_AUTOSAVE_VERSION) return null;

    const snapshot: WorkspaceAutosaveSnapshot = {
      version: WORKSPACE_AUTOSAVE_VERSION,
      savedAtMs:
        typeof parsed.savedAtMs === 'number' && Number.isFinite(parsed.savedAtMs)
          ? parsed.savedAtMs
          : Date.now(),
    };
    let recoveredFields = 0;

    const traceViews = sanitizePartialViewCollection(
      parsed.traceViews,
      isValidTraceView,
      (view) => ({
        ...view,
        filters: { ...view.filters },
        columns: normalizeTraceColumns(view.columns),
      })
    );
    if (traceViews) {
      snapshot.traceViews = traceViews;
      recoveredFields += 1;
    }

    const graphicsViews = sanitizePartialViewCollection(
      parsed.graphicsViews,
      isValidGraphicsView,
      (view) => ({
        ...view,
        selectedSignals: view.selectedSignals.map((sig) => ({ ...sig })),
        settings: { ...view.settings },
      })
    );
    if (graphicsViews) {
      snapshot.graphicsViews = graphicsViews;
      recoveredFields += 1;
    }

    if (Array.isArray(parsed.derivedSignals)) {
      const validDerived = parsed.derivedSignals
        .filter(isValidDerivedSignal)
        .map((d) => ({ ...d }));
      if (parsed.derivedSignals.length === 0 || validDerived.length > 0) {
        snapshot.derivedSignals = validDerived;
        recoveredFields += 1;
      }
    }

    const limitRules = sanitizePartialLimitRules(parsed.limitRules);
    if (limitRules !== undefined) {
      snapshot.limitRules = limitRules;
      recoveredFields += 1;
    }

    if (typeof parsed.alarmsMuted === 'boolean') {
      snapshot.alarmsMuted = parsed.alarmsMuted;
      recoveredFields += 1;
    }

    if (parsed.dashboardLayout !== undefined && isValidDashboardLayout(parsed.dashboardLayout)) {
      const sanitizedDash = sanitizeDashboardLayout(parsed.dashboardLayout);
      if (sanitizedDash) {
        snapshot.dashboardLayout = sanitizedDash;
        recoveredFields += 1;
      }
    }

    if (
      typeof parsed.dashboardScopeKey === 'string' &&
      parsed.dashboardScopeKey.startsWith(DASHBOARD_STORAGE_PREFIX)
    ) {
      snapshot.dashboardScopeKey = parsed.dashboardScopeKey;
    }

    if (Array.isArray(parsed.vssMappings)) {
      const validMappings = parsed.vssMappings
        .filter(isValidVssMapping)
        .map((m) => ({ ...m }));
      if (parsed.vssMappings.length === 0 || validMappings.length > 0) {
        snapshot.vssMappings = validMappings;
        recoveredFields += 1;
      }
    }

    if (
      typeof parsed.activeTab === 'string' &&
      VALID_WORKSPACE_TABS.has(parsed.activeTab as WorkspaceTab)
    ) {
      snapshot.activeTab = parsed.activeTab as WorkspaceTab;
      recoveredFields += 1;
    }

    return recoveredFields > 0 ? snapshot : null;
  } catch {
    return null;
  }
}

/**
 * Reconciles an autosaved dashboard layout against the active DBC/channel scope.
 * - Never applies an autosaved layout saved under a different (or missing) DBC scope.
 * - Never overwrites an existing non-empty scoped layout with an empty default.
 */
export function reconcileAutosavedDashboardForScope(input: {
  storage: StorageLike | null | undefined;
  scope: DashboardScopeSignature;
  autosavedDashboard?: DashboardLayoutConfig;
  autosavedDashboardScopeKey?: string;
}): DashboardLayoutConfig {
  const existing = loadScopedDashboardLayout(input.storage, input.scope);
  const autosaved = input.autosavedDashboard
    ? sanitizeDashboardLayout(input.autosavedDashboard)
    : null;
  const scopeMatches =
    Boolean(input.autosavedDashboardScopeKey) &&
    input.autosavedDashboardScopeKey === input.scope.storageKey;

  if (autosaved && scopeMatches) {
    const wouldClobberExistingWithEmpty =
      autosaved.cards.length === 0 && existing.found && existing.layout.cards.length > 0;
    if (!wouldClobberExistingWithEmpty) {
      saveScopedDashboardLayout(input.storage, input.scope, autosaved);
      return autosaved;
    }
  }

  return existing.found ? existing.layout : createEmptyDashboardLayout();
}

/**
 * Transitions the active dashboard layout when the DBC/channel scope changes
 * during a session (DBC upload, delete, channel rebinding), whether or not
 * LiveSignalDashboard is currently mounted.
 * - If the new scope already has a saved layout, loads and returns it.
 * - If the new scope has no saved layout and the previous scope had cards,
 *   carries the active cards over and saves them into the new scope.
 * - Otherwise returns an empty layout.
 */
export function transitionDashboardLayoutForScope(input: {
  storage: StorageLike | null | undefined;
  nextScope: DashboardScopeSignature;
  prevScopeKey: string | null;
  prevLayout: DashboardLayoutConfig;
}): { layout: DashboardLayoutConfig; loadedFromStorage: boolean } {
  if (input.prevScopeKey === input.nextScope.storageKey) {
    return { layout: input.prevLayout, loadedFromStorage: false };
  }
  const existing = loadScopedDashboardLayout(input.storage, input.nextScope);
  if (existing.found) {
    return { layout: existing.layout, loadedFromStorage: true };
  }
  if (input.prevScopeKey !== null && input.prevLayout.cards.length > 0) {
    saveScopedDashboardLayout(input.storage, input.nextScope, input.prevLayout);
    return { layout: input.prevLayout, loadedFromStorage: false };
  }
  return { layout: createEmptyDashboardLayout(), loadedFromStorage: false };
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
  nowMs = Date.now(),
  dashboardScopeKey?: string | null
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(
      WORKSPACE_AUTOSAVE_STORAGE_KEY,
      serializeWorkspaceAutosave(workspace, activeTab, nowMs, dashboardScopeKey)
    );
    return true;
  } catch {
    return false;
  }
}
