import type { PlottedSignalConfig } from '../components/GraphicsWindow';
import type { TraceFilters } from '../components/TraceWindow';
import {
  DEFAULT_GRAPHICS_SETTINGS,
  type GraphicsDisplaySettings,
} from '../components/graphicsConfig';
import { normalizeCursorMode, type CursorMode } from './cursorMode';
import {
  normalizePlotSize,
  normalizeYRange,
  normalizeYScaleMode,
  type PlotSize,
  type YRange,
  type YScaleMode,
} from './plotScale';
import {
  getDefaultTraceColumns,
  type TraceColumnState,
  type TraceSortDirection,
  type TraceSortField,
} from '../components/traceConfig';

export const DEFAULT_TRACE_VIEW_PREFIX = 'Trace';
export const DEFAULT_GRAPHICS_VIEW_PREFIX = 'Plot';
export const DEFAULT_GRAPHICS_TIME_WINDOW_SEC = 15;
export const MAX_VIEW_NAME_LENGTH = 48;

export interface TraceViewState {
  id: string;
  name: string;
  displayMode: 'overwrite' | 'scroll';
  filterText: string;
  channelFilter: string;
  filters: TraceFilters;
  columns: TraceColumnState[];
  sortField: TraceSortField;
  sortDir: TraceSortDirection;
  idFormat: 'hex' | 'dec';
  timeFormat: 'rel' | 'abs' | 'dt';
  showAscii: boolean;
}

export interface GraphicsViewState {
  id: string;
  name: string;
  selectedSignals: PlottedSignalConfig[];
  timeWindowSec: number;
  panOffsetSec: number;
  /** False keeps the current Y scale instead of following the data. */
  autoScale: boolean;
  plotSize: PlotSize;
  yScaleMode: YScaleMode;
  /** Range of all plots in the 'range' mode. */
  yRange: YRange | null;
  paused: boolean;
  /** Always `cursorMode !== 'off'`. Older versions read only this field. */
  cursorsEnabled: boolean;
  cursorMode: CursorMode;
  cursorAPct: number;
  cursorBPct: number;
  settings: GraphicsDisplaySettings;
}

export interface WorkspaceViewSummary {
  id: string;
  name: string;
  count?: number;
}

export interface ViewCollectionState<T extends { id: string; name: string }> {
  views: T[];
  activeId: string;
  nextSequence: number;
}

function createEmptyTraceFilters(): TraceFilters {
  return {
    dirFilter: 'ALL',
    canIdFilter: '',
    pgnFilter: 'ALL',
    cycleFilter: 'ALL',
    customCycleMin: '',
    customCycleMax: '',
  };
}

function cloneColumns(columns: ReadonlyArray<TraceColumnState>): TraceColumnState[] {
  return columns.map((col) => ({ ...col }));
}

function cloneSignals(signals: ReadonlyArray<PlottedSignalConfig>): PlottedSignalConfig[] {
  return signals.map((sig) => ({ ...sig }));
}

export function sanitizeViewName(rawName: string): string {
  const normalized = rawName.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  return normalized.slice(0, MAX_VIEW_NAME_LENGTH).trim();
}

export function nextNumberedViewName(
  prefix: string,
  existing: ReadonlyArray<{ name: string }>
): string {
  const taken = new Set(existing.map((v) => v.name.trim().toLowerCase()));
  let num = 1;
  while (taken.has(`${prefix} ${num}`.toLowerCase())) {
    num += 1;
  }
  return `${prefix} ${num}`;
}

export function createInitialTraceViewCollection(options?: {
  displayMode?: 'overwrite' | 'scroll';
  columns?: ReadonlyArray<TraceColumnState>;
}): ViewCollectionState<TraceViewState> {
  const displayMode = options?.displayMode ?? 'overwrite';
  const columns = options?.columns
    ? cloneColumns(options.columns)
    : getDefaultTraceColumns();
  const initial: TraceViewState = {
    id: 'trace-1',
    name: `${DEFAULT_TRACE_VIEW_PREFIX} 1`,
    displayMode,
    filterText: '',
    channelFilter: 'ALL',
    filters: createEmptyTraceFilters(),
    columns,
    sortField: displayMode === 'scroll' ? 'time' : 'can_id',
    sortDir: displayMode === 'scroll' ? 'desc' : 'asc',
    idFormat: 'hex',
    timeFormat: 'rel',
    showAscii: false,
  };
  return {
    views: [initial],
    activeId: initial.id,
    nextSequence: 2,
  };
}

export function createTraceView(
  collection: ViewCollectionState<TraceViewState>,
  options?: {
    displayMode?: 'overwrite' | 'scroll';
    columns?: ReadonlyArray<TraceColumnState>;
  }
): ViewCollectionState<TraceViewState> {
  const displayMode = options?.displayMode ?? 'overwrite';
  const nextId = `trace-${collection.nextSequence}`;
  const nextName = nextNumberedViewName(DEFAULT_TRACE_VIEW_PREFIX, collection.views);
  const created: TraceViewState = {
    id: nextId,
    name: nextName,
    displayMode,
    filterText: '',
    channelFilter: 'ALL',
    filters: createEmptyTraceFilters(),
    columns: options?.columns ? cloneColumns(options.columns) : getDefaultTraceColumns(),
    sortField: displayMode === 'scroll' ? 'time' : 'can_id',
    sortDir: displayMode === 'scroll' ? 'desc' : 'asc',
    idFormat: 'hex',
    timeFormat: 'rel',
    showAscii: false,
  };
  return {
    views: [...collection.views, created],
    activeId: created.id,
    nextSequence: collection.nextSequence + 1,
  };
}

export function createInitialGraphicsViewCollection(options?: {
  initialSignals?: ReadonlyArray<PlottedSignalConfig>;
  settings?: GraphicsDisplaySettings;
  timeWindowSec?: number;
}): ViewCollectionState<GraphicsViewState> {
  const initial: GraphicsViewState = {
    id: 'graphics-1',
    name: `${DEFAULT_GRAPHICS_VIEW_PREFIX} 1`,
    selectedSignals: options?.initialSignals ? cloneSignals(options.initialSignals) : [],
    timeWindowSec: options?.timeWindowSec ?? DEFAULT_GRAPHICS_TIME_WINDOW_SEC,
    panOffsetSec: 0,
    autoScale: true,
    plotSize: 'fit',
    yScaleMode: 'auto',
    yRange: null,
    paused: false,
    cursorsEnabled: false,
    cursorMode: 'off',
    cursorAPct: 30,
    cursorBPct: 75,
    settings: { ...(options?.settings ?? DEFAULT_GRAPHICS_SETTINGS) },
  };
  return {
    views: [initial],
    activeId: initial.id,
    nextSequence: 2,
  };
}

/**
 * Copies a stored view. Files of older versions lack the newer fields, and a damaged value in one
 * of them must not cost the user the whole workspace, so each falls back to its default.
 */
export function restoreGraphicsView(view: GraphicsViewState): GraphicsViewState {
  const cursorMode = normalizeCursorMode(view.cursorMode, view.cursorsEnabled);
  return {
    ...view,
    selectedSignals: cloneSignals(view.selectedSignals),
    settings: { ...view.settings },
    plotSize: normalizePlotSize(view.plotSize),
    yScaleMode: normalizeYScaleMode(view.yScaleMode),
    yRange: normalizeYRange(view.yRange),
    cursorMode,
    cursorsEnabled: cursorMode !== 'off',
  };
}

export function createGraphicsView(
  collection: ViewCollectionState<GraphicsViewState>,
  options?: {
    settings?: GraphicsDisplaySettings;
    timeWindowSec?: number;
  }
): ViewCollectionState<GraphicsViewState> {
  const nextId = `graphics-${collection.nextSequence}`;
  const nextName = nextNumberedViewName(DEFAULT_GRAPHICS_VIEW_PREFIX, collection.views);
  const created: GraphicsViewState = {
    id: nextId,
    name: nextName,
    selectedSignals: [],
    timeWindowSec: options?.timeWindowSec ?? DEFAULT_GRAPHICS_TIME_WINDOW_SEC,
    panOffsetSec: 0,
    autoScale: true,
    plotSize: 'fit',
    yScaleMode: 'auto',
    yRange: null,
    paused: false,
    cursorsEnabled: false,
    cursorMode: 'off',
    cursorAPct: 30,
    cursorBPct: 75,
    settings: { ...(options?.settings ?? DEFAULT_GRAPHICS_SETTINGS) },
  };
  return {
    views: [...collection.views, created],
    activeId: created.id,
    nextSequence: collection.nextSequence + 1,
  };
}

export function getActiveView<T extends { id: string; name: string }>(
  collection: ViewCollectionState<T>
): T {
  const found = collection.views.find((v) => v.id === collection.activeId);
  return found ?? collection.views[0];
}

export function selectViewById<T extends { id: string; name: string }>(
  collection: ViewCollectionState<T>,
  id: string
): ViewCollectionState<T> {
  if (collection.activeId === id) return collection;
  if (!collection.views.some((v) => v.id === id)) return collection;
  return {
    ...collection,
    activeId: id,
  };
}

export function renameViewById<T extends { id: string; name: string }>(
  collection: ViewCollectionState<T>,
  id: string,
  rawName: string
): ViewCollectionState<T> {
  const cleaned = sanitizeViewName(rawName);
  if (!cleaned) return collection;
  let changed = false;
  const views = collection.views.map((view) => {
    if (view.id !== id || view.name === cleaned) return view;
    changed = true;
    return { ...view, name: cleaned };
  });
  return changed ? { ...collection, views } : collection;
}

export function closeViewById<T extends { id: string; name: string }>(
  collection: ViewCollectionState<T>,
  id: string
): ViewCollectionState<T> {
  if (collection.views.length <= 1) return collection;
  const idx = collection.views.findIndex((v) => v.id === id);
  if (idx < 0) return collection;
  const views = collection.views.filter((v) => v.id !== id);
  let activeId = collection.activeId;
  if (activeId === id) {
    const fallbackIndex = Math.max(0, Math.min(idx - 1, views.length - 1));
    activeId = views[fallbackIndex].id;
  }
  return {
    ...collection,
    views,
    activeId,
  };
}

export function updateViewById<T extends { id: string; name: string }>(
  collection: ViewCollectionState<T>,
  id: string,
  updater: (view: T) => T
): ViewCollectionState<T> {
  let changed = false;
  const views = collection.views.map((view) => {
    if (view.id !== id) return view;
    const next = updater(view);
    if (next !== view) changed = true;
    return next;
  });
  return changed ? { ...collection, views } : collection;
}

export function shouldShowViewSublist(
  views: ReadonlyArray<{ name: string }>,
  defaultFirstName: string
): boolean {
  if (views.length > 1) return true;
  if (views.length === 1 && views[0].name !== defaultFirstName) return true;
  return false;
}
