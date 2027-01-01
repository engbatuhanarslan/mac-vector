import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CanFrameRecord } from '../types';
import { timingKey, type MessageStat } from './BusStatistics';
import { describeFrameId, formatFrameId } from '../utils/frameId';
import { TraceColumnsSidebar } from './TraceColumnsSidebar';
import {
  TRACE_COLUMN_DEFINITIONS,
  computeEffectiveTraceColumnWidths,
  loadTraceColumns,
  parseCanIdQuery,
  saveTraceColumns,
  type CycleFilterPreset,
  type TraceColumnId,
  type TraceColumnState,
  type TraceSortDirection,
  type TraceSortField,
} from './traceConfig';

export interface OverwriteEntry {
  key: string;
  frame: CanFrameRecord;
  count: number;
  firstRelTime: number;
  lastCycleMs: number | null;
  avgCycleMs: number | null;
  minCycleMs: number | null;
  maxCycleMs: number | null;
  changedByteMask: boolean[];
}

export interface TraceFilters {
  dirFilter: 'ALL' | 'Rx' | 'Tx';
  canIdFilter: string;
  pgnFilter: string;
  cycleFilter: CycleFilterPreset;
  customCycleMin: string;
  customCycleMax: string;
}

export const initialFilters: TraceFilters = {
  dirFilter: 'ALL', canIdFilter: '', pgnFilter: 'ALL', cycleFilter: 'ALL',
  customCycleMin: '', customCycleMax: '',
};

interface TraceWindowProps {
  alerts?: Map<string, MessageStat>;
  filters?: TraceFilters;
  setFilters?: React.Dispatch<React.SetStateAction<TraceFilters>>;
  scrollFrames: CanFrameRecord[];
  overwriteMap: Map<string, OverwriteEntry>;
  displayMode?: 'overwrite' | 'scroll';
  onChangeDisplayMode?: (mode: 'overwrite' | 'scroll') => void;
  filterText?: string;
  onChangeFilterText?: (text: string) => void;
  channelFilter?: string;
  onChangeChannelFilter?: (channel: string) => void;
  columns?: TraceColumnState[];
  onChangeColumns?: React.Dispatch<React.SetStateAction<TraceColumnState[]>>;
  sortField?: TraceSortField;
  onChangeSortField?: React.Dispatch<React.SetStateAction<TraceSortField>>;
  sortDir?: TraceSortDirection;
  onChangeSortDir?: React.Dispatch<React.SetStateAction<TraceSortDirection>>;
  idFormat?: 'hex' | 'dec';
  onChangeIdFormat?: React.Dispatch<React.SetStateAction<'hex' | 'dec'>>;
  timeFormat?: 'rel' | 'abs' | 'dt';
  onChangeTimeFormat?: React.Dispatch<React.SetStateAction<'rel' | 'abs' | 'dt'>>;
  showAscii?: boolean;
  onChangeShowAscii?: React.Dispatch<React.SetStateAction<boolean>>;
  viewTitle?: string;
  viewOptions?: Array<{ id: string; name: string }>;
  activeViewId?: string;
  onSelectView?: (id: string) => void;
  onPlotSignal?: (signalKey: string, unit?: string) => void;
  plottedSignalKeys?: Set<string>;
}

const ROW_HEIGHT = 32;

function formatCycleTime(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return '—';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  if (ms >= 100) return `${ms.toFixed(0)} ms`;
  return `${ms.toFixed(1)} ms`;
}

function getCycleTierClass(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return 'cycle-pill';
  if (ms < 50) return 'cycle-pill cycle-fast';
  if (ms <= 260) return 'cycle-pill cycle-medium';
  return 'cycle-pill cycle-slow';
}

function buildCycleTooltip(entry: OverwriteEntry): string {
  if (entry.avgCycleMs === null) {
    return 'Waiting for second frame to measure cycle time';
  }
  const hz = entry.avgCycleMs > 0 ? (1000 / entry.avgCycleMs).toFixed(1) : '—';
  const parts = [
    `Avg: ${entry.avgCycleMs.toFixed(1)} ms (${hz} Hz)`,
    entry.lastCycleMs !== null ? `Last: ${entry.lastCycleMs.toFixed(1)} ms` : null,
    entry.minCycleMs !== null ? `Min: ${entry.minCycleMs.toFixed(1)} ms` : null,
    entry.maxCycleMs !== null ? `Max: ${entry.maxCycleMs.toFixed(1)} ms` : null,
    `First seen: ${entry.firstRelTime.toFixed(3)} s`,
  ].filter(Boolean);
  return parts.join(' · ');
}

function formatInlineSignalValue(val: number | string): string {
  if (typeof val === 'number') {
    if (Number.isInteger(val)) return String(val);
    const abs = Math.abs(val);
    if (abs >= 100) return val.toFixed(1);
    if (abs >= 10) return val.toFixed(2);
    return Number(val.toFixed(3)).toString();
  }
  return String(val);
}

function matchesTextFilter(f: CanFrameRecord, query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return true;

  // Support /regex/i syntax
  if (trimmed.startsWith('/') && trimmed.length > 2) {
    const lastSlash = trimmed.lastIndexOf('/');
    if (lastSlash > 0) {
      const pattern = trimmed.slice(1, lastSlash);
      const flags = trimmed.slice(lastSlash + 1) || 'i';
      try {
        const re = new RegExp(pattern, flags);
        const hay = `${f.id_hex} ${f.arbitration_id} ${f.message_name || ''} ${f.j1939?.pgn || ''} ${
          f.j1939?.pgn_hex || ''
        } ${f.data_hex} ${Object.keys(f.signals).join(' ')}`;
        return re.test(hay);
      } catch {
        // Fallback to substring search if regex is incomplete
      }
    }
  }

  const q = trimmed.toLowerCase();
  if (f.id_hex.toLowerCase().includes(q)) return true;
  if (String(f.arbitration_id).includes(q)) return true;
  if (f.channel.toLowerCase().includes(q)) return true;
  if (f.message_name && f.message_name.toLowerCase().includes(q)) return true;
  if (f.data_hex.toLowerCase().includes(q)) return true;
  if (f.j1939) {
    if (String(f.j1939.pgn).includes(q)) return true;
    if (f.j1939.pgn_hex.toLowerCase().includes(q)) return true;
    if (f.j1939.pgn_label.toLowerCase().includes(q)) return true;
    if (q === 'tp' && (f.j1939.is_tp_reassembled || f.j1939.is_tp_control || f.j1939.is_tp_data)) {
      return true;
    }
  }
  for (const sigName of Object.keys(f.signals)) {
    if (sigName.toLowerCase().includes(q)) return true;
  }
  return false;
}

function matchesCycleFilter(
  cycleMs: number | null,
  preset: CycleFilterPreset,
  customMin: string,
  customMax: string
): boolean {
  if (preset === 'ALL') return true;
  if (cycleMs === null || !Number.isFinite(cycleMs) || cycleMs <= 0) return false;

  switch (preset) {
    case 'FAST':
      return cycleMs < 50;
    case 'MEDIUM':
      return cycleMs >= 50 && cycleMs <= 260;
    case 'SLOW':
      return cycleMs > 260;
    case 'VERY_SLOW':
      return cycleMs >= 1000;
    case 'CUSTOM': {
      const minNum = customMin.trim() !== '' ? Number(customMin) : null;
      const maxNum = customMax.trim() !== '' ? Number(customMax) : null;
      if (minNum !== null && Number.isFinite(minNum) && cycleMs < minNum) return false;
      if (maxNum !== null && Number.isFinite(maxNum) && cycleMs > maxNum) return false;
      return true;
    }
    default:
      return true;
  }
}

function matchesPgnFilter(f: CanFrameRecord, pgnFilter: string): boolean {
  if (pgnFilter === 'ALL') return true;
  if (pgnFilter === 'J1939_ONLY') return Boolean(f.j1939);
  if (pgnFilter === 'NON_J1939') return !f.j1939;
  if (pgnFilter === 'J1939_TP') {
    return Boolean(
      f.j1939 && (f.j1939.is_tp_reassembled || f.j1939.is_tp_control || f.j1939.is_tp_data)
    );
  }
  if (pgnFilter.startsWith('PGN:')) {
    const targetPgn = Number.parseInt(pgnFilter.slice(4), 10);
    return Boolean(f.j1939 && f.j1939.pgn === targetPgn);
  }
  return true;
}

export const TraceWindow: React.FC<TraceWindowProps> = ({
  scrollFrames,
  overwriteMap,
  displayMode: controlledDisplayMode,
  onChangeDisplayMode,
  alerts, filters, setFilters,
  filterText: controlledFilterText,
  onChangeFilterText,
  channelFilter: controlledChannelFilter,
  onChangeChannelFilter,
  columns: controlledColumns,
  onChangeColumns,
  sortField: controlledSortField,
  onChangeSortField,
  sortDir: controlledSortDir,
  onChangeSortDir,
  idFormat: controlledIdFormat,
  onChangeIdFormat,
  timeFormat: controlledTimeFormat,
  onChangeTimeFormat,
  showAscii: controlledShowAscii,
  onChangeShowAscii,
  viewTitle,
  viewOptions,
  activeViewId,
  onSelectView,
  onPlotSignal,
  plottedSignalKeys,
}) => {
  const [internalDisplayMode, setInternalDisplayMode] = useState<'overwrite' | 'scroll'>('overwrite');
  const [internalFilterText, setInternalFilterText] = useState('');
  const [internalChannelFilter, setInternalChannelFilter] = useState('ALL');

  const displayMode = controlledDisplayMode ?? internalDisplayMode;
  const setDisplayMode = onChangeDisplayMode ?? setInternalDisplayMode;
  const filterText = controlledFilterText ?? internalFilterText;
  const setFilterText = onChangeFilterText ?? setInternalFilterText;
  const channelFilter = controlledChannelFilter ?? internalChannelFilter;
  const setChannelFilter = onChangeChannelFilter ?? setInternalChannelFilter;

  // Structured Filters
  const [local, setLocal] = useState(initialFilters);
  const update = setFilters ?? setLocal;
  const {dirFilter, canIdFilter, pgnFilter, cycleFilter, customCycleMin, customCycleMax} = filters ?? local;
  const change = (patch: Partial<TraceFilters>) => update(prev => ({ ...prev, ...patch }));

  // Sorting State
  const [internalSortField, setInternalSortField] = useState<TraceSortField>(
    displayMode === 'scroll' ? 'time' : 'can_id'
  );
  const [internalSortDir, setInternalSortDir] = useState<TraceSortDirection>(
    displayMode === 'scroll' ? 'desc' : 'asc'
  );
  const sortField = controlledSortField ?? internalSortField;
  const setSortField = onChangeSortField ?? setInternalSortField;
  const sortDir = controlledSortDir ?? internalSortDir;
  const setSortDir = onChangeSortDir ?? setInternalSortDir;

  // Column Customization & Sidebar State
  const [internalColumns, setInternalColumns] = useState<TraceColumnState[]>(() => loadTraceColumns());
  const columns = controlledColumns ?? internalColumns;
  const [showColumnsSidebar, setShowColumnsSidebar] = useState(false);
  const [dragHeaderId, setDragHeaderId] = useState<TraceColumnId | null>(null);
  const [dragOverHeaderId, setDragOverHeaderId] = useState<TraceColumnId | null>(null);
  const suppressSortClickRef = useRef(false);

  // Freeze / Formatting State
  const [paused, setPaused] = useState(false);
  const [frozenScroll, setFrozenScroll] = useState<CanFrameRecord[]>([]);
  const [frozenOverwrite, setFrozenOverwrite] = useState<OverwriteEntry[]>([]);
  const [internalIdFormat, setInternalIdFormat] = useState<'hex' | 'dec'>('hex');
  const [internalTimeFormat, setInternalTimeFormat] = useState<'rel' | 'abs' | 'dt'>('rel');
  const [internalShowAscii, setInternalShowAscii] = useState(false);
  const idFormat = controlledIdFormat ?? internalIdFormat;
  const setIdFormat = onChangeIdFormat ?? setInternalIdFormat;
  const timeFormat = controlledTimeFormat ?? internalTimeFormat;
  const setTimeFormat = onChangeTimeFormat ?? setInternalTimeFormat;
  const showAscii = controlledShowAscii ?? internalShowAscii;
  const setShowAscii = onChangeShowAscii ?? setInternalShowAscii;
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(new Set());
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(640);
  const [viewportWidth, setViewportWidth] = useState(0);
  const viewportRef = useRef<HTMLDivElement | null>(null);

  // Hysteresis latch cache for dynamic timing metrics so equal-period messages
  // (e.g. multiple 25ms or 450ms frames) never swap rows on sub-ms simulation jitter.
  const latchedTimingRef = useRef<Map<string, { cycle: number; dt: number }>>(new Map());

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const syncRect = (width: number, height: number) => {
      if (height > 0) setViewportHeight(height);
      if (width > 0) setViewportWidth(width);
    };
    syncRect(el.clientWidth, el.clientHeight);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        syncRect(entry.contentRect.width, entry.contentRect.height);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const handleUpdateColumns = useCallback(
    (nextOrUpdater: React.SetStateAction<TraceColumnState[]>) => {
      if (onChangeColumns) {
        onChangeColumns(nextOrUpdater);
        return;
      }
      setInternalColumns((prev) => {
        const next = typeof nextOrUpdater === 'function' ? nextOrUpdater(prev) : nextOrUpdater;
        saveTraceColumns(next);
        return next;
      });
    },
    [onChangeColumns]
  );

  const handleSwitchMode = (mode: 'overwrite' | 'scroll') => {
    setDisplayMode(mode);
    if (mode === 'scroll' && sortField === 'can_id') {
      setSortField('time');
      setSortDir('desc');
    } else if (mode === 'overwrite' && sortField === 'time') {
      setSortField('can_id');
      setSortDir('asc');
    }
  };

  const handleTogglePause = () => {
    if (!paused) {
      setFrozenScroll([...scrollFrames]);
      setFrozenOverwrite(Array.from(overwriteMap.values()));
      setPaused(true);
    } else {
      setPaused(false);
    }
  };

  const toggleExpand = (key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleHeaderSortClick = (field?: TraceSortField) => {
    if (!field) return;
    if (suppressSortClickRef.current) {
      suppressSortClickRef.current = false;
      return;
    }
    if (sortField === field) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortDir('asc');
    }
  };

  const handleStartColumnResize = (e: React.MouseEvent, colId: TraceColumnId, startWidth: number) => {
    e.preventDefault();
    e.stopPropagation();
    suppressSortClickRef.current = true;
    const startX = e.clientX;
    const def = TRACE_COLUMN_DEFINITIONS[colId];

    const onMouseMove = (moveEvt: MouseEvent) => {
      const delta = moveEvt.clientX - startX;
      const nextWidth = Math.max(def.minWidth, Math.min(def.maxWidth, Math.round(startWidth + delta)));
      handleUpdateColumns((prev) =>
        prev.map((c) => (c.id === colId ? { ...c, width: nextWidth } : c))
      );
    };

    const onMouseUp = () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      window.setTimeout(() => {
        suppressSortClickRef.current = false;
      }, 60);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  };

  const handleDropHeader = (targetId: TraceColumnId) => {
    if (!dragHeaderId || dragHeaderId === targetId) {
      setDragHeaderId(null);
      setDragOverHeaderId(null);
      return;
    }
    const fromIdx = columns.findIndex((c) => c.id === dragHeaderId);
    const toIdx = columns.findIndex((c) => c.id === targetId);
    if (fromIdx >= 0 && toIdx >= 0) {
      const next = [...columns];
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved);
      handleUpdateColumns(next);
    }
    setDragHeaderId(null);
    setDragOverHeaderId(null);
  };

  // Collect observed channels & J1939 PGNs for dynamic filter dropdowns
  const { observedChannels, observedPgns } = useMemo(() => {
    const chSet = new Set<string>(['CAN1', 'CAN2']);
    const pgnMap = new Map<number, { pgn: number; pgnHex: string; label: string }>();

    for (const entry of overwriteMap.values()) {
      chSet.add(entry.frame.channel);
      const j = entry.frame.j1939;
      if (j && !pgnMap.has(j.pgn)) {
        pgnMap.set(j.pgn, {
          pgn: j.pgn,
          pgnHex: j.pgn_hex,
          label: entry.frame.message_name || j.pgn_label || '',
        });
      }
    }

    return {
      observedChannels: Array.from(chSet).sort(),
      observedPgns: Array.from(pgnMap.values()).sort((a, b) => a.pgn - b.pgn),
    };
  }, [overwriteMap]);

  const canIdMatcher = useMemo(() => parseCanIdQuery(canIdFilter), [canIdFilter]);

  const hasAnyFilter =
    channelFilter !== 'ALL' ||
    dirFilter !== 'ALL' ||
    canIdFilter.trim() !== '' ||
    pgnFilter !== 'ALL' ||
    cycleFilter !== 'ALL' ||
    filterText.trim() !== '';

  const handleResetAllFilters = () => {
    setChannelFilter('ALL');
    update(initialFilters);
    setFilterText('');
  };

  const activeRows = useMemo(() => {
    const rawEntries: OverwriteEntry[] = [];

    if (displayMode === 'overwrite') {
      const list = paused ? frozenOverwrite : Array.from(overwriteMap.values());
      for (const entry of list) {
        const f = entry.frame;
        if (channelFilter !== 'ALL' && f.channel !== channelFilter) continue;
        if (dirFilter !== 'ALL' && f.direction !== dirFilter) continue;
        if (canIdMatcher && !canIdMatcher(f.arbitration_id, f.id_hex)) continue;
        if (!matchesPgnFilter(f, pgnFilter)) continue;
        if (!matchesCycleFilter(entry.avgCycleMs, cycleFilter, customCycleMin, customCycleMax)) {
          continue;
        }
        if (!matchesTextFilter(f, filterText)) continue;
        rawEntries.push(entry);
      }
    } else {
      const list = paused ? frozenScroll : scrollFrames;
      for (let i = list.length - 1; i >= 0; i--) {
        const f = list[i];
        if (channelFilter !== 'ALL' && f.channel !== channelFilter) continue;
        if (dirFilter !== 'ALL' && f.direction !== dirFilter) continue;
        if (canIdMatcher && !canIdMatcher(f.arbitration_id, f.id_hex)) continue;
        if (!matchesPgnFilter(f, pgnFilter)) continue;
        const dtMs = f.dt > 0 ? f.dt * 1000 : null;
        if (!matchesCycleFilter(dtMs, cycleFilter, customCycleMin, customCycleMax)) continue;
        if (!matchesTextFilter(f, filterText)) continue;
        rawEntries.push({
          key: `seq_${f.seq}`,
          frame: f,
          count: 1,
          firstRelTime: f.rel_time,
          lastCycleMs: dtMs,
          avgCycleMs: dtMs,
          minCycleMs: dtMs,
          maxCycleMs: dtMs,
          changedByteMask: [],
        });
      }
    }

    // Fast path in chronological mode when sorting by arrival time
    if (displayMode === 'scroll' && sortField === 'time') {
      if (sortDir === 'desc') return rawEntries;
      return [...rawEntries].reverse();
    }

    // Update hysteresis-latched timing values in overwrite mode to eliminate sort-swap jitter
    const latchMap = latchedTimingRef.current;
    if (displayMode === 'overwrite') {
      for (const entry of rawEntries) {
        const prev = latchMap.get(entry.key);
        const rawCycle = entry.avgCycleMs ?? -1;
        const rawDt = entry.frame.dt > 0 ? entry.frame.dt * 1000 : -1;
        let nextCycle = rawCycle;
        let nextDt = rawDt;

        if (prev) {
          if (rawCycle > 0 && prev.cycle > 0) {
            const threshold = Math.max(2.0, prev.cycle * 0.06);
            if (Math.abs(rawCycle - prev.cycle) <= threshold) {
              nextCycle = prev.cycle;
            }
          }
          if (rawDt > 0 && prev.dt > 0) {
            const dtThreshold = Math.max(2.5, prev.dt * 0.08);
            if (Math.abs(rawDt - prev.dt) <= dtThreshold) {
              nextDt = prev.dt;
            }
          }
        }
        latchMap.set(entry.key, { cycle: nextCycle, dt: nextDt });
      }
    }

    const dirMul = sortDir === 'asc' ? 1 : -1;

    const tieBreak = (a: OverwriteEntry, b: OverwriteEntry): number =>
      a.frame.channel.localeCompare(b.frame.channel) ||
      a.frame.arbitration_id - b.frame.arbitration_id ||
      a.frame.direction.localeCompare(b.frame.direction) ||
      a.frame.seq - b.frame.seq;

    return [...rawEntries].sort((a, b) => {
      switch (sortField) {
        case 'can_id': {
          const diff = a.frame.arbitration_id - b.frame.arbitration_id;
          return diff !== 0 ? diff * dirMul : tieBreak(a, b);
        }
        case 'cycle': {
          const aVal =
            displayMode === 'overwrite'
              ? latchMap.get(a.key)?.cycle ?? -1
              : a.avgCycleMs ?? -1;
          const bVal =
            displayMode === 'overwrite'
              ? latchMap.get(b.key)?.cycle ?? -1
              : b.avgCycleMs ?? -1;
          const aValid = aVal > 0;
          const bValid = bVal > 0;
          if (aValid !== bValid) return aValid ? -1 : 1; // Always keep unmeasured '—' at bottom
          if (!aValid && !bValid) return tieBreak(a, b);
          const diff = aVal - bVal;
          return diff !== 0 ? diff * dirMul : tieBreak(a, b);
        }
        case 'dt': {
          const aVal =
            displayMode === 'overwrite'
              ? latchMap.get(a.key)?.dt ?? -1
              : a.frame.dt > 0
              ? a.frame.dt * 1000
              : -1;
          const bVal =
            displayMode === 'overwrite'
              ? latchMap.get(b.key)?.dt ?? -1
              : b.frame.dt > 0
              ? b.frame.dt * 1000
              : -1;
          const aValid = aVal > 0;
          const bValid = bVal > 0;
          if (aValid !== bValid) return aValid ? -1 : 1;
          if (!aValid && !bValid) return tieBreak(a, b);
          const diff = aVal - bVal;
          return diff !== 0 ? diff * dirMul : tieBreak(a, b);
        }
        case 'j1939': {
          const aJ = a.frame.j1939;
          const bJ = b.frame.j1939;
          if (Boolean(aJ) !== Boolean(bJ)) return aJ ? -1 : 1; // Keep non-J1939 frames at bottom
          if (!aJ || !bJ) return tieBreak(a, b);
          const pgnDiff = aJ.pgn - bJ.pgn;
          if (pgnDiff !== 0) return pgnDiff * dirMul;
          const saDiff = aJ.sa - bJ.sa;
          if (saDiff !== 0) return saDiff * dirMul;
          return tieBreak(a, b);
        }
        case 'time': {
          const diff = a.frame.rel_time - b.frame.rel_time || a.frame.seq - b.frame.seq;
          return diff !== 0 ? diff * dirMul : tieBreak(a, b);
        }
        case 'channel': {
          const cmp = a.frame.channel.localeCompare(b.frame.channel);
          return cmp !== 0 ? cmp * dirMul : tieBreak(a, b);
        }
        case 'dir': {
          const cmp = a.frame.direction.localeCompare(b.frame.direction);
          return cmp !== 0 ? cmp * dirMul : tieBreak(a, b);
        }
        case 'type': {
          const cmp = a.frame.frame_type.localeCompare(b.frame.frame_type);
          return cmp !== 0 ? cmp * dirMul : tieBreak(a, b);
        }
        case 'dlc': {
          const diff = a.frame.dlc - b.frame.dlc;
          return diff !== 0 ? diff * dirMul : tieBreak(a, b);
        }
        case 'count': {
          const diff = a.count - b.count;
          return diff !== 0 ? diff * dirMul : tieBreak(a, b);
        }
        default:
          return tieBreak(a, b);
      }
    });
  }, [
    displayMode,
    paused,
    frozenOverwrite,
    overwriteMap,
    frozenScroll,
    scrollFrames,
    channelFilter,
    dirFilter,
    canIdMatcher,
    pgnFilter,
    cycleFilter,
    customCycleMin,
    customCycleMax,
    filterText,
    sortField,
    sortDir,
  ]);

  const visibleColumns = useMemo(() => columns.filter((c) => c.visible), [columns]);
  const effectiveColumnWidths = useMemo(
    () => computeEffectiveTraceColumnWidths(visibleColumns, viewportWidth),
    [visibleColumns, viewportWidth]
  );
  const totalPreferredWidth = useMemo(
    () => visibleColumns.reduce((acc, col) => acc + col.width, 0),
    [visibleColumns]
  );
  const isCompactColumns = viewportWidth > 0 && viewportWidth < totalPreferredWidth;
  const totalTableMinWidth = useMemo(
    () =>
      visibleColumns.reduce(
        (acc, col) => acc + (effectiveColumnWidths[col.id] ?? col.width),
        0
      ),
    [visibleColumns, effectiveColumnWidths]
  );

  const hasExpanded = expandedKeys.size > 0;
  const useVirtual = displayMode === 'scroll' && !hasExpanded && activeRows.length > 80;
  const startIndex = useVirtual ? Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - 6) : 0;
  const endIndex = useVirtual
    ? Math.min(activeRows.length, startIndex + Math.ceil(viewportHeight / ROW_HEIGHT) + 18)
    : Math.min(activeRows.length, 300);

  const visibleRows = activeRows.slice(startIndex, endIndex);
  const topSpacerHeight = useVirtual ? startIndex * ROW_HEIGHT : 0;
  const bottomSpacerHeight = useVirtual
    ? Math.max(0, (activeRows.length - endIndex) * ROW_HEIGHT)
    : 0;
  const colCount = Math.max(1, visibleColumns.length);

  const renderCell = (colId: TraceColumnId, entry: OverwriteEntry) => {
    const { key, frame, count, avgCycleMs, changedByteMask } = entry;
    const signalEntries = Object.entries(frame.signals);
    const isExpanded = expandedKeys.has(key);

    switch (colId) {
      case 'sig':
        return (
          <td key="sig" className="trace-td-center">
            {signalEntries.length > 0 ? (
              <button
                id={`btn-expand-${key}`}
                type="button"
                className="btn btn-xs trace-expand-btn"
                onClick={() => toggleExpand(key)}
                title={`Inspect ${signalEntries.length} decoded signals`}
              >
                {isExpanded ? '▾' : '▸'}
              </button>
            ) : (
              <span style={{ color: 'var(--text-muted)' }}>·</span>
            )}
          </td>
        );

      case 'time': {
        const timeText =
          timeFormat === 'rel'
            ? `${frame.rel_time.toFixed(3)}s`
            : timeFormat === 'dt'
            ? `${(frame.dt * 1000).toFixed(1)} ms`
            : new Date(frame.timestamp * 1000).toISOString().slice(11, 23);
        return (
          <td key="time" className="mono" style={{ color: 'var(--text-secondary)' }} title={timeText}>
            {timeText}
          </td>
        );
      }

      case 'dt': {
        const dtVal = frame.dt > 0 ? `${(frame.dt * 1000).toFixed(1)}` : '0.0';
        return (
          <td key="dt" className="mono" style={{ color: 'var(--text-secondary)' }} title={`${dtVal} ms`}>
            {dtVal}
          </td>
        );
      }

      case 'cycle': {
        const alert = !paused && displayMode === 'overwrite' && !frame.j1939?.is_tp_reassembled
          ? alerts?.get(timingKey(frame)) : undefined;
        if (alert?.state) return (
          <td key="cycle" className="mono"
            title={`Expected ${alert.period_ms} ms · last seen ${Math.round(alert.age_ms)} ms ago`}>
            <span className={'badge ' + (alert.state === 'missing' ? 'badge-coral' : 'badge-amber')}>
              {alert.state.toUpperCase()}
            </span>
          </td>
        );
        return (
          <td key="cycle" className="mono">
            <span className={getCycleTierClass(avgCycleMs)} title={buildCycleTooltip(entry)}>
              {formatCycleTime(avgCycleMs)}
            </span>
          </td>
        );

      }

      case 'channel':
        return (
          <td key="channel" className="mono">
            <strong>{frame.channel}</strong>
          </td>
        );

      case 'dir':
        return (
          <td key="dir">
            <span className={`badge ${frame.direction === 'Tx' ? 'badge-amber' : 'badge-emerald'}`}>
              {frame.direction}
            </span>
          </td>
        );

      case 'can_id': {
        const idText = formatFrameId(frame, idFormat);
        return (
          <td
            key="can_id"
            className="mono"
            style={{ color: 'var(--accent-sky)', fontWeight: 600 }}
            title={describeFrameId(frame)}
          >
            {idText}
          </td>
        );
      }

      case 'type':
        return (
          <td key="type">
            <span className="badge">{frame.frame_type}</span>
          </td>
        );

      case 'j1939':
        return (
          <td
            key="j1939"
            className="mono"
            title={
              frame.j1939
                ? `PGN ${frame.j1939.pgn} (${frame.j1939.pgn_hex}) · ${frame.j1939.pgn_label} · P${frame.j1939.priority} ${frame.j1939.sa_hex}→${frame.j1939.da_hex}`
                : undefined
            }
          >
            {frame.j1939 ? (
              <span className="trace-cell-inline">
                <span className="badge badge-teal">
                  PGN {frame.j1939.pgn} ({frame.j1939.pgn_hex})
                </span>
                <span className="text-muted-xs">
                  P{frame.j1939.priority} {frame.j1939.sa_hex}→{frame.j1939.da_hex}
                </span>
                {frame.j1939.is_tp_reassembled && (
                  <span className="badge badge-amber">
                    TP {frame.j1939.tp_protocol} {frame.j1939.tp_total_bytes}B
                  </span>
                )}
              </span>
            ) : (
              <span style={{ color: 'var(--text-muted)' }}>—</span>
            )}
          </td>
        );

      case 'dlc':
        return (
          <td key="dlc" className="mono">
            {frame.dlc}
          </td>
        );

      case 'count':
        return (
          <td key="count" className="mono" style={{ color: 'var(--text-secondary)' }}>
            {count}
          </td>
        );

      case 'data': {
        const dataBytes = frame.data_hex.trim() ? frame.data_hex.trim().split(/\s+/) : [];
        return (
          <td
            key="data"
            className="mono"
            title={
              showAscii
                ? `${frame.data_hex}  |${frame.data_ascii}|`
                : frame.data_hex
            }
          >
            <span className="trace-cell-inline">
              {displayMode === 'overwrite' && dataBytes.length > 0 ? (
                <span className="trace-bytes">
                  {dataBytes.map((b, idx) => (
                    <span
                      key={idx}
                      className={
                        changedByteMask[idx] ? 'trace-byte trace-byte-changed' : 'trace-byte'
                      }
                    >
                      {b}
                    </span>
                  ))}
                </span>
              ) : (
                <span className="trace-text-ellipsis">{frame.data_hex}</span>
              )}
              {showAscii && (
                <span style={{ marginLeft: '6px', color: 'var(--accent-amber)', flexShrink: 0 }}>
                  |{frame.data_ascii}|
                </span>
              )}
            </span>
          </td>
        );
      }
    }
  };

  return (
    <section className="panel" aria-label="CAN Trace Monitor">
      {/* Primary Toolbar */}
      <div className="panel-header">
        <div className="panel-title-group">
          <h2 className="panel-title">Trace Window</h2>
          {viewOptions && viewOptions.length > 1 && onSelectView ? (
            <select
              id="sel-trace-view"
              aria-label="Active Trace view"
              className="select select-xs"
              style={{ maxWidth: '160px', fontWeight: 600 }}
              value={activeViewId ?? viewOptions[0].id}
              onChange={(e) => onSelectView(e.target.value)}
              title="Switch Trace view in this pane"
            >
              {viewOptions.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
            </select>
          ) : viewTitle ? (
            <span className="badge" title={`Active Trace view: ${viewTitle}`}>
              {viewTitle}
            </span>
          ) : null}
          <span className="badge badge-sky mono panel-count-badge">
            {displayMode === 'overwrite'
              ? `${activeRows.length} unique IDs`
              : `${activeRows.length} frames`}
          </span>
          {displayMode === 'overwrite' && (
            <span
              className="badge badge-teal"
              title="Fixed single-line in-place rows updated per CAN ID / PGN with live cycle time"
            >
              FIXED · IN-PLACE
            </span>
          )}
          {paused && <span className="badge badge-amber">FROZEN BUFFER</span>}
        </div>

        <div className="panel-toolbar">
          <button
            id="btn-trace-mode-overwrite"
            type="button"
            className={`btn btn-xs ${displayMode === 'overwrite' ? 'btn-primary' : ''}`}
            onClick={() => handleSwitchMode('overwrite')}
            title="Fixed Overwrite Mode: one row per CAN ID / J1939 PGN with live Cycle Time, Count, and byte diff"
          >
            Overwrite Mode
          </button>
          <button
            id="btn-trace-mode-scroll"
            type="button"
            className={`btn btn-xs ${displayMode === 'scroll' ? 'btn-primary' : ''}`}
            onClick={() => handleSwitchMode('scroll')}
            title="Chronological Scroll Mode: append every frame in arrival order"
          >
            Chronological Mode
          </button>

          <button
            id="btn-trace-pause"
            type="button"
            className={`btn btn-xs ${paused ? 'btn-active' : ''}`}
            onClick={handleTogglePause}
          >
            {paused ? '▶ Resume Trace' : '⏸ Pause / Freeze'}
          </button>

          <button
            id="btn-trace-id-format"
            type="button"
            className="btn btn-xs"
            onClick={() => setIdFormat((p) => (p === 'hex' ? 'dec' : 'hex'))}
          >
            ID: {idFormat.toUpperCase()}
          </button>

          <button
            id="btn-trace-time-format"
            type="button"
            className="btn btn-xs"
            onClick={() =>
              setTimeFormat((p) => (p === 'rel' ? 'dt' : p === 'dt' ? 'abs' : 'rel'))
            }
          >
            Time: {timeFormat === 'rel' ? 'Rel (s)' : timeFormat === 'dt' ? 'Δt (ms)' : 'Abs'}
          </button>

          <button
            id="btn-trace-ascii"
            type="button"
            className={`btn btn-xs ${showAscii ? 'btn-active' : ''}`}
            onClick={() => setShowAscii((p) => !p)}
          >
            ASCII
          </button>

          <button
            id="btn-trace-columns-sidebar"
            type="button"
            className={`btn btn-xs ${showColumnsSidebar ? 'btn-primary' : ''}`}
            onClick={() => setShowColumnsSidebar((p) => !p)}
            title="Customize Trace Window columns (Sig, Time, Δt ms, Cycle, Channel, CAN ID, PGN) order, visibility & widths"
          >
            ⚙ Columns ({visibleColumns.length})
          </button>
        </div>
      </div>

      {/* Structured Filter & Sort Bar */}
      <div className="trace-filter-bar">
        <div className="trace-filter-controls">
          <select
            id="sel-trace-channel"
            name="trace_channel_filter"
            className="select select-xs"
            value={channelFilter}
            onChange={(e) => setChannelFilter(e.target.value)}
            title="Filter by CAN Channel"
          >
            <option value="ALL">All Channels</option>
            {observedChannels.map((ch) => (
              <option key={ch} value={ch}>
                {ch}
              </option>
            ))}
          </select>

          <select
            id="sel-trace-dir"
            name="trace_dir_filter"
            className="select select-xs"
            value={dirFilter}
            onChange={(e) => change({ dirFilter: e.target.value as 'ALL' | 'Rx' | 'Tx' })}
            title="Filter by Frame Direction (Rx / Tx)"
          >
            <option value="ALL">All Dir</option>
            <option value="Rx">Rx Only</option>
            <option value="Tx">Tx Only</option>
          </select>

          <input
            id="inp-trace-can-id"
            name="trace_can_id_filter"
            type="text"
            className="input input-xs mono"
            style={{ width: '178px' }}
            placeholder="CAN ID (0x100 / 0x100-2FF)"
            value={canIdFilter}
            onChange={(e) => change({ canIdFilter: e.target.value })}
            title="Filter by exact CAN ID, comma-separated IDs, hex prefix, or ID range (e.g. 0x100-0x300)"
          />

          <select
            id="sel-trace-pgn"
            name="trace_pgn_filter"
            className="select select-xs"
            style={{ maxWidth: '215px' }}
            value={pgnFilter}
            onChange={(e) => change({ pgnFilter: e.target.value })}
            title="Filter by SAE J1939 PGN or protocol class"
          >
            <option value="ALL">All Protocols / PGNs</option>
            <option value="J1939_ONLY">J1939 Only (All PGNs)</option>
            <option value="J1939_TP">J1939 Multi-Packet TP</option>
            <option value="NON_J1939">Non-J1939 (Std / FD)</option>
            {observedPgns.map((item) => (
              <option key={item.pgn} value={`PGN:${item.pgn}`}>
                PGN {item.pgn} ({item.pgnHex}){item.label ? ` · ${item.label}` : ''}
              </option>
            ))}
          </select>

          <select
            id="sel-trace-cycle"
            name="trace_cycle_filter"
            className="select select-xs"
            value={cycleFilter}
            onChange={(e) => change({ cycleFilter: e.target.value as CycleFilterPreset })}
            title="Filter by Cycle Time / Δt period tier"
          >
            <option value="ALL">All Cycle Times</option>
            <option value="FAST">Cycle: Fast (&lt; 50 ms)</option>
            <option value="MEDIUM">Cycle: Medium (50–260 ms)</option>
            <option value="SLOW">Cycle: Slow (&gt; 260 ms)</option>
            <option value="VERY_SLOW">Cycle: Very Slow (≥ 1 s)</option>
            <option value="CUSTOM">Cycle: Custom Range (ms)…</option>
          </select>

          {cycleFilter === 'CUSTOM' && (
            <span className="trace-cycle-range-inputs">
              <input
                id="inp-trace-cycle-min"
                type="number"
                min={0}
                placeholder="Min ms"
                className="input input-xs mono"
                style={{ width: '72px' }}
                value={customCycleMin}
                onChange={(e) => change({ customCycleMin: e.target.value })}
              />
              <span className="text-muted-xs">–</span>
              <input
                id="inp-trace-cycle-max"
                type="number"
                min={0}
                placeholder="Max ms"
                className="input input-xs mono"
                style={{ width: '72px' }}
                value={customCycleMax}
                onChange={(e) => change({ customCycleMax: e.target.value })}
              />
            </span>
          )}

          <input
            id="inp-trace-filter"
            name="trace_filter"
            type="text"
            className="input input-xs mono"
            style={{ width: '195px' }}
            placeholder="Search msg, signal, /regex/"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
          />

          {hasAnyFilter && (
            <button
              id="btn-trace-clear-filter"
              type="button"
              className="btn btn-xs btn-active"
              onClick={handleResetAllFilters}
              title="Clear all active filters"
            >
              ✕ Reset Filters
            </button>
          )}
        </div>

        <div className="trace-sort-controls">
          <span className="text-muted-xs" style={{ fontWeight: 600 }}>
            Sort:
          </span>
          <select
            id="sel-trace-sort-field"
            className="select select-xs"
            value={sortField}
            onChange={(e) => setSortField(e.target.value as TraceSortField)}
            title="Select column to sort by (or click any column header)"
          >
            <option value="can_id">CAN ID</option>
            <option value="cycle">Cycle Time</option>
            <option value="j1939">J1939 PGN</option>
            <option value="time">Time</option>
            <option value="dt">Δt (ms)</option>
            <option value="channel">Channel</option>
            <option value="count">Count</option>
            <option value="dlc">DLC</option>
            <option value="type">Frame Type</option>
            <option value="dir">Direction</option>
          </select>
          <button
            id="btn-trace-sort-dir"
            type="button"
            className="btn btn-xs mono"
            onClick={() => setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))}
            title={`Toggle sort order (currently ${sortDir === 'asc' ? 'Ascending' : 'Descending'})`}
          >
            {sortDir === 'asc' ? '▲ Asc' : '▼ Desc'}
          </button>
        </div>
      </div>

      {/* One-Click J1939 PGN & Protocol Quick-Filter Presets */}
      <div className="trace-presets-bar text-xs">
        <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>Quick Presets:</span>
        <button
          id="btn-preset-all"
          type="button"
          className={`btn btn-xs ${!hasAnyFilter ? 'btn-primary' : ''}`}
          onClick={handleResetAllFilters}
        >
          All Traffic
        </button>
        <button
          id="btn-preset-pgn-61444"
          type="button"
          className={`btn btn-xs ${
            filterText === '61444' || pgnFilter === 'PGN:61444' ? 'btn-primary' : ''
          }`}
          onClick={() => {
            change({ pgnFilter: 'PGN:61444' });
            setFilterText('');
          }}
          title="Filter SAE J1939 PGN 61444 Electronic Engine Controller 1 (EEC1)"
        >
          PGN 61444 (EEC1)
        </button>
        <button
          id="btn-preset-pgn-65265"
          type="button"
          className={`btn btn-xs ${
            filterText === '65265' || pgnFilter === 'PGN:65265' ? 'btn-primary' : ''
          }`}
          onClick={() => {
            change({ pgnFilter: 'PGN:65265' });
            setFilterText('');
          }}
          title="Filter SAE J1939 PGN 65265 Cruise Control / Vehicle Speed 1 (CCVS1)"
        >
          PGN 65265 (CCVS1)
        </button>
        <button
          id="btn-preset-j1939-tp"
          type="button"
          className={`btn btn-xs ${
            filterText === 'tp' || pgnFilter === 'J1939_TP' ? 'btn-primary' : ''
          }`}
          onClick={() => {
            change({ pgnFilter: 'J1939_TP' });
            setFilterText('');
          }}
          title="Filter Multi-Packet J1939 Transport Protocol (BAM & RTS/CTS)"
        >
          J1939 Multi-Packet TP
        </button>
        <button
          id="btn-preset-ev-drive"
          type="button"
          className={`btn btn-xs ${
            canIdFilter === '0x100' || filterText === '0x100' ? 'btn-primary' : ''
          }`}
          onClick={() => {
            change({ pgnFilter: 'ALL' });
            change({ canIdFilter: '0x100' });
            setFilterText('');
          }}
          title="Filter EV VCU_DriveCommand (0x100)"
        >
          EV 0x100 (VCU)
        </button>
        <button
          id="btn-preset-fast-cycle"
          type="button"
          className={`btn btn-xs ${cycleFilter === 'FAST' ? 'btn-primary' : ''}`}
          onClick={() => change({ cycleFilter: cycleFilter === 'FAST' ? 'ALL' : 'FAST' })}
          title="Filter high-frequency control messages (< 50 ms cycle time)"
        >
          Fast Cycle (&lt;50ms)
        </button>
      </div>

      {/* Main Trace Table + Collapsible Column Customizer Sidebar */}
      <div className="trace-workspace-layout">
        <div
          ref={viewportRef}
          className="panel-body trace-table-viewport"
          onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        >
          <table
            className={`data-table trace-fixed-table ${isCompactColumns ? 'is-compact-cols' : ''}`}
            style={{ width: '100%', minWidth: `${totalTableMinWidth}px` }}
            aria-label="CAN Frame Trace Table"
          >
            <colgroup>
              {visibleColumns.map((col) => (
                <col
                  key={col.id}
                  style={{ width: `${effectiveColumnWidths[col.id] ?? col.width}px` }}
                />
              ))}
            </colgroup>

            <thead
              onContextMenu={(e) => {
                e.preventDefault();
                setShowColumnsSidebar(true);
              }}
            >
              <tr>
                {visibleColumns.map((col) => {
                  const def = TRACE_COLUMN_DEFINITIONS[col.id];
                  const isSorted = def.sortable && def.sortField === sortField;
                  const isDragOver = dragOverHeaderId === col.id && dragHeaderId !== col.id;
                  const headerText =
                    col.id === 'data'
                      ? `Data (${showAscii ? 'Hex+ASCII' : 'Hex'})`
                      : def.label;

                  return (
                    <th
                      key={col.id}
                      id={`th-trace-${col.id}`}
                      draggable
                      onDragStart={() => setDragHeaderId(col.id)}
                      onDragOver={(e) => {
                        e.preventDefault();
                        if (dragOverHeaderId !== col.id) setDragOverHeaderId(col.id);
                      }}
                      onDragLeave={() => {
                        if (dragOverHeaderId === col.id) setDragOverHeaderId(null);
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        handleDropHeader(col.id);
                      }}
                      onDragEnd={() => {
                        setDragHeaderId(null);
                        setDragOverHeaderId(null);
                      }}
                      onClick={() => {
                        if (def.sortable) handleHeaderSortClick(def.sortField);
                      }}
                      aria-sort={
                        isSorted ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'
                      }
                      className={`trace-th ${def.sortable ? 'is-sortable' : ''} ${
                        isSorted ? 'is-sorted' : ''
                      } ${isDragOver ? 'is-drag-over' : ''}`}
                      title={
                        def.sortable
                          ? `${def.description} — Click to sort, drag header to reorder, right-click to customize columns`
                          : `${def.description} — Drag header to reorder, right-click to customize columns`
                      }
                    >
                      <div className="trace-th-inner">
                        <span className="trace-th-label">{headerText}</span>
                        {def.sortable && (
                          <span className={`trace-sort-indicator ${isSorted ? 'active' : ''}`}>
                            {isSorted ? (sortDir === 'asc' ? '▲' : '▼') : '⇅'}
                          </span>
                        )}
                      </div>
                      <span
                        className="trace-col-resizer"
                        role="separator"
                        aria-orientation="vertical"
                        draggable={false}
                        onClick={(e) => e.stopPropagation()}
                        onMouseDown={(e) => handleStartColumnResize(e, col.id, col.width)}
                        title={`Drag to resize ${def.shortLabel} (${col.width}px)`}
                      />
                    </th>
                  );
                })}
              </tr>
            </thead>

            <tbody>
              {topSpacerHeight > 0 && (
                <tr className="trace-spacer-row" style={{ height: `${topSpacerHeight}px` }}>
                  <td colSpan={colCount} />
                </tr>
              )}

              {visibleRows.length === 0 && (
                <tr>
                  <td
                    colSpan={colCount}
                    style={{
                      textAlign: 'center',
                      padding: '32px',
                      color: 'var(--text-muted)',
                    }}
                  >
                    {scrollFrames.length === 0 && overwriteMap.size === 0
                      ? 'No frames captured yet. Click "▶ Start Measurement" in the toolbar to stream live CAN & SAE J1939 traffic.'
                      : 'No frames match the active Trace filters.'}
                  </td>
                </tr>
              )}

              {visibleRows.map((entry) => {
                const { key, frame } = entry;
                const signalEntries = Object.entries(frame.signals);
                const isExpanded = expandedKeys.has(key);

                return (
                  <React.Fragment key={key}>
                    <tr
                      className={`trace-data-row ${isExpanded ? 'row-selected' : ''}`}
                      onDoubleClick={() => {
                        if (signalEntries.length > 0) toggleExpand(key);
                      }}
                    >
                      {visibleColumns.map((col) => renderCell(col.id, entry))}
                    </tr>

                    {isExpanded && signalEntries.length > 0 && (
                      <tr className="trace-expanded-row">
                        <td colSpan={colCount} style={{ padding: 0 }}>
                          <div className="expanded-signals-box">
                            <div className="expanded-signals-header mono">
                              <span className="expanded-signals-msg-title">
                                {frame.message_name || frame.j1939?.pgn_label || frame.id_hex}
                              </span>
                              <span className="badge badge-sky">
                                {signalEntries.length} {signalEntries.length === 1 ? 'signal' : 'signals'}
                              </span>
                            </div>
                            <div className="expanded-signals-list">
                              {signalEntries.map(([sName, sVal], sigIdx) => {
                                const fullSignalKey = `${frame.channel}.${
                                  frame.message_name || frame.id_hex
                                }.${sName}`;
                                const isAlreadyPlotted = plottedSignalKeys?.has(fullSignalKey) ?? false;
                                const isLast = sigIdx === signalEntries.length - 1;
                                const fullText = `${sName}: ${sVal.value}${
                                  sVal.unit ? ` ${sVal.unit}` : ''
                                }${sVal.label ? ` [${sVal.label}]` : ''}${
                                  sVal.spn ? ` (SPN ${sVal.spn})` : ''
                                }`;
                                return (
                                  <div
                                    key={sName}
                                    className="expanded-signal-card mono"
                                    title={fullText}
                                  >
                                    <div className="expanded-signal-main text-sm">
                                      <span className="expanded-signal-tree" aria-hidden="true">
                                        {isLast ? '└─' : '├─'}
                                      </span>
                                      <span className="expanded-signal-name">{sName}</span>
                                      <span className="expanded-signal-value-group">
                                        <strong className="expanded-signal-val">
                                          {formatInlineSignalValue(sVal.value)}
                                        </strong>
                                        {sVal.unit ? (
                                          <span className="expanded-signal-unit">{sVal.unit}</span>
                                        ) : null}
                                        {sVal.label ? (
                                          <span className="expanded-signal-enum">[{sVal.label}]</span>
                                        ) : null}
                                        {sVal.spn ? (
                                          <span className="expanded-signal-spn">(SPN {sVal.spn})</span>
                                        ) : null}
                                      </span>
                                    </div>
                                    {onPlotSignal && typeof sVal.value === 'number' && (
                                      <button
                                        id={`btn-plot-from-trace-${sName}`}
                                        type="button"
                                        className={`btn btn-xs ${isAlreadyPlotted ? 'btn-primary' : ''}`}
                                        style={{ flexShrink: 0 }}
                                        onClick={() => onPlotSignal(fullSignalKey, sVal.unit || '')}
                                        title={
                                          isAlreadyPlotted
                                            ? `${sName} is plotted in Graphics Oscilloscope (click to open)`
                                            : `Add ${sName} to Graphics Oscilloscope`
                                        }
                                      >
                                        {isAlreadyPlotted ? '✓ Plotted' : '+ Plot'}
                                      </button>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}

              {bottomSpacerHeight > 0 && (
                <tr className="trace-spacer-row" style={{ height: `${bottomSpacerHeight}px` }}>
                  <td colSpan={colCount} />
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {showColumnsSidebar && (
          <TraceColumnsSidebar
            columns={columns}
            onChangeColumns={handleUpdateColumns}
            onClose={() => setShowColumnsSidebar(false)}
          />
        )}
      </div>
    </section>
  );
};
