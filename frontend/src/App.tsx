import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, getApiBase, getWsUrl } from './api/client';
import { BusStatistics, timingAlerts, useBusStatistics, createBusStatisticsMemory } from './components/BusStatistics';
import { vssPlot } from './components/vssPlot';
import { dbcSources, mappingError, type DbcVssMapping } from './components/vssMapping';
import { VssSignalTree } from './components/VssSignalTree';
import { BusConfigPanel } from './components/BusConfigPanel';
import { CanDbStudio } from './components/CanDbStudio';
import { ScriptEditorPanel } from './components/ScriptEditorPanel';
import type { CursorMode } from './utils/cursorMode';
import type { PlotSize, YRange, YScaleMode } from './utils/plotScale';
import { createInitialScriptDraft, type ScriptDraftState } from './utils/scriptEditor';
import {
  captureClearBuffersSnapshot,
  formatClearSnapshotSummary,
  hasClearableBufferData,
  isEditableEventTarget,
  restoreClearBuffersSnapshot,
  shouldTriggerClearBuffersShortcut,
  type ClearBuffersSnapshot,
} from './utils/clearBuffersGuard';
import {
  computeDashboardScope,
  createEmptyDashboardLayout,
  saveScopedDashboardLayout,
  type DashboardLayoutConfig,
  type DashboardScopeSignature,
  type StorageLike,
} from './utils/liveSignalDashboard';
import {
  loadWorkspaceAutosave,
  reconcileAutosavedDashboardForScope,
  saveWorkspaceAutosave,
  transitionDashboardLayoutForScope,
  type FullWorkspaceState,
} from './utils/workspacePersistence';
import {
  isCompactViewportWidth,
  resolveShellPanelState,
} from './utils/responsiveLayout';
import { ConnectionLossDialog } from './components/ConnectionLossDialog';
import { Ets2TelemetryPanel } from './components/Ets2TelemetryPanel';
import { PdfReportDialog } from './components/PdfReportDialog';
import {
  GraphicsWindow,
  type PlottedSignalConfig,
  pickSignalColor,
} from './components/GraphicsWindow';
import {
  adaptGraphicsSettingsForTheme,
  DEFAULT_GRAPHICS_SETTINGS,
  loadGraphicsSettings,
  loadSignalColorOverrides,
  saveGraphicsSettings,
  saveSignalColorOverrides,
  type GraphicsDisplaySettings,
} from './components/graphicsConfig';
import {
  getDefaultTraceColumns,
  loadTraceColumns,
  saveTraceColumns,
  type TraceColumnState,
  type TraceSortDirection,
  type TraceSortField,
} from './components/traceConfig';
import {
  closeViewById,
  createGraphicsView,
  createInitialGraphicsViewCollection,
  createInitialTraceViewCollection,
  createTraceView,
  DEFAULT_GRAPHICS_VIEW_PREFIX,
  DEFAULT_TRACE_VIEW_PREFIX,
  getActiveView,
  renameViewById,
  selectViewById,
  shouldShowViewSublist,
  updateViewById,
  type GraphicsViewState,
  type TraceViewState,
  type ViewCollectionState,
} from './utils/workspaceViews';
import { type WorkspaceTab } from './components/TopToolbar';
import { RecordingReviewPanel, type RecordingReviewOpenRequest } from './components/RecordingReviewPanel';
import { computeRecordingReviewDbcSignature } from './utils/recordingReview';
import { PulseSidebar } from './components/PulseSidebar';
import { PulseHeader } from './components/PulseHeader';
import { PulseStatusRail } from './components/PulseStatusRail';
import { ResizableSplitPane } from './components/ResizableSplitPane';
import {
  loadCollapsedFlag,
  loadPulseTheme,
  RAIL_COLLAPSED_KEY,
  saveCollapsedFlag,
  savePulseTheme,
  SIDEBAR_COLLAPSED_KEY,
  type ActivityEvent,
  type ActivitySeverity,
  type PulseTheme,
} from './utils/pulseTheme';
import { ProjectControls } from './components/ProjectControls';
import { TraceWindow, type OverwriteEntry, type TraceFilters } from './components/TraceWindow';
import { TransmitReplay } from './components/TransmitReplay';
import { LiveSignalDashboard } from './components/LiveSignalDashboard';
import type {
  CanFrameRecord,
  ChannelConfig,
  DbcDetail,
  DbcSummary,
  EngineStatusSnapshot,
  HardwareInterfaceInfo,
  PlatformCapabilities,
  SignalSamplePoint,
} from './types';
import { mergeStatusWithCapabilities } from './utils/platformGuidance';
import {
  ACTIVE_SIGNAL_WINDOW_SECONDS,
  ingestActiveSignalsFromBatch,
  normalizeActiveWindowSeconds,
  pruneExpiredActiveSignals,
  snapshotActiveCatalogSignals,
  type ActiveCatalogSignal,
  type ActiveSignalTrackerEntry,
} from './utils/activeSignalCatalog';
import type { DerivedSignalDefinition } from './utils/derivedSignals';
import {
  evaluateSignalLimits,
  playWarningTone,
  type SignalLimitRule,
  type SignalLimitState,
} from './utils/signalLimits';
import {
  appendScrollFramesBuffer,
  areEngineStatusesEqual,
  hasVisibleLimitStateChanged,
  ingestFrameBatchSignals,
  MAX_SCROLL_BUFFER,
  MAX_SIGNAL_SAMPLES,
  parseStreamWsPacket,
  updateOverwriteMapBatch,
} from './utils/streamIngestion';
import { formatStreamDropNotice } from './utils/hardwareStatusUi';
import { errorText, loadInitialMetadata, type WorkspaceMetadata } from './utils/initialMetadata';

const CATALOG_LAST_SEEN_REFRESH_INTERVAL_MS = 500;
const WORKSPACE_AUTOSAVE_DEBOUNCE_MS = 250;

function getSafeLocalStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export const App: React.FC = () => {
  const [initialAutosave] = useState(() => loadWorkspaceAutosave(getSafeLocalStorage()));
  const [activeTab, setActiveTab] = useState<WorkspaceTab>(
    () => initialAutosave?.activeTab ?? 'trace'
  );
  const [busStatisticsMemory] = useState(createBusStatisticsMemory);
  const [reviewOpenRequest, setReviewOpenRequest] = useState<RecordingReviewOpenRequest | null>(null);
  const [hasVisitedRecordingReview, setHasVisitedRecordingReview] = useState(false);
  useEffect(() => {
    if (activeTab === 'recording_review') {
      setHasVisitedRecordingReview(true);
    }
  }, [activeTab]);
  const [theme, setTheme] = useState<PulseTheme>(() => loadPulseTheme());
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1440
  );
  const [wideSidebarCollapsed, setWideSidebarCollapsed] = useState<boolean>(() =>
    loadCollapsedFlag(SIDEBAR_COLLAPSED_KEY)
  );
  const [wideRailCollapsed, setWideRailCollapsed] = useState<boolean>(() =>
    loadCollapsedFlag(RAIL_COLLAPSED_KEY)
  );
  const [compactSidebarOpen, setCompactSidebarOpen] = useState<boolean>(false);
  const [compactRailOpen, setCompactRailOpen] = useState<boolean>(false);

  useEffect(() => {
    const onResize = () => {
      const nextWidth = window.innerWidth;
      setViewportWidth(nextWidth);
      if (!isCompactViewportWidth(nextWidth)) {
        setCompactSidebarOpen(false);
        setCompactRailOpen(false);
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const shellPanels = useMemo(
    () =>
      resolveShellPanelState({
        viewportWidth,
        wideSidebarCollapsed,
        wideRailCollapsed,
        compactSidebarOpen,
        compactRailOpen,
      }),
    [
      viewportWidth,
      wideSidebarCollapsed,
      wideRailCollapsed,
      compactSidebarOpen,
      compactRailOpen,
    ]
  );
  const { isCompactViewport, sidebarCollapsed, railCollapsed, sidebarOverlay, railOverlay } =
    shellPanels;

  useEffect(() => {
    if (!sidebarOverlay && !railOverlay) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setCompactSidebarOpen(false);
        setCompactRailOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [sidebarOverlay, railOverlay]);
  const [pdfReportOpen, setPdfReportOpen] = useState<boolean>(false);
  const [scriptDraft, setScriptDraft] = useState<ScriptDraftState>(() =>
    createInitialScriptDraft()
  );
  const [clearConfirmPending, setClearConfirmPending] = useState<boolean>(false);
  const [clearUndoSnapshot, setClearUndoSnapshot] = useState<ClearBuffersSnapshot | null>(null);
  const clearUndoSnapshotRef = useRef<ClearBuffersSnapshot | null>(null);
  const clearUndoTimerRef = useRef<number | null>(null);
  const [activity, setActivity] = useState<ActivityEvent[]>(() => [
    {
      id: 'init-ready',
      severity: 'info',
      message: 'MacVector workspace ready',
      timestampMs: Date.now(),
    },
  ]);
  const sidebarSearchRef = useRef<HTMLInputElement | null>(null);

  const pushActivity = useCallback((severity: ActivitySeverity, message: string) => {
    setActivity((prev) => [
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        severity,
        message,
        timestampMs: Date.now(),
      },
      ...prev,
    ].slice(0, 20));
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    savePulseTheme(theme);
  }, [theme]);

  const handleToggleTheme = useCallback(() => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  }, []);

  const handleToggleSidebar = useCallback(() => {
    if (isCompactViewport) {
      setCompactSidebarOpen((prev) => {
        const next = !prev;
        if (next) setCompactRailOpen(false);
        return next;
      });
      return;
    }
    setWideSidebarCollapsed((prev) => {
      const next = !prev;
      saveCollapsedFlag(SIDEBAR_COLLAPSED_KEY, next);
      return next;
    });
  }, [isCompactViewport]);

  const handleToggleRail = useCallback(() => {
    if (isCompactViewport) {
      setCompactRailOpen((prev) => {
        const next = !prev;
        if (next) setCompactSidebarOpen(false);
        return next;
      });
      return;
    }
    setWideRailCollapsed((prev) => {
      const next = !prev;
      saveCollapsedFlag(RAIL_COLLAPSED_KEY, next);
      return next;
    });
  }, [isCompactViewport]);
  const [status, setStatus] = useState<EngineStatusSnapshot>({
    running: false,
    recording: false,
    replaying: false,
    channels: {},
  });
  // Loaded once from GET /api/health and kept separate so coordinator status
  // snapshots (WS, /api/channels, start/stop, project load) never overwrite it.
  const [platformCapabilities, setPlatformCapabilities] = useState<
    PlatformCapabilities | undefined
  >(undefined);
  const effectiveStatus = useMemo(
    () => mergeStatusWithCapabilities(status, platformCapabilities),
    [status, platformCapabilities],
  );
  const [channels, setChannels] = useState<Record<string, ChannelConfig>>({});
  const [interfaces, setInterfaces] = useState<HardwareInterfaceInfo[]>([]);
  /** Message of the last hardware scan if it failed. `interfaces` then holds the last good scan. */
  const [hardwareScanError, setHardwareScanError] = useState<string | null>(null);
  const [vssMappings, setVssMappings] = useState<DbcVssMapping[]>(
    () => initialAutosave?.vssMappings ?? []
  );
  const [dashboardState, setDashboardState] = useState<{
    scopeKey: string | null;
    layout: DashboardLayoutConfig;
  }>(() => ({
    scopeKey: null,
    layout: createEmptyDashboardLayout(),
  }));
  const dashboardLayout = dashboardState.layout;
  const pendingAutosaveDashboardRef = useRef<{
    layout?: DashboardLayoutConfig;
    scopeKey?: string;
  } | null>(
    initialAutosave?.dashboardLayout
      ? {
          layout: initialAutosave.dashboardLayout,
          scopeKey: initialAutosave.dashboardScopeKey,
        }
      : null
  );
  const [dbcs, setDbcs] = useState<DbcSummary[]>([]);
  const [dbcDetails, setDbcDetails] = useState<Record<string, DbcDetail>>({});
  const [focusedDbcId, setFocusedDbcId] = useState<string | null>(null);
  const shortcutDbcInputRef = useRef<HTMLInputElement | null>(null);

  const [scrollFrames, setScrollFrames] = useState<CanFrameRecord[]>([]);
  const [overwriteMap, setOverwriteMap] = useState<Map<string, OverwriteEntry>>(new Map());
  const [traceViewCollection, setTraceViewCollection] = useState<
    ViewCollectionState<TraceViewState>
  >(() => {
    if (initialAutosave?.traceViews) {
      return initialAutosave.traceViews;
    }
    let savedMode: 'overwrite' | 'scroll' = 'overwrite';
    try {
      const saved = window.localStorage.getItem('macvector.traceDisplayMode');
      if (saved === 'scroll' || saved === 'overwrite') savedMode = saved;
    } catch {
      // ignore storage errors
    }
    return createInitialTraceViewCollection({
      displayMode: savedMode,
      columns: loadTraceColumns(),
    });
  });
  const activeTraceView = useMemo(
    () => getActiveView(traceViewCollection),
    [traceViewCollection]
  );
  const [projectEpoch, setProjectEpoch] = useState(0);
  const watchTrace = activeTab === 'trace' || activeTab === 'split_trace_graphics';
  const statistics = useBusStatistics(activeTab === 'statistics' ||
    (watchTrace && status.running && !status.replaying && activeTraceView.displayMode === 'overwrite'),
    status.running, projectEpoch);
  const alerts = useMemo(() => timingAlerts(statistics.snapshot.messages), [statistics.snapshot]);
  const signalBuffersRef = useRef<Map<string, SignalSamplePoint[]>>(new Map());
  const activeSignalsTrackerRef = useRef<Map<string, ActiveSignalTrackerEntry>>(new Map());
  const [activeCatalogSignals, setActiveCatalogSignals] = useState<ActiveCatalogSignal[]>([]);
  const [activeWindowSeconds, setActiveWindowSeconds] = useState<number>(() => {
    try {
      const saved = window.localStorage.getItem('macvector.activeSignalWindowSec.v1');
      if (saved) return normalizeActiveWindowSeconds(Number(saved));
    } catch {
      // ignore storage errors
    }
    return ACTIVE_SIGNAL_WINDOW_SECONDS;
  });
  const activeWindowMsRef = useRef<number>(activeWindowSeconds * 1000);
  const lastCatalogSnapshotAtMsRef = useRef<number>(0);
  const [bufferSessionEpoch, setBufferSessionEpoch] = useState<number>(0);
  const [derivedSignals, setDerivedSignals] = useState<DerivedSignalDefinition[]>(
    () => initialAutosave?.derivedSignals ?? []
  );
  const derivedSignalsRef = useRef<DerivedSignalDefinition[]>(derivedSignals);

  // Workspace-wide Signal Limit Alarms & Mute state (active across all workspace tabs and when chart is paused)
  const [limitRules, setLimitRules] = useState<Record<string, SignalLimitRule>>(() => {
    if (initialAutosave?.limitRules) {
      return initialAutosave.limitRules;
    }
    try {
      const raw = window.localStorage.getItem('macvector.signalLimitRules.v1');
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, SignalLimitRule>) : {};
    } catch {
      return {};
    }
  });
  const limitRulesRef = useRef<Record<string, SignalLimitRule>>(limitRules);
  const [alarmsMuted, setAlarmsMuted] = useState<boolean>(() => {
    if (initialAutosave && typeof initialAutosave.alarmsMuted === 'boolean') {
      return initialAutosave.alarmsMuted;
    }
    try {
      return window.localStorage.getItem('macvector.signalAlarmsMuted.v1') === 'true';
    } catch {
      return false;
    }
  });
  const alarmsMutedRef = useRef<boolean>(alarmsMuted);
  const [limitStates, setLimitStates] = useState<Record<string, SignalLimitState>>({});
  const limitStatesRef = useRef<Record<string, SignalLimitState>>({});
  const lastBeepAtMsRef = useRef<number>(0);

  const channelsRef = useRef<Record<string, ChannelConfig>>({});
  const statusRef = useRef<EngineStatusSnapshot>(status);

  useEffect(() => {
    limitRulesRef.current = limitRules;
  }, [limitRules]);

  useEffect(() => {
    alarmsMutedRef.current = alarmsMuted;
    try {
      window.localStorage.setItem('macvector.signalAlarmsMuted.v1', String(alarmsMuted));
    } catch {
      // ignore storage errors
    }
  }, [alarmsMuted]);

  const handleToggleAlarmsMuted = useCallback(() => {
    setAlarmsMuted((prev) => {
      const next = !prev;
      alarmsMutedRef.current = next;
      return next;
    });
  }, []);

  const handleUpdateLimitRule = useCallback((key: string, patch: Partial<SignalLimitRule>) => {
    setLimitRules((prev) => {
      const curr = prev[key] || { key, enabled: false, min: null, max: null };
      const updated: SignalLimitRule = { ...curr, ...patch, key };
      const next = { ...prev, [key]: updated };
      limitRulesRef.current = next;
      try {
        window.localStorage.setItem('macvector.signalLimitRules.v1', JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      // Immediately re-evaluate against current latest buffered value so invalid/disabled edits clear breaches right away
      const latestMap = new Map<string, number | null>();
      for (const k of Object.keys(next)) {
        const pts = signalBuffersRef.current.get(k);
        latestMap.set(k, pts && pts.length > 0 ? pts[pts.length - 1].v : null);
      }
      const evalRes = evaluateSignalLimits({
        rules: next,
        latestValues: latestMap,
        prevStates: limitStatesRef.current,
        nowMs: Date.now(),
        muted: alarmsMutedRef.current,
        lastBeepAtMs: lastBeepAtMsRef.current,
      });
      limitStatesRef.current = evalRes.states;
      lastBeepAtMsRef.current = evalRes.nextLastBeepAtMs;
      setLimitStates(evalRes.states);
      if (evalRes.shouldPlaySound) {
        playWarningTone();
      }
      return next;
    });
  }, []);

  // Expire elapsed transient limit notices cleanly even when traffic pauses
  useEffect(() => {
    const timer = window.setInterval(() => {
      const states = limitStatesRef.current;
      const nowMs = Date.now();
      const hasExpiredTransient = Object.values(states).some(
        (s) =>
          s.transientBreach &&
          typeof s.transientUntilMs === 'number' &&
          nowMs >= s.transientUntilMs
      );
      if (!hasExpiredTransient) return;
      const evalRes = evaluateSignalLimits({
        rules: limitRulesRef.current,
        prevStates: states,
        nowMs,
        muted: alarmsMutedRef.current,
        lastBeepAtMs: lastBeepAtMsRef.current,
      });
      limitStatesRef.current = evalRes.states;
      setLimitStates(evalRes.states);
    }, 500);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    activeWindowMsRef.current = activeWindowSeconds * 1000;
    try {
      window.localStorage.setItem('macvector.activeSignalWindowSec.v1', String(activeWindowSeconds));
    } catch {
      // ignore storage errors
    }
    const nowMonoMs = performance.now();
    pruneExpiredActiveSignals(activeSignalsTrackerRef.current, nowMonoMs, activeWindowMsRef.current);
    setActiveCatalogSignals(
      snapshotActiveCatalogSignals(
        activeSignalsTrackerRef.current,
        nowMonoMs,
        activeWindowMsRef.current
      )
    );
  }, [activeWindowSeconds]);

  useEffect(() => {
    derivedSignalsRef.current = derivedSignals;
  }, [derivedSignals]);

  const handleUpsertDerivedSignal = useCallback((def: DerivedSignalDefinition) => {
    setDerivedSignals((prev) => {
      const exists = prev.some((d) => d.id === def.id);
      const next = exists ? prev.map((d) => (d.id === def.id ? def : d)) : [...prev, def];
      derivedSignalsRef.current = next;
      return next;
    });
  }, []);

  const handleRemoveDerivedSignal = useCallback((id: string) => {
    setDerivedSignals((prev) => {
      const next = prev.filter((d) => d.id !== id);
      derivedSignalsRef.current = next;
      return next;
    });
  }, []);

  useEffect(() => {
    channelsRef.current = channels;
  }, [channels]);

  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  const clearActiveSignalCatalog = useCallback(() => {
    const hadAny = activeSignalsTrackerRef.current.size > 0;
    activeSignalsTrackerRef.current.clear();
    if (hadAny) {
      setActiveCatalogSignals([]);
    } else {
      setActiveCatalogSignals((prev) => (prev.length === 0 ? prev : []));
    }
  }, []);

  const signalColorOverridesRef = useRef<Record<string, string>>(loadSignalColorOverrides());

  const [graphicsViewCollection, setGraphicsViewCollection] = useState<
    ViewCollectionState<GraphicsViewState>
  >(() => {
    if (initialAutosave?.graphicsViews) {
      const initialTheme = loadPulseTheme();
      return {
        ...initialAutosave.graphicsViews,
        views: initialAutosave.graphicsViews.views.map((view) => ({
          ...view,
          settings: adaptGraphicsSettingsForTheme(view.settings, initialTheme),
        })),
      };
    }
    const savedColors = signalColorOverridesRef.current;
    return createInitialGraphicsViewCollection({
      initialSignals: [
        {
          key: 'CAN1.Inverter_Status.MotorRPM',
          label: 'CAN1 · MotorRPM',
          unit: 'rpm',
          color: savedColors['CAN1.Inverter_Status.MotorRPM'] || pickSignalColor(0),
          axis: 'Y1',
          pane: 1,
          visible: true,
        },
        {
          key: 'CAN2.EEC1.EngineSpeed',
          label: 'CAN2 · EngineSpeed',
          unit: 'rpm',
          color: savedColors['CAN2.EEC1.EngineSpeed'] || pickSignalColor(1),
          axis: 'Y2',
          pane: 2,
          visible: true,
        },
      ],
      settings: adaptGraphicsSettingsForTheme(loadGraphicsSettings(), loadPulseTheme()),
      timeWindowSec: 15,
    });
  });

  const activeGraphicsView = useMemo(
    () => getActiveView(graphicsViewCollection),
    [graphicsViewCollection]
  );

  // Adapt untouched default oscilloscope colors across all plot views on theme switch
  useEffect(() => {
    setGraphicsViewCollection((prev) => {
      let changed = false;
      const views = prev.views.map((view) => {
        const adapted = adaptGraphicsSettingsForTheme(view.settings, theme);
        if (adapted === view.settings) return view;
        changed = true;
        return { ...view, settings: adapted };
      });
      return changed ? { ...prev, views } : prev;
    });
  }, [theme]);

  const plottedSignals = activeGraphicsView.selectedSignals;

  const plottedSignalKeys = useMemo(
    () => new Set(plottedSignals.map((s) => s.key)),
    [plottedSignals]
  );

  const allPlottedSignalKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const view of graphicsViewCollection.views) {
      for (const sig of view.selectedSignals) {
        keys.add(sig.key);
      }
    }
    return keys;
  }, [graphicsViewCollection.views]);

  const mappedPlots = useRef(new Map<string, ReturnType<typeof vssPlot>>());
  useEffect(() => {
    if (!mappedPlots.current.size) return;
    const sources = dbcSources(dbcDetails);
    const removed = new Set<string>();
    for (const [key, plot] of mappedPlots.current) {
      const db = sources.find(s => s.message === plot.row.dbc_message && s.signal === plot.row.dbc_signal);
      if (allPlottedSignalKeys.has(key) && vssMappings.includes(plot.row) && db &&
          channels[plot.channel]?.dbc_ids.includes(db.dbcId) &&
          !mappingError(plot.row, sources, [plot.node], [])) continue;
      mappedPlots.current.delete(key);
      signalBuffersRef.current.delete(key);
      removed.add(key);
    }
    if (removed.size) {
      setGraphicsViewCollection((prev) => ({
        ...prev,
        views: prev.views.map((view) => ({
          ...view,
          selectedSignals: view.selectedSignals.filter((s) => !removed.has(s.key)),
        })),
      }));
    }
  }, [allPlottedSignalKeys, vssMappings, dbcDetails, channels]);

  const [wsConnected, setWsConnected] = useState<boolean>(false);

  const updateActiveTraceView = useCallback((updater: (view: TraceViewState) => TraceViewState) => {
    setTraceViewCollection((prev) => updateViewById(prev, prev.activeId, updater));
  }, []);

  const updateActiveGraphicsView = useCallback(
    (updater: (view: GraphicsViewState) => GraphicsViewState) => {
      setGraphicsViewCollection((prev) => updateViewById(prev, prev.activeId, updater));
    },
    []
  );

  const setActivePlottedSignals = useCallback(
    (updater: (prev: PlottedSignalConfig[]) => PlottedSignalConfig[]) => {
      updateActiveGraphicsView((view) => ({
        ...view,
        selectedSignals: updater(view.selectedSignals),
      }));
    },
    [updateActiveGraphicsView]
  );

  const handleChangeTraceDisplayMode = useCallback((mode: 'overwrite' | 'scroll') => {
    setTraceViewCollection((prev) => {
      const isPrimary = prev.views[0]?.id === prev.activeId;
      if (isPrimary) {
        try {
          window.localStorage.setItem('macvector.traceDisplayMode', mode);
        } catch {
          // ignore storage errors
        }
      }
      return updateViewById(prev, prev.activeId, (view) => ({ ...view, displayMode: mode }));
    });
  }, []);

  const handleChangeTraceFilters = useCallback(
    (nextOrUpdater: React.SetStateAction<TraceFilters>) => {
      updateActiveTraceView((view) => ({
        ...view,
        filters:
          typeof nextOrUpdater === 'function' ? nextOrUpdater(view.filters) : nextOrUpdater,
      }));
    },
    [updateActiveTraceView]
  );

  const handleChangeTraceFilterText = useCallback(
    (text: string) => {
      updateActiveTraceView((view) => ({ ...view, filterText: text }));
    },
    [updateActiveTraceView]
  );

  const handleChangeTraceChannelFilter = useCallback(
    (channel: string) => {
      updateActiveTraceView((view) => ({ ...view, channelFilter: channel }));
    },
    [updateActiveTraceView]
  );

  const handleChangeTraceColumns = useCallback(
    (nextOrUpdater: React.SetStateAction<TraceColumnState[]>) => {
      setTraceViewCollection((prev) => {
        const isPrimary = prev.views[0]?.id === prev.activeId;
        return updateViewById(prev, prev.activeId, (view) => {
          const nextCols =
            typeof nextOrUpdater === 'function' ? nextOrUpdater(view.columns) : nextOrUpdater;
          if (isPrimary) {
            saveTraceColumns(nextCols);
          }
          return { ...view, columns: nextCols };
        });
      });
    },
    []
  );

  const handleChangeTraceSortField = useCallback(
    (nextOrUpdater: React.SetStateAction<TraceSortField>) => {
      updateActiveTraceView((view) => ({
        ...view,
        sortField:
          typeof nextOrUpdater === 'function' ? nextOrUpdater(view.sortField) : nextOrUpdater,
      }));
    },
    [updateActiveTraceView]
  );

  const handleChangeTraceSortDir = useCallback(
    (nextOrUpdater: React.SetStateAction<TraceSortDirection>) => {
      updateActiveTraceView((view) => ({
        ...view,
        sortDir:
          typeof nextOrUpdater === 'function' ? nextOrUpdater(view.sortDir) : nextOrUpdater,
      }));
    },
    [updateActiveTraceView]
  );

  const handleChangeTraceIdFormat = useCallback(
    (nextOrUpdater: React.SetStateAction<'hex' | 'dec'>) => {
      updateActiveTraceView((view) => ({
        ...view,
        idFormat:
          typeof nextOrUpdater === 'function' ? nextOrUpdater(view.idFormat) : nextOrUpdater,
      }));
    },
    [updateActiveTraceView]
  );

  const handleChangeTraceTimeFormat = useCallback(
    (nextOrUpdater: React.SetStateAction<'rel' | 'abs' | 'dt'>) => {
      updateActiveTraceView((view) => ({
        ...view,
        timeFormat:
          typeof nextOrUpdater === 'function' ? nextOrUpdater(view.timeFormat) : nextOrUpdater,
      }));
    },
    [updateActiveTraceView]
  );

  const handleChangeTraceShowAscii = useCallback(
    (nextOrUpdater: React.SetStateAction<boolean>) => {
      updateActiveTraceView((view) => ({
        ...view,
        showAscii:
          typeof nextOrUpdater === 'function' ? nextOrUpdater(view.showAscii) : nextOrUpdater,
      }));
    },
    [updateActiveTraceView]
  );

  const handleChangeGraphicsTimeWindow = useCallback(
    (nextOrUpdater: React.SetStateAction<number>) => {
      updateActiveGraphicsView((view) => ({
        ...view,
        timeWindowSec:
          typeof nextOrUpdater === 'function'
            ? nextOrUpdater(view.timeWindowSec)
            : nextOrUpdater,
      }));
    },
    [updateActiveGraphicsView]
  );

  const handleChangeGraphicsPanOffset = useCallback(
    (nextOrUpdater: React.SetStateAction<number>) => {
      updateActiveGraphicsView((view) => ({
        ...view,
        panOffsetSec:
          typeof nextOrUpdater === 'function' ? nextOrUpdater(view.panOffsetSec) : nextOrUpdater,
      }));
    },
    [updateActiveGraphicsView]
  );

  const handleChangeGraphicsPaused = useCallback(
    (nextOrUpdater: React.SetStateAction<boolean>) => {
      updateActiveGraphicsView((view) => ({
        ...view,
        paused: typeof nextOrUpdater === 'function' ? nextOrUpdater(view.paused) : nextOrUpdater,
      }));
    },
    [updateActiveGraphicsView]
  );

  const handleChangeGraphicsAutoScale = useCallback(
    (nextOrUpdater: React.SetStateAction<boolean>) => {
      updateActiveGraphicsView((view) => ({
        ...view,
        autoScale:
          typeof nextOrUpdater === 'function' ? nextOrUpdater(view.autoScale) : nextOrUpdater,
      }));
    },
    [updateActiveGraphicsView]
  );

  const handleChangeGraphicsCursorMode = useCallback(
    (cursorMode: CursorMode) => {
      updateActiveGraphicsView((view) => ({
        ...view,
        cursorMode,
        cursorsEnabled: cursorMode !== 'off',
      }));
    },
    [updateActiveGraphicsView]
  );

  const handleChangeGraphicsPlotSize = useCallback(
    (plotSize: PlotSize) => updateActiveGraphicsView((view) => ({ ...view, plotSize })),
    [updateActiveGraphicsView]
  );

  const handleChangeGraphicsYScaleMode = useCallback(
    (yScaleMode: YScaleMode) => updateActiveGraphicsView((view) => ({ ...view, yScaleMode })),
    [updateActiveGraphicsView]
  );

  const handleChangeGraphicsYRange = useCallback(
    (yRange: YRange | null) => updateActiveGraphicsView((view) => ({ ...view, yRange })),
    [updateActiveGraphicsView]
  );

  const handleChangeGraphicsCursorA = useCallback(
    (nextOrUpdater: React.SetStateAction<number>) => {
      updateActiveGraphicsView((view) => ({
        ...view,
        cursorAPct:
          typeof nextOrUpdater === 'function' ? nextOrUpdater(view.cursorAPct) : nextOrUpdater,
      }));
    },
    [updateActiveGraphicsView]
  );

  const handleChangeGraphicsCursorB = useCallback(
    (nextOrUpdater: React.SetStateAction<number>) => {
      updateActiveGraphicsView((view) => ({
        ...view,
        cursorBPct:
          typeof nextOrUpdater === 'function' ? nextOrUpdater(view.cursorBPct) : nextOrUpdater,
      }));
    },
    [updateActiveGraphicsView]
  );

  const handleChangeGraphicsDisplaySettings = useCallback((next: GraphicsDisplaySettings) => {
    setGraphicsViewCollection((prev) => {
      const isPrimary = prev.views[0]?.id === prev.activeId;
      if (isPrimary) {
        saveGraphicsSettings(next);
      }
      return updateViewById(prev, prev.activeId, (view) => ({ ...view, settings: next }));
    });
  }, []);

  const handleCreateTraceView = useCallback(() => {
    setTraceViewCollection((prev) =>
      createTraceView(prev, {
        displayMode: 'overwrite',
        columns: getDefaultTraceColumns(),
      })
    );
    setActiveTab('trace');
  }, []);

  const handleSelectTraceView = useCallback((id: string) => {
    setTraceViewCollection((prev) => selectViewById(prev, id));
    setActiveTab('trace');
  }, []);

  const handleSelectTraceViewInPlace = useCallback((id: string) => {
    setTraceViewCollection((prev) => selectViewById(prev, id));
  }, []);

  const handleRenameTraceView = useCallback((id: string, name: string) => {
    setTraceViewCollection((prev) => renameViewById(prev, id, name));
  }, []);

  const handleCloseTraceView = useCallback((id: string) => {
    setTraceViewCollection((prev) => closeViewById(prev, id));
  }, []);

  const handleCreateGraphicsView = useCallback(() => {
    setGraphicsViewCollection((prev) =>
      createGraphicsView(prev, {
        settings: adaptGraphicsSettingsForTheme(DEFAULT_GRAPHICS_SETTINGS, theme),
        timeWindowSec: 15,
      })
    );
    setActiveTab('graphics');
  }, [theme]);

  const handleSelectGraphicsView = useCallback((id: string) => {
    setGraphicsViewCollection((prev) => selectViewById(prev, id));
    setActiveTab('graphics');
  }, []);

  const handleSelectGraphicsViewInPlace = useCallback((id: string) => {
    setGraphicsViewCollection((prev) => selectViewById(prev, id));
  }, []);

  const handleRenameGraphicsView = useCallback((id: string, name: string) => {
    setGraphicsViewCollection((prev) => renameViewById(prev, id, name));
  }, []);

  const handleCloseGraphicsView = useCallback((id: string) => {
    setGraphicsViewCollection((prev) => closeViewById(prev, id));
  }, []);

  const loadPlatformCapabilities = useCallback(async (): Promise<boolean> => {
    try {
      const health = await api.getHealth();
      if (health?.platform_capabilities) {
        setPlatformCapabilities(health.platform_capabilities);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }, []);

  const refreshHardware = useCallback(async () => {
    try {
      setInterfaces(await api.getHardwareInterfaces());
      setHardwareScanError(null);
    } catch (err) {
      setHardwareScanError(errorText(err));
      throw err;
    }
  }, []);

  const applyWorkspaceMetadata = useCallback(
    ({ channels: nextChannels, status: nextStatus, dbcs: nextDbcs, dbcDetails: nextDetails }: WorkspaceMetadata) => {
      const storage = getSafeLocalStorage();
      const scope = computeDashboardScope(nextChannels, nextDetails);
      const pendingDash = pendingAutosaveDashboardRef.current;
      pendingAutosaveDashboardRef.current = null;
      const reconciledDashboard = reconcileAutosavedDashboardForScope({
        storage,
        scope,
        autosavedDashboard: pendingDash?.layout,
        autosavedDashboardScopeKey: pendingDash?.scopeKey,
      });
      setDashboardState({
        scopeKey: scope.storageKey,
        layout: reconciledDashboard,
      });
      setChannels(nextChannels);
      setStatus(nextStatus);
      setDbcs(nextDbcs);
      setDbcDetails(nextDetails);
    },
    []
  );

  useEffect(() => {
    void loadPlatformCapabilities();
    void loadInitialMetadata({ ...api, refreshHardware }, applyWorkspaceMetadata, (message) =>
      pushActivity('error', `Hardware scan failed: ${message}`)
    );
  }, [loadPlatformCapabilities, refreshHardware, applyWorkspaceMetadata, pushActivity]);

  // Retry GET /api/health during startup until platform_capabilities arrives.
  useEffect(() => {
    if (platformCapabilities) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      if (cancelled) return;
      void loadPlatformCapabilities();
    }, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [platformCapabilities, loadPlatformCapabilities]);

  // Ingest incoming frame batches into scroll ring buffer, overwrite map, and oscilloscope signal buffers
  const ingestFrames = useCallback(
    (
      incoming: CanFrameRecord[],
      packetType?: string,
      packetStats?: EngineStatusSnapshot
    ) => {
      if (!incoming.length) return;

      setScrollFrames((prev) =>
        appendScrollFramesBuffer(prev, incoming, MAX_SCROLL_BUFFER)
      );

      setOverwriteMap((prev) => updateOverwriteMapBatch(prev, incoming));

      const { validAlarmBatches } = ingestFrameBatchSignals({
        incoming,
        signalBuffers: signalBuffersRef.current,
        mappedPlots: mappedPlots.current,
        derivedSignals: derivedSignalsRef.current,
        limitRules: limitRulesRef.current,
        packetType,
        maxSignalSamples: MAX_SIGNAL_SAMPLES,
      });

      // Evaluate workspace-wide signal limit rules across EVERY valid sample in the incoming batch
      // (ignores historical snapshots, RTR, and error frames; works across all tabs and while Graphics is paused)
      if (packetType !== 'snapshot' && validAlarmBatches.size > 0) {
        const prevStates = limitStatesRef.current;
        const evalRes = evaluateSignalLimits({
          rules: limitRulesRef.current,
          sampleBatches: validAlarmBatches,
          prevStates,
          nowMs: Date.now(),
          muted: alarmsMutedRef.current,
          lastBeepAtMs: lastBeepAtMsRef.current,
        });
        limitStatesRef.current = evalRes.states;
        lastBeepAtMsRef.current = evalRes.nextLastBeepAtMs;
        if (hasVisibleLimitStateChanged(prevStates, evalRes.states)) {
          setLimitStates(evalRes.states);
        }
        if (evalRes.shouldPlaySound) {
          playWarningTone();
        }
      }

      // Track live active signals using local monotonic arrival time (ignoring historical WS snapshots
      // and unconfirmed physical TX-only submissions), refreshing copied lastSeenMonoMs at a bounded cadence.
      const arrivalMonoMs = performance.now();
      const effectiveStats = packetStats ?? statusRef.current;
      const windowMs = activeWindowMsRef.current;
      const changed = ingestActiveSignalsFromBatch(
        activeSignalsTrackerRef.current,
        incoming,
        arrivalMonoMs,
        {
          packetType,
          running: effectiveStats.running,
          replaying: effectiveStats.replaying,
          channels: channelsRef.current,
        }
      );
      const pruned = pruneExpiredActiveSignals(
        activeSignalsTrackerRef.current,
        arrivalMonoMs,
        windowMs
      );
      const dueForLastSeenRefresh =
        activeSignalsTrackerRef.current.size > 0 &&
        arrivalMonoMs - lastCatalogSnapshotAtMsRef.current >=
          CATALOG_LAST_SEEN_REFRESH_INTERVAL_MS;
      if (changed || pruned || dueForLastSeenRefresh) {
        lastCatalogSnapshotAtMsRef.current = arrivalMonoMs;
        setActiveCatalogSignals(
          snapshotActiveCatalogSignals(activeSignalsTrackerRef.current, arrivalMonoMs, windowMs)
        );
      }
    },
    []
  );

  // Periodically expire idle signals AND refresh active lastSeenMonoMs snapshots at a bounded 500ms cadence
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (activeSignalsTrackerRef.current.size === 0) return;
      const nowMonoMs = performance.now();
      const windowMs = activeWindowMsRef.current;
      pruneExpiredActiveSignals(
        activeSignalsTrackerRef.current,
        nowMonoMs,
        windowMs
      );
      lastCatalogSnapshotAtMsRef.current = nowMonoMs;
      setActiveCatalogSignals(
        snapshotActiveCatalogSignals(activeSignalsTrackerRef.current, nowMonoMs, windowMs)
      );
    }, CATALOG_LAST_SEEN_REFRESH_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, []);

  // Clear active signal catalog when measurement stops and no offline replay is running
  const prevRunningRef = useRef<boolean>(status.running);
  const prevReplayingRef = useRef<boolean>(status.replaying);
  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    const wasReplaying = prevReplayingRef.current;
    prevRunningRef.current = status.running;
    prevReplayingRef.current = status.replaying;

    if (wasRunning && !status.running && !status.replaying) {
      clearActiveSignalCatalog();
    } else if (!status.running && wasReplaying && !status.replaying) {
      clearActiveSignalCatalog();
    }
  }, [status.running, status.replaying, clearActiveSignalCatalog]);

  // Real-time WebSocket stream connection
  useEffect(() => {
    let ws: WebSocket | null = null;
    let alive = true;
    let retryTimer = 0;

    const connect = () => {
      if (!alive) return;
      try {
        ws = new WebSocket(getWsUrl());
      } catch {
        retryTimer = window.setTimeout(connect, 1200);
        return;
      }

      ws.onopen = () => {
        if (alive) {
          setWsConnected(true);
          pushActivity('ok', 'IPC stream connected (33 Hz)');
        }
      };
      ws.onmessage = (evt) => {
        const packet = parseStreamWsPacket(evt.data);
        if (!packet) return;

        if (packet.stats && !areEngineStatusesEqual(statusRef.current, packet.stats)) {
          statusRef.current = packet.stats;
          setStatus(packet.stats);
        }
        if (packet.frames.length > 0) {
          ingestFrames(packet.frames, packet.type, packet.stats);
        }
      };
      ws.onclose = () => {
        if (!alive) return;
        setWsConnected(false);
        clearActiveSignalCatalog();
        pushActivity('warn', 'IPC stream disconnected — reconnecting');
        retryTimer = window.setTimeout(connect, 1200);
      };
    };

    connect();
    return () => {
      alive = false;
      window.clearTimeout(retryTimer);
      ws?.close();
    };
  }, [ingestFrames, clearActiveSignalCatalog, pushActivity]);

  const clearBuffersImmediate = useCallback(() => {
    setScrollFrames([]);
    setOverwriteMap(new Map());
    signalBuffersRef.current.clear();
    setBufferSessionEpoch((n) => n + 1);
    limitStatesRef.current = {};
    setLimitStates({});
    clearActiveSignalCatalog();
    setClearConfirmPending(false);
    clearUndoSnapshotRef.current = null;
    setClearUndoSnapshot(null);
    if (clearUndoTimerRef.current !== null) {
      window.clearTimeout(clearUndoTimerRef.current);
      clearUndoTimerRef.current = null;
    }
  }, [clearActiveSignalCatalog]);

  const scrollFramesRef = useRef<CanFrameRecord[]>(scrollFrames);
  const overwriteMapRef = useRef<Map<string, OverwriteEntry>>(overwriteMap);
  useEffect(() => {
    scrollFramesRef.current = scrollFrames;
  }, [scrollFrames]);
  useEffect(() => {
    overwriteMapRef.current = overwriteMap;
  }, [overwriteMap]);

  const handleRequestClearBuffers = useCallback(() => {
    if (
      !hasClearableBufferData(
        scrollFramesRef.current,
        overwriteMapRef.current,
        signalBuffersRef.current
      )
    ) {
      pushActivity('info', 'Trace and signal buffers are already empty');
      return;
    }
    setClearConfirmPending(true);
  }, [pushActivity]);

  const handleConfirmClearBuffers = useCallback(() => {
    const snapshot = captureClearBuffersSnapshot(
      scrollFramesRef.current,
      overwriteMapRef.current,
      signalBuffersRef.current,
      Date.now(),
      {
        activeSignalsTracker: activeSignalsTrackerRef.current,
        limitStates: limitStatesRef.current,
        nowMonoMs: performance.now(),
      }
    );
    setScrollFrames([]);
    setOverwriteMap(new Map());
    signalBuffersRef.current.clear();
    setBufferSessionEpoch((n) => n + 1);
    limitStatesRef.current = {};
    setLimitStates({});
    clearActiveSignalCatalog();
    setClearConfirmPending(false);
    clearUndoSnapshotRef.current = snapshot;
    setClearUndoSnapshot(snapshot);
    pushActivity('info', `Cleared ${formatClearSnapshotSummary(snapshot)}`);
    if (clearUndoTimerRef.current !== null) {
      window.clearTimeout(clearUndoTimerRef.current);
    }
    clearUndoTimerRef.current = window.setTimeout(() => {
      clearUndoSnapshotRef.current = null;
      setClearUndoSnapshot(null);
      clearUndoTimerRef.current = null;
    }, 15000);
  }, [clearActiveSignalCatalog, pushActivity]);

  const handleUndoClearBuffers = useCallback(() => {
    const snapshot = clearUndoSnapshotRef.current;
    if (!snapshot) return;
    clearUndoSnapshotRef.current = null;
    setClearUndoSnapshot(null);
    if (clearUndoTimerRef.current !== null) {
      window.clearTimeout(clearUndoTimerRef.current);
      clearUndoTimerRef.current = null;
    }

    const restored = restoreClearBuffersSnapshot({
      snapshot,
      currentScrollFrames: scrollFramesRef.current,
      currentOverwriteMap: overwriteMapRef.current,
      currentSignalBuffers: signalBuffersRef.current,
      currentActiveSignalsTracker: activeSignalsTrackerRef.current,
      currentLimitStates: limitStatesRef.current,
      maxScrollBuffer: MAX_SCROLL_BUFFER,
      maxSignalSamples: MAX_SIGNAL_SAMPLES,
      activeWindowMs: activeWindowMsRef.current,
      nowMs: Date.now(),
      nowMonoMs: performance.now(),
    });

    scrollFramesRef.current = restored.scrollFrames;
    overwriteMapRef.current = restored.overwriteMap;
    signalBuffersRef.current = restored.signalBuffers;
    activeSignalsTrackerRef.current = restored.activeSignalsTracker;
    limitStatesRef.current = restored.limitStates;

    setScrollFrames(restored.scrollFrames);
    setOverwriteMap(restored.overwriteMap);
    setActiveCatalogSignals(restored.activeCatalogSignals);
    setLimitStates(restored.limitStates);
    setBufferSessionEpoch((n) => n + 1);
    pushActivity('ok', `Restored ${formatClearSnapshotSummary(snapshot)}`);
  }, [pushActivity]);

  useEffect(() => {
    return () => {
      if (clearUndoTimerRef.current !== null) {
        window.clearTimeout(clearUndoTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!clearConfirmPending) return;
    const onEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setClearConfirmPending(false);
      }
    };
    window.addEventListener('keydown', onEscape);
    return () => window.removeEventListener('keydown', onEscape);
  }, [clearConfirmPending]);

  const handleToggleMeasurement = useCallback(async () => {
    if (status.running) {
      const next = await api.stopMeasurement();
      statusRef.current = next;
      setStatus(next);
      pushActivity('info', 'Measurement stopped');
      if (!next.replaying) {
        clearActiveSignalCatalog();
      }
    } else {
      setScrollFrames([]);
      setOverwriteMap(new Map());
      signalBuffersRef.current.clear();
      setBufferSessionEpoch((n) => n + 1);
      limitStatesRef.current = {};
      setLimitStates({});
      setClearConfirmPending(false);
      clearUndoSnapshotRef.current = null;
      setClearUndoSnapshot(null);
      if (clearUndoTimerRef.current !== null) {
        window.clearTimeout(clearUndoTimerRef.current);
        clearUndoTimerRef.current = null;
      }
      if (!status.replaying) {
        clearActiveSignalCatalog();
      }
      const next = await api.startMeasurement();
      statusRef.current = next;
      setStatus(next);
      pushActivity('ok', 'Measurement started');
    }
  }, [status.running, status.replaying, clearActiveSignalCatalog, pushActivity]);

  const handleUploadDbc = useCallback(
    async (filename: string, content: string, targetChannel?: string): Promise<string> => {
      const channelIds = Object.keys(channels);
      const fallbackChannel =
        filename.toLowerCase().includes('j1939') && channels['CAN2']
          ? 'CAN2'
          : channels['CAN1']
          ? 'CAN1'
          : channelIds[0] || 'CAN1';
      const bindCh = targetChannel || fallbackChannel;
      const detail = await api.uploadDbcText(filename, content, bindCh);
      setDbcDetails((prev) => ({ ...prev, [detail.dbc_id]: detail }));
      setFocusedDbcId(detail.dbc_id);
      const [list, chRes] = await Promise.all([api.listDbcs(), api.getChannels()]);
      setDbcs(list);
      setChannels(chRes.configs);
      setActiveTab((curr) => (curr === 'bus_config' || curr === 'candb' ? curr : 'candb'));
      pushActivity('ok', `Loaded DBC: ${filename}`);
      return detail.dbc_id;
    },
    [channels, pushActivity]
  );

  const handleDeleteDbc = useCallback(async (dbcId: string) => {
    const res = await api.deleteDbc(dbcId);
    setDbcs((prev) => prev.filter((d) => d.dbc_id !== dbcId));
    setDbcDetails((prev) => {
      const next = { ...prev };
      delete next[dbcId];
      return next;
    });
    setFocusedDbcId((prev) => (prev === dbcId ? null : prev));
    if (res.channels) {
      const nextChannels: Record<string, ChannelConfig> = {};
      for (const ch of res.channels) {
        nextChannels[ch.id] = ch;
      }
      setChannels(nextChannels);
    } else {
      const chRes = await api.getChannels();
      setChannels(chRes.configs);
    }
  }, []);

  const handleInspectDbc = useCallback((dbcId: string) => {
    setFocusedDbcId(dbcId);
    setActiveTab('candb');
  }, []);

  const handleOpenDbcShortcut = useCallback(async () => {
    if (window.macvectorDesktop?.openDbcDialog) {
      const picked = await window.macvectorDesktop.openDbcDialog();
      if (picked) {
        await handleUploadDbc(picked.filename, picked.content);
      }
      return;
    }
    shortcutDbcInputRef.current?.click();
  }, [handleUploadDbc]);

  const handleTogglePlotSignal = useCallback(
    (key: string, unit = '') => {
      setActivePlottedSignals((prev) => {
        const exists = prev.some((s) => s.key === key);
        if (exists) {
          return prev.filter((s) => s.key !== key);
        }
        const parts = key.split('.');
        const shortLabel = `${parts[0]} · ${parts[parts.length - 1]}`;
        const nextAxis: 'Y1' | 'Y2' = prev.length % 2 === 0 ? 'Y1' : 'Y2';
        const maxPane = prev.reduce((acc, s, i) => Math.max(acc, s.pane ?? i + 1), 0);
        const savedColor = signalColorOverridesRef.current[key];
        return [
          ...prev,
          {
            key,
            label: shortLabel,
            unit,
            color: savedColor || pickSignalColor(prev.length),
            axis: nextAxis,
            pane: maxPane + 1,
            visible: true,
          },
        ];
      });
    },
    [setActivePlottedSignals]
  );

  const handlePlotFromTrace = useCallback(
    (key: string, unit = '', label?: string) => {
      setActivePlottedSignals((prev) => {
        if (prev.some((s) => s.key === key)) {
          return prev.map((s) =>
            s.key === key ? { ...s, visible: true, unit: s.unit || unit } : s
          );
        }
        const parts = key.split('.');
        const maxPane = prev.reduce((acc, s, i) => Math.max(acc, s.pane ?? i + 1), 0);
        const savedColor = signalColorOverridesRef.current[key];
        return [
          ...prev,
          {
            key,
            label: label ?? `${parts[0]} · ${parts[parts.length - 1]}`,
            unit,
            color: savedColor || pickSignalColor(prev.length),
            axis: prev.length % 2 === 0 ? 'Y1' : 'Y2',
            pane: maxPane + 1,
            visible: true,
          },
        ];
      });
      if (activeTab === 'trace') {
        setActiveTab('split_trace_graphics');
      }
    },
    [activeTab, setActivePlottedSignals]
  );

  const handleChangePlotAxis = useCallback(
    (key: string, axis: 'Y1' | 'Y2') => {
      setActivePlottedSignals((prev) => prev.map((s) => (s.key === key ? { ...s, axis } : s)));
    },
    [setActivePlottedSignals]
  );

  const handleChangePlotColor = useCallback(
    (key: string, color: string) => {
      signalColorOverridesRef.current = {
        ...signalColorOverridesRef.current,
        [key]: color,
      };
      saveSignalColorOverrides(signalColorOverridesRef.current);
      setActivePlottedSignals((prev) => prev.map((s) => (s.key === key ? { ...s, color } : s)));
    },
    [setActivePlottedSignals]
  );

  const handleTogglePlotVisible = useCallback(
    (key: string) => {
      setActivePlottedSignals((prev) =>
        prev.map((s) => (s.key === key ? { ...s, visible: s.visible === false ? true : false } : s))
      );
    },
    [setActivePlottedSignals]
  );

  const handleChangePlotYBounds = useCallback(
    (key: string, yMin: number | null, yMax: number | null) => {
      setActivePlottedSignals((prev) => prev.map((s) => (s.key === key ? { ...s, yMin, yMax } : s)));
    },
    [setActivePlottedSignals]
  );

  const handleReorderPlotSignal = useCallback(
    (key: string, delta: number) => {
      setActivePlottedSignals((prev) => {
        const idx = prev.findIndex((s) => s.key === key);
        if (idx < 0) return prev;
        const targetIdx = idx + delta;
        if (targetIdx < 0 || targetIdx >= prev.length) return prev;
        const next = [...prev];
        const [moved] = next.splice(idx, 1);
        next.splice(targetIdx, 0, moved);
        return next;
      });
    },
    [setActivePlottedSignals]
  );

  const handleSoloPlotSignal = useCallback(
    (key: string) => {
      setActivePlottedSignals((prev) => {
        const visibleOnes = prev.filter((s) => s.visible !== false);
        const isAlreadySolo = visibleOnes.length === 1 && visibleOnes[0].key === key;
        if (isAlreadySolo) {
          return prev.map((s) => ({ ...s, visible: true }));
        }
        return prev.map((s) => ({ ...s, visible: s.key === key }));
      });
    },
    [setActivePlottedSignals]
  );

  const handleChangePlotPane = useCallback(
    (key: string, pane: number) => {
      setActivePlottedSignals((prev) =>
        prev.map((s, idx) =>
          s.key === key
            ? { ...s, pane: Math.max(1, Math.round(pane)) }
            : { ...s, pane: s.pane ?? idx + 1 }
        )
      );
    },
    [setActivePlottedSignals]
  );

  const handleSeparatePlotSignal = useCallback(
    (key: string, fromOverlay = false) => {
      setActivePlottedSignals((prev) => {
        if (fromOverlay) {
          return prev.map((s) => ({
            ...s,
            pane: s.key === key ? 2 : 1,
            visible: true,
          }));
        }
        const normalized = prev.map((s, idx) => ({
          ...s,
          pane: s.pane && s.pane >= 1 ? s.pane : idx + 1,
        }));
        const maxPane = normalized.reduce((acc, s) => Math.max(acc, s.pane), 1);
        return normalized.map((s) =>
          s.key === key ? { ...s, pane: maxPane + 1, visible: true } : s
        );
      });
    },
    [setActivePlottedSignals]
  );

  const handleClearPlottedSignals = useCallback(() => {
    setActivePlottedSignals(() => []);
  }, [setActivePlottedSignals]);

  // macOS Keyboard Shortcuts & Electron Native Menu Bar Commands
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const meta = e.metaKey || e.ctrlKey;
      const isTyping = isEditableEventTarget(e.target);
      if (e.key === '/' && !meta && !e.altKey && !isTyping) {
        e.preventDefault();
        if (sidebarCollapsed) {
          if (isCompactViewport) {
            setCompactSidebarOpen(true);
            setCompactRailOpen(false);
          } else {
            setWideSidebarCollapsed(false);
            saveCollapsedFlag(SIDEBAR_COLLAPSED_KEY, false);
          }
          window.setTimeout(() => sidebarSearchRef.current?.focus(), 60);
        } else {
          sidebarSearchRef.current?.focus();
        }
      } else if (shouldTriggerClearBuffersShortcut(e)) {
        e.preventDefault();
        handleRequestClearBuffers();
      } else if (e.key.toLowerCase() === 'k' && meta) {
        // Never hijack Ctrl+K / Cmd+K while typing or on macOS Ctrl+K
        return;
      } else if ((meta && e.key.toLowerCase() === 'r') || e.key === 'F9') {
        e.preventDefault();
        handleToggleMeasurement();
      } else if (meta && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        void handleOpenDbcShortcut();
      } else if (meta && e.key === '1') {
        e.preventDefault();
        setActiveTab('trace');
      } else if (meta && e.key === '2') {
        e.preventDefault();
        setActiveTab('graphics');
      } else if (meta && e.key === '3') {
        e.preventDefault();
        setActiveTab('split_trace_graphics');
      } else if (meta && e.key === '4') {
        e.preventDefault();
        setActiveTab('candb');
      } else if (meta && e.key === '5') {
        e.preventDefault();
        setActiveTab('transmit');
      } else if (meta && e.key === '6') {
        e.preventDefault();
        setActiveTab('dashboard');
      } else if (meta && e.key === '7') {
        e.preventDefault();
        setActiveTab('scripts');
      } else if (meta && e.key === '8') {
        e.preventDefault();
        setActiveTab('ets2');
      } else if (meta && e.key === '9') {
        e.preventDefault();
        setActiveTab('recording_review');
      }
    };
    window.addEventListener('keydown', onKeyDown);

    const unsubscribeMenu = window.macvectorDesktop?.onMenuCommand?.((cmd) => {
      if (cmd === 'toggle-measurement') handleToggleMeasurement();
      else if (cmd === 'clear-trace') handleRequestClearBuffers();
      else if (cmd === 'open-dbc') void handleOpenDbcShortcut();
      else if (cmd.startsWith('tab:')) setActiveTab(cmd.slice(4) as WorkspaceTab);
    });

    return () => {
      window.removeEventListener('keydown', onKeyDown);
      unsubscribeMenu?.();
    };
  }, [
    handleToggleMeasurement,
    handleRequestClearBuffers,
    handleOpenDbcShortcut,
    sidebarCollapsed,
    isCompactViewport,
  ]);

  const recordingReviewDbcSignature = useMemo(
    () => computeRecordingReviewDbcSignature(dbcs, dbcDetails, channels),
    [dbcs, dbcDetails, channels]
  );

  const visibleWorkspaceAlerts = useMemo(
    () =>
      Object.values(limitStates).filter((st) => st.breached || st.transientBreach),
    [limitStates]
  );
  const activeLimitAlertCount = visibleWorkspaceAlerts.length;

  const errorFrameCount = useMemo(() => {
    let total = 0;
    for (const ch of Object.values(status.channels)) {
      total += ch.error_count ?? 0;
    }
    return total;
  }, [status.channels]);

  const prevRecordingRef = useRef<boolean>(status.recording);
  useEffect(() => {
    if (!prevRecordingRef.current && status.recording) {
      pushActivity('info', `Recording started: ${status.recording_file || 'log'}`);
    } else if (prevRecordingRef.current && !status.recording) {
      pushActivity('ok', 'Recording stopped');
    }
    prevRecordingRef.current = status.recording;
  }, [status.recording, status.recording_file, pushActivity]);

  const traceViewSummaries = useMemo(
    () =>
      traceViewCollection.views.map((view) => ({
        id: view.id,
        name: view.name,
      })),
    [traceViewCollection.views]
  );

  const graphicsViewSummaries = useMemo(
    () =>
      graphicsViewCollection.views.map((view) => ({
        id: view.id,
        name: view.name,
        count: view.selectedSignals.length,
      })),
    [graphicsViewCollection.views]
  );

  const allPlottedSignalsByKey = useMemo(() => {
    const map = new Map<string, PlottedSignalConfig>();
    for (const view of graphicsViewCollection.views) {
      for (const sig of view.selectedSignals) {
        if (!map.has(sig.key)) map.set(sig.key, sig);
      }
    }
    return map;
  }, [graphicsViewCollection.views]);

  const currentWorkspaceState = useMemo<FullWorkspaceState>(
    () => ({
      traceViews: traceViewCollection,
      graphicsViews: graphicsViewCollection,
      derivedSignals,
      limitRules,
      alarmsMuted,
      dashboardLayout,
      vssMappings,
    }),
    [
      traceViewCollection,
      graphicsViewCollection,
      derivedSignals,
      limitRules,
      alarmsMuted,
      dashboardLayout,
      vssMappings,
    ]
  );

  const hasLoadedChannels = Object.keys(channels).length > 0;
  const activeDashboardScope = useMemo<DashboardScopeSignature | null>(
    () => (hasLoadedChannels ? computeDashboardScope(channels, dbcDetails) : null),
    [hasLoadedChannels, channels, dbcDetails]
  );
  const activeDashboardScopeKey = activeDashboardScope?.storageKey ?? null;
  const activeDashboardScopeKeyRef = useRef<string | null>(activeDashboardScopeKey);
  activeDashboardScopeKeyRef.current = activeDashboardScopeKey;

  const isDashboardScopeSynced =
    activeDashboardScopeKey !== null &&
    dashboardState.scopeKey === activeDashboardScopeKey;

  // Transition the single-owner dashboard layout whenever the DBC/channel scope
  // changes during a session (whether or not LiveSignalDashboard is mounted).
  useEffect(() => {
    if (!activeDashboardScope) return;
    setDashboardState((prev) => {
      if (prev.scopeKey === activeDashboardScope.storageKey) return prev;
      const { layout: nextLayout } = transitionDashboardLayoutForScope({
        storage: getSafeLocalStorage(),
        nextScope: activeDashboardScope,
        prevScopeKey: prev.scopeKey,
        prevLayout: prev.layout,
      });
      return {
        scopeKey: activeDashboardScope.storageKey,
        layout: nextLayout,
      };
    });
  }, [activeDashboardScope]);

  const handleDashboardLayoutChange = useCallback(
    (nextLayout: DashboardLayoutConfig, scopeKey?: string) => {
      const targetScopeKey = scopeKey ?? activeDashboardScopeKeyRef.current;
      if (!targetScopeKey) return;
      setDashboardState({
        scopeKey: targetScopeKey,
        layout: nextLayout,
      });
    },
    []
  );

  const autosaveStateRef = useRef<{
    workspace: FullWorkspaceState;
    activeTab: WorkspaceTab;
    dashboardScopeKey: string | null;
  }>({
    workspace: currentWorkspaceState,
    activeTab,
    dashboardScopeKey: isDashboardScopeSynced ? activeDashboardScopeKey : null,
  });

  useEffect(() => {
    // Never pair one scope's dashboard layout with another scope's key:
    // - Before backend metadata loads, preserve any previously autosaved scoped layout.
    // - During a scope transition before dashboardState catches up, omit dashboard fields.
    const effectiveWorkspace =
      activeDashboardScopeKey === null && pendingAutosaveDashboardRef.current?.layout
        ? {
            ...currentWorkspaceState,
            dashboardLayout: pendingAutosaveDashboardRef.current.layout,
          }
        : currentWorkspaceState;
    const effectiveScopeKey = isDashboardScopeSynced
      ? activeDashboardScopeKey
      : activeDashboardScopeKey === null
      ? pendingAutosaveDashboardRef.current?.scopeKey ?? null
      : null;

    const effectiveTabForAutosave =
      activeTab === 'recording_review' ? autosaveStateRef.current.activeTab : activeTab;
    autosaveStateRef.current = {
      workspace: effectiveWorkspace,
      activeTab: effectiveTabForAutosave,
      dashboardScopeKey: effectiveScopeKey,
    };
    const timer = window.setTimeout(() => {
      saveWorkspaceAutosave(
        getSafeLocalStorage(),
        effectiveWorkspace,
        effectiveTabForAutosave,
        Date.now(),
        effectiveScopeKey
      );
    }, WORKSPACE_AUTOSAVE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [
    currentWorkspaceState,
    activeTab,
    activeDashboardScopeKey,
    isDashboardScopeSynced,
  ]);

  useEffect(() => {
    const flushAutosave = () => {
      const snap = autosaveStateRef.current;
      saveWorkspaceAutosave(
        getSafeLocalStorage(),
        snap.workspace,
        snap.activeTab,
        Date.now(),
        snap.dashboardScopeKey
      );
    };
    window.addEventListener('beforeunload', flushAutosave);
    window.addEventListener('pagehide', flushAutosave);
    return () => {
      window.removeEventListener('beforeunload', flushAutosave);
      window.removeEventListener('pagehide', flushAutosave);
    };
  }, []);

  const showTraceViewName = shouldShowViewSublist(
    traceViewCollection.views,
    `${DEFAULT_TRACE_VIEW_PREFIX} 1`
  );
  const showGraphicsViewName = shouldShowViewSublist(
    graphicsViewCollection.views,
    `${DEFAULT_GRAPHICS_VIEW_PREFIX} 1`
  );
  const compactBadgeName = (name: string) =>
    name.length > 20 ? `${name.slice(0, 19).trimEnd()}…` : name;
  const headerActiveViewBadge =
    activeTab === 'trace'
      ? showTraceViewName
        ? activeTraceView.name
        : undefined
      : activeTab === 'graphics'
      ? showGraphicsViewName
        ? activeGraphicsView.name
        : undefined
      : activeTab === 'split_trace_graphics'
      ? showTraceViewName || showGraphicsViewName
        ? `${compactBadgeName(activeTraceView.name)} + ${compactBadgeName(activeGraphicsView.name)}`
        : undefined
      : undefined;

  return (
    <div
      data-macvector-workspace="ready"
      className={`pulse-shell ${sidebarCollapsed ? 'sidebar-collapsed' : ''} ${
        railCollapsed ? 'rail-collapsed' : ''
      } ${isCompactViewport ? 'is-compact-viewport' : ''} ${
        sidebarOverlay ? 'sidebar-overlay-open' : ''
      } ${railOverlay ? 'rail-overlay-open' : ''}`}
    >
      {(sidebarOverlay || railOverlay) && (
        <div
          className="pulse-drawer-backdrop"
          aria-hidden="true"
          onClick={() => {
            setCompactSidebarOpen(false);
            setCompactRailOpen(false);
          }}
        />
      )}
      <ConnectionLossDialog status={effectiveStatus} wsConnected={wsConnected} />
      <PdfReportDialog
        open={pdfReportOpen}
        onClose={() => setPdfReportOpen(false)}
        channelOptions={Object.keys(channels)}
        onReportSaved={(filename) => pushActivity('ok', `Exported PDF report: ${filename}`)}
      />
      <input
        ref={shortcutDbcInputRef}
        id="input-shortcut-dbc-file"
        type="file"
        accept=".dbc"
        style={{ display: 'none' }}
        onChange={async (e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          const text = await file.text();
          await handleUploadDbc(file.name, text);
          e.target.value = '';
        }}
      />

      <PulseSidebar
        collapsed={sidebarCollapsed}
        onToggleCollapsed={handleToggleSidebar}
        theme={theme}
        onToggleTheme={handleToggleTheme}
        status={effectiveStatus}
        activeTab={activeTab}
        onSelectTab={(tab) => {
          setActiveTab(tab);
          if (isCompactViewport) setCompactSidebarOpen(false);
        }}
        onToggleMeasurement={handleToggleMeasurement}
        onOpenDbc={() => void handleOpenDbcShortcut()}
        onClearBuffers={handleRequestClearBuffers}
        searchInputRef={sidebarSearchRef}
        searchValue={activeTraceView.filterText}
        onSearchChange={handleChangeTraceFilterText}
        onSearchSubmit={() => {
          if (activeTab !== 'trace' && activeTab !== 'split_trace_graphics') {
            setActiveTab('trace');
          }
        }}
        projectControls={
          <ProjectControls
            workspace={currentWorkspaceState}
            status={effectiveStatus}
            restore={(session, restoredWorkspace) => {
              clearBuffersImmediate();
              mappedPlots.current.clear();
              channelsRef.current = session.configs;
              statusRef.current = session.status;
              setChannels(session.configs);
              setStatus(session.status);
              setDbcs(session.databases);
              setDbcDetails(session.details);
              setFocusedDbcId(session.databases[0]?.dbc_id ?? null);

              const nextGraphicsViews: ViewCollectionState<GraphicsViewState> = {
                ...restoredWorkspace.graphicsViews,
                views: restoredWorkspace.graphicsViews.views.map((view) => ({
                  ...view,
                  settings: adaptGraphicsSettingsForTheme(view.settings, theme),
                })),
              };
              const primaryTrace = restoredWorkspace.traceViews.views[0];
              if (primaryTrace) {
                try {
                  window.localStorage.setItem('macvector.traceDisplayMode', primaryTrace.displayMode);
                } catch {
                  // ignore storage errors
                }
                saveTraceColumns(primaryTrace.columns);
              }
              const primaryGraphics = nextGraphicsViews.views[0];
              if (primaryGraphics) {
                saveGraphicsSettings(primaryGraphics.settings);
              }

              setTraceViewCollection(restoredWorkspace.traceViews);
              setGraphicsViewCollection(nextGraphicsViews);

              derivedSignalsRef.current = restoredWorkspace.derivedSignals;
              setDerivedSignals(restoredWorkspace.derivedSignals);

              limitRulesRef.current = restoredWorkspace.limitRules;
              setLimitRules(restoredWorkspace.limitRules);
              try {
                window.localStorage.setItem(
                  'macvector.signalLimitRules.v1',
                  JSON.stringify(restoredWorkspace.limitRules)
                );
              } catch {
                // ignore storage errors
              }

              alarmsMutedRef.current = restoredWorkspace.alarmsMuted;
              setAlarmsMuted(restoredWorkspace.alarmsMuted);
              try {
                window.localStorage.setItem(
                  'macvector.signalAlarmsMuted.v1',
                  String(restoredWorkspace.alarmsMuted)
                );
              } catch {
                // ignore storage errors
              }

              const nextScope = computeDashboardScope(session.configs, session.details);
              saveScopedDashboardLayout(
                getSafeLocalStorage(),
                nextScope,
                restoredWorkspace.dashboardLayout
              );
              pendingAutosaveDashboardRef.current = null;
              setDashboardState({
                scopeKey: nextScope.storageKey,
                layout: restoredWorkspace.dashboardLayout,
              });
              setVssMappings(restoredWorkspace.vssMappings);

              const finalWorkspace: FullWorkspaceState = {
                ...restoredWorkspace,
                graphicsViews: nextGraphicsViews,
              };
              saveWorkspaceAutosave(
                getSafeLocalStorage(),
                finalWorkspace,
                'bus_config',
                Date.now(),
                nextScope.storageKey
              );

              setProjectEpoch((n) => n + 1);
              setActiveTab('bus_config');
              pushActivity('ok', 'Project restored (measurement, recording and TX remain stopped)');
            }}
          />
        }
        activePlotCount={plottedSignals.length}
        activeLimitAlertCount={activeLimitAlertCount}
        timingAlertCount={alerts.size}
        errorFrameCount={errorFrameCount}
        dbcCount={dbcs.length}
        traceViews={traceViewSummaries}
        activeTraceViewId={activeTraceView.id}
        onSelectTraceView={handleSelectTraceView}
        onCreateTraceView={handleCreateTraceView}
        onRenameTraceView={handleRenameTraceView}
        onCloseTraceView={handleCloseTraceView}
        graphicsViews={graphicsViewSummaries}
        activeGraphicsViewId={activeGraphicsView.id}
        onSelectGraphicsView={handleSelectGraphicsView}
        onCreateGraphicsView={handleCreateGraphicsView}
        onRenameGraphicsView={handleRenameGraphicsView}
        onCloseGraphicsView={handleCloseGraphicsView}
      />

      <div className="pulse-center">
        <PulseHeader
          activeTab={activeTab}
          activeViewBadge={headerActiveViewBadge}
          status={effectiveStatus}
          onToggleMeasurement={handleToggleMeasurement}
          onClearBuffers={handleRequestClearBuffers}
          onRefreshHardware={async () => {
            try {
              await refreshHardware();
              pushActivity('info', 'Refreshed hardware interfaces');
            } catch (err) {
              pushActivity('error', `Hardware scan failed: ${errorText(err)}`);
            }
          }}
          graphicsWindowSec={activeGraphicsView.timeWindowSec}
          onChangeGraphicsWindowSec={handleChangeGraphicsTimeWindow}
          activeLimitAlertCount={activeLimitAlertCount}
          timingAlertCount={alerts.size}
          alarmsMuted={alarmsMuted}
          onToggleAlarmsMuted={handleToggleAlarmsMuted}
          onOpenLimits={() => setActiveTab('graphics')}
          onOpenPdfReport={() => setPdfReportOpen(true)}
          railCollapsed={railCollapsed}
          onToggleRail={handleToggleRail}
        />

        <main key={projectEpoch} className="workspace-main">
        {clearConfirmPending && (
          <div
            id="clear-buffers-confirm"
            role="alertdialog"
            aria-label="Confirm clearing Trace and Graphics buffers"
            className="notice-banner notice-banner-warn"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '10px',
              flexWrap: 'wrap',
              flexShrink: 0,
            }}
          >
            <span className="text-xs">
              <strong>Clear Trace and Graphics signal buffers?</strong>{' '}
              ({formatClearSnapshotSummary({
                frameCount: scrollFrames.length,
                uniqueIdCount: overwriteMap.size,
                signalSeriesCount: Array.from(signalBuffersRef.current.values()).filter(
                  (pts) => pts.length > 0
                ).length,
              })})
            </span>
            <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
              <button
                id="btn-cancel-clear-buffers"
                type="button"
                className="btn btn-xs"
                onClick={() => setClearConfirmPending(false)}
              >
                Cancel
              </button>
              <button
                id="btn-confirm-clear-buffers"
                type="button"
                className="btn btn-xs btn-stop"
                onClick={handleConfirmClearBuffers}
              >
                Clear Buffers
              </button>
            </div>
          </div>
        )}

        {!clearConfirmPending && clearUndoSnapshot && (
          <div
            id="clear-buffers-undo"
            role="status"
            aria-live="polite"
            className="notice-banner"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '10px',
              flexWrap: 'wrap',
              flexShrink: 0,
            }}
          >
            <span className="text-xs">
              Cleared {formatClearSnapshotSummary(clearUndoSnapshot)}.
            </span>
            <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
              <button
                id="btn-undo-clear-buffers"
                type="button"
                className="btn btn-xs btn-primary"
                onClick={handleUndoClearBuffers}
              >
                Undo Clear
              </button>
              <button
                id="btn-dismiss-clear-undo"
                type="button"
                className="btn btn-xs"
                onClick={() => {
                  clearUndoSnapshotRef.current = null;
                  setClearUndoSnapshot(null);
                  if (clearUndoTimerRef.current !== null) {
                    window.clearTimeout(clearUndoTimerRef.current);
                    clearUndoTimerRef.current = null;
                  }
                }}
              >
                Dismiss
              </button>
            </div>
          </div>
        )}
        {(() => {
          const dropNotice = formatStreamDropNotice(status.stream_dropped);
          if (!dropNotice) return null;
          return (
            <div
              id="workspace-stream-dropped-banner"
              role="status"
              aria-live="polite"
              className="notice-banner notice-banner-warn"
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '2px',
                flexShrink: 0,
              }}
            >
              <strong>⚠ {dropNotice.headline}</strong>
              <span className="text-xs">{dropNotice.detail}</span>
            </div>
          );
        })()}
        {(() => {
          const graphicsVisible =
            activeTab === 'graphics' || activeTab === 'split_trace_graphics';
          if (graphicsVisible || visibleWorkspaceAlerts.length === 0) return null;
          return (
            <div
              id="workspace-limit-breach-banner"
              role="alert"
              className="notice-banner notice-banner-error"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
                flexWrap: 'wrap',
                flexShrink: 0,
              }}
            >
              <div
                className="mono text-xs"
                style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}
              >
                <strong>⚠ SIGNAL LIMIT ALERT ({visibleWorkspaceAlerts.length}):</strong>
                {visibleWorkspaceAlerts.map((b) => {
                  const sigMeta = allPlottedSignalsByKey.get(b.key);
                  const unit = sigMeta?.unit ? ` ${sigMeta.unit}` : '';
                  if (b.breached) {
                    return (
                      <span key={b.key} className="badge badge-coral">
                        {sigMeta?.label || b.key}: {b.value !== null ? b.value.toFixed(2) : '—'}
                        {unit} ({b.direction === 'high' ? `> ${b.threshold}` : `< ${b.threshold}`}
                        {unit})
                      </span>
                    );
                  }
                  return (
                    <span key={b.key} className="badge badge-amber">
                      {sigMeta?.label || b.key}: transient spike{' '}
                      {b.transientPeakValue != null ? b.transientPeakValue.toFixed(2) : '—'}
                      {unit} (
                      {b.transientDirection === 'high'
                        ? `> ${b.transientThreshold}`
                        : `< ${b.transientThreshold}`}
                      {unit} · recovered)
                    </span>
                  );
                })}
              </div>
              <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                <button
                  id="btn-workspace-mute-alarms"
                  type="button"
                  className="btn btn-xs"
                  onClick={handleToggleAlarmsMuted}
                >
                  {alarmsMuted ? '🔇 Unmute Sound' : '🔔 Mute Sound'}
                </button>
                <button
                  type="button"
                  className="btn btn-xs btn-primary"
                  onClick={() => setActiveTab('graphics')}
                >
                  Open Graphics Limits
                </button>
              </div>
            </div>
          );
        })()}

        {activeTab === 'trace' && (
          <TraceWindow
            key={activeTraceView.id}
            alerts={alerts}
            filters={activeTraceView.filters}
            setFilters={handleChangeTraceFilters}
            scrollFrames={scrollFrames}
            overwriteMap={overwriteMap}
            displayMode={activeTraceView.displayMode}
            onChangeDisplayMode={handleChangeTraceDisplayMode}
            filterText={activeTraceView.filterText}
            onChangeFilterText={handleChangeTraceFilterText}
            channelFilter={activeTraceView.channelFilter}
            onChangeChannelFilter={handleChangeTraceChannelFilter}
            columns={activeTraceView.columns}
            onChangeColumns={handleChangeTraceColumns}
            sortField={activeTraceView.sortField}
            onChangeSortField={handleChangeTraceSortField}
            sortDir={activeTraceView.sortDir}
            onChangeSortDir={handleChangeTraceSortDir}
            idFormat={activeTraceView.idFormat}
            onChangeIdFormat={handleChangeTraceIdFormat}
            timeFormat={activeTraceView.timeFormat}
            onChangeTimeFormat={handleChangeTraceTimeFormat}
            showAscii={activeTraceView.showAscii}
            onChangeShowAscii={handleChangeTraceShowAscii}
            viewTitle={showTraceViewName ? activeTraceView.name : undefined}
            onPlotSignal={handlePlotFromTrace}
            plottedSignalKeys={plottedSignalKeys}
          />
        )}

        {activeTab === 'graphics' && (
          <GraphicsWindow
            key={activeGraphicsView.id}
            signalBuffersRef={signalBuffersRef}
            bufferSessionEpoch={bufferSessionEpoch}
            availableSignals={activeCatalogSignals}
            activeWindowSeconds={activeWindowSeconds}
            onChangeActiveWindowSeconds={(sec) =>
              setActiveWindowSeconds(normalizeActiveWindowSeconds(sec))
            }
            derivedSignals={derivedSignals}
            onUpsertDerivedSignal={handleUpsertDerivedSignal}
            onRemoveDerivedSignal={handleRemoveDerivedSignal}
            limitRules={limitRules}
            limitStates={limitStates}
            alarmsMuted={alarmsMuted}
            onUpdateLimitRule={handleUpdateLimitRule}
            onToggleAlarmsMuted={handleToggleAlarmsMuted}
            dbcDetails={dbcDetails}
            channels={channels}
            status={effectiveStatus}
            wsConnected={wsConnected}
            selectedSignals={activeGraphicsView.selectedSignals}
            onToggleSignal={handleTogglePlotSignal}
            onChangeAxis={handleChangePlotAxis}
            onChangeColor={handleChangePlotColor}
            onToggleVisible={handleTogglePlotVisible}
            onChangeYBounds={handleChangePlotYBounds}
            onReorderSignal={handleReorderPlotSignal}
            onSoloSignal={handleSoloPlotSignal}
            onChangePane={handleChangePlotPane}
            onSeparateSignal={handleSeparatePlotSignal}
            onClearSignals={handleClearPlottedSignals}
            timeWindowSec={activeGraphicsView.timeWindowSec}
            onChangeTimeWindowSec={handleChangeGraphicsTimeWindow}
            panOffsetSec={activeGraphicsView.panOffsetSec}
            onChangePanOffsetSec={handleChangeGraphicsPanOffset}
            paused={activeGraphicsView.paused}
            onChangePaused={handleChangeGraphicsPaused}
            autoScale={activeGraphicsView.autoScale}
            onChangeAutoScale={handleChangeGraphicsAutoScale}
            plotSize={activeGraphicsView.plotSize}
            onChangePlotSize={handleChangeGraphicsPlotSize}
            yScaleMode={activeGraphicsView.yScaleMode}
            onChangeYScaleMode={handleChangeGraphicsYScaleMode}
            yRange={activeGraphicsView.yRange}
            onChangeYRange={handleChangeGraphicsYRange}
            cursorMode={activeGraphicsView.cursorMode}
            onChangeCursorMode={handleChangeGraphicsCursorMode}
            cursorAPct={activeGraphicsView.cursorAPct}
            onChangeCursorAPct={handleChangeGraphicsCursorA}
            cursorBPct={activeGraphicsView.cursorBPct}
            onChangeCursorBPct={handleChangeGraphicsCursorB}
            displaySettings={activeGraphicsView.settings}
            onChangeDisplaySettings={handleChangeGraphicsDisplaySettings}
            viewTitle={showGraphicsViewName ? activeGraphicsView.name : undefined}
            theme={theme}
          />
        )}

        {activeTab === 'split_trace_graphics' && (
          <ResizableSplitPane
            left={
              <TraceWindow
                key={activeTraceView.id}
                alerts={alerts}
                filters={activeTraceView.filters}
                setFilters={handleChangeTraceFilters}
                scrollFrames={scrollFrames}
                overwriteMap={overwriteMap}
                displayMode={activeTraceView.displayMode}
                onChangeDisplayMode={handleChangeTraceDisplayMode}
                filterText={activeTraceView.filterText}
                onChangeFilterText={handleChangeTraceFilterText}
                channelFilter={activeTraceView.channelFilter}
                onChangeChannelFilter={handleChangeTraceChannelFilter}
                columns={activeTraceView.columns}
                onChangeColumns={handleChangeTraceColumns}
                sortField={activeTraceView.sortField}
                onChangeSortField={handleChangeTraceSortField}
                sortDir={activeTraceView.sortDir}
                onChangeSortDir={handleChangeTraceSortDir}
                idFormat={activeTraceView.idFormat}
                onChangeIdFormat={handleChangeTraceIdFormat}
                timeFormat={activeTraceView.timeFormat}
                onChangeTimeFormat={handleChangeTraceTimeFormat}
                showAscii={activeTraceView.showAscii}
                onChangeShowAscii={handleChangeTraceShowAscii}
                viewTitle={showTraceViewName ? activeTraceView.name : undefined}
                viewOptions={traceViewSummaries}
                activeViewId={activeTraceView.id}
                onSelectView={handleSelectTraceViewInPlace}
                onPlotSignal={handlePlotFromTrace}
                plottedSignalKeys={plottedSignalKeys}
              />
            }
            right={
              <GraphicsWindow
                key={activeGraphicsView.id}
                signalBuffersRef={signalBuffersRef}
                bufferSessionEpoch={bufferSessionEpoch}
                availableSignals={activeCatalogSignals}
                activeWindowSeconds={activeWindowSeconds}
                onChangeActiveWindowSeconds={(sec) =>
                  setActiveWindowSeconds(normalizeActiveWindowSeconds(sec))
                }
                derivedSignals={derivedSignals}
                onUpsertDerivedSignal={handleUpsertDerivedSignal}
                onRemoveDerivedSignal={handleRemoveDerivedSignal}
                limitRules={limitRules}
                limitStates={limitStates}
                alarmsMuted={alarmsMuted}
                onUpdateLimitRule={handleUpdateLimitRule}
                onToggleAlarmsMuted={handleToggleAlarmsMuted}
                dbcDetails={dbcDetails}
                channels={channels}
                status={effectiveStatus}
                wsConnected={wsConnected}
                selectedSignals={activeGraphicsView.selectedSignals}
                onToggleSignal={handleTogglePlotSignal}
                onChangeAxis={handleChangePlotAxis}
                onChangeColor={handleChangePlotColor}
                onToggleVisible={handleTogglePlotVisible}
                onChangeYBounds={handleChangePlotYBounds}
                onReorderSignal={handleReorderPlotSignal}
                onSoloSignal={handleSoloPlotSignal}
                onChangePane={handleChangePlotPane}
                onSeparateSignal={handleSeparatePlotSignal}
                onClearSignals={handleClearPlottedSignals}
                timeWindowSec={activeGraphicsView.timeWindowSec}
                onChangeTimeWindowSec={handleChangeGraphicsTimeWindow}
                panOffsetSec={activeGraphicsView.panOffsetSec}
                onChangePanOffsetSec={handleChangeGraphicsPanOffset}
                paused={activeGraphicsView.paused}
                onChangePaused={handleChangeGraphicsPaused}
                autoScale={activeGraphicsView.autoScale}
                onChangeAutoScale={handleChangeGraphicsAutoScale}
                plotSize={activeGraphicsView.plotSize}
                onChangePlotSize={handleChangeGraphicsPlotSize}
                yScaleMode={activeGraphicsView.yScaleMode}
                onChangeYScaleMode={handleChangeGraphicsYScaleMode}
                yRange={activeGraphicsView.yRange}
                onChangeYRange={handleChangeGraphicsYRange}
                cursorMode={activeGraphicsView.cursorMode}
                onChangeCursorMode={handleChangeGraphicsCursorMode}
                cursorAPct={activeGraphicsView.cursorAPct}
                onChangeCursorAPct={handleChangeGraphicsCursorA}
                cursorBPct={activeGraphicsView.cursorBPct}
                onChangeCursorBPct={handleChangeGraphicsCursorB}
                displaySettings={activeGraphicsView.settings}
                onChangeDisplaySettings={handleChangeGraphicsDisplaySettings}
                viewTitle={showGraphicsViewName ? activeGraphicsView.name : undefined}
                viewOptions={graphicsViewSummaries}
                activeViewId={activeGraphicsView.id}
                onSelectView={handleSelectGraphicsViewInPlace}
                theme={theme}
              />
            }
          />
        )}

        {activeTab === 'dashboard' && (
          <LiveSignalDashboard
            signalBuffersRef={signalBuffersRef}
            activeSignalsTrackerRef={activeSignalsTrackerRef}
            availableSignals={activeCatalogSignals}
            activeWindowSeconds={activeWindowSeconds}
            bufferSessionEpoch={bufferSessionEpoch}
            projectEpoch={projectEpoch}
            channels={channels}
            dbcDetails={dbcDetails}
            derivedSignals={derivedSignals}
            status={effectiveStatus}
            wsConnected={wsConnected}
            limitStates={limitStates}
            initialLayout={isDashboardScopeSynced ? dashboardLayout : undefined}
            onLayoutChange={handleDashboardLayoutChange}
            onPlotSignal={(key, unit, label) => {
              handlePlotFromTrace(key, unit, label);
              setActiveTab('graphics');
            }}
          />
        )}

        {activeTab === 'vss' && <VssSignalTree details={dbcDetails} mappings={vssMappings}
          onChange={setVssMappings} channels={channels} onPlot={(channel, row, node) => {
            const plot = vssPlot(channel, row, node);
            if (!mappedPlots.current.has(plot.key)) {
              const raw = signalBuffersRef.current.get([channel, row.dbc_message, row.dbc_signal].join('.'));
              signalBuffersRef.current.set(plot.key, raw?.flatMap(plot.convert) ?? []);
              mappedPlots.current.set(plot.key, plot);
            }
            handlePlotFromTrace(plot.key, plot.unit, plot.label);
            setActiveTab('graphics');
          }} />}

        {activeTab === 'candb' && (
          <CanDbStudio
            dbcs={dbcs}
            dbcDetails={dbcDetails}
            channels={channels}
            focusedDbcId={focusedDbcId}
            onUploadDbc={handleUploadDbc}
            onDeleteDbc={handleDeleteDbc}
            onDbcUpdated={async (detail) => {
              setDbcDetails((prev) => ({ ...prev, [detail.dbc_id]: detail }));
              setDbcs(await api.listDbcs());
            }}
          />
        )}

        {activeTab === 'transmit' && (
          <TransmitReplay
            channels={channels}
            dbcDetails={dbcDetails}
            status={effectiveStatus}
            availableSignals={activeCatalogSignals}
            onStatusChange={async () => {
              const ch = await api.getChannels();
              setStatus(ch.status);
            }}
            onOpenBusConfig={() => setActiveTab('bus_config')}
          />
        )}

        {activeTab === 'scripts' && (
          <ScriptEditorPanel
            draft={scriptDraft}
            onChangeDraft={setScriptDraft}
            platformCapabilities={platformCapabilities}
          />
        )}

        {activeTab === 'statistics' && (
          <BusStatistics
            channels={channels}
            status={effectiveStatus}
            {...statistics}
            uniqueIds={overwriteMap.size}
            memory={busStatisticsMemory}
            onOpenRecordingMoment={(filename, timestamp, gap) => {
              setReviewOpenRequest({ filename, timestamp, gap });
              setActiveTab('recording_review');
            }}
          />
        )}

        {activeTab === 'ets2' && (
          <Ets2TelemetryPanel
            isVisible
            platformCapabilities={platformCapabilities}
          />
        )}

        {hasVisitedRecordingReview && (
          <div
            style={{
              display: activeTab === 'recording_review' ? 'flex' : 'none',
              flexDirection: 'column',
              flex: 1,
              minHeight: 0,
            }}
          >
            <RecordingReviewPanel
              isActive={activeTab === 'recording_review'}
              dbcSignature={recordingReviewDbcSignature}
              openRequest={reviewOpenRequest}
            />
          </div>
        )}

        {activeTab === 'bus_config' && (
          <BusConfigPanel
            channels={channels}
            status={effectiveStatus}
            interfaces={interfaces}
            dbcs={dbcs}
            onSaveChannel={async (cfg) => {
              const wasRunning = statusRef.current.running;
              const res = await api.saveChannel(cfg);
              setChannels((prev) => ({ ...prev, [cfg.id]: res.config }));
              statusRef.current = res.status;
              setStatus(res.status);
              if (wasRunning && !res.status.replaying) {
                clearActiveSignalCatalog();
              }
            }}
            onLoadSampleDbc={async (sample, bindCh) => {
              const detail = await api.loadSampleDbc(sample, bindCh);
              setDbcDetails((prev) => ({ ...prev, [detail.dbc_id]: detail }));
              setFocusedDbcId(detail.dbc_id);
              const [list, chRes] = await Promise.all([api.listDbcs(), api.getChannels()]);
              setDbcs(list);
              setChannels(chRes.configs);
            }}
            onUploadDbc={handleUploadDbc}
            onDeleteDbc={handleDeleteDbc}
            onInspectDbc={handleInspectDbc}
            onReconnect={async id => {
              const response = await fetch(getApiBase() + '/api/channels/' + encodeURIComponent(id) + '/reconnect',
                {method: 'POST'});
              const result = await response.json();
              if (!response.ok) throw new Error(result.detail || 'Reconnect failed.');
              statusRef.current = result;
              setStatus(result);
              return result;
            }}
            hardwareScanError={hardwareScanError}
            onRefreshHardware={refreshHardware}
          />
        )}
        </main>
      </div>

      <PulseStatusRail
        channels={channels}
        status={effectiveStatus}
        wsConnected={wsConnected}
        bufferedFrames={scrollFrames.length}
        uniqueIds={overwriteMap.size}
        activity={activity}
        activeLimitAlertCount={activeLimitAlertCount}
        timingAlertCount={alerts.size}
        showCloseButton={railOverlay}
        onClose={() => setCompactRailOpen(false)}
      />
    </div>
  );
};
