import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ChannelConfig,
  DbcDetail,
  EngineStatusSnapshot,
  SignalSamplePoint,
} from '../types';
import {
  ACTIVE_SIGNAL_WINDOW_SECONDS,
  type ActiveCatalogSignal,
  type ActiveSignalTrackerEntry,
} from '../utils/activeSignalCatalog';
import type { DerivedSignalDefinition } from '../utils/derivedSignals';
import type { SignalLimitState } from '../utils/signalLimits';
import {
  addDashboardCard,
  areDashboardReadingsEqual,
  buildDashboardSignalCatalog,
  buildSparklinePolyline,
  computeDashboardScope,
  createEmptyDashboardLayout,
  DASHBOARD_REFRESH_INTERVAL_MS,
  evaluateDashboardReadings,
  filterDashboardCatalog,
  getCardDisplayLabel,
  loadScopedDashboardLayout,
  MAX_CARD_LABEL_LENGTH,
  MAX_DASHBOARD_CARDS,
  moveDashboardCardByKey,
  removeDashboardCard,
  renameDashboardCard,
  reorderDashboardCards,
  saveScopedDashboardLayout,
  type DashboardCardConfig,
  type DashboardCardReading,
  type DashboardCardStatus,
  type DashboardCatalogItem,
  type DashboardDensity,
  type DashboardLayoutConfig,
  type StorageLike,
} from '../utils/liveSignalDashboard';
import {
  IconActivity,
  IconArrowLeft,
  IconArrowRight,
  IconEdit,
  IconPlus,
  IconSearch,
  IconTrash,
  IconX,
} from './Icons';
import './LiveSignalDashboard.css';

export interface LiveSignalDashboardProps {
  signalBuffersRef: React.MutableRefObject<Map<string, SignalSamplePoint[]>>;
  activeSignalsTrackerRef: React.MutableRefObject<Map<string, ActiveSignalTrackerEntry>>;
  availableSignals: ActiveCatalogSignal[];
  activeWindowSeconds?: number;
  bufferSessionEpoch?: number;
  projectEpoch?: number;
  channels: Record<string, ChannelConfig>;
  dbcDetails: Record<string, DbcDetail>;
  derivedSignals?: DerivedSignalDefinition[];
  status: EngineStatusSnapshot;
  wsConnected: boolean;
  limitStates?: Record<string, SignalLimitState>;
  onPlotSignal?: (key: string, unit?: string, label?: string) => void;
  storage?: StorageLike | null;
  initialLayout?: DashboardLayoutConfig;
  onLayoutChange?: (layout: DashboardLayoutConfig, scopeKey?: string) => void;
}

function getBrowserStorage(override?: StorageLike | null): StorageLike | null {
  if (override !== undefined) return override;
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function statusBadgeTone(status: DashboardCardStatus): string {
  switch (status) {
    case 'live':
      return 'is-live';
    case 'replay':
      return 'is-replay';
    case 'stale':
      return 'is-stale';
    case 'disconnected':
    case 'channel_error':
    case 'channel_disconnected':
      return 'is-error';
    default:
      return '';
  }
}

function getMonoNow(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

export const LiveSignalDashboard: React.FC<LiveSignalDashboardProps> = ({
  signalBuffersRef,
  activeSignalsTrackerRef,
  availableSignals,
  activeWindowSeconds = ACTIVE_SIGNAL_WINDOW_SECONDS,
  bufferSessionEpoch = 0,
  projectEpoch = 0,
  channels,
  dbcDetails,
  derivedSignals = [],
  status,
  wsConnected,
  limitStates = {},
  onPlotSignal,
  storage: storageProp,
  initialLayout,
  onLayoutChange,
}) => {
  const storage = useMemo(() => getBrowserStorage(storageProp), [storageProp]);
  const scope = useMemo(
    () => computeDashboardScope(channels, dbcDetails),
    [channels, dbcDetails]
  );
  const scopeReady = Object.keys(channels).length > 0;

  const [layout, setLayout] = useState<DashboardLayoutConfig>(() => {
    if (initialLayout) return initialLayout;
    if (scopeReady) {
      return loadScopedDashboardLayout(storage, scope).layout;
    }
    return createEmptyDashboardLayout();
  });

  const [pickerOpen, setPickerOpen] = useState<boolean>(() => layout.cards.length === 0);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [channelFilter, setChannelFilter] = useState<string>('ALL');
  const [activeOnly, setActiveOnly] = useState<boolean>(false);
  const [undoCards, setUndoCards] = useState<DashboardCardConfig[] | null>(null);

  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState<string>('');
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const skipBlurCommitRef = useRef<boolean>(false);
  const pickerToggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const pickerSearchRef = useRef<HTMLInputElement | null>(null);

  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);

  const hydratedRef = useRef<boolean>(Boolean(initialLayout) || scopeReady);
  const lastScopeKeyRef = useRef<string>(scope.storageKey);
  const lastProjectEpochRef = useRef<number>(projectEpoch);
  const lastLiveMonoMsRef = useRef<Map<string, number>>(new Map());

  // Hydrate or switch scoped layout cleanly on initial load, project change, or scope switch
  useEffect(() => {
    if (!scopeReady) return;

    const projectChanged = lastProjectEpochRef.current !== projectEpoch;
    const scopeChanged = lastScopeKeyRef.current !== scope.storageKey;

    if (!hydratedRef.current || projectChanged) {
      hydratedRef.current = true;
      lastProjectEpochRef.current = projectEpoch;
      lastScopeKeyRef.current = scope.storageKey;
      lastLiveMonoMsRef.current.clear();
      setUndoCards(null);
      setEditingKey(null);
      const { layout: loaded } = loadScopedDashboardLayout(storage, scope);
      setLayout(loaded);
      setPickerOpen(loaded.cards.length === 0);
      onLayoutChange?.(loaded, scope.storageKey);
      return;
    }

    if (scopeChanged) {
      lastScopeKeyRef.current = scope.storageKey;
      const { layout: loaded, found } = loadScopedDashboardLayout(storage, scope);
      if (found) {
        setLayout(loaded);
        setPickerOpen(loaded.cards.length === 0);
        onLayoutChange?.(loaded, scope.storageKey);
      } else if (layout.cards.length > 0) {
        // User added/edited a DBC within the same project session; keep active cards and save into the new scope.
        saveScopedDashboardLayout(storage, scope, layout);
        onLayoutChange?.(layout, scope.storageKey);
      } else {
        onLayoutChange?.(layout, scope.storageKey);
      }
    }
  }, [scopeReady, scope, projectEpoch, storage, layout, onLayoutChange]);

  // Clear transient live-seen memory on buffer clear, stop, disconnect, or project change
  useEffect(() => {
    lastLiveMonoMsRef.current.clear();
  }, [bufferSessionEpoch, projectEpoch]);

  useEffect(() => {
    if (!wsConnected || (!status.running && !status.replaying)) {
      lastLiveMonoMsRef.current.clear();
    }
  }, [wsConnected, status.running, status.replaying]);

  // Focus inline rename input when entering edit mode
  useEffect(() => {
    if (editingKey && renameInputRef.current) {
      renameInputRef.current.focus();
      renameInputRef.current.select();
    }
  }, [editingKey]);

  const commitLayout = useCallback(
    (updater: (prev: DashboardLayoutConfig) => DashboardLayoutConfig) => {
      setLayout((prev) => {
        const next = updater(prev);
        if (next === prev) return prev;
        if (scopeReady || storageProp) {
          saveScopedDashboardLayout(storage, scope, next);
        }
        onLayoutChange?.(next, scope.storageKey);
        return next;
      });
    },
    [scope, scopeReady, storage, storageProp, onLayoutChange]
  );

  const { items: catalogItems, dbcBoundsByKey } = useMemo(
    () =>
      buildDashboardSignalCatalog({
        activeSignals: availableSignals,
        channels,
        dbcDetails,
        derivedSignals,
      }),
    [availableSignals, channels, dbcDetails, derivedSignals]
  );

  const derivedByKey = useMemo(() => {
    const map = new Map<string, DerivedSignalDefinition>();
    for (const def of derivedSignals) {
      map.set(def.key, def);
    }
    return map;
  }, [derivedSignals]);

  const catalogChannels = useMemo(() => {
    const set = new Set<string>();
    for (const item of catalogItems) {
      set.add(item.channel);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }, [catalogItems]);

  const filteredCatalog = useMemo(
    () =>
      filterDashboardCatalog(catalogItems, {
        query: searchQuery,
        channel: channelFilter,
        activeOnly,
      }),
    [catalogItems, searchQuery, channelFilter, activeOnly]
  );

  const selectedKeySet = useMemo(
    () => new Set(layout.cards.map((c) => c.key)),
    [layout.cards]
  );

  const staleAfterMs = Math.max(1000, activeWindowSeconds * 1000);

  const computeCurrentReadings = useCallback((): DashboardCardReading[] => {
    const nowMonoMs = getMonoNow();
    const next = evaluateDashboardReadings(layout.cards, {
      signalBuffers: signalBuffersRef.current,
      activeTracker: activeSignalsTrackerRef.current,
      lastLiveMonoMsByKey: lastLiveMonoMsRef.current,
      channels,
      status,
      wsConnected,
      nowMonoMs,
      staleAfterMs,
      derivedByKey,
      dbcBoundsByKey,
      limitStates,
    });
    for (const reading of next) {
      if (reading.isLive) {
        const activeEntry = activeSignalsTrackerRef.current.get(reading.key);
        if (activeEntry) {
          lastLiveMonoMsRef.current.set(reading.key, activeEntry.lastSeenMonoMs);
        } else {
          lastLiveMonoMsRef.current.set(reading.key, nowMonoMs);
        }
      }
    }
    return next;
  }, [
    layout.cards,
    signalBuffersRef,
    activeSignalsTrackerRef,
    channels,
    status,
    wsConnected,
    staleAfterMs,
    derivedByKey,
    dbcBoundsByKey,
    limitStates,
  ]);

  const [readings, setReadings] = useState<DashboardCardReading[]>(() => computeCurrentReadings());

  // Sync readings immediately when structural inputs, connection, or session state change
  useEffect(() => {
    const next = computeCurrentReadings();
    setReadings((prev) => (areDashboardReadingsEqual(prev, next) ? prev : next));
  }, [computeCurrentReadings, bufferSessionEpoch, projectEpoch, availableSignals]);

  // Bounded 8 Hz UI refresh loop ONLY while streaming/replaying with cards on screen
  useEffect(() => {
    const streaming = (status.running || status.replaying) && wsConnected;
    if (!streaming || layout.cards.length === 0) return;
    const timer = window.setInterval(() => {
      const next = computeCurrentReadings();
      setReadings((prev) => (areDashboardReadingsEqual(prev, next) ? prev : next));
    }, DASHBOARD_REFRESH_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [status.running, status.replaying, wsConnected, layout.cards.length, computeCurrentReadings]);

  const readingByKey = useMemo(() => {
    const map = new Map<string, DashboardCardReading>();
    for (const r of readings) {
      map.set(r.key, r);
    }
    return map;
  }, [readings]);

  // Summary counts for toolbar
  const summary = useMemo(() => {
    let live = 0;
    let stale = 0;
    let issues = 0;
    for (const r of readings) {
      if (r.isLive) live += 1;
      else if (r.status === 'stale') stale += 1;
      else if (
        r.status === 'disconnected' ||
        r.status === 'channel_error' ||
        r.status === 'channel_disconnected'
      ) {
        issues += 1;
      }
    }
    return { total: layout.cards.length, live, stale, issues };
  }, [readings, layout.cards.length]);

  const handleToggleCatalogItem = useCallback(
    (item: DashboardCatalogItem) => {
      setUndoCards(null);
      commitLayout((prev) => {
        const exists = prev.cards.some((c) => c.key === item.key);
        const cards = exists
          ? removeDashboardCard(prev.cards, item.key)
          : addDashboardCard(prev.cards, {
              key: item.key,
              channel: item.channel,
              message: item.message,
              signal: item.signal,
              unit: item.unit,
            });
        return { ...prev, cards };
      });
    },
    [commitLayout]
  );

  const handleRemoveCard = useCallback(
    (key: string) => {
      setUndoCards(null);
      if (editingKey === key) setEditingKey(null);
      commitLayout((prev) => ({
        ...prev,
        cards: removeDashboardCard(prev.cards, key),
      }));
    },
    [commitLayout, editingKey]
  );

  const handleMoveCard = useCallback(
    (key: string, delta: -1 | 1) => {
      commitLayout((prev) => ({
        ...prev,
        cards: moveDashboardCardByKey(prev.cards, key, delta),
      }));
    },
    [commitLayout]
  );

  const handleDropOnCard = useCallback(
    (targetKey: string) => {
      if (!draggingKey || draggingKey === targetKey) {
        setDraggingKey(null);
        setDragOverKey(null);
        return;
      }
      commitLayout((prev) => {
        const fromIdx = prev.cards.findIndex((c) => c.key === draggingKey);
        const toIdx = prev.cards.findIndex((c) => c.key === targetKey);
        if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return prev;
        return {
          ...prev,
          cards: reorderDashboardCards(prev.cards, fromIdx, toIdx),
        };
      });
      setDraggingKey(null);
      setDragOverKey(null);
    },
    [draggingKey, commitLayout]
  );

  const handleStartRename = useCallback((card: DashboardCardConfig) => {
    skipBlurCommitRef.current = false;
    setEditingKey(card.key);
    setEditingDraft(getCardDisplayLabel(card));
  }, []);

  const handleCommitRename = useCallback(
    (key: string, draft: string) => {
      setEditingKey(null);
      commitLayout((prev) => ({
        ...prev,
        cards: renameDashboardCard(prev.cards, key, draft),
      }));
    },
    [commitLayout]
  );

  const handleCancelRename = useCallback((key: string) => {
    skipBlurCommitRef.current = true;
    setEditingKey(null);
    window.setTimeout(() => {
      document.getElementById(`btn-lsd-rename-${key}`)?.focus();
    }, 0);
  }, []);

  const handleChangeDensity = useCallback(
    (density: DashboardDensity) => {
      commitLayout((prev) => (prev.density === density ? prev : { ...prev, density }));
    },
    [commitLayout]
  );

  const handleClearLayout = useCallback(() => {
    if (layout.cards.length === 0) return;
    setUndoCards(layout.cards);
    setEditingKey(null);
    commitLayout((prev) => ({ ...prev, cards: [] }));
  }, [layout.cards, commitLayout]);

  const handleUndoClear = useCallback(() => {
    if (!undoCards || undoCards.length === 0) return;
    const restore = undoCards;
    setUndoCards(null);
    commitLayout((prev) => ({ ...prev, cards: restore }));
  }, [undoCards, commitLayout]);

  const handleQuickAddTopSignals = useCallback(() => {
    const candidates = catalogItems.slice(0, 6);
    if (candidates.length === 0) return;
    setUndoCards(null);
    commitLayout((prev) => {
      let cards = prev.cards;
      for (const item of candidates) {
        cards = addDashboardCard(cards, {
          key: item.key,
          channel: item.channel,
          message: item.message,
          signal: item.signal,
          unit: item.unit,
        });
      }
      return { ...prev, cards };
    });
  }, [catalogItems, commitLayout]);

  const hasActiveFilters = Boolean(searchQuery.trim() || channelFilter !== 'ALL' || activeOnly);
  const canAddMore = layout.cards.length < MAX_DASHBOARD_CARDS;

  return (
    <section
      id="live-signal-dashboard"
      className="lsd-root"
      aria-label="Live Signal Dashboard"
    >
      {/* Toolbar */}
      <div className="lsd-toolbar">
        <div className="lsd-toolbar-left">
          <div className="lsd-summary-chips" aria-live="polite">
            <span id="lsd-card-count-pill" className="lsd-pill mono">
              {summary.total} {summary.total === 1 ? 'card' : 'cards'}
            </span>
            {summary.live > 0 && (
              <span className="lsd-pill is-live mono">● {summary.live} live</span>
            )}
            {summary.stale > 0 && (
              <span className="lsd-pill is-stale mono">◐ {summary.stale} stale</span>
            )}
            {!wsConnected ? (
              <span className="lsd-pill is-error mono">✕ Disconnected</span>
            ) : !status.running && !status.replaying ? (
              <span className="lsd-pill mono">■ Stopped</span>
            ) : !status.running && status.replaying ? (
              <span className="lsd-pill is-replay mono">▶ Replay</span>
            ) : null}
          </div>
        </div>

        <div className="lsd-toolbar-right">
          <div className="lsd-density-group" role="group" aria-label="Card density">
            <button
              id="btn-lsd-density-standard"
              type="button"
              className={`lsd-density-btn ${layout.density === 'standard' ? 'is-active' : ''}`}
              aria-pressed={layout.density === 'standard'}
              onClick={() => handleChangeDensity('standard')}
            >
              Standard
            </button>
            <button
              id="btn-lsd-density-compact"
              type="button"
              className={`lsd-density-btn ${layout.density === 'compact' ? 'is-active' : ''}`}
              aria-pressed={layout.density === 'compact'}
              onClick={() => handleChangeDensity('compact')}
            >
              Compact
            </button>
          </div>

          <button
            ref={pickerToggleBtnRef}
            id="btn-lsd-toggle-picker"
            type="button"
            className={`btn btn-xs ${pickerOpen ? 'btn-active' : 'btn-primary'}`}
            aria-expanded={pickerOpen}
            aria-controls="dashboard-signal-picker"
            onClick={() => {
              setPickerOpen((open) => {
                const next = !open;
                if (next) {
                  window.setTimeout(() => pickerSearchRef.current?.focus(), 40);
                }
                return next;
              });
            }}
          >
            <IconPlus size={12} />
            <span>{pickerOpen ? 'Hide Catalog' : 'Add Signals'}</span>
          </button>

          {layout.cards.length > 0 && (
            <button
              id="btn-lsd-clear-layout"
              type="button"
              className="btn btn-xs"
              onClick={handleClearLayout}
              title="Remove all cards from this dashboard layout"
            >
              <IconTrash size={12} />
              <span>Clear</span>
            </button>
          )}
        </div>
      </div>

      {/* Connection / Session Notice Banner */}
      {!wsConnected && (
        <div id="lsd-disconnected-banner" role="status" className="notice-banner notice-banner-error lsd-banner">
          <span>
            <strong>✕ Stream disconnected:</strong> Live updates are paused while reconnecting to the engine. Card values are withheld until fresh frames resume.
          </span>
        </div>
      )}

      {wsConnected && !status.running && !status.replaying && layout.cards.length > 0 && (
        <div id="lsd-stopped-banner" role="status" className="notice-banner lsd-banner">
          <span>
            <strong>■ Measurement stopped:</strong> Start measurement or replay a log to stream live values. Your dashboard layout is preserved.
          </span>
        </div>
      )}

      {undoCards && undoCards.length > 0 && (
        <div id="lsd-undo-banner" role="status" className="notice-banner notice-banner-warn lsd-banner">
          <span>
            Cleared {undoCards.length} dashboard {undoCards.length === 1 ? 'card' : 'cards'}.
          </span>
          <div style={{ display: 'flex', gap: '6px' }}>
            <button
              id="btn-lsd-undo-clear"
              type="button"
              className="btn btn-xs btn-primary"
              onClick={handleUndoClear}
            >
              Undo Clear
            </button>
            <button
              type="button"
              className="btn btn-xs"
              aria-label="Dismiss undo notice"
              onClick={() => setUndoCards(null)}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Main Split Area: Optional Signal Picker + Responsive Card Grid */}
      <div className="lsd-body">
        {pickerOpen && (
          <aside
            id="dashboard-signal-picker"
            className="lsd-picker"
            aria-label="Signal Catalog Picker"
          >
            <div className="lsd-picker-header">
              <h2 className="lsd-picker-title">
                Signal Catalog ({filteredCatalog.length})
              </h2>
              <button
                type="button"
                className="lsd-card-btn"
                aria-label="Close signal catalog"
                title="Close signal catalog"
                onClick={() => {
                  setPickerOpen(false);
                  window.setTimeout(() => pickerToggleBtnRef.current?.focus(), 0);
                }}
              >
                <IconX size={13} />
              </button>
            </div>

            <div className="lsd-picker-controls">
              <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                <span
                  style={{
                    position: 'absolute',
                    left: 8,
                    color: 'var(--text-muted)',
                    display: 'inline-flex',
                    pointerEvents: 'none',
                  }}
                >
                  <IconSearch size={13} />
                </span>
                <input
                  ref={pickerSearchRef}
                  id="inp-lsd-catalog-search"
                  type="search"
                  className="input"
                  style={{ width: '100%', paddingLeft: 28 }}
                  placeholder="Filter signals, messages..."
                  aria-label="Filter available signals"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      if (searchQuery) {
                        setSearchQuery('');
                      } else {
                        setPickerOpen(false);
                        window.setTimeout(() => pickerToggleBtnRef.current?.focus(), 0);
                      }
                    }
                  }}
                />
              </div>

              <div className="lsd-picker-filters">
                <select
                  id="sel-lsd-channel-filter"
                  className="select"
                  aria-label="Filter catalog by channel"
                  value={channelFilter}
                  onChange={(e) => setChannelFilter(e.target.value)}
                >
                  <option value="ALL">All channels</option>
                  {catalogChannels.map((ch) => (
                    <option key={ch} value={ch}>
                      {ch}
                    </option>
                  ))}
                </select>

                <button
                  id="btn-lsd-active-only"
                  type="button"
                  className={`btn btn-xs ${activeOnly ? 'btn-active' : ''}`}
                  aria-pressed={activeOnly}
                  onClick={() => setActiveOnly((v) => !v)}
                  title="Show only signals actively arriving in the current window"
                >
                  Live only
                </button>
              </div>
            </div>

            <div className="lsd-picker-list" role="list" aria-label="Available signals">
              {filteredCatalog.length === 0 ? (
                <div className="lsd-picker-empty">
                  {catalogItems.length === 0 ? (
                    <span>
                      No signals in catalog yet. Load a DBC file or start measurement to discover signals.
                    </span>
                  ) : activeOnly && availableSignals.length === 0 ? (
                    <>
                      <span>No live signals arriving right now.</span>
                      <button
                        type="button"
                        className="btn btn-xs"
                        onClick={() => setActiveOnly(false)}
                      >
                        Show All Catalog
                      </button>
                    </>
                  ) : (
                    <>
                      <span>No signals match the active filters.</span>
                      {hasActiveFilters && (
                        <button
                          type="button"
                          className="btn btn-xs"
                          onClick={() => {
                            setSearchQuery('');
                            setChannelFilter('ALL');
                            setActiveOnly(false);
                          }}
                        >
                          Reset Filters
                        </button>
                      )}
                    </>
                  )}
                </div>
              ) : (
                filteredCatalog.map((item) => {
                  const selected = selectedKeySet.has(item.key);
                  const disabledAdd = !selected && !canAddMore;
                  return (
                    <div
                      key={item.key}
                      role="listitem"
                      className={`lsd-picker-item ${selected ? 'is-selected' : ''}`}
                    >
                      <div className="lsd-picker-meta">
                        <div className="lsd-picker-sig-row">
                          <span className="lsd-picker-sig-name" title={item.key}>
                            {item.signal}
                          </span>
                          {item.unit && (
                            <span className="lsd-picker-unit mono">{item.unit}</span>
                          )}
                        </div>
                        <div className="lsd-picker-source">
                          <span
                            className={`lsd-channel-badge mono ${
                              item.source === 'derived' ? 'is-derived' : ''
                            }`}
                          >
                            {item.channel}
                          </span>
                          <span className="lsd-picker-msg" title={item.message}>
                            {item.message}
                          </span>
                          {item.isActive && (
                            <span className="lsd-picker-live-tag mono">● Live</span>
                          )}
                        </div>
                      </div>

                      <button
                        type="button"
                        className={`btn btn-xs ${selected ? 'btn-active' : ''}`}
                        aria-pressed={selected}
                        aria-label={
                          selected
                            ? `Remove ${item.channel} ${item.signal} from dashboard`
                            : `Add ${item.channel} ${item.signal} to dashboard`
                        }
                        disabled={disabledAdd}
                        title={
                          disabledAdd
                            ? `Maximum of ${MAX_DASHBOARD_CARDS} cards reached`
                            : selected
                            ? 'Remove from dashboard'
                            : 'Add to dashboard'
                        }
                        onClick={() => handleToggleCatalogItem(item)}
                      >
                        {selected ? '✓ Added' : '+ Add'}
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </aside>
        )}

        {/* Cards Stage */}
        <div className="lsd-stage">
          {layout.cards.length === 0 ? (
            <div id="lsd-empty-state" className="lsd-empty-stage">
              <h2 className="lsd-empty-title">Build Your Live Signal Dashboard</h2>
              <p className="lsd-empty-desc">
                Select decoded CAN, J1939, or derived signals to monitor live numeric values, units, and bus freshness in a customizable card grid. Card order and labels are saved per workspace; live values are never persisted.
              </p>
              <div className="lsd-empty-actions">
                {catalogItems.length > 0 && (
                  <button
                    id="btn-lsd-quick-add"
                    type="button"
                    className="btn btn-primary"
                    onClick={handleQuickAddTopSignals}
                  >
                    <IconPlus size={13} />
                    <span>
                      Add Top {Math.min(6, catalogItems.length)}{' '}
                      {availableSignals.length > 0 ? 'Live' : 'Catalog'} Signals
                    </span>
                  </button>
                )}
                {!pickerOpen && (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setPickerOpen(true)}
                  >
                    Open Signal Catalog
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div
              id="lsd-card-grid"
              className={`lsd-grid ${layout.density === 'compact' ? 'is-compact' : ''}`}
              role="list"
              aria-label="Dashboard signal cards"
            >
              {layout.cards.map((card, index) => {
                const reading = readingByKey.get(card.key);
                const statusKind: DashboardCardStatus = reading?.status ?? 'missing';
                const displayLabel = getCardDisplayLabel(card);
                const isEditing = editingKey === card.key;
                const isDerived = card.channel === 'MATH';
                const sparkPoints =
                  reading && reading.isLive && reading.sparkline.length >= 2
                    ? buildSparklinePolyline(reading.sparkline)
                    : '';
                const unit = reading?.unit ?? card.unit;
                const formattedValue = reading?.formattedValue ?? '—';
                const statusSymbol = reading?.statusSymbol ?? '○';
                const statusLabel = reading?.statusLabel ?? 'WAITING';
                const detailText = reading?.detailText ?? 'Waiting for frames';

                return (
                  <article
                    key={card.key}
                    role="listitem"
                    data-card-key={card.key}
                    data-card-status={statusKind}
                    draggable={!isEditing}
                    className={`lsd-card is-${statusKind} ${
                      reading?.limitBreached ? 'is-limit-breached' : ''
                    } ${draggingKey === card.key ? 'is-dragging' : ''} ${
                      dragOverKey === card.key && draggingKey !== card.key ? 'is-drag-over' : ''
                    }`}
                    onDragStart={(e) => {
                      setDraggingKey(card.key);
                      e.dataTransfer.effectAllowed = 'move';
                      try {
                        e.dataTransfer.setData('text/plain', card.key);
                      } catch {
                        // ignore drag data errors
                      }
                    }}
                    onDragOver={(e) => {
                      if (!draggingKey || draggingKey === card.key) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = 'move';
                      if (dragOverKey !== card.key) setDragOverKey(card.key);
                    }}
                    onDragLeave={() => {
                      if (dragOverKey === card.key) setDragOverKey(null);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      handleDropOnCard(card.key);
                    }}
                    onDragEnd={() => {
                      setDraggingKey(null);
                      setDragOverKey(null);
                    }}
                  >
                    {/* Header: Channel + Message Identity + Keyboard Reorder / Remove Controls */}
                    <div className="lsd-card-head">
                      <div className="lsd-card-source" title={card.key}>
                        <span
                          className={`lsd-channel-badge mono ${isDerived ? 'is-derived' : ''}`}
                        >
                          {card.channel}
                        </span>
                        <span className="lsd-message-name mono">{card.message}</span>
                      </div>

                      <div className="lsd-card-actions" role="group" aria-label={`Controls for ${displayLabel}`}>
                        <button
                          id={`btn-lsd-rename-${card.key}`}
                          type="button"
                          className="lsd-card-btn"
                          aria-label={`Rename ${displayLabel}`}
                          title="Edit display label"
                          onClick={() => handleStartRename(card)}
                        >
                          <IconEdit size={11} />
                        </button>
                        <button
                          type="button"
                          className="lsd-card-btn"
                          disabled={index === 0}
                          aria-label={`Move ${displayLabel} earlier`}
                          title="Move earlier"
                          onClick={() => handleMoveCard(card.key, -1)}
                        >
                          <IconArrowLeft size={11} />
                        </button>
                        <button
                          type="button"
                          className="lsd-card-btn"
                          disabled={index === layout.cards.length - 1}
                          aria-label={`Move ${displayLabel} later`}
                          title="Move later"
                          onClick={() => handleMoveCard(card.key, 1)}
                        >
                          <IconArrowRight size={11} />
                        </button>
                        {onPlotSignal && (
                          <button
                            type="button"
                            className="lsd-card-btn"
                            aria-label={`Plot ${displayLabel} in Graphics`}
                            title="Open in Graphics Plotter"
                            onClick={() =>
                              onPlotSignal(card.key, unit, `${card.channel} · ${displayLabel}`)
                            }
                          >
                            <IconActivity size={11} />
                          </button>
                        )}
                        <button
                          type="button"
                          className="lsd-card-btn is-remove"
                          aria-label={`Remove ${displayLabel}`}
                          title="Remove card"
                          onClick={() => handleRemoveCard(card.key)}
                        >
                          <IconX size={11} />
                        </button>
                      </div>
                    </div>

                    {/* Signal Display Label (with inline rename support) */}
                    <div className="lsd-card-label-row">
                      {isEditing ? (
                        <input
                          ref={renameInputRef}
                          type="text"
                          maxLength={MAX_CARD_LABEL_LENGTH}
                          className="lsd-rename-input"
                          aria-label={`Custom label for ${card.signal}`}
                          value={editingDraft}
                          onChange={(e) => setEditingDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              e.stopPropagation();
                              skipBlurCommitRef.current = true;
                              handleCommitRename(card.key, editingDraft);
                              window.setTimeout(() => {
                                document.getElementById(`btn-lsd-rename-${card.key}`)?.focus();
                              }, 0);
                            } else if (e.key === 'Escape') {
                              e.preventDefault();
                              e.stopPropagation();
                              handleCancelRename(card.key);
                            }
                          }}
                          onBlur={() => {
                            if (skipBlurCommitRef.current) {
                              skipBlurCommitRef.current = false;
                              return;
                            }
                            handleCommitRename(card.key, editingDraft);
                          }}
                        />
                      ) : (
                        <>
                          <h3
                            className="lsd-card-label"
                            title={`${displayLabel} (${card.key})`}
                            onDoubleClick={() => handleStartRename(card)}
                          >
                            {displayLabel}
                          </h3>
                          {card.customLabel && (
                            <span className="lsd-card-original-sig mono" title={card.key}>
                              {card.signal}
                            </span>
                          )}
                        </>
                      )}
                    </div>

                    {/* Numeric Value + Aligned Unit */}
                    <div className="lsd-value-row">
                      <div
                        className="lsd-value-main"
                        aria-label={`${displayLabel}: ${
                          statusKind === 'stale' ? 'stale ' : ''
                        }${formattedValue}${unit ? ` ${unit}` : ''} (${statusLabel})`}
                      >
                        <span className="lsd-value mono" title={formattedValue}>
                          {formattedValue}
                        </span>
                        {unit && <span className="lsd-unit mono">{unit}</span>}
                      </div>

                      {reading?.limitBreached && (
                        <span className="lsd-limit-badge" title="Signal limit alarm active">
                          ⚠ {reading.limitDirection === 'high' ? 'HIGH' : 'LOW'}
                        </span>
                      )}
                    </div>

                    {/* Bounded Inline Sparkline & DBC Range Bar (Live/Replay Only) */}
                    {layout.density === 'standard' && (sparkPoints || reading?.rangePct !== null) && (
                      <div className="lsd-visual-strip" aria-hidden="true">
                        {sparkPoints && (
                          <svg
                            className="lsd-sparkline"
                            viewBox="0 0 120 24"
                            preserveAspectRatio="none"
                          >
                            <polyline points={sparkPoints} />
                          </svg>
                        )}
                        {typeof reading?.rangePct === 'number' && (
                          <div className="lsd-range-track">
                            <div
                              className="lsd-range-fill"
                              style={{ width: `${reading.rangePct}%` }}
                            />
                          </div>
                        )}
                      </div>
                    )}

                    {/* Footer: Explicit Status Badge (Symbol + Text) + Freshness Detail */}
                    <div className="lsd-card-foot">
                      <span
                        className={`lsd-status-badge ${statusBadgeTone(statusKind)}`}
                        title={`${statusLabel} — ${detailText}`}
                      >
                        <span aria-hidden="true">{statusSymbol}</span>
                        <span>{statusLabel}</span>
                      </span>
                      <span className="lsd-detail-text mono" title={detailText}>
                        {detailText}
                      </span>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </section>
  );
};
