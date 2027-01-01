import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ChannelConfig,
  DbcDetail,
  EngineStatusSnapshot,
  SignalSamplePoint,
} from '../types';
import {
  ACTIVE_SIGNAL_WINDOW_SECONDS,
  filterAndSortCatalogSignals,
  formatSignalLastSeenAge,
  groupCatalogSignalsByChannel,
  normalizeActiveWindowSeconds,
  type ActiveCatalogSignal,
} from '../utils/activeSignalCatalog';
import { formatShortcut } from '../utils/platformGuidance';
import {
  computeDerivedSeriesFromBuffers,
  inferDerivedUnit,
  makeDerivedSignalKey,
  validateDerivedSignalDraft,
  type DerivedSignalDefinition,
  type DerivedSignalOperator,
} from '../utils/derivedSignals';
import {
  buildPlottedSignalsCsv,
  canvasToPngBytes,
  encodeUtf8Bytes,
  saveExportBytes,
} from '../utils/signalExport';
import {
  evaluateSignalLimits,
  playWarningTone,
  validateSignalLimitBounds,
  type SignalLimitRule,
  type SignalLimitState,
} from '../utils/signalLimits';
import {
  computeSignalWatchTable,
  describeWatchScope,
  latestSignalBufferTime,
  type SignalWatchScope,
} from '../utils/signalWatch';
import {
  adaptGraphicsSettingsForTheme,
  GRAPHICS_TIME_SPAN_OPTIONS,
  TRACE_COLORS,
  hexToRgba,
  isLightColor,
  loadGraphicsSettings,
  saveGraphicsSettings,
  type GraphicsDisplaySettings,
  type PlotLayoutMode,
} from './graphicsConfig';
import { GraphicsSettingsPopover } from './GraphicsSettingsPopover';
import { LogComparisonPanel } from './LogComparisonPanel';
import { UdsLogViewerPanel } from './UdsLogViewerPanel';
import { RecordingTriggerControl } from './RecordingTriggerControl';
import { ResizableDock } from './ResizableDock';
import {
  drawCursorValueTags,
  drawDeltaTimeBadge,
  drawHoverReadout,
  drawRoundedRect,
  laneAt,
  type AnnotationTheme,
  type DrawnLane,
} from './plotAnnotations';
import {
  computeIntervalStats,
  firstSampleAtOrAfter,
  formatDeltaRate,
  formatReading,
  formatSignedReading,
  loadMeasurePreferences,
  nearestSampleTime,
  saveMeasurePreferences,
  traceValueAt,
  type MeasurePreferences,
} from '../utils/plotInspect';

export interface PlottedSignalConfig {
  key: string; // e.g. "CAN1.VCU_DriveCommand.TorqueRequestNm"
  label: string;
  unit: string;
  color: string;
  axis: 'Y1' | 'Y2';
  pane?: number; // 1-based subplot index used in 'grouped' mode
  visible?: boolean;
  yMin?: number | null;
  yMax?: number | null;
}

interface PlotLaneGroup {
  id: string;
  paneNumber: number;
  signals: PlottedSignalConfig[];
}

interface GraphicsWindowProps {
  signalBuffersRef: React.MutableRefObject<Map<string, SignalSamplePoint[]>>;
  bufferSessionEpoch?: number;
  availableSignals: ActiveCatalogSignal[];
  activeWindowSeconds?: number;
  onChangeActiveWindowSeconds?: (seconds: number) => void;
  derivedSignals?: DerivedSignalDefinition[];
  onUpsertDerivedSignal?: (def: DerivedSignalDefinition) => void;
  onRemoveDerivedSignal?: (id: string) => void;
  limitRules?: Record<string, SignalLimitRule>;
  limitStates?: Record<string, SignalLimitState>;
  alarmsMuted?: boolean;
  onUpdateLimitRule?: (key: string, patch: Partial<SignalLimitRule>) => void;
  onToggleAlarmsMuted?: () => void;
  dbcDetails?: Record<string, DbcDetail>;
  channels?: Record<string, ChannelConfig>;
  status?: EngineStatusSnapshot;
  wsConnected?: boolean;
  selectedSignals: PlottedSignalConfig[];
  onToggleSignal: (key: string, unit?: string) => void;
  onChangeAxis: (key: string, axis: 'Y1' | 'Y2') => void;
  onChangeColor: (key: string, color: string) => void;
  onToggleVisible: (key: string) => void;
  onChangeYBounds: (key: string, yMin: number | null, yMax: number | null) => void;
  onReorderSignal?: (key: string, delta: -1 | 1) => void;
  onSoloSignal?: (key: string) => void;
  onChangePane?: (key: string, pane: number) => void;
  onSeparateSignal?: (key: string, fromOverlay?: boolean) => void;
  onClearSignals?: () => void;
  timeWindowSec?: number;
  onChangeTimeWindowSec?: React.Dispatch<React.SetStateAction<number>>;
  panOffsetSec?: number;
  onChangePanOffsetSec?: React.Dispatch<React.SetStateAction<number>>;
  paused?: boolean;
  onChangePaused?: React.Dispatch<React.SetStateAction<boolean>>;
  autoScale?: boolean;
  onChangeAutoScale?: React.Dispatch<React.SetStateAction<boolean>>;
  cursorsEnabled?: boolean;
  onChangeCursorsEnabled?: React.Dispatch<React.SetStateAction<boolean>>;
  cursorAPct?: number;
  onChangeCursorAPct?: React.Dispatch<React.SetStateAction<number>>;
  cursorBPct?: number;
  onChangeCursorBPct?: React.Dispatch<React.SetStateAction<number>>;
  displaySettings?: GraphicsDisplaySettings;
  onChangeDisplaySettings?: (next: GraphicsDisplaySettings) => void;
  viewTitle?: string;
  viewOptions?: Array<{ id: string; name: string }>;
  activeViewId?: string;
  onSelectView?: (id: string) => void;
  theme?: 'dark' | 'light';
}

const PAD_TOP = 26;
const PAD_BOTTOM = 26;
const LANE_GAP = 14;
const MIN_LANE_HEIGHT = 124;
const SNAP_RADIUS_PX = 12;

function getPlotHorizontalGeometry(width: number, layoutMode: PlotLayoutMode, hasRightAxis = false) {
  const padL = 68;
  const padR = layoutMode === 'overlay' || hasRightAxis ? 68 : 18;
  const plotW = Math.max(80, width - padL - padR);
  return { padL, padR, plotW };
}

function formatAxisValue(v: number): string {
  const abs = Math.abs(v);
  if (abs >= 10000) return v.toFixed(0);
  if (abs >= 100) return v.toFixed(1);
  if (abs >= 1) return v.toFixed(2);
  if (abs === 0) return '0';
  return v.toFixed(3);
}

export const GraphicsWindow: React.FC<GraphicsWindowProps> = ({
  signalBuffersRef,
  bufferSessionEpoch = 0,
  availableSignals,
  activeWindowSeconds,
  onChangeActiveWindowSeconds,
  derivedSignals: controlledDerivedSignals,
  onUpsertDerivedSignal,
  onRemoveDerivedSignal,
  limitRules: controlledLimitRules,
  limitStates: controlledLimitStates,
  alarmsMuted: controlledAlarmsMuted,
  onUpdateLimitRule,
  onToggleAlarmsMuted,
  dbcDetails,
  channels,
  status,
  wsConnected = true,
  selectedSignals,
  onToggleSignal,
  onChangeAxis,
  onChangeColor,
  onToggleVisible,
  onChangeYBounds,
  onReorderSignal,
  onSoloSignal,
  onChangePane,
  onSeparateSignal,
  onClearSignals,
  timeWindowSec,
  onChangeTimeWindowSec,
  panOffsetSec: controlledPanOffsetSec,
  onChangePanOffsetSec,
  paused: controlledPaused,
  onChangePaused,
  autoScale: controlledAutoScale,
  onChangeAutoScale,
  cursorsEnabled: controlledCursorsEnabled,
  onChangeCursorsEnabled,
  cursorAPct: controlledCursorAPct,
  onChangeCursorAPct,
  cursorBPct: controlledCursorBPct,
  onChangeCursorBPct,
  displaySettings: controlledDisplaySettings,
  onChangeDisplaySettings,
  viewTitle,
  viewOptions,
  activeViewId,
  onSelectView,
  theme,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const [internalWindowSec, setInternalWindowSec] = useState<number>(15);
  const windowSec = timeWindowSec ?? internalWindowSec;
  const setWindowSec = onChangeTimeWindowSec ?? setInternalWindowSec;
  const [internalPanOffsetSec, setInternalPanOffsetSec] = useState<number>(0);
  const panOffsetSec = controlledPanOffsetSec ?? internalPanOffsetSec;
  const setPanOffsetSec = onChangePanOffsetSec ?? setInternalPanOffsetSec;
  const [internalPaused, setInternalPaused] = useState<boolean>(false);
  const paused = controlledPaused ?? internalPaused;
  const setPaused = onChangePaused ?? setInternalPaused;
  const [internalAutoScale, setInternalAutoScale] = useState<boolean>(true);
  const autoScale = controlledAutoScale ?? internalAutoScale;
  const setAutoScale = onChangeAutoScale ?? setInternalAutoScale;
  const [internalCursorsEnabled, setInternalCursorsEnabled] = useState<boolean>(true);
  const cursorsEnabled = controlledCursorsEnabled ?? internalCursorsEnabled;
  const setCursorsEnabled = onChangeCursorsEnabled ?? setInternalCursorsEnabled;
  const [internalCursorAPct, setInternalCursorAPct] = useState<number>(30);
  const cursorAPct = controlledCursorAPct ?? internalCursorAPct;
  const setCursorAPct = onChangeCursorAPct ?? setInternalCursorAPct;
  const [internalCursorBPct, setInternalCursorBPct] = useState<number>(75);
  const cursorBPct = controlledCursorBPct ?? internalCursorBPct;
  const setCursorBPct = onChangeCursorBPct ?? setInternalCursorBPct;
  const [signalSearch, setSignalSearch] = useState<string>('');
  const [readoutTick, setReadoutTick] = useState<number>(0);
  const [wrapSize, setWrapSize] = useState<{ width: number; height: number }>({
    width: 720,
    height: 360,
  });

  // Feature 12: Signal Browser Enhancements (Favorites, Group by Channel, Last Seen, Adjustable Active Window)
  const [localActiveWindowSec, setLocalActiveWindowSec] = useState<number>(
    ACTIVE_SIGNAL_WINDOW_SECONDS
  );
  const effectiveActiveWindowSec = activeWindowSeconds ?? localActiveWindowSec;
  const handleActiveWindowInput = (nextSec: number) => {
    const normalized = normalizeActiveWindowSeconds(nextSec);
    setLocalActiveWindowSec(normalized);
    onChangeActiveWindowSeconds?.(normalized);
  };

  const [favoriteKeys, setFavoriteKeys] = useState<Set<string>>(() => {
    try {
      if (typeof window === 'undefined') return new Set();
      const raw = window.localStorage.getItem('macvector.favoriteSignals.v1');
      if (!raw) return new Set();
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? new Set(arr.filter((x) => typeof x === 'string')) : new Set();
    } catch {
      return new Set();
    }
  });
  const [favoritesOnly, setFavoritesOnly] = useState<boolean>(false);
  const [groupByChannel, setGroupByChannel] = useState<boolean>(false);

  const toggleFavoriteKey = (key: string) => {
    setFavoriteKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      try {
        window.localStorage.setItem('macvector.favoriteSignals.v1', JSON.stringify(Array.from(next)));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  // Feature 7: Signal Watch Table state (sample scope + clean reset)
  const [watchScope, setWatchScope] = useState<SignalWatchScope>('since_reset');
  const [globalWatchResetRelTime, setGlobalWatchResetRelTime] = useState<number | null>(null);
  const [watchResetByKey, setWatchResetByKey] = useState<Record<string, number>>({});
  const lastSeenLatestBufferTimeRef = useRef<number>(0);

  // Clear stale watch reset cutoffs whenever buffers/measurement session restart
  useEffect(() => {
    setGlobalWatchResetRelTime(null);
    setWatchResetByKey({});
    lastSeenLatestBufferTimeRef.current = 0;
  }, [bufferSessionEpoch]);

  // Feature 9: Signal Limit Alarms & Audible Warning state (controlled from App workspace when provided, with standalone fallback)
  const [localLimitRules, setLocalLimitRules] = useState<Record<string, SignalLimitRule>>(() => {
    try {
      if (typeof window === 'undefined') return {};
      const raw = window.localStorage.getItem('macvector.signalLimitRules.v1');
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, SignalLimitRule>) : {};
    } catch {
      return {};
    }
  });
  const [localAlarmsMuted, setLocalAlarmsMuted] = useState<boolean>(false);
  const [localLimitStates, setLocalLimitStates] = useState<Record<string, SignalLimitState>>({});
  const localLimitStatesRef = useRef<Record<string, SignalLimitState>>({});
  const localLastBeepAtMsRef = useRef<number>(0);

  const limitRules = controlledLimitRules ?? localLimitRules;
  const alarmsMuted = controlledAlarmsMuted ?? localAlarmsMuted;
  const limitStates = controlledLimitStates ?? localLimitStates;

  const handleToggleAlarmsMuted = () => {
    if (onToggleAlarmsMuted) {
      onToggleAlarmsMuted();
    } else {
      setLocalAlarmsMuted((m) => !m);
    }
  };

  const updateLimitRule = (key: string, patch: Partial<SignalLimitRule>) => {
    if (onUpdateLimitRule) {
      onUpdateLimitRule(key, patch);
      return;
    }
    setLocalLimitRules((prev) => {
      const curr = prev[key] || { key, enabled: false, min: null, max: null };
      const updated: SignalLimitRule = { ...curr, ...patch, key };
      const next = { ...prev, [key]: updated };
      try {
        window.localStorage.setItem('macvector.signalLimitRules.v1', JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  // Feature 10: Export status feedback
  const [exportNotice, setExportNotice] = useState<{
    text: string;
    kind: 'ok' | 'info' | 'error';
  } | null>(null);

  // Feature 11: Derived Math Signals state
  const [localDerivedSignals, setLocalDerivedSignals] = useState<DerivedSignalDefinition[]>([]);
  const derivedSignals = controlledDerivedSignals ?? localDerivedSignals;
  const [mathName, setMathName] = useState<string>('PackPower');
  const [mathOpA, setMathOpA] = useState<string>('');
  const [mathOperator, setMathOperator] = useState<DerivedSignalOperator>('*');
  const [mathOpB, setMathOpB] = useState<string>('');
  const [mathUnit, setMathUnit] = useState<string>('');
  const [mathScaleText, setMathScaleText] = useState<string>('1');
  const [mathError, setMathError] = useState<string | null>(null);

  // Bottom Workspace Inspector Dock Tabs: Watch & Limits | Cursors | Trigger | Math | Log Compare | UDS Log
  const [inspectorTab, setInspectorTab] = useState<
    'watch' | 'cursors' | 'limits' | 'math' | 'trigger' | 'compare' | 'uds'
  >('watch');

  const [internalSettings, setInternalSettings] = useState<GraphicsDisplaySettings>(() =>
    loadGraphicsSettings()
  );
  const settings = controlledDisplaySettings ?? internalSettings;

  // Automatically swap default dark/light oscilloscope colors when the app theme changes,
  // preserving custom canvas presets and any user-customized grid or cursor settings.
  useEffect(() => {
    if (!theme || controlledDisplaySettings) return;
    setInternalSettings((prev) => adaptGraphicsSettingsForTheme(prev, theme));
  }, [theme, controlledDisplaySettings]);
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [canvasCursor, setCanvasCursor] = useState<'crosshair' | 'ew-resize' | 'grabbing'>('crosshair');

  const draggingCursorRef = useRef<'A' | 'B' | null>(null);
  const hoveredCursorRef = useRef<'A' | 'B' | null>(null);
  const frozenSignalRangesRef = useRef<Map<string, [number, number]>>(new Map());
  const frozenAxisRangesRef = useRef<{ Y1: [number, number]; Y2: [number, number] }>({
    Y1: [0, 100],
    Y2: [0, 100],
  });
  const fitOnceTriggerRef = useRef<number>(0);

  // Mouse readout. Kept in refs so that moving the mouse repaints the canvas without a React render.
  const hoverRef = useRef<{ x: number; y: number } | null>(null);
  const drawnFrameRef = useRef<{ lanes: DrawnLane[]; tMin: number }>({ lanes: [], tMin: 0 });
  const repaintPausedRef = useRef<() => void>(() => {});
  const [measurePrefs, setMeasurePrefs] = useState<MeasurePreferences>(loadMeasurePreferences);
  const updateMeasurePrefs = (patch: Partial<MeasurePreferences>) => {
    const next = { ...measurePrefs, ...patch };
    setMeasurePrefs(next);
    saveMeasurePreferences(next);
  };

  // Samples keep arriving while the chart is paused. Measure on a copy, so that moving a cursor
  // does not shift the chart and old samples do not roll out of the live buffers.
  const pausedBuffers = useMemo(() => {
    void bufferSessionEpoch;
    if (!paused) return null;
    const copy = new Map(Array.from(signalBuffersRef.current, ([key, pts]) => [key, pts.slice()]));
    // The app can start paused, before any sample arrives. An empty copy would keep the chart empty.
    return Array.from(copy.values()).some((pts) => pts.length > 0) ? copy : null;
  }, [paused, bufferSessionEpoch, signalBuffersRef]);
  const readPoints = useCallback(
    (key: string): SignalSamplePoint[] =>
      pausedBuffers?.get(key) ?? signalBuffersRef.current.get(key) ?? [],
    [pausedBuffers, signalBuffersRef]
  );
  const readLatestTime = useCallback(
    (sigs: PlottedSignalConfig[]): number => {
      let latest = 0;
      for (const s of sigs) {
        const pts = pausedBuffers ? pausedBuffers.get(s.key) : signalBuffersRef.current.get(s.key);
        if (pts && pts.length > 0) latest = Math.max(latest, pts[pts.length - 1].t);
      }
      return latest;
    },
    [pausedBuffers, signalBuffersRef]
  );
  const [fitTick, setFitTick] = useState<number>(0);

  const updateSettings = (next: GraphicsDisplaySettings) => {
    if (onChangeDisplaySettings) {
      onChangeDisplaySettings(next);
      return;
    }
    setInternalSettings(next);
    saveGraphicsSettings(next);
  };

  // Track wrapper viewport dimensions cleanly via ResizeObserver
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const syncSize = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) {
        setWrapSize({ width: el.clientWidth, height: el.clientHeight });
      }
    };
    syncSize();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => syncSize());
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Close settings popover on outside click or Escape
  useEffect(() => {
    if (!settingsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSettingsOpen(false);
    };
    const onDocClick = () => setSettingsOpen(false);
    window.addEventListener('keydown', onKey);
    window.addEventListener('click', onDocClick);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('click', onDocClick);
    };
  }, [settingsOpen]);

  const visibleSignals = useMemo(
    () => selectedSignals.filter((s) => s.visible !== false),
    [selectedSignals]
  );

  const soloActiveKey = useMemo(() => {
    if (selectedSignals.length <= 1) return null;
    if (visibleSignals.length === 1) return visibleSignals[0].key;
    return null;
  }, [selectedSignals.length, visibleSignals]);

  // Build subplot lanes for 'separate' (1 signal per graph) or 'grouped' (custom pane assignment)
  const plotLanes = useMemo<PlotLaneGroup[]>(() => {
    if (settings.layoutMode === 'separate') {
      return visibleSignals.map((sig, idx) => ({
        id: sig.key,
        paneNumber: idx + 1,
        signals: [sig],
      }));
    }
    if (settings.layoutMode === 'grouped') {
      const byPane = new Map<number, PlottedSignalConfig[]>();
      visibleSignals.forEach((sig, idx) => {
        const paneNum = sig.pane && sig.pane >= 1 ? sig.pane : idx + 1;
        const list = byPane.get(paneNum);
        if (list) list.push(sig);
        else byPane.set(paneNum, [sig]);
      });
      return Array.from(byPane.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([paneNum, sigs]) => ({
          id: `pane_${paneNum}`,
          paneNumber: paneNum,
          signals: sigs,
        }));
    }
    return [];
  }, [settings.layoutMode, visibleSignals]);

  // Distinct pane numbers across all selected signals for the custom pane selector
  const availablePaneNumbers = useMemo(() => {
    const nums = new Set<number>([1]);
    selectedSignals.forEach((s, idx) => {
      nums.add(s.pane && s.pane >= 1 ? s.pane : idx + 1);
    });
    const maxPane = Math.max(...Array.from(nums));
    const list: number[] = [];
    for (let i = 1; i <= maxPane; i++) list.push(i);
    return list;
  }, [selectedSignals]);

  const paneCounts = useMemo(() => {
    const counts = new Map<number, number>();
    selectedSignals.forEach((s, idx) => {
      const p = s.pane && s.pane >= 1 ? s.pane : idx + 1;
      counts.set(p, (counts.get(p) ?? 0) + 1);
    });
    return counts;
  }, [selectedSignals]);

  const isMultiLaneMode = settings.layoutMode === 'separate' || settings.layoutMode === 'grouped';
  const hasGroupedRightAxis =
    settings.layoutMode === 'grouped' &&
    plotLanes.some((lane) => lane.signals.length > 1 && lane.signals.some((s) => s.axis === 'Y2'));

  // Calculate exact canvas height & per-lane vertical geometry so React & Canvas stay 100% synced
  const canvasLayout = useMemo(() => {
    const containerW = Math.max(300, wrapSize.width);
    const containerH = Math.max(160, wrapSize.height);
    let targetHeight = containerH;

    if (isMultiLaneMode && plotLanes.length > 0) {
      const minNeeded =
        PAD_TOP +
        PAD_BOTTOM +
        plotLanes.length * MIN_LANE_HEIGHT +
        Math.max(0, plotLanes.length - 1) * LANE_GAP;
      targetHeight = Math.max(containerH, minNeeded);
    }

    const totalPlotH = Math.max(80, targetHeight - PAD_TOP - PAD_BOTTOM);
    const n = Math.max(1, plotLanes.length);
    const laneH = isMultiLaneMode && plotLanes.length > 0
      ? (totalPlotH - LANE_GAP * (n - 1)) / n
      : totalPlotH;

    const { padL, padR, plotW } = getPlotHorizontalGeometry(
      containerW,
      settings.layoutMode,
      hasGroupedRightAxis
    );

    return {
      width: containerW,
      height: targetHeight,
      totalPlotH,
      laneH,
      padL,
      padR,
      plotW,
    };
  }, [wrapSize, isMultiLaneMode, plotLanes.length, settings.layoutMode, hasGroupedRightAxis]);

  const handlePopSignalToSeparatePlot = (sigKey: string) => {
    const wasOverlay = settings.layoutMode === 'overlay';
    if (onSeparateSignal) {
      onSeparateSignal(sigKey, wasOverlay);
    }
    if (wasOverlay) {
      updateSettings({ ...settings, layoutMode: 'grouped' });
    }
  };

  // Signal Catalog strictly reflects live/replayed decoded numeric signals active within the adjustable active window
  const catalogSignals = useMemo(
    () =>
      filterAndSortCatalogSignals(availableSignals, {
        searchQuery: signalSearch,
        favorites: favoriteKeys,
        favoritesOnly,
      }),
    [availableSignals, signalSearch, favoriteKeys, favoritesOnly]
  );

  const groupedCatalogSignals = useMemo(
    () => (groupByChannel ? groupCatalogSignalsByChannel(catalogSignals, favoriteKeys) : []),
    [groupByChannel, catalogSignals, favoriteKeys]
  );

  const hasSearchFilter = signalSearch.trim().length > 0 || favoritesOnly;
  const hasAnyBoundDbc = useMemo(() => {
    if (!channels || !dbcDetails) return Object.keys(dbcDetails || {}).length > 0;
    return Object.values(channels).some((ch) => ch.enabled && ch.dbc_ids.length > 0);
  }, [channels, dbcDetails]);

  // Candidate operand signals for Derived Math Plots (active signals + plotted signals + DBC signals)
  const mathOperandOptions = useMemo(() => {
    const map = new Map<string, { key: string; unit: string }>();
    for (const s of availableSignals) {
      map.set(s.key, { key: s.key, unit: s.unit || '' });
    }
    for (const s of selectedSignals) {
      if (!s.key.startsWith('MATH.') && !map.has(s.key)) {
        map.set(s.key, { key: s.key, unit: s.unit || '' });
      }
    }
    if (channels && dbcDetails) {
      for (const ch of Object.values(channels)) {
        for (const dbcId of ch.dbc_ids || []) {
          const dbc = dbcDetails[dbcId];
          if (!dbc) continue;
          for (const msg of dbc.messages) {
            for (const sig of msg.signals) {
              const key = `${ch.id}.${msg.name}.${sig.name}`;
              if (!map.has(key)) {
                map.set(key, { key, unit: sig.unit || '' });
              }
            }
          }
        }
      }
    }
    return Array.from(map.values()).sort((a, b) =>
      a.key.localeCompare(b.key, undefined, { numeric: true })
    );
  }, [availableSignals, selectedSignals, channels, dbcDetails]);

  useEffect(() => {
    if (!mathOpA && mathOperandOptions.length > 0) {
      const volt = mathOperandOptions.find((o) => /volt/i.test(o.key));
      setMathOpA((volt || mathOperandOptions[0]).key);
    }
    if (!mathOpB && mathOperandOptions.length > 0) {
      const curr = mathOperandOptions.find((o) => /curr|amp|torque/i.test(o.key));
      const fallback = mathOperandOptions[1] || mathOperandOptions[0];
      setMathOpB((curr || fallback).key);
    }
  }, [mathOpA, mathOpB, mathOperandOptions]);

  const inferredMathUnit = useMemo(() => {
    const uA = mathOperandOptions.find((o) => o.key === mathOpA)?.unit || '';
    const uB = mathOperandOptions.find((o) => o.key === mathOpB)?.unit || '';
    return inferDerivedUnit(uA, mathOperator, uB);
  }, [mathOperandOptions, mathOpA, mathOpB, mathOperator]);

  // Keep local derived signal buffers updated when GraphicsWindow manages localDerivedSignals
  useEffect(() => {
    if (controlledDerivedSignals !== undefined) return;
    if (localDerivedSignals.length === 0) return;
    for (const def of localDerivedSignals) {
      const ptsA = signalBuffersRef.current.get(def.operandAKey) || [];
      const ptsB = signalBuffersRef.current.get(def.operandBKey) || [];
      signalBuffersRef.current.set(def.key, computeDerivedSeriesFromBuffers(def, ptsA, ptsB));
    }
  }, [controlledDerivedSignals, localDerivedSignals, readoutTick, signalBuffersRef]);

  // Periodic readout refresh at 5 Hz for semantic HTML Cursor Delta Measurement table
  useEffect(() => {
    if (paused) return;
    const timer = window.setInterval(() => setReadoutTick((n) => n + 1), 200);
    return () => window.clearInterval(timer);
  }, [paused]);

  // 60 FPS Canvas Oscilloscope Renderer (Supports Separate Subplots, Custom Panes & Overlay)
  useEffect(() => {
    let rafId = 0;

    const computeSignalsAutoRange = (
      sigs: PlottedSignalConfig[],
      tMin: number,
      tMax: number
    ): [number, number] | null => {
      let lo = Infinity;
      let hi = -Infinity;
      for (const sig of sigs) {
        const pts = readPoints(sig.key);
        for (let i = pts.length - 1; i >= 0; i--) {
          const p = pts[i];
          if (p.t < tMin) break;
          if (p.t <= tMax) {
            if (p.v < lo) lo = p.v;
            if (p.v > hi) hi = p.v;
          }
        }
      }
      if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
      if (Math.abs(hi - lo) < 1e-4) {
        const pad = Math.max(1, Math.abs(lo) * 0.1);
        return [lo - pad, hi + pad];
      }
      const margin = (hi - lo) * 0.14;
      return [lo - margin, hi + margin];
    };

    const drawGridLines = (
      ctx: CanvasRenderingContext2D,
      x0: number,
      y0: number,
      w: number,
      h: number,
      xDivs: number,
      yDivs: number
    ) => {
      if (!settings.gridVisible) return;

      const setDashForStyle = (isSub: boolean) => {
        if (isSub) {
          ctx.setLineDash([2, 3]);
        } else if (settings.gridStyle === 'dashed') {
          ctx.setLineDash([5, 4]);
        } else if (settings.gridStyle === 'dotted') {
          ctx.setLineDash([1.5, 3.5]);
        } else {
          ctx.setLineDash([]);
        }
      };

      if (settings.subGridVisible) {
        ctx.strokeStyle = hexToRgba(settings.gridColor, Math.max(0.03, settings.gridOpacity * 0.45));
        ctx.lineWidth = 0.75;
        setDashForStyle(true);

        const subY = yDivs * 2;
        for (let i = 1; i < subY; i += 2) {
          const y = y0 + (h * i) / subY;
          ctx.beginPath();
          ctx.moveTo(x0, y);
          ctx.lineTo(x0 + w, y);
          ctx.stroke();
        }
        const subX = xDivs * 2;
        for (let i = 1; i < subX; i += 2) {
          const x = x0 + (w * i) / subX;
          ctx.beginPath();
          ctx.moveTo(x, y0);
          ctx.lineTo(x, y0 + h);
          ctx.stroke();
        }
      }

      ctx.strokeStyle = hexToRgba(settings.gridColor, settings.gridOpacity);
      ctx.lineWidth = 1;
      setDashForStyle(false);

      for (let i = 0; i <= yDivs; i++) {
        const y = y0 + (h * i) / yDivs;
        ctx.beginPath();
        ctx.moveTo(x0, y);
        ctx.lineTo(x0 + w, y);
        ctx.stroke();
      }

      for (let i = 0; i <= xDivs; i++) {
        const x = x0 + (w * i) / xDivs;
        ctx.beginPath();
        ctx.moveTo(x, y0);
        ctx.lineTo(x, y0 + h);
        ctx.stroke();
      }
      ctx.setLineDash([]);
    };

    const drawPolyline = (
      ctx: CanvasRenderingContext2D,
      pts: SignalSamplePoint[],
      color: string,
      x0: number,
      y0: number,
      w: number,
      h: number,
      tMin: number,
      tMax: number,
      yMin: number,
      yMax: number
    ) => {
      if (!pts.length) return;
      ctx.save();
      ctx.beginPath();
      ctx.rect(x0, y0, w, h);
      ctx.clip();

      ctx.strokeStyle = color;
      ctx.lineWidth = settings.lineWidth;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      let started = false;
      const tSpan = Math.max(0.001, tMax - tMin);
      const ySpan = Math.max(1e-6, yMax - yMin);

      // Seek each frame because live buffers roll over in place. Keep the clipping margin.
      const start = firstSampleAtOrAfter(pts, tMin - 0.5);
      for (let i = start; i < pts.length; i++) {
        const p = pts[i];
        if (p.t > tMax + 0.5) break;
        const x = x0 + ((p.t - tMin) / tSpan) * w;
        const y = y0 + (1 - (p.v - yMin) / ySpan) * h;
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
      ctx.restore();
    };

    const drawCursorIntersections = (
      ctx: CanvasRenderingContext2D,
      pts: SignalSamplePoint[],
      sigColor: string,
      x0: number,
      y0: number,
      w: number,
      h: number,
      tA: number,
      tB: number,
      xA: number,
      xB: number,
      yMin: number,
      yMax: number,
      bgHex: string
    ) => {
      if (!pts.length) return;
      const ySpan = Math.max(1e-6, yMax - yMin);
      const markers = [
        { t: tA, x: xA, ring: settings.cursorAColor },
        { t: tB, x: xB, ring: settings.cursorBColor },
      ];
      ctx.save();
      ctx.beginPath();
      ctx.rect(x0 - 6, y0 - 6, w + 12, h + 12);
      ctx.clip();
      for (const m of markers) {
        const val = traceValueAt(pts, m.t);
        if (val === null) continue;
        const y = y0 + (1 - (val - yMin) / ySpan) * h;
        if (y < y0 - 4 || y > y0 + h + 4) continue;
        ctx.beginPath();
        ctx.arc(m.x, y, 4.2, 0, Math.PI * 2);
        ctx.fillStyle = sigColor;
        ctx.fill();
        ctx.lineWidth = 1.6;
        ctx.strokeStyle = bgHex;
        ctx.stroke();
      }
      ctx.restore();
    };

    const render = () => {
      const canvas = canvasRef.current;
      if (canvas) {
        const dpr = window.devicePixelRatio || 1;
        const { width, height, totalPlotH, laneH, padL, plotW } = canvasLayout;

        if (
          canvas.width !== Math.floor(width * dpr) ||
          canvas.height !== Math.floor(height * dpr)
        ) {
          canvas.width = Math.floor(width * dpr);
          canvas.height = Math.floor(height * dpr);
        }

        const ctx = canvas.getContext('2d');
        if (ctx) {
          const lightBg = isLightColor(settings.canvasBgColor);
          const axisLabelColor = lightBg ? '#334155' : '#94a3b8';
          const timeLabelColor = lightBg ? '#475569' : '#64748b';
          const laneBorderColor = lightBg
            ? 'rgba(15, 23, 42, 0.18)'
            : 'rgba(148, 163, 184, 0.22)';
          const laneFillColor = lightBg
            ? 'rgba(15, 23, 42, 0.025)'
            : 'rgba(255, 255, 255, 0.018)';
          const badgeBg = lightBg ? 'rgba(255, 255, 255, 0.9)' : 'rgba(12, 16, 23, 0.86)';

          ctx.save();
          ctx.scale(dpr, dpr);
          ctx.fillStyle = settings.canvasBgColor;
          ctx.fillRect(0, 0, width, height);

          // Determine latest time across plotted signals
          let maxT = readLatestTime(selectedSignals);
          if (maxT <= 0) maxT = windowSec;
          const tMax = Math.max(windowSec, maxT) - panOffsetSec;
          const tMin = tMax - windowSec;

          const tA = tMin + (cursorAPct / 100) * windowSec;
          const tB = tMin + (cursorBPct / 100) * windowSec;
          const xA = padL + (cursorAPct / 100) * plotW;
          const xB = padL + (cursorBPct / 100) * plotW;

          const drawnLanes: DrawnLane[] = [];

          const forceFitNow = fitOnceTriggerRef.current !== 0;

          if (visibleSignals.length === 0) {
            drawGridLines(
              ctx,
              padL,
              PAD_TOP,
              plotW,
              totalPlotH,
              settings.gridXDivisions,
              settings.gridYDivisions
            );
            ctx.fillStyle = axisLabelColor;
            ctx.font = '13px "Inter", sans-serif';
            ctx.textAlign = 'center';
            ctx.fillText(
              'Select or unhide signals from the left sidebar to plot waveforms',
              padL + plotW / 2,
              PAD_TOP + totalPlotH / 2
            );
          } else if (isMultiLaneMode) {
            // =================================================================
            // SEPARATE / GROUPED SUBPLOTS MODE — Distinct independent plots
            // =================================================================
            plotLanes.forEach((lane, idx) => {
              const laneY = PAD_TOP + idx * (laneH + LANE_GAP);
              const isSingleSig = lane.signals.length === 1;

              // Distinct subplot card surface & accent border
              ctx.fillStyle = laneFillColor;
              ctx.fillRect(padL, laneY, plotW, laneH);
              ctx.strokeStyle = isSingleSig
                ? hexToRgba(lane.signals[0].color, lightBg ? 0.35 : 0.32)
                : laneBorderColor;
              ctx.lineWidth = 1;
              ctx.strokeRect(padL, laneY, plotW, laneH);

              // Left color accent bar on each separate plot
              ctx.fillStyle = lane.signals[0].color;
              ctx.fillRect(padL, laneY, 2.5, laneH);

              drawGridLines(
                ctx,
                padL,
                laneY,
                plotW,
                laneH,
                settings.gridXDivisions,
                settings.gridYDivisions
              );

              const resolveGroupRange = (
                cacheKey: string,
                sigs: PlottedSignalConfig[]
              ): [number, number] => {
                if (sigs.length === 1) {
                  const s = sigs[0];
                  const hasManual =
                    !autoScale &&
                    s.yMin !== undefined &&
                    s.yMin !== null &&
                    s.yMax !== undefined &&
                    s.yMax !== null &&
                    s.yMax > s.yMin;
                  if (hasManual) {
                    return [s.yMin as number, s.yMax as number];
                  }
                }
                if (autoScale || forceFitNow || !frozenSignalRangesRef.current.has(cacheKey)) {
                  const autoR = computeSignalsAutoRange(sigs, tMin, tMax);
                  if (autoR) {
                    frozenSignalRangesRef.current.set(cacheKey, autoR);
                    return autoR;
                  }
                }
                return frozenSignalRangesRef.current.get(cacheKey) ?? [0, 100];
              };

              const y1Sigs = isSingleSig
                ? lane.signals
                : lane.signals.filter((s) => s.axis === 'Y1');
              const y2Sigs = isSingleSig
                ? []
                : lane.signals.filter((s) => s.axis === 'Y2');

              const [y1Min, y1Max] =
                y1Sigs.length > 0
                  ? resolveGroupRange(`${lane.id}_Y1`, y1Sigs)
                  : resolveGroupRange(`${lane.id}_ALL`, lane.signals);
              const [y2Min, y2Max] =
                y2Sigs.length > 0
                  ? resolveGroupRange(`${lane.id}_Y2`, y2Sigs)
                  : [y1Min, y1Max];

              // Draw Y-axis labels for this subplot
              ctx.font = '11px "JetBrains Mono", monospace';
              const yDivs = settings.gridYDivisions;
              const labelStep = yDivs > 8 ? 2 : 1;
              for (let i = 0; i <= yDivs; i++) {
                if (i !== 0 && i !== yDivs && i % labelStep !== 0) continue;
                const y = laneY + (laneH * i) / yDivs;
                const yText = i === 0 ? y + 8 : i === yDivs ? y - 2 : y + 3;

                if (y1Sigs.length > 0 || y2Sigs.length === 0) {
                  const val1 = y1Max - ((y1Max - y1Min) * i) / yDivs;
                  ctx.fillStyle = axisLabelColor;
                  ctx.textAlign = 'right';
                  ctx.fillText(formatAxisValue(val1), padL - 6, yText);
                }
                if (y2Sigs.length > 0) {
                  const val2 = y2Max - ((y2Max - y2Min) * i) / yDivs;
                  ctx.fillStyle = y2Sigs[0].color;
                  ctx.textAlign = 'left';
                  ctx.fillText(formatAxisValue(val2), padL + plotW + 6, yText);
                }
              }

              // Draw waveforms & cursor intersections inside this subplot
              const drawnLane: DrawnLane = { y: laneY, h: laneH, traces: [] };
              drawnLanes.push(drawnLane);
              for (const sig of lane.signals) {
                const pts = readPoints(sig.key);
                const [yMin, yMax] =
                  !isSingleSig && sig.axis === 'Y2' && y2Sigs.length > 0
                    ? [y2Min, y2Max]
                    : [y1Min, y1Max];
                drawnLane.traces.push({ ...sig, points: pts, yMin, yMax });
                drawPolyline(ctx, pts, sig.color, padL, laneY, plotW, laneH, tMin, tMax, yMin, yMax);
                if (cursorsEnabled) {
                  drawCursorIntersections(
                    ctx,
                    pts,
                    sig.color,
                    padL,
                    laneY,
                    plotW,
                    laneH,
                    tA,
                    tB,
                    xA,
                    xB,
                    yMin,
                    yMax,
                    settings.canvasBgColor
                  );
                }
              }

              // Draw top-left subplot header pill(s)
              let pillX = padL + 8;
              const pillY = laneY + 6;
              const pillH = 19;
              ctx.font = '600 11px "JetBrains Mono", monospace';

              for (const sig of lane.signals) {
                const pts = readPoints(sig.key);
                const latestPt = pts.length > 0 ? pts[pts.length - 1] : null;
                const latestText = latestPt
                  ? `${latestPt.v.toFixed(2)}${sig.unit ? ` ${sig.unit}` : ''}`
                  : 'waiting...';
                const prefix =
                  settings.layoutMode === 'grouped' ? `[P${lane.paneNumber}] ` : '';
                const titleText = `${prefix}${sig.label} · ${latestText}`;
                const textW = ctx.measureText(titleText).width;
                const maxAvail = Math.max(80, padL + plotW - 140 - pillX);
                const pillW = Math.min(maxAvail, textW + 24);
                if (pillX + pillW > padL + plotW - 110 && pillX > padL + 10) break;

                drawRoundedRect(ctx, pillX, pillY, pillW, pillH, 4);
                ctx.fillStyle = badgeBg;
                ctx.fill();
                ctx.strokeStyle = hexToRgba(sig.color, 0.55);
                ctx.lineWidth = 1;
                ctx.stroke();

                ctx.beginPath();
                ctx.arc(pillX + 9, pillY + pillH / 2, 3.5, 0, Math.PI * 2);
                ctx.fillStyle = sig.color;
                ctx.fill();

                ctx.save();
                ctx.beginPath();
                ctx.rect(pillX + 15, pillY, pillW - 19, pillH);
                ctx.clip();
                ctx.fillStyle = lightBg ? '#0f172a' : '#e2e8f0';
                ctx.textAlign = 'left';
                ctx.fillText(titleText, pillX + 17, pillY + 13);
                ctx.restore();

                pillX += pillW + 6;
              }
            });
          } else {
            // =================================================================
            // OVERLAY MODE — Shared canvas with Y1 (left) and Y2 (right) axes
            // =================================================================
            const computeAxisRange = (axis: 'Y1' | 'Y2'): [number, number] => {
              if (!autoScale && !forceFitNow) {
                return frozenAxisRangesRef.current[axis];
              }
              const axisSigs = visibleSignals.filter((s) => s.axis === axis);
              const computed = computeSignalsAutoRange(axisSigs, tMin, tMax);
              if (!computed) {
                return frozenAxisRangesRef.current[axis];
              }
              frozenAxisRangesRef.current[axis] = computed;
              return computed;
            };

            const [y1Min, y1Max] = computeAxisRange('Y1');
            const [y2Min, y2Max] = computeAxisRange('Y2');

            drawGridLines(
              ctx,
              padL,
              PAD_TOP,
              plotW,
              totalPlotH,
              settings.gridXDivisions,
              settings.gridYDivisions
            );

            ctx.font = '11px "JetBrains Mono", monospace';
            const yDivs = settings.gridYDivisions;
            const hasY2 = visibleSignals.some((s) => s.axis === 'Y2');
            for (let i = 0; i <= yDivs; i++) {
              const y = PAD_TOP + (totalPlotH * i) / yDivs;
              const y1Val = y1Max - ((y1Max - y1Min) * i) / yDivs;
              ctx.fillStyle = axisLabelColor;
              ctx.textAlign = 'right';
              ctx.fillText(formatAxisValue(y1Val), padL - 6, y + 3);

              if (hasY2) {
                const y2Val = y2Max - ((y2Max - y2Min) * i) / yDivs;
                ctx.fillStyle = settings.cursorBColor;
                ctx.textAlign = 'left';
                ctx.fillText(formatAxisValue(y2Val), padL + plotW + 6, y + 3);
              }
            }

            const drawnLane: DrawnLane = { y: PAD_TOP, h: totalPlotH, traces: [] };
            drawnLanes.push(drawnLane);
            for (const sig of visibleSignals) {
              const pts = readPoints(sig.key);
              const [yMin, yMax] = sig.axis === 'Y1' ? [y1Min, y1Max] : [y2Min, y2Max];
              drawnLane.traces.push({ ...sig, points: pts, yMin, yMax });
              drawPolyline(
                ctx,
                pts,
                sig.color,
                padL,
                PAD_TOP,
                plotW,
                totalPlotH,
                tMin,
                tMax,
                yMin,
                yMax
              );
              if (cursorsEnabled) {
                drawCursorIntersections(
                  ctx,
                  pts,
                  sig.color,
                  padL,
                  PAD_TOP,
                  plotW,
                  totalPlotH,
                  tA,
                  tB,
                  xA,
                  xB,
                  yMin,
                  yMax,
                  settings.canvasBgColor
                );
              }
            }
          }

          drawnFrameRef.current = { lanes: drawnLanes, tMin };

          if (forceFitNow) {
            fitOnceTriggerRef.current = 0;
          }

          // Shared Bottom Time X-Axis labels
          ctx.font = '11px "JetBrains Mono", monospace';
          ctx.fillStyle = timeLabelColor;
          ctx.textAlign = 'center';
          const xDivs = settings.gridXDivisions;
          const xLabelStep = xDivs > 12 ? 2 : 1;
          for (let i = 0; i <= xDivs; i++) {
            if (i !== 0 && i !== xDivs && i % xLabelStep !== 0) continue;
            const x = padL + (plotW * i) / xDivs;
            const tVal = tMin + ((tMax - tMin) * i) / xDivs;
            ctx.fillText(`${tVal.toFixed(1)}s`, x, PAD_TOP + totalPlotH + 17);
          }

          // =================================================================
          // SYNCHRONIZED DRAGGABLE MEASUREMENT CURSORS A & B (Across All Lanes)
          // =================================================================
          const viewTop = wrapRef.current?.scrollTop || 0;
          const annotationTheme: AnnotationTheme = {
            background: lightBg ? 'rgba(255, 255, 255, 0.95)' : 'rgba(12, 16, 23, 0.94)',
            text: lightBg ? '#0f172a' : '#e2e8f0',
            mutedText: axisLabelColor,
            border: laneBorderColor,
            canvasBg: settings.canvasBgColor,
          };
          if (cursorsEnabled) {
            const bandLeft = Math.min(xA, xB);
            const bandW = Math.abs(xB - xA);
            if (bandW > 1) {
              ctx.fillStyle = hexToRgba(settings.cursorAColor, lightBg ? 0.06 : 0.045);
              ctx.fillRect(bandLeft, PAD_TOP, bandW, totalPlotH);
            }

            const drawCursor = (id: 'A' | 'B', x: number, color: string) => {
              const isActive =
                draggingCursorRef.current === id || hoveredCursorRef.current === id;

              ctx.save();
              ctx.setLineDash(isActive ? [6, 3] : [5, 4]);
              ctx.strokeStyle = color;
              ctx.lineWidth = isActive ? 2.1 : 1.4;
              ctx.beginPath();
              ctx.moveTo(x, PAD_TOP);
              ctx.lineTo(x, PAD_TOP + totalPlotH);
              ctx.stroke();
              ctx.setLineDash([]);

              const handleW = 24;
              const handleH = 18;
              const hx = Math.max(padL - 8, Math.min(padL + plotW - handleW + 8, x - handleW / 2));
              const hy = viewTop + 4; // stay visible while stacked plots are scrolled

              drawRoundedRect(ctx, hx, hy, handleW, handleH, 4);
              ctx.fillStyle = color;
              ctx.fill();
              if (isActive) {
                ctx.strokeStyle = lightBg ? '#0f172a' : '#ffffff';
                ctx.lineWidth = 1.5;
                ctx.stroke();
              }

              ctx.fillStyle = '#090d14';
              ctx.font = '700 11px "JetBrains Mono", monospace';
              ctx.textAlign = 'center';
              ctx.fillText(id, hx + handleW / 2, hy + 12.5);
              ctx.restore();
            };

            drawCursor('A', xA, settings.cursorAColor);
            drawCursor('B', xB, settings.cursorBColor);

            drawCursorValueTags(ctx, {
              lanes: drawnLanes,
              xA,
              xB,
              tA,
              tB,
              padL,
              plotW,
              theme: annotationTheme,
            });
            drawDeltaTimeBadge(ctx, {
              xA,
              xB,
              dt: tB - tA,
              top: viewTop + 4,
              padL,
              plotW,
              theme: annotationTheme,
            });
          }

          const hover = hoverRef.current;
          if (measurePrefs.hoverValues && hover && hover.x >= padL && hover.x <= padL + plotW) {
            drawHoverReadout(ctx, {
              lanes: drawnLanes,
              x: hover.x,
              y: hover.y,
              t: tMin + ((hover.x - padL) / plotW) * windowSec,
              tA: cursorsEnabled ? tA : null,
              tB: cursorsEnabled ? tB : null,
              plotTop: PAD_TOP,
              plotH: totalPlotH,
              viewTop,
              viewH: wrapSize.height,
              padL,
              plotW,
              theme: annotationTheme,
            });
          }

          ctx.restore();
        }
      }
      if (!paused) {
        rafId = window.requestAnimationFrame(render);
      }
    };

    rafId = window.requestAnimationFrame(render);
    repaintPausedRef.current = () => {
      if (!paused) return; // the live loop repaints anyway
      window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(render);
    };
    return () => window.cancelAnimationFrame(rafId);
  }, [
    selectedSignals,
    visibleSignals,
    plotLanes,
    isMultiLaneMode,
    canvasLayout,
    wrapSize.height,
    readPoints,
    readLatestTime,
    measurePrefs.hoverValues,
    windowSec,
    panOffsetSec,
    paused,
    autoScale,
    cursorsEnabled,
    cursorAPct,
    cursorBPct,
    settings,
    fitTick,
  ]);

  // Compute semantic cursor delta measurements & current chart window bounds
  const cursorMetrics = useMemo(() => {
    void readoutTick;
    let maxT = readLatestTime(selectedSignals);
    if (maxT <= 0) maxT = windowSec;
    const tMax = Math.max(windowSec, maxT) - panOffsetSec;
    const tMin = tMax - windowSec;
    const tA = tMin + (cursorAPct / 100) * windowSec;
    const tB = tMin + (cursorBPct / 100) * windowSec;
    const dt = tB - tA;

    const rows = selectedSignals.map((sig, idx) => {
      const pts = readPoints(sig.key);
      const valA = traceValueAt(pts, tA);
      const valB = traceValueAt(pts, tB);
      const dy = valA !== null && valB !== null ? valB - valA : null;
      const latestVal = pts.length > 0 ? pts[pts.length - 1].v : null;
      return {
        ...sig,
        resolvedPane: sig.pane && sig.pane >= 1 ? sig.pane : idx + 1,
        latestVal,
        valA,
        valB,
        dy,
        stats: computeIntervalStats(pts, tA, tB),
      };
    });

    return { tMin, tMax, tA, tB, dt, rows };
  }, [selectedSignals, readPoints, readLatestTime, windowSec, panOffsetSec, cursorAPct, cursorBPct, readoutTick]);

  // Feature 7: Signal Watch Table (current, min, max, mean, units, sample scope, reset)
  const watchRows = useMemo(() => {
    void readoutTick;
    return computeSignalWatchTable(
      selectedSignals.map((s) => ({
        key: s.key,
        label: s.label,
        unit: s.unit,
        color: s.color,
      })),
      signalBuffersRef.current,
      watchScope,
      {
        windowBounds: { tMin: cursorMetrics.tMin, tMax: cursorMetrics.tMax },
        resetAtByKey: watchResetByKey,
        globalResetRelTime: globalWatchResetRelTime,
      }
    );
  }, [
    selectedSignals,
    signalBuffersRef,
    watchScope,
    cursorMetrics.tMin,
    cursorMetrics.tMax,
    watchResetByKey,
    globalWatchResetRelTime,
    readoutTick,
  ]);

  // Feature 7: Also detect spontaneous buffer clearance or rel_time rewind (e.g. standalone tests or measurement restart)
  useEffect(() => {
    const currLatest = latestSignalBufferTime(signalBuffersRef.current);
    const prevLatest = lastSeenLatestBufferTimeRef.current;
    if (
      (prevLatest > 0 && currLatest === 0) ||
      (prevLatest > 0 && currLatest > 0 && currLatest + 0.25 < prevLatest)
    ) {
      setGlobalWatchResetRelTime(null);
      setWatchResetByKey({});
    }
    lastSeenLatestBufferTimeRef.current = currLatest;
  }, [readoutTick, signalBuffersRef]);

  const handleResetAllWatchStats = () => {
    const latest = latestSignalBufferTime(
      signalBuffersRef.current,
      selectedSignals.map((s) => s.key)
    );
    setWatchScope('since_reset');
    setGlobalWatchResetRelTime(latest);
    setWatchResetByKey({});
  };

  const handleResetSingleWatchRow = (key: string) => {
    const latest = latestSignalBufferTime(signalBuffersRef.current, [key]);
    setWatchScope('since_reset');
    setWatchResetByKey((prev) => ({ ...prev, [key]: latest }));
  };

  // Standalone fallback limit evaluation only when App does not pass controlled limitStates
  useEffect(() => {
    if (controlledLimitStates !== undefined) return;
    const latestMap = new Map<string, number | null>();
    for (const s of selectedSignals) {
      const pts = signalBuffersRef.current.get(s.key);
      latestMap.set(s.key, pts && pts.length > 0 ? pts[pts.length - 1].v : null);
    }
    for (const key of Object.keys(limitRules)) {
      if (!latestMap.has(key)) {
        const pts = signalBuffersRef.current.get(key);
        latestMap.set(key, pts && pts.length > 0 ? pts[pts.length - 1].v : null);
      }
    }

    const nowMs = Date.now();
    const evalRes = evaluateSignalLimits({
      rules: limitRules,
      latestValues: latestMap,
      prevStates: localLimitStatesRef.current,
      nowMs,
      muted: alarmsMuted,
      lastBeepAtMs: localLastBeepAtMsRef.current,
    });

    localLimitStatesRef.current = evalRes.states;
    localLastBeepAtMsRef.current = evalRes.nextLastBeepAtMs;
    setLocalLimitStates(evalRes.states);

    if (evalRes.shouldPlaySound) {
      playWarningTone();
    }
  }, [controlledLimitStates, readoutTick, selectedSignals, limitRules, alarmsMuted, signalBuffersRef]);

  const visibleLimitAlerts = useMemo(
    () => Object.values(limitStates).filter((st) => st.breached || st.transientBreach),
    [limitStates]
  );

  // Pointer interaction helpers for smooth direct dragging of BOTH Cursor A and Cursor B
  const computePctFromPointer = (clientX: number, clientY: number, rect: DOMRect) => {
    const { padL, plotW } = getPlotHorizontalGeometry(
      rect.width,
      settings.layoutMode,
      hasGroupedRightAxis
    );
    const rawPct = ((clientX - rect.left - padL) / plotW) * 100;
    const clamped = Math.max(0, Math.min(100, rawPct));

    // Snapping needs a still chart: on a moving one the samples leave the cursor immediately.
    if (paused && measurePrefs.snapToSamples) {
      const { lanes, tMin } = drawnFrameRef.current;
      const traces = laneAt(lanes, clientY - rect.top)?.traces ?? [];
      const t = nearestSampleTime(
        traces.map((trace) => trace.points),
        tMin + (clamped / 100) * windowSec
      );
      if (t !== null) {
        const snapped = ((t - tMin) / windowSec) * 100;
        const distancePx = (Math.abs(snapped - clamped) / 100) * plotW;
        if (snapped >= 0 && snapped <= 100 && distancePx <= SNAP_RADIUS_PX) return snapped;
      }
    }
    return Math.round(clamped * 10) / 10;
  };

  const setHover = (next: { x: number; y: number } | null) => {
    hoverRef.current = next;
    repaintPausedRef.current();
  };

  const hitTestCursor = (clientX: number, rect: DOMRect): 'A' | 'B' | null => {
    if (!cursorsEnabled) return null;
    const { padL, plotW } = getPlotHorizontalGeometry(
      rect.width,
      settings.layoutMode,
      hasGroupedRightAxis
    );
    const localX = clientX - rect.left;
    const xA = padL + (cursorAPct / 100) * plotW;
    const xB = padL + (cursorBPct / 100) * plotW;
    const dA = Math.abs(localX - xA);
    const dB = Math.abs(localX - xB);
    const hitRadius = 15;
    if (Math.min(dA, dB) <= hitRadius) {
      return dA <= dB ? 'A' : 'B';
    }
    return null;
  };

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const pct = computePctFromPointer(e.clientX, e.clientY, rect);
    setCursorsEnabled(true);

    const directHit = hitTestCursor(e.clientX, rect);
    let target: 'A' | 'B';
    if (directHit) {
      target = directHit;
    } else if (e.shiftKey) {
      target = 'B';
    } else {
      target = Math.abs(pct - cursorAPct) <= Math.abs(pct - cursorBPct) ? 'A' : 'B';
    }

    draggingCursorRef.current = target;
    hoveredCursorRef.current = target;
    setHover(null); // the A/B tags show the values during a drag
    setCanvasCursor('grabbing');
    e.currentTarget.setPointerCapture(e.pointerId);

    if (target === 'A') {
      setCursorAPct(pct);
    } else {
      setCursorBPct(pct);
    }
  };

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (draggingCursorRef.current) {
      const pct = computePctFromPointer(e.clientX, e.clientY, rect);
      if (draggingCursorRef.current === 'A') {
        setCursorAPct(pct);
      } else {
        setCursorBPct(pct);
      }
      return;
    }

    const hit = hitTestCursor(e.clientX, rect);
    hoveredCursorRef.current = hit;
    setHover({ x: e.clientX - rect.left, y: e.clientY - rect.top });
    setCanvasCursor(hit ? 'ew-resize' : 'crosshair');
  };

  const handleCanvasPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (draggingCursorRef.current) {
      draggingCursorRef.current = null;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      const rect = e.currentTarget.getBoundingClientRect();
      const hit = hitTestCursor(e.clientX, rect);
      hoveredCursorRef.current = hit;
      setCanvasCursor(hit ? 'ew-resize' : 'crosshair');
    }
  };

  const handleCanvasPointerLeave = () => {
    if (!draggingCursorRef.current) {
      hoveredCursorRef.current = null;
      setHover(null);
      setCanvasCursor('crosshair');
    }
  };

  const handleFitOnce = () => {
    fitOnceTriggerRef.current = Date.now();
    setFitTick((t) => t + 1);
  };

  const handleExportPng = async () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    try {
      const bytes = await canvasToPngBytes(canvas);
      const filename = `macvector_oscilloscope_${Date.now()}.png`;
      const res = await saveExportBytes(filename, bytes, 'image/png');
      if (!res.cancelled) {
        setExportNotice({
          text: `Saved chart PNG (${filename}).`,
          kind: 'ok',
        });
      }
    } catch (err) {
      setExportNotice({
        text: `PNG export failed: ${err instanceof Error ? err.message : String(err)}`,
        kind: 'error',
      });
    }
  };

  const handleExportCsv = async () => {
    try {
      const csvText = buildPlottedSignalsCsv(selectedSignals, signalBuffersRef.current);
      const bytes = encodeUtf8Bytes(csvText);
      const filename = `macvector_signals_${Date.now()}.csv`;
      const res = await saveExportBytes(filename, bytes, 'text/csv;charset=utf-8');
      if (!res.cancelled) {
        setExportNotice({
          text: `Saved plotted signal data CSV (${filename}).`,
          kind: 'ok',
        });
      }
    } catch (err) {
      setExportNotice({
        text: `CSV export failed: ${err instanceof Error ? err.message : String(err)}`,
        kind: 'error',
      });
    }
  };

  const handleCreateDerivedSignal = () => {
    const scaleNum = Number(mathScaleText);
    const err = validateDerivedSignalDraft({
      name: mathName,
      operandAKey: mathOpA,
      operator: mathOperator,
      operandBKey: mathOpB,
      scale: scaleNum,
    });
    if (err) {
      setMathError(err);
      return;
    }
    setMathError(null);
    const id = `derived_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const existingKeys = new Set<string>([
      ...derivedSignals.map((d) => d.key),
      ...selectedSignals.map((s) => s.key),
      ...Array.from(signalBuffersRef.current.keys()),
    ]);
    const key = makeDerivedSignalKey(mathName, undefined, existingKeys);
    const resolvedUnit = mathUnit.trim() || inferredMathUnit;
    const def: DerivedSignalDefinition = {
      id,
      key,
      name: mathName.trim(),
      operandAKey: mathOpA,
      operator: mathOperator,
      operandBKey: mathOpB,
      scale: Number.isFinite(scaleNum) ? scaleNum : 1,
      offset: 0,
      unit: resolvedUnit,
    };

    const ptsA = signalBuffersRef.current.get(def.operandAKey) || [];
    const ptsB = signalBuffersRef.current.get(def.operandBKey) || [];
    signalBuffersRef.current.set(def.key, computeDerivedSeriesFromBuffers(def, ptsA, ptsB));

    if (onUpsertDerivedSignal) {
      onUpsertDerivedSignal(def);
    } else {
      setLocalDerivedSignals((prev) => [...prev, def]);
    }

    if (!selectedSignals.some((s) => s.key === def.key)) {
      onToggleSignal(def.key, def.unit);
    }
  };

  const handleDeleteDerivedSignal = (def: DerivedSignalDefinition) => {
    if (selectedSignals.some((s) => s.key === def.key)) {
      onToggleSignal(def.key, def.unit);
    }
    signalBuffersRef.current.delete(def.key);
    if (onRemoveDerivedSignal) {
      onRemoveDerivedSignal(def.id);
    } else {
      setLocalDerivedSignals((prev) => prev.filter((d) => d.id !== def.id));
    }
  };

  const renderLayoutToggle = (idPrefix: string) => (
    <div className="segmented-toggle" role="group" aria-label="Plot Layout Mode">
      <button
        id={`${idPrefix}-separate`}
        type="button"
        className={`segmented-btn ${settings.layoutMode === 'separate' ? 'active' : ''}`}
        onClick={() => updateSettings({ ...settings, layoutMode: 'separate' })}
        title="Separate Graphs: display every signal in its own individual plot with an independent Y-axis"
      >
        Separate
      </button>
      <button
        id={`${idPrefix}-grouped`}
        type="button"
        className={`segmented-btn ${settings.layoutMode === 'grouped' ? 'active' : ''}`}
        onClick={() => updateSettings({ ...settings, layoutMode: 'grouped' })}
        title="Custom Panes: assign signals freely to Plot 1, Plot 2, Plot 3… to group or separate specific signals"
      >
        Custom Panes
      </button>
      <button
        id={`${idPrefix}-overlay`}
        type="button"
        className={`segmented-btn ${settings.layoutMode === 'overlay' ? 'active' : ''}`}
        onClick={() => updateSettings({ ...settings, layoutMode: 'overlay' })}
        title="Overlay: combine all signals on a single shared graph with dual Y1/Y2 axes"
      >
        Overlay
      </button>
    </div>
  );

  return (
    <section className="panel" aria-label="Graphics Real-Time Signal Plotter">
      <div className="panel-header" style={{ position: 'relative' }}>
        <div className="panel-title-group">
          <h2 className="panel-title">Graphics Window</h2>
          {viewOptions && viewOptions.length > 1 && onSelectView ? (
            <select
              id="sel-graphics-view"
              aria-label="Active Graphics Plotter view"
              className="select select-xs"
              style={{ maxWidth: '160px', fontWeight: 600 }}
              value={activeViewId ?? viewOptions[0].id}
              onChange={(e) => onSelectView(e.target.value)}
              title="Switch Graphics Plotter view in this pane"
            >
              {viewOptions.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
            </select>
          ) : viewTitle ? (
            <span className="badge" title={`Active Graphics Plotter view: ${viewTitle}`}>
              {viewTitle}
            </span>
          ) : null}
          <span className="badge badge-sky mono panel-count-badge">
            {visibleSignals.length}/{selectedSignals.length} traces
          </span>
          <span className="badge badge-teal">
            {settings.layoutMode === 'separate'
              ? `${plotLanes.length} separate plots`
              : settings.layoutMode === 'grouped'
              ? `${plotLanes.length} custom panes`
              : '1 shared overlay'}
          </span>
        </div>

        <div className="panel-toolbar">
          {/* Separate / Custom Panes / Overlay Plot Layout Toggle */}
          {renderLayoutToggle('btn-graphics-layout')}

          <select
            id="sel-graphics-window-sec"
            name="graphics_time_window"
            className="select mono"
            value={windowSec}
            onChange={(e) => setWindowSec(Number(e.target.value))}
            title="Oscilloscope Time Span"
          >
            {GRAPHICS_TIME_SPAN_OPTIONS.map((sec) => (
              <option key={sec} value={sec}>
                Span: {sec}s
              </option>
            ))}
          </select>

          <button
            id="btn-graphics-pan-back"
            type="button"
            className="btn btn-xs"
            onClick={() => setPanOffsetSec((p) => p + windowSec * 0.25)}
            title="Pan Back in Time"
          >
            ◀ Pan
          </button>
          <button
            id="btn-graphics-pan-live"
            type="button"
            className="btn btn-xs"
            disabled={panOffsetSec === 0}
            onClick={() => setPanOffsetSec(0)}
          >
            Live Edge
          </button>

          <button
            id="btn-graphics-autoscale"
            type="button"
            className={`btn btn-xs ${autoScale ? 'btn-active' : ''}`}
            onClick={() => setAutoScale((p) => !p)}
            title={
              autoScale
                ? 'Auto-Scale Y is active (each separate plot scales independently)'
                : 'Auto-Scale Y is frozen — use Fit Y or edit per-signal Y bounds'
            }
          >
            Auto-Scale Y
          </button>

          {!autoScale && (
            <button
              id="btn-graphics-fit-y"
              type="button"
              className="btn btn-xs"
              onClick={handleFitOnce}
              title="Snap-fit Y axes once to current visible signal data"
            >
              Fit Y
            </button>
          )}

          <button
            id="btn-graphics-cursors"
            type="button"
            className={`btn btn-xs ${cursorsEnabled ? 'btn-primary' : ''}`}
            onClick={() => setCursorsEnabled((p) => !p)}
          >
            Cursors A/B
          </button>
          <button
            id="btn-graphics-hover-values"
            type="button"
            className={`btn btn-xs ${measurePrefs.hoverValues ? 'btn-primary' : ''}`}
            aria-pressed={measurePrefs.hoverValues}
            onClick={() => updateMeasurePrefs({ hoverValues: !measurePrefs.hoverValues })}
            title="Show signal values at the mouse position on the chart"
          >
            Hover Values
          </button>

          <button
            id="btn-graphics-pause"
            type="button"
            className={`btn btn-xs ${paused ? 'btn-active' : ''}`}
            onClick={() => setPaused((p) => !p)}
          >
            {paused ? '▶ Resume' : '⏸ Pause'}
          </button>

          <div style={{ position: 'relative' }}>
            <button
              id="btn-graphics-display-settings"
              type="button"
              className={`btn btn-xs ${settingsOpen ? 'btn-primary' : ''}`}
              onClick={(e) => {
                e.stopPropagation();
                setSettingsOpen((o) => !o);
              }}
              title="Customize grid density, background & grid colors, and signal colors"
            >
              ⚙ Grid & Colors
            </button>

            {settingsOpen && (
              <GraphicsSettingsPopover
                settings={settings}
                selectedSignals={selectedSignals}
                onChange={updateSettings}
                onChangeSignalColor={onChangeColor}
                onClose={() => setSettingsOpen(false)}
              />
            )}
          </div>

          <button
            id="btn-graphics-mute-alarms"
            type="button"
            className={`btn btn-xs ${alarmsMuted ? 'btn-active' : ''}`}
            onClick={handleToggleAlarmsMuted}
            title={
              alarmsMuted
                ? 'Audible limit breach warnings are muted — click to unmute'
                : 'Mute audible signal limit warnings'
            }
          >
            {alarmsMuted ? '🔇 Muted' : '🔔 Sound'}
          </button>

          <button id="btn-graphics-export-png" type="button" className="btn btn-xs" onClick={() => void handleExportPng()}>
            PNG
          </button>
          <button id="btn-graphics-export-csv" type="button" className="btn btn-xs" onClick={() => void handleExportCsv()}>
            CSV
          </button>
        </div>
      </div>

      {/* Active & Transient Signal Limit Breach Warning Banner (clears automatically upon recovery / transient hold expiry) */}
      {visibleLimitAlerts.length > 0 && (
        <div
          id="graphics-limit-breach-banner"
          role="alert"
          className="notice-banner notice-banner-error"
          style={{
            margin: '6px 10px 0 10px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '10px',
            flexWrap: 'wrap',
          }}
        >
          <div className="mono text-xs" style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            <strong>⚠ LIMIT ALERT ({visibleLimitAlerts.length}):</strong>
            {visibleLimitAlerts.map((b) => {
              const sigMeta = selectedSignals.find((s) => s.key === b.key);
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
                  {unit} ({b.transientDirection === 'high' ? `> ${b.transientThreshold}` : `< ${b.transientThreshold}`}
                  {unit} · recovered)
                </span>
              );
            })}
          </div>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            <button
              type="button"
              className="btn btn-xs"
              onClick={handleToggleAlarmsMuted}
            >
              {alarmsMuted ? 'Unmute Sound' : 'Mute Sound'}
            </button>
            <button
              type="button"
              className="btn btn-xs"
              onClick={() => setInspectorTab('limits')}
            >
              Edit Limits
            </button>
          </div>
        </div>
      )}

      {exportNotice && (
        <div
          className={`notice-banner ${
            exportNotice.kind === 'error' ? 'notice-banner-error' : 'notice-banner-ok'
          }`}
          style={{
            margin: '6px 10px 0 10px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
          }}
        >
          <span className="text-xs">{exportNotice.text}</span>
          <button
            type="button"
            className="btn btn-xs"
            onClick={() => setExportNotice(null)}
          >
            ×
          </button>
        </div>
      )}

      <div className="graphics-layout">
        {/* Left Sidebar: Active Plotted Signals Manager + DBC Signal Catalog */}
        <aside className="signal-picker-sidebar" aria-label="DBC Signal Picker">
          {/* Active Plotted Signals Section — Manage, Separate, Solo & Reorder */}
          <div className="active-traces-box">
            <div className="active-traces-header">
              <h3 className="section-heading">Active Plots ({selectedSignals.length})</h3>
              <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
                {settings.layoutMode !== 'separate' && selectedSignals.length > 1 && (
                  <button
                    id="btn-graphics-separate-all"
                    type="button"
                    className="btn btn-xs btn-primary"
                    onClick={() => updateSettings({ ...settings, layoutMode: 'separate' })}
                    title="Put every active signal into its own separate plot"
                  >
                    Separate All
                  </button>
                )}
                {onClearSignals && selectedSignals.length > 0 && (
                  <button
                    id="btn-graphics-clear-signals"
                    type="button"
                    className="btn btn-xs"
                    onClick={onClearSignals}
                    title="Remove all plotted signals"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>

            {renderLayoutToggle('btn-sidebar-layout')}

            {selectedSignals.length === 0 ? (
              <div className="text-muted-xs" style={{ padding: '6px 2px' }}>
                No active signals. Pick signals below or click <strong>+ Plot</strong> in Trace SIG.
              </div>
            ) : (
              <div className="active-traces-list">
                {selectedSignals.map((sig, idx) => {
                  const isVisible = sig.visible !== false;
                  const isSolo = soloActiveKey === sig.key;
                  const resolvedPane = sig.pane && sig.pane >= 1 ? sig.pane : idx + 1;
                  const sharesPaneInGrouped =
                    settings.layoutMode === 'grouped' && (paneCounts.get(resolvedPane) ?? 0) > 1;
                  const rowMetric = cursorMetrics.rows[idx];
                  const liveText =
                    rowMetric && rowMetric.latestVal !== null
                      ? `${rowMetric.latestVal.toFixed(2)}${sig.unit ? ` ${sig.unit}` : ''}`
                      : 'waiting…';

                  return (
                    <div
                      key={sig.key}
                      className="active-trace-card"
                      style={{
                        borderColor: hexToRgba(sig.color, 0.5),
                        opacity: isVisible ? 1 : 0.55,
                      }}
                    >
                      <div className="active-trace-top">
                        <input
                          type="color"
                          className="color-swatch-input compact"
                          value={sig.color}
                          title={`Change trace color for ${sig.label}`}
                          onChange={(e) => onChangeColor(sig.key, e.target.value)}
                        />
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div
                            className="mono text-xs"
                            style={{
                              fontWeight: 700,
                              color: sig.color,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                            title={sig.key}
                          >
                            {sig.label}
                          </div>
                          <div className="mono text-muted-xs">{liveText}</div>
                        </div>
                        <button
                          id={`btn-remove-plot-${idx}`}
                          type="button"
                          className="btn btn-xs trace-icon-btn"
                          onClick={() => onToggleSignal(sig.key, sig.unit)}
                          title={`Remove ${sig.label} from plot`}
                        >
                          ✕
                        </button>
                      </div>

                      <div className="active-trace-controls">
                        {settings.layoutMode === 'separate' && (
                          <span className="badge mono" title="Dedicated independent subplot">
                            Plot #{idx + 1}
                          </span>
                        )}

                        {settings.layoutMode === 'grouped' && (
                          <>
                            <select
                              aria-label={`Select plot pane for ${sig.label}`}
                              className="select select-xs mono"
                              style={{ padding: '1px 4px', height: '22px' }}
                              value={resolvedPane}
                              onChange={(e) => {
                                const val = e.target.value;
                                if (val === 'NEW') {
                                  handlePopSignalToSeparatePlot(sig.key);
                                } else if (onChangePane) {
                                  onChangePane(sig.key, Number(val));
                                }
                              }}
                            >
                              {availablePaneNumbers.map((pNum) => (
                                <option key={pNum} value={pNum}>
                                  Plot {pNum}
                                </option>
                              ))}
                              <option value="NEW">+ New Plot</option>
                            </select>
                            {sharesPaneInGrouped && (
                              <button
                                type="button"
                                className="btn btn-xs btn-primary"
                                onClick={() => handlePopSignalToSeparatePlot(sig.key)}
                                title="Separate this signal into its own new plot pane"
                              >
                                Separate
                              </button>
                            )}
                          </>
                        )}

                        {settings.layoutMode === 'overlay' && (
                          <>
                            <select
                              id={`sel-axis-${sig.key}`}
                              aria-label={`Axis for ${sig.label}`}
                              className="select select-xs mono"
                              style={{ padding: '1px 4px', height: '22px' }}
                              value={sig.axis}
                              onChange={(e) =>
                                onChangeAxis(sig.key, e.target.value as 'Y1' | 'Y2')
                              }
                            >
                              <option value="Y1">Y1</option>
                              <option value="Y2">Y2</option>
                            </select>
                            {selectedSignals.length > 1 && (
                              <button
                                type="button"
                                className="btn btn-xs btn-primary"
                                onClick={() => handlePopSignalToSeparatePlot(sig.key)}
                                title="Pop this signal out into its own separate plot"
                              >
                                Separate
                              </button>
                            )}
                          </>
                        )}

                        <div style={{ display: 'inline-flex', gap: '3px', marginLeft: 'auto' }}>
                          {onSoloSignal && selectedSignals.length > 1 && (
                            <button
                              type="button"
                              className={`btn btn-xs ${isSolo ? 'btn-active' : ''}`}
                              onClick={() => onSoloSignal(sig.key)}
                              title={
                                isSolo
                                  ? 'Show all plotted signals again'
                                  : `Solo: show only ${sig.label}`
                              }
                            >
                              Solo
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-xs"
                            onClick={() => onToggleVisible(sig.key)}
                            title={isVisible ? 'Hide trace temporarily' : 'Show trace'}
                          >
                            {isVisible ? 'Hide' : 'Show'}
                          </button>
                          {onReorderSignal && selectedSignals.length > 1 && (
                            <>
                              <button
                                type="button"
                                className="btn btn-xs trace-icon-btn"
                                disabled={idx === 0}
                                onClick={() => onReorderSignal(sig.key, -1)}
                                title="Move plot up"
                              >
                                ↑
                              </button>
                              <button
                                type="button"
                                className="btn btn-xs trace-icon-btn"
                                disabled={idx === selectedSignals.length - 1}
                                onClick={() => onReorderSignal(sig.key, 1)}
                                title="Move plot down"
                              >
                                ↓
                              </button>
                            </>
                          )}
                        </div>
                      </div>

                      {!autoScale && isMultiLaneMode && (
                        <div className="signal-manual-bounds">
                          <span className="text-muted-xs">Y:</span>
                          <input
                            type="number"
                            className="input mono"
                            style={{ width: '58px', padding: '2px 5px' }}
                            placeholder="Min"
                            value={sig.yMin ?? ''}
                            onChange={(e) => {
                              const v = e.target.value === '' ? null : Number(e.target.value);
                              onChangeYBounds(
                                sig.key,
                                Number.isFinite(v) ? v : null,
                                sig.yMax ?? null
                              );
                            }}
                          />
                          <span className="text-muted-xs">to</span>
                          <input
                            type="number"
                            className="input mono"
                            style={{ width: '58px', padding: '2px 5px' }}
                            placeholder="Max"
                            value={sig.yMax ?? ''}
                            onChange={(e) => {
                              const v = e.target.value === '' ? null : Number(e.target.value);
                              onChangeYBounds(
                                sig.key,
                                sig.yMin ?? null,
                                Number.isFinite(v) ? v : null
                              );
                            }}
                          />
                          {(sig.yMin != null || sig.yMax != null) && (
                            <button
                              type="button"
                              className="btn btn-xs"
                              onClick={() => onChangeYBounds(sig.key, null, null)}
                              title="Clear manual Y bounds"
                            >
                              ×
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <h3 className="section-heading">Quick Multi-Signal Presets</h3>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px' }}>
            <button
              id="btn-plot-preset-ev"
              type="button"
              className="btn btn-xs"
              onClick={() => {
                if (!selectedSignals.some((s) => s.key === 'CAN1.Inverter_Status.MotorRPM')) {
                  onToggleSignal('CAN1.Inverter_Status.MotorRPM', 'rpm');
                }
                if (!selectedSignals.some((s) => s.key === 'CAN1.VCU_DriveCommand.TorqueRequestNm')) {
                  onToggleSignal('CAN1.VCU_DriveCommand.TorqueRequestNm', 'Nm');
                }
              }}
              title="Plot EV MotorRPM and TorqueRequestNm"
            >
              Preset: EV RPM + Torque
            </button>
            <button
              id="btn-plot-preset-j1939"
              type="button"
              className="btn btn-xs"
              onClick={() => {
                if (!selectedSignals.some((s) => s.key === 'CAN2.EEC1.EngineSpeed')) {
                  onToggleSignal('CAN2.EEC1.EngineSpeed', 'rpm');
                }
                if (!selectedSignals.some((s) => s.key === 'CAN2.CCVS1.WheelBasedVehicleSpeed')) {
                  onToggleSignal('CAN2.CCVS1.WheelBasedVehicleSpeed', 'km/h');
                }
              }}
              title="Plot J1939 EngineSpeed and WheelBasedVehicleSpeed"
            >
              Preset: J1939 RPM + Speed
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', marginTop: '2px', flexWrap: 'wrap' }}>
            <h3 className="section-heading" id="graphics-signal-catalog-heading">
              Signal Catalog ({hasSearchFilter ? `${catalogSignals.length}/${availableSignals.length}` : availableSignals.length})
            </h3>
            <span
              className={`badge ${availableSignals.length > 0 ? 'badge-emerald' : ''}`}
              title={`Shows decoded numeric signals sampled on the bus or replay stream within the last ${effectiveActiveWindowSec} seconds`}
            >
              Active · {effectiveActiveWindowSec}s window
            </span>
          </div>

          {/* Signal Browser Enhancements: Adjustable Active Time (default 5s), Favorites Filter & Group by Channel */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '4px',
              flexWrap: 'wrap',
            }}
          >
            <label
              htmlFor="inp-active-window-sec"
              className="text-muted-xs"
              style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
              title="Adjustable active signal retention window in seconds (default 5s)"
            >
              Active window:
              <input
                id="inp-active-window-sec"
                type="number"
                min={1}
                max={120}
                step={1}
                className="input input-xs mono"
                style={{ width: '52px', padding: '1px 5px', height: '21px' }}
                value={effectiveActiveWindowSec}
                onChange={(e) => handleActiveWindowInput(Number(e.target.value))}
              />
              <span>s</span>
            </label>

            <div style={{ display: 'inline-flex', gap: '4px', alignItems: 'center' }}>
              <button
                id="btn-catalog-favorites-only"
                type="button"
                className={`btn btn-xs ${favoritesOnly ? 'btn-active' : ''}`}
                onClick={() => setFavoritesOnly((f) => !f)}
                title="Filter catalog to starred favorite signals"
              >
                ★ Favs{favoriteKeys.size > 0 ? ` (${favoriteKeys.size})` : ''}
              </button>
              <button
                id="btn-catalog-group-channel"
                type="button"
                className={`btn btn-xs ${groupByChannel ? 'btn-primary' : ''}`}
                onClick={() => setGroupByChannel((g) => !g)}
                title="Group active signals by CAN channel"
              >
                By Ch
              </button>
            </div>
          </div>

          <div className="text-muted-xs" style={{ marginTop: '-2px' }}>
            Only decoded numeric signals seen in the last {effectiveActiveWindowSec}s appear here.
          </div>
          <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
            <input
              id="inp-graphics-signal-search"
              name="graphics_signal_search"
              title="Search active bus signals by signal, message, or channel"
              type="text"
              className="input"
              style={{ flex: 1 }}
              placeholder="Search active signals (name, msg, ch)..."
              value={signalSearch}
              onChange={(e) => setSignalSearch(e.target.value)}
            />
            {hasSearchFilter && (
              <button
                id="btn-graphics-clear-signal-search"
                type="button"
                className="btn btn-xs"
                onClick={() => {
                  setSignalSearch('');
                  setFavoritesOnly(false);
                }}
                title="Clear signal catalog search and favorites filter"
              >
                ×
              </button>
            )}
          </div>

          <div
            id="graphics-signal-catalog-list"
            style={{ display: 'flex', flexDirection: 'column', gap: '5px', overflow: 'auto', flex: 1 }}
          >
            {availableSignals.length === 0 ? (
              <div
                id="graphics-catalog-empty-state"
                className="empty-state-box"
                style={{ padding: '12px 10px', textAlign: 'left', lineHeight: 1.45 }}
              >
                <div style={{ fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '4px' }}>
                  No active signals in the last {effectiveActiveWindowSec}s
                </div>
                {!wsConnected ? (
                  <div className="text-muted-xs">
                    Live stream disconnected. Waiting to reconnect to MacVector engine…
                  </div>
                ) : status && !status.running && !status.replaying ? (
                  <div className="text-muted-xs">
                    Measurement is stopped. Press{' '}
                    <strong className="mono">
                      Start Measurement ({formatShortcut('R', status?.platform_capabilities)})
                    </strong>{' '}
                    or run an
                    offline replay to discover live signals on the bus.
                  </div>
                ) : !hasAnyBoundDbc ? (
                  <div className="text-muted-xs">
                    No DBC database is bound to an enabled channel. Load and bind a <code className="mono">.dbc</code>{' '}
                    in <strong>Bus &amp; Hardware Config</strong> so incoming frames decode into signals.
                  </div>
                ) : (
                  <div className="text-muted-xs">
                    Listening for decoded numeric CAN / J1939 signals on connected channels. Signals appear
                    automatically on arrival and expire after {effectiveActiveWindowSec}s of inactivity (existing
                    plots above stay intact).
                  </div>
                )}
              </div>
            ) : catalogSignals.length === 0 ? (
              <div
                id="graphics-catalog-no-match-state"
                className="empty-state-box"
                style={{ padding: '12px 10px', display: 'flex', flexDirection: 'column', gap: '8px', alignItems: 'center' }}
              >
                <div className="text-muted-xs">
                  {favoritesOnly && !signalSearch.trim() ? (
                    <>No starred favorite signals active in the last {effectiveActiveWindowSec}s.</>
                  ) : (
                    <>
                      No active signals match <strong className="mono">&ldquo;{signalSearch.trim()}&rdquo;</strong> ({availableSignals.length}{' '}
                      active in last {effectiveActiveWindowSec}s).
                    </>
                  )}
                </div>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => {
                    setSignalSearch('');
                    setFavoritesOnly(false);
                  }}
                >
                  Clear Filter
                </button>
              </div>
            ) : (
              (() => {
                const nowMono = typeof performance !== 'undefined' ? performance.now() : 0;
                const renderCatalogRow = (item: ActiveCatalogSignal) => {
                  const active = selectedSignals.find((s) => s.key === item.key);
                  const isFav = favoriteKeys.has(item.key);
                  const seenLabel =
                    typeof item.lastSeenMonoMs === 'number'
                      ? formatSignalLastSeenAge(item.lastSeenMonoMs, nowMono)
                      : null;

                  return (
                    <div
                      key={item.key}
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData('text/plain', JSON.stringify({ key: item.key, unit: item.unit }));
                      }}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '5px',
                        padding: '5px 7px',
                        borderRadius: 'var(--radius-xs)',
                        background: active ? 'var(--bg-row-selected)' : 'var(--bg-panel)',
                        border: `1px solid ${active ? hexToRgba(active.color, 0.45) : 'var(--border-subtle)'}`,
                      }}
                    >
                      <button
                        id={`btn-fav-${item.channel}-${item.message}-${item.signal}`}
                        type="button"
                        className="btn btn-xs trace-icon-btn"
                        style={{
                          padding: '1px 4px',
                          color: isFav ? 'var(--accent-amber)' : 'var(--text-muted)',
                          borderColor: 'transparent',
                          background: 'transparent',
                        }}
                        onClick={() => toggleFavoriteKey(item.key)}
                        title={isFav ? `Unstar ${item.key}` : `Star ${item.key} as favorite`}
                      >
                        {isFav ? '★' : '☆'}
                      </button>

                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div
                          className="mono text-sm"
                          style={{
                            fontWeight: 600,
                            color: active ? active.color : 'var(--text-primary)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {item.signal} {item.unit ? `(${item.unit})` : ''}
                        </div>
                        <div className="text-muted-xs" style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                          <span>
                            {item.channel} · {item.message}
                          </span>
                          {seenLabel && (
                            <span className="mono" style={{ color: 'var(--accent-teal)' }}>
                              seen {seenLabel}
                            </span>
                          )}
                        </div>
                      </div>

                      <button
                        id={`btn-toggle-plot-${item.channel}-${item.message}-${item.signal}`}
                        type="button"
                        className={`btn btn-xs ${active ? 'btn-primary' : ''}`}
                        onClick={() => onToggleSignal(item.key, item.unit)}
                      >
                        {active ? 'Plotted' : '+ Plot'}
                      </button>
                    </div>
                  );
                };

                if (groupByChannel) {
                  return groupedCatalogSignals.map((group) => (
                    <div
                      key={group.channel}
                      style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}
                    >
                      <div
                        className="mono text-xs"
                        style={{
                          padding: '3px 6px',
                          background: 'var(--bg-panel-header)',
                          borderRadius: 'var(--radius-xs)',
                          color: 'var(--accent-sky)',
                          fontWeight: 700,
                          display: 'flex',
                          justifyContent: 'space-between',
                        }}
                      >
                        <span>{group.channel}</span>
                        <span>{group.signals.length}</span>
                      </div>
                      {group.signals.map(renderCatalogRow)}
                    </div>
                  ));
                }

                return catalogSignals.map(renderCatalogRow);
              })()
            )}
          </div>
        </aside>

        {/* Right Stage: 60 FPS Multi-Subplot / Overlay Canvas + Direct Subplot Controls + Cursor Table */}
        <div
          className="canvas-stage"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            try {
              const data = JSON.parse(e.dataTransfer.getData('text/plain')) as {
                key: string;
                unit?: string;
              };
              if (data.key && !selectedSignals.some((s) => s.key === data.key)) {
                onToggleSignal(data.key, data.unit);
              }
            } catch {
              // ignore non-signal drops
            }
          }}
        >
          <div
            ref={wrapRef}
            className="oscilloscope-canvas-wrap"
            style={{ background: settings.canvasBgColor }}
            onScroll={() => repaintPausedRef.current()}
            onWheel={(e) => {
              const canScrollVertically =
                wrapRef.current && wrapRef.current.scrollHeight > wrapRef.current.clientHeight + 2;
              if (canScrollVertically && !e.ctrlKey && !e.metaKey) {
                return;
              }
              e.preventDefault();
              setWindowSec((prev) =>
                e.deltaY > 0 ? Math.min(60, prev + 5) : Math.max(5, prev - 5)
              );
            }}
          >
            <div
              style={{
                position: 'relative',
                width: '100%',
                height: `${canvasLayout.height}px`,
              }}
            >
              <canvas
                ref={canvasRef}
                onPointerDown={handleCanvasPointerDown}
                onPointerMove={handleCanvasPointerMove}
                onPointerUp={handleCanvasPointerUp}
                onPointerCancel={handleCanvasPointerUp}
                onPointerLeave={handleCanvasPointerLeave}
                style={{
                  width: '100%',
                  height: `${canvasLayout.height}px`,
                  display: 'block',
                  cursor: canvasCursor,
                  touchAction: 'none',
                }}
              />

              {/* Direct On-Graph Action Bar for Each Separated Subplot */}
              {isMultiLaneMode &&
                plotLanes.map((lane, laneIdx) => {
                  const laneY = PAD_TOP + laneIdx * (canvasLayout.laneH + LANE_GAP);
                  const primarySig = lane.signals[0];
                  const sigIdxInSelected = selectedSignals.findIndex(
                    (s) => s.key === primarySig.key
                  );
                  const isSolo = soloActiveKey === primarySig.key && lane.signals.length === 1;

                  return (
                    <div
                      key={lane.id}
                      className="subplot-floating-actions"
                      style={{
                        top: `${laneY + 5}px`,
                        right: `${canvasLayout.padR + 7}px`,
                      }}
                      onPointerDown={(e) => e.stopPropagation()}
                    >
                      {lane.signals.length > 1 && (
                        <button
                          type="button"
                          className="btn btn-xs btn-primary subplot-action-btn"
                          onClick={() => updateSettings({ ...settings, layoutMode: 'separate' })}
                          title="Split these signals into individual separate plots"
                        >
                          Separate
                        </button>
                      )}
                      {lane.signals.length === 1 && onSoloSignal && selectedSignals.length > 1 && (
                        <button
                          type="button"
                          className={`btn btn-xs subplot-action-btn ${isSolo ? 'btn-active' : ''}`}
                          onClick={() => onSoloSignal(primarySig.key)}
                          title={
                            isSolo
                              ? 'Restore all plotted signals'
                              : `Solo: view only ${primarySig.label}`
                          }
                        >
                          {isSolo ? 'All' : 'Solo'}
                        </button>
                      )}
                      {lane.signals.length === 1 &&
                        onReorderSignal &&
                        selectedSignals.length > 1 && (
                          <>
                            <button
                              type="button"
                              className="btn btn-xs subplot-action-btn"
                              disabled={sigIdxInSelected <= 0}
                              onClick={() => onReorderSignal(primarySig.key, -1)}
                              title="Move subplot up"
                            >
                              ↑
                            </button>
                            <button
                              type="button"
                              className="btn btn-xs subplot-action-btn"
                              disabled={sigIdxInSelected >= selectedSignals.length - 1}
                              onClick={() => onReorderSignal(primarySig.key, 1)}
                              title="Move subplot down"
                            >
                              ↓
                            </button>
                          </>
                        )}
                      {lane.signals.length === 1 && (
                        <button
                          type="button"
                          className="btn btn-xs subplot-action-btn"
                          onClick={() => onToggleSignal(primarySig.key, primarySig.unit)}
                          title={`Close ${primarySig.label} subplot`}
                        >
                          ✕
                        </button>
                      )}
                    </div>
                  );
                })}

              {/* Quick Separate Button directly on Overlay Canvas when >1 signals are combined */}
              {settings.layoutMode === 'overlay' && visibleSignals.length > 1 && (
                <div
                  className="subplot-floating-actions"
                  style={{
                    top: `${PAD_TOP + 6}px`,
                    right: `${canvasLayout.padR + 8}px`,
                  }}
                  onPointerDown={(e) => e.stopPropagation()}
                >
                  <button
                    id="btn-canvas-separate-signals"
                    type="button"
                    className="btn btn-xs btn-primary subplot-action-btn"
                    onClick={() => updateSettings({ ...settings, layoutMode: 'separate' })}
                    title="Separate overlaid signals into individual stacked plots"
                  >
                    Separate Signals ({visibleSignals.length})
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Graphics Workspace Inspector Dock: Signal Watch, Cursors A/B, Limit Alarms, Math Signals, Trigger, Log Compare */}
          <ResizableDock
            ariaLabel="Graphics Signal Analysis Dock"
            storageKey="macvector.graphicsDockHeight.v1"
            defaultMaxHeight={inspectorTab === 'compare' || inspectorTab === 'uds' ? 440 : 270}
          >
            <div className="resizable-dock-header">
              <div className="segmented-toggle" role="tablist" aria-label="Signal Analysis Tools">
                <button
                  id="tab-graphics-watch"
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === 'watch'}
                  className={`segmented-btn ${inspectorTab === 'watch' ? 'active' : ''}`}
                  onClick={() => setInspectorTab('watch')}
                >
                  Signal Watch ({selectedSignals.length})
                </button>
                <button
                  id="tab-graphics-cursors"
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === 'cursors'}
                  className={`segmented-btn ${inspectorTab === 'cursors' ? 'active' : ''}`}
                  onClick={() => {
                    setInspectorTab('cursors');
                    if (!cursorsEnabled) setCursorsEnabled(true);
                  }}
                >
                  Cursors A/B
                </button>
                <button
                  id="tab-graphics-limits"
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === 'limits'}
                  className={`segmented-btn ${inspectorTab === 'limits' ? 'active' : ''}`}
                  onClick={() => setInspectorTab('limits')}
                >
                  Limits &amp; Alarms{visibleLimitAlerts.length > 0 ? ` (${visibleLimitAlerts.length}!)` : ''}
                </button>
                <button
                  id="tab-graphics-math"
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === 'math'}
                  className={`segmented-btn ${inspectorTab === 'math' ? 'active' : ''}`}
                  onClick={() => setInspectorTab('math')}
                >
                  Derived Math ({derivedSignals.length})
                </button>
                <button
                  id="tab-graphics-trigger"
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === 'trigger'}
                  className={`segmented-btn ${inspectorTab === 'trigger' ? 'active' : ''}`}
                  onClick={() => setInspectorTab('trigger')}
                >
                  Record Trigger
                </button>
                <button
                  id="tab-graphics-compare"
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === 'compare'}
                  className={`segmented-btn ${inspectorTab === 'compare' ? 'active' : ''}`}
                  onClick={() => setInspectorTab('compare')}
                >
                  Compare 2 Logs
                </button>
                <button
                  id="tab-graphics-uds"
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === 'uds'}
                  className={`segmented-btn ${inspectorTab === 'uds' ? 'active' : ''}`}
                  onClick={() => setInspectorTab('uds')}
                >
                  UDS Log Viewer
                </button>
              </div>
            </div>

            {/* 1. Feature 7: Signal Watch Table */}
            {inspectorTab === 'watch' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '8px',
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <span className="text-xs" style={{ fontWeight: 600, color: 'var(--text-secondary)' }}>
                      Sample Scope:
                    </span>
                    <select
                      id="sel-watch-scope"
                      aria-label="Signal Watch Sample Scope"
                      className="select select-xs mono"
                      value={watchScope}
                      onChange={(e) => setWatchScope(e.target.value as SignalWatchScope)}
                    >
                      <option value="since_reset">Buffered Samples Since Reset</option>
                      <option value="visible_window">
                        Visible Chart Window ({windowSec}s: {cursorMetrics.tMin.toFixed(1)}s..{cursorMetrics.tMax.toFixed(1)}s)
                      </option>
                      <option value="buffered_all">All Buffered Samples (≤ 3,600 pts)</option>
                    </select>
                    <span className="badge badge-sky">
                      {describeWatchScope(watchScope, windowSec)}
                    </span>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    {watchScope !== 'since_reset' && (
                      <span className="text-muted-xs">
                        (Reset switches scope to &ldquo;Since Reset&rdquo;)
                      </span>
                    )}
                    <button
                      id="btn-watch-reset-all"
                      type="button"
                      className="btn btn-xs"
                      disabled={selectedSignals.length === 0}
                      onClick={handleResetAllWatchStats}
                      title="Set reset timestamp to now and measure post-reset samples in Since Reset scope"
                    >
                      {watchScope === 'since_reset' ? '↺ Reset All' : '↺ Reset & Use Since Reset'}
                    </button>
                  </div>
                </div>

                {watchRows.length === 0 ? (
                  <div className="text-muted-xs" style={{ padding: '6px 2px' }}>
                    Select signals from the catalog to monitor live Current, Min, Max, and Mean statistics.
                  </div>
                ) : (
                  <table className="data-table" aria-label="Signal Watch Statistics Table">
                    <thead>
                      <tr>
                        <th>Signal</th>
                        <th>Current</th>
                        <th>Min</th>
                        <th>Max</th>
                        <th>Mean</th>
                        <th>Unit</th>
                        <th>Samples</th>
                        <th>Since Reset</th>
                      </tr>
                    </thead>
                    <tbody>
                      {watchRows.map((row) => {
                        const breach = limitStates[row.key];
                        const isBreached = Boolean(breach?.breached);
                        const isTransient = !isBreached && Boolean(breach?.transientBreach);
                        return (
                          <tr
                            key={row.key}
                            style={
                              isBreached
                                ? { background: 'var(--accent-coral-dim)' }
                                : isTransient
                                ? { background: 'var(--accent-amber-dim)' }
                                : undefined
                            }
                          >
                            <td className="mono" style={{ fontWeight: 600 }}>
                              <span style={{ color: row.color || 'var(--text-primary)' }}>
                                {row.label}
                              </span>
                              {isBreached && (
                                <span className="badge badge-coral" style={{ marginLeft: '6px' }}>
                                  {breach.direction === 'high' ? 'HIGH' : 'LOW'}
                                </span>
                              )}
                              {isTransient && (
                                <span className="badge badge-amber" style={{ marginLeft: '6px' }}>
                                  SPIKE ({breach.transientDirection === 'high' ? 'HIGH' : 'LOW'})
                                </span>
                              )}
                            </td>
                            <td className="mono" style={{ fontWeight: 700 }}>
                              {row.current !== null ? row.current.toFixed(3) : '—'}
                            </td>
                            <td className="mono">
                              {row.min !== null ? row.min.toFixed(3) : '—'}
                            </td>
                            <td className="mono">
                              {row.max !== null ? row.max.toFixed(3) : '—'}
                            </td>
                            <td className="mono">
                              {row.mean !== null ? row.mean.toFixed(3) : '—'}
                            </td>
                            <td className="mono">{row.unit || '—'}</td>
                            <td className="mono">{row.sampleCount}</td>
                            <td>
                              <button
                                type="button"
                                className="btn btn-xs"
                                onClick={() => handleResetSingleWatchRow(row.key)}
                                title={
                                  watchScope === 'since_reset'
                                    ? `Reset "Since Reset" cutoff for ${row.label}`
                                    : `Switch to "Since Reset" scope and reset ${row.label}`
                                }
                              >
                                {watchScope === 'since_reset' ? 'Reset Row' : 'Reset → Since'}
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            )}

            {/* 2. Existing Cursor Position Controls & Delta-Time / Delta-Value Readout Table */}
            {inspectorTab === 'cursors' && (
              <div
                role="region"
                aria-label="Cursor Delta Measurement Readout"
                style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '12px',
                  }}
                >
                  <div className="mono text-sm" style={{ display: 'flex', gap: '14px', flexWrap: 'wrap', alignItems: 'center' }}>
                    <span>
                      Cursor A:{' '}
                      <strong style={{ color: settings.cursorAColor }}>
                        {cursorMetrics.tA.toFixed(3)} s
                      </strong>
                    </span>
                    <span>
                      Cursor B:{' '}
                      <strong style={{ color: settings.cursorBColor }}>
                        {cursorMetrics.tB.toFixed(3)} s
                      </strong>
                    </span>
                    <span>
                      Δt:{' '}
                      <strong style={{ color: 'var(--accent-emerald)' }}>
                        {cursorMetrics.dt.toFixed(3)} s ({(cursorMetrics.dt * 1000).toFixed(1)} ms)
                      </strong>
                    </span>
                    <span title="Frequency if A and B mark one period">
                      1/Δt: <strong>{formatDeltaRate(cursorMetrics.dt) ?? '—'}</strong>
                    </span>
                    <span className="text-muted-xs" style={{ fontFamily: 'var(--font-sans)' }}>
                      Drag A / B handles on graph · Shift+Click for B
                    </span>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                    <label className="text-xs" style={{ color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '5px' }}>
                      <span style={{ color: settings.cursorAColor, fontWeight: 700 }}>A</span> (%):
                      <input
                        id="inp-cursor-a-pos"
                        name="cursor_a_pct"
                        title="Cursor A Time Position Percent"
                        type="number"
                        min={0}
                        max={100}
                        step={0.5}
                        className="input mono"
                        style={{ width: '64px', padding: '2px 6px' }}
                        value={Math.round(cursorAPct * 10) / 10}
                        onChange={(e) =>
                          setCursorAPct(Math.max(0, Math.min(100, Number(e.target.value))))
                        }
                      />
                    </label>
                    <label className="text-xs" style={{ color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '5px' }}>
                      <span style={{ color: settings.cursorBColor, fontWeight: 700 }}>B</span> (%):
                      <input
                        id="inp-cursor-b-pos"
                        name="cursor_b_pct"
                        title="Cursor B Time Position Percent"
                        type="number"
                        min={0}
                        max={100}
                        step={0.5}
                        className="input mono"
                        style={{ width: '64px', padding: '2px 6px' }}
                        value={Math.round(cursorBPct * 10) / 10}
                        onChange={(e) =>
                          setCursorBPct(Math.max(0, Math.min(100, Number(e.target.value))))
                        }
                      />
                    </label>
                    <label
                      className="text-xs"
                      style={{ color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '5px' }}
                      title="While paused, a dragged cursor jumps to the nearest recorded sample"
                    >
                      <input
                        id="chk-cursors-snap"
                        type="checkbox"
                        checked={measurePrefs.snapToSamples}
                        onChange={(e) => updateMeasurePrefs({ snapToSamples: e.target.checked })}
                      />
                      Snap to samples (paused)
                    </label>
                    <button
                      id="btn-cursors-reset"
                      type="button"
                      className="btn btn-xs"
                      onClick={() => {
                        setCursorAPct(30);
                        setCursorBPct(75);
                      }}
                      title="Reset Cursors A and B to 30% and 75%"
                    >
                      Reset A/B
                    </button>
                  </div>
                </div>

                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Signal</th>
                      <th>
                        {settings.layoutMode === 'separate'
                          ? 'Plot / Scale'
                          : settings.layoutMode === 'grouped'
                          ? 'Pane'
                          : 'Axis'}
                      </th>
                      <th>Value @ Cursor A</th>
                      <th>Value @ Cursor B</th>
                      <th>Delta (ΔY = B − A)</th>
                      <th title="Lowest recorded sample between A and B">Min A–B</th>
                      <th title="Highest recorded sample between A and B">Max A–B</th>
                      <th title="Average of the recorded samples between A and B">Mean A–B</th>
                    </tr>
                  </thead>
                  <tbody>
                    {cursorMetrics.rows.map((r, rIdx) => (
                      <tr key={r.key} style={{ opacity: r.visible === false ? 0.5 : 1 }}>
                        <td className="mono" style={{ fontWeight: 600 }}>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                            <input
                              type="color"
                              className="color-swatch-input compact"
                              value={r.color}
                              title={`Change color for ${r.label}`}
                              onChange={(e) => onChangeColor(r.key, e.target.value)}
                            />
                            <span style={{ color: r.color }}>{r.label}</span>
                          </span>
                        </td>
                        <td className="mono">
                          {settings.layoutMode === 'separate'
                            ? autoScale
                              ? `Plot #${rIdx + 1} (Auto)`
                              : r.yMin != null && r.yMax != null
                                ? `Plot #${rIdx + 1} (${r.yMin}..${r.yMax})`
                                : `Plot #${rIdx + 1} (Held)`
                            : settings.layoutMode === 'grouped'
                              ? `Plot ${r.resolvedPane}`
                              : r.axis}
                        </td>
                        <td className="mono">
                          {r.valA !== null ? formatReading(r.valA, r.unit) : 'No sample'}
                        </td>
                        <td className="mono">
                          {r.valB !== null ? formatReading(r.valB, r.unit) : 'No sample'}
                        </td>
                        <td className="mono" style={{ fontWeight: 600, color: 'var(--accent-emerald)' }}>
                          {formatSignedReading(r.dy, r.unit)}
                        </td>
                        <td className="mono">{formatReading(r.stats?.min ?? null, r.unit)}</td>
                        <td className="mono">{formatReading(r.stats?.max ?? null, r.unit)}</td>
                        <td className="mono" title={`${r.stats?.count ?? 0} samples`}>
                          {formatReading(r.stats?.mean ?? null, r.unit)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {/* 3. Feature 9: Configurable Signal Limits & Non-Spam Audible Warnings */}
            {inspectorTab === 'limits' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '8px',
                    flexWrap: 'wrap',
                  }}
                >
                  <span className="text-muted-xs">
                    Enable per-signal Min / Max bounds. Audible tone plays once per breach transition (2.5s cooldown) and clears automatically when the signal recovers.
                  </span>
                  <button
                    id="btn-limits-mute-toggle"
                    type="button"
                    className={`btn btn-xs ${alarmsMuted ? 'btn-active' : ''}`}
                    onClick={handleToggleAlarmsMuted}
                  >
                    {alarmsMuted ? '🔇 Sound Muted (Click to Unmute)' : '🔔 Audible Warning Active'}
                  </button>
                </div>

                {selectedSignals.length === 0 ? (
                  <div className="text-muted-xs">Select plotted signals first to configure limit thresholds.</div>
                ) : (
                  <table className="data-table" aria-label="Signal Limit Thresholds">
                    <thead>
                      <tr>
                        <th>Monitor</th>
                        <th>Signal</th>
                        <th>Current</th>
                        <th>Min Limit</th>
                        <th>Max Limit</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selectedSignals.map((sig) => {
                        const rule = limitRules[sig.key] || {
                          key: sig.key,
                          enabled: false,
                          min: null,
                          max: null,
                        };
                        const st = limitStates[sig.key];
                        const pts = signalBuffersRef.current.get(sig.key) || [];
                        const currVal = pts.length > 0 ? pts[pts.length - 1].v : null;
                        const boundsErr = validateSignalLimitBounds(rule.min, rule.max);

                        return (
                          <tr key={sig.key}>
                            <td>
                              <input
                                type="checkbox"
                                aria-label={`Enable limit alarm for ${sig.label}`}
                                checked={rule.enabled}
                                onChange={(e) =>
                                  updateLimitRule(sig.key, { enabled: e.target.checked })
                                }
                              />
                            </td>
                            <td className="mono" style={{ color: sig.color, fontWeight: 600 }}>
                              {sig.label} {sig.unit ? `(${sig.unit})` : ''}
                            </td>
                            <td className="mono">
                              {currVal !== null ? `${currVal.toFixed(2)} ${sig.unit}` : '—'}
                            </td>
                            <td>
                              <input
                                type="number"
                                step="any"
                                aria-label={`Min limit for ${sig.label}`}
                                className="input input-xs mono"
                                style={{ width: '88px' }}
                                placeholder="No min"
                                value={rule.min ?? ''}
                                onChange={(e) => {
                                  const raw = e.target.value.trim();
                                  const num = raw === '' ? null : Number(raw);
                                  updateLimitRule(sig.key, {
                                    min: num !== null && Number.isFinite(num) ? num : null,
                                    enabled: raw !== '' ? true : rule.enabled,
                                  });
                                }}
                              />
                            </td>
                            <td>
                              <input
                                type="number"
                                step="any"
                                aria-label={`Max limit for ${sig.label}`}
                                className="input input-xs mono"
                                style={{ width: '88px' }}
                                placeholder="No max"
                                value={rule.max ?? ''}
                                onChange={(e) => {
                                  const raw = e.target.value.trim();
                                  const num = raw === '' ? null : Number(raw);
                                  updateLimitRule(sig.key, {
                                    max: num !== null && Number.isFinite(num) ? num : null,
                                    enabled: raw !== '' ? true : rule.enabled,
                                  });
                                }}
                              />
                            </td>
                            <td>
                              {boundsErr ? (
                                <span className="badge badge-amber" title={boundsErr}>
                                  Min ≥ Max
                                </span>
                              ) : !rule.enabled ? (
                                <span className="badge">Off</span>
                              ) : st?.breached ? (
                                <span className="badge badge-coral">
                                  ⚠ BREACH ({st.direction === 'high' ? `> ${st.threshold}` : `< ${st.threshold}`})
                                </span>
                              ) : st?.transientBreach ? (
                                <span className="badge badge-amber">
                                  ⚡ SPIKE ({st.transientPeakValue != null ? st.transientPeakValue.toFixed(2) : '—'}{' '}
                                  {st.transientDirection === 'high' ? `> ${st.transientThreshold}` : `< ${st.transientThreshold}`} · recovered)
                                </span>
                              ) : (
                                <span className="badge badge-emerald">OK</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            )}

            {/* 4. Feature 11: Live Derived Signal Plots (Arithmetic without eval) */}
            {inspectorTab === 'math' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div className="text-muted-xs">
                  Create live derived signals (e.g. Voltage × Current = Power) from any two numeric CAN signals using safe arithmetic (no <code className="mono">eval</code>). Missing or divide-by-zero samples are skipped cleanly.
                </div>

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'minmax(115px, 1fr) minmax(150px, 1.4fr) 62px minmax(150px, 1.4fr) 74px 72px auto',
                    gap: '6px',
                    alignItems: 'end',
                  }}
                >
                  <div className="form-field">
                    <label htmlFor="inp-math-name">Name</label>
                    <input
                      id="inp-math-name"
                      type="text"
                      className="input input-xs mono"
                      placeholder="PackPower"
                      value={mathName}
                      onChange={(e) => setMathName(e.target.value)}
                    />
                  </div>

                  <div className="form-field">
                    <label htmlFor="sel-math-op-a">Operand A</label>
                    <input
                      id="sel-math-op-a"
                      list="datalist-math-operands"
                      type="text"
                      className="input input-xs mono"
                      placeholder="CAN1.BMS_Pack.PackVoltage"
                      value={mathOpA}
                      onChange={(e) => setMathOpA(e.target.value)}
                    />
                  </div>

                  <div className="form-field">
                    <label htmlFor="sel-math-operator">Op</label>
                    <select
                      id="sel-math-operator"
                      className="select select-xs mono"
                      value={mathOperator}
                      onChange={(e) => setMathOperator(e.target.value as DerivedSignalOperator)}
                    >
                      <option value="*">× (Mul)</option>
                      <option value="/">÷ (Div)</option>
                      <option value="+">+ (Add)</option>
                      <option value="-">− (Sub)</option>
                    </select>
                  </div>

                  <div className="form-field">
                    <label htmlFor="sel-math-op-b">Operand B</label>
                    <input
                      id="sel-math-op-b"
                      list="datalist-math-operands"
                      type="text"
                      className="input input-xs mono"
                      placeholder="CAN1.BMS_Pack.PackCurrent"
                      value={mathOpB}
                      onChange={(e) => setMathOpB(e.target.value)}
                    />
                  </div>

                  <div className="form-field">
                    <label htmlFor="inp-math-scale">Scale</label>
                    <input
                      id="inp-math-scale"
                      type="number"
                      step="any"
                      className="input input-xs mono"
                      value={mathScaleText}
                      onChange={(e) => setMathScaleText(e.target.value)}
                    />
                  </div>

                  <div className="form-field">
                    <label htmlFor="inp-math-unit">Unit</label>
                    <input
                      id="inp-math-unit"
                      type="text"
                      className="input input-xs mono"
                      placeholder={inferredMathUnit || 'W'}
                      value={mathUnit}
                      onChange={(e) => setMathUnit(e.target.value)}
                    />
                  </div>

                  <button
                    id="btn-add-derived-signal"
                    type="button"
                    className="btn btn-xs btn-primary"
                    style={{ height: '25px' }}
                    onClick={handleCreateDerivedSignal}
                  >
                    + Add &amp; Plot
                  </button>
                </div>

                <datalist id="datalist-math-operands">
                  {mathOperandOptions.map((opt) => (
                    <option key={opt.key} value={opt.key}>
                      {opt.key} {opt.unit ? `(${opt.unit})` : ''}
                    </option>
                  ))}
                </datalist>

                {mathError && (
                  <div className="notice-banner notice-banner-error text-xs">{mathError}</div>
                )}

                {derivedSignals.length > 0 && (
                  <table className="data-table" aria-label="Derived Math Signals">
                    <thead>
                      <tr>
                        <th>Derived Signal</th>
                        <th>Formula</th>
                        <th>Unit</th>
                        <th>Latest</th>
                        <th>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {derivedSignals.map((def) => {
                        const pts = signalBuffersRef.current.get(def.key) || [];
                        const latest = pts.length > 0 ? pts[pts.length - 1].v : null;
                        const isPlotted = selectedSignals.some((s) => s.key === def.key);
                        return (
                          <tr key={def.id}>
                            <td className="mono" style={{ fontWeight: 600 }}>
                              {def.name} <span className="text-muted-xs">({def.key})</span>
                            </td>
                            <td className="mono">
                              ({def.operandAKey} {def.operator} {def.operandBKey})
                              {def.scale && def.scale !== 1 ? ` × ${def.scale}` : ''}
                            </td>
                            <td className="mono">{def.unit || '—'}</td>
                            <td className="mono">
                              {latest !== null ? `${latest.toFixed(2)} ${def.unit}` : 'waiting…'}
                            </td>
                            <td style={{ display: 'flex', gap: '5px' }}>
                              <button
                                type="button"
                                className={`btn btn-xs ${isPlotted ? 'btn-primary' : ''}`}
                                onClick={() => onToggleSignal(def.key, def.unit)}
                              >
                                {isPlotted ? 'Plotted' : '+ Plot'}
                              </button>
                              <button
                                type="button"
                                className="btn btn-xs btn-danger-ghost"
                                onClick={() => handleDeleteDerivedSignal(def)}
                              >
                                Remove
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            )}

            {/* 5. Feature 8: Configurable Recording Trigger */}
            {inspectorTab === 'trigger' && (
              <RecordingTriggerControl
                compact
                status={status}
                availableSignals={availableSignals}
                channels={channels}
                dbcDetails={dbcDetails}
              />
            )}

            {/* 6. Feature 13: Two-Log Comparison Overlay */}
            {inspectorTab === 'compare' && <LogComparisonPanel settings={settings} />}

            {/* 7. Passive Offline UDS Log Viewer */}
            {inspectorTab === 'uds' && <UdsLogViewerPanel channels={channels} />}
          </ResizableDock>
        </div>
      </div>
    </section>
  );
};

export function pickSignalColor(index: number): string {
  return TRACE_COLORS[index % TRACE_COLORS.length];
}
