import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  ChannelConfig,
  DbcDetail,
  EngineStatusSnapshot,
  SignalSamplePoint,
} from '../types';
import {
  ACTIVE_SIGNAL_WINDOW_SECONDS,
  filterActiveCatalogSignals,
  type ActiveCatalogSignal,
} from '../utils/activeSignalCatalog';
import {
  TRACE_COLORS,
  hexToRgba,
  isLightColor,
  loadGraphicsSettings,
  saveGraphicsSettings,
  type GraphicsDisplaySettings,
  type PlotLayoutMode,
} from './graphicsConfig';
import { GraphicsSettingsPopover } from './GraphicsSettingsPopover';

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
  availableSignals: ActiveCatalogSignal[];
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
}

const PAD_TOP = 26;
const PAD_BOTTOM = 26;
const LANE_GAP = 14;
const MIN_LANE_HEIGHT = 124;

function interpolateAt(points: SignalSamplePoint[], t: number): number | null {
  if (!points.length) return null;
  if (t <= points[0].t) return points[0].v;
  if (t >= points[points.length - 1].t) return points[points.length - 1].v;
  let lo = 0;
  let hi = points.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t < t) lo = mid + 1;
    else hi = mid - 1;
  }
  const idx = Math.max(1, lo);
  const p0 = points[idx - 1];
  const p1 = points[idx];
  const span = p1.t - p0.t;
  if (span <= 1e-9) return p1.v;
  return p0.v + ((t - p0.t) / span) * (p1.v - p0.v);
}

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

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

export const GraphicsWindow: React.FC<GraphicsWindowProps> = ({
  signalBuffersRef,
  availableSignals,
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
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const [windowSec, setWindowSec] = useState<number>(15);
  const [panOffsetSec, setPanOffsetSec] = useState<number>(0);
  const [paused, setPaused] = useState<boolean>(false);
  const [autoScale, setAutoScale] = useState<boolean>(true);
  const [cursorsEnabled, setCursorsEnabled] = useState<boolean>(true);
  const [cursorAPct, setCursorAPct] = useState<number>(30);
  const [cursorBPct, setCursorBPct] = useState<number>(75);
  const [signalSearch, setSignalSearch] = useState<string>('');
  const [readoutTick, setReadoutTick] = useState<number>(0);
  const [wrapSize, setWrapSize] = useState<{ width: number; height: number }>({
    width: 720,
    height: 360,
  });

  const [settings, setSettings] = useState<GraphicsDisplaySettings>(() => loadGraphicsSettings());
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
  const [fitTick, setFitTick] = useState<number>(0);

  const updateSettings = (next: GraphicsDisplaySettings) => {
    setSettings(next);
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
    const containerH = Math.max(240, wrapSize.height);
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

  // Signal Catalog strictly reflects live/replayed decoded numeric signals active within the last 5 seconds
  const catalogSignals = useMemo(
    () => filterActiveCatalogSignals(availableSignals, signalSearch),
    [availableSignals, signalSearch]
  );

  const hasSearchFilter = signalSearch.trim().length > 0;
  const hasAnyBoundDbc = useMemo(() => {
    if (!channels || !dbcDetails) return Object.keys(dbcDetails || {}).length > 0;
    return Object.values(channels).some((ch) => ch.enabled && ch.dbc_ids.length > 0);
  }, [channels, dbcDetails]);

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
        const pts = signalBuffersRef.current.get(sig.key) || [];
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

      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        if (p.t < tMin - 0.5) continue;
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
        const val = interpolateAt(pts, m.t);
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
          let maxT = 0;
          for (const s of selectedSignals) {
            const pts = signalBuffersRef.current.get(s.key);
            if (pts && pts.length > 0) {
              maxT = Math.max(maxT, pts[pts.length - 1].t);
            }
          }
          if (maxT <= 0) maxT = windowSec;
          const tMax = Math.max(windowSec, maxT) - panOffsetSec;
          const tMin = tMax - windowSec;

          const tA = tMin + (cursorAPct / 100) * windowSec;
          const tB = tMin + (cursorBPct / 100) * windowSec;
          const xA = padL + (cursorAPct / 100) * plotW;
          const xB = padL + (cursorBPct / 100) * plotW;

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
              for (const sig of lane.signals) {
                const pts = signalBuffersRef.current.get(sig.key) || [];
                const [yMin, yMax] =
                  !isSingleSig && sig.axis === 'Y2' && y2Sigs.length > 0
                    ? [y2Min, y2Max]
                    : [y1Min, y1Max];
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
                const pts = signalBuffersRef.current.get(sig.key) || [];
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

            for (const sig of visibleSignals) {
              const pts = signalBuffersRef.current.get(sig.key) || [];
              const [yMin, yMax] = sig.axis === 'Y1' ? [y1Min, y1Max] : [y2Min, y2Max];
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
              const hy = 4;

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
          }

          ctx.restore();
        }
      }
      if (!paused) {
        rafId = window.requestAnimationFrame(render);
      }
    };

    rafId = window.requestAnimationFrame(render);
    return () => window.cancelAnimationFrame(rafId);
  }, [
    selectedSignals,
    visibleSignals,
    plotLanes,
    isMultiLaneMode,
    canvasLayout,
    signalBuffersRef,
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

  // Compute semantic cursor delta measurements
  const cursorMetrics = useMemo(() => {
    void readoutTick;
    let maxT = 0;
    for (const s of selectedSignals) {
      const pts = signalBuffersRef.current.get(s.key);
      if (pts && pts.length > 0) {
        maxT = Math.max(maxT, pts[pts.length - 1].t);
      }
    }
    if (maxT <= 0) maxT = windowSec;
    const tMax = Math.max(windowSec, maxT) - panOffsetSec;
    const tMin = tMax - windowSec;
    const tA = tMin + (cursorAPct / 100) * windowSec;
    const tB = tMin + (cursorBPct / 100) * windowSec;
    const dt = tB - tA;

    const rows = selectedSignals.map((sig, idx) => {
      const pts = signalBuffersRef.current.get(sig.key) || [];
      const valA = interpolateAt(pts, tA);
      const valB = interpolateAt(pts, tB);
      const dy = valA !== null && valB !== null ? valB - valA : null;
      const latestVal = pts.length > 0 ? pts[pts.length - 1].v : null;
      return {
        ...sig,
        resolvedPane: sig.pane && sig.pane >= 1 ? sig.pane : idx + 1,
        latestVal,
        valA,
        valB,
        dy,
      };
    });

    return { tA, tB, dt, rows };
  }, [selectedSignals, signalBuffersRef, windowSec, panOffsetSec, cursorAPct, cursorBPct, readoutTick]);

  // Pointer interaction helpers for smooth direct dragging of BOTH Cursor A and Cursor B
  const computePctFromClientX = (clientX: number, rect: DOMRect) => {
    const { padL, plotW } = getPlotHorizontalGeometry(
      rect.width,
      settings.layoutMode,
      hasGroupedRightAxis
    );
    const rawPct = ((clientX - rect.left - padL) / plotW) * 100;
    const clamped = Math.max(0, Math.min(100, rawPct));
    return Math.round(clamped * 10) / 10;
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
    const pct = computePctFromClientX(e.clientX, rect);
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
      const pct = computePctFromClientX(e.clientX, rect);
      if (draggingCursorRef.current === 'A') {
        setCursorAPct(pct);
      } else {
        setCursorBPct(pct);
      }
      return;
    }

    const hit = hitTestCursor(e.clientX, rect);
    hoveredCursorRef.current = hit;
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
      setCanvasCursor('crosshair');
    }
  };

  const handleFitOnce = () => {
    fitOnceTriggerRef.current = Date.now();
    setFitTick((t) => t + 1);
  };

  const handleExportPng = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const link = document.createElement('a');
    link.download = `macvector_oscilloscope_${Date.now()}.png`;
    link.href = canvas.toDataURL('image/png');
    link.click();
  };

  const handleExportCsv = () => {
    const lines = ['signal_key,rel_time_s,physical_value,unit'];
    for (const sig of selectedSignals) {
      const pts = signalBuffersRef.current.get(sig.key) || [];
      for (const p of pts) {
        lines.push(`${sig.key},${p.t.toFixed(6)},${p.v},${sig.unit}`);
      }
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `macvector_signals_${Date.now()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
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
          <h2 className="panel-title">Graphics Window (60 FPS Oscilloscope)</h2>
          <span className="badge badge-sky">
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
            <option value={5}>Span: 5s</option>
            <option value={15}>Span: 15s</option>
            <option value={30}>Span: 30s</option>
            <option value={60}>Span: 60s</option>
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

          <button id="btn-graphics-export-png" type="button" className="btn btn-xs" onClick={handleExportPng}>
            PNG
          </button>
          <button id="btn-graphics-export-csv" type="button" className="btn btn-xs" onClick={handleExportCsv}>
            CSV
          </button>
        </div>
      </div>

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
              title={`Shows decoded numeric signals sampled on the bus or replay stream within the last ${ACTIVE_SIGNAL_WINDOW_SECONDS} seconds`}
            >
              Active · {ACTIVE_SIGNAL_WINDOW_SECONDS}s window
            </span>
          </div>
          <div className="text-muted-xs" style={{ marginTop: '-4px' }}>
            Only decoded numeric signals seen in the last {ACTIVE_SIGNAL_WINDOW_SECONDS}s appear here.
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
                onClick={() => setSignalSearch('')}
                title="Clear signal catalog search filter"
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
                  No active signals in the last {ACTIVE_SIGNAL_WINDOW_SECONDS}s
                </div>
                {!wsConnected ? (
                  <div className="text-muted-xs">
                    Live stream disconnected. Waiting to reconnect to MacVector engine…
                  </div>
                ) : status && !status.running && !status.replaying ? (
                  <div className="text-muted-xs">
                    Measurement is stopped. Press <strong className="mono">Start Measurement (⌘R)</strong> or run an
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
                    automatically on arrival and expire after {ACTIVE_SIGNAL_WINDOW_SECONDS}s of inactivity (existing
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
                  No active signals match <strong className="mono">&ldquo;{signalSearch.trim()}&rdquo;</strong> ({availableSignals.length}{' '}
                  active in last {ACTIVE_SIGNAL_WINDOW_SECONDS}s).
                </div>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => setSignalSearch('')}
                >
                  Clear Filter
                </button>
              </div>
            ) : (
              catalogSignals.map((item) => {
                const active = selectedSignals.find((s) => s.key === item.key);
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
                      gap: '6px',
                      padding: '5px 7px',
                      borderRadius: 'var(--radius-xs)',
                      background: active ? 'var(--bg-row-selected)' : 'var(--bg-panel)',
                      border: `1px solid ${active ? hexToRgba(active.color, 0.45) : 'var(--border-subtle)'}`,
                    }}
                  >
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
                      <div className="text-muted-xs">
                        {item.channel} · {item.message}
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
              })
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

          {/* Cursor Position Controls & Delta-Time / Delta-Value Readout Table */}
          {cursorsEnabled && (
            <div
              role="region"
              aria-label="Cursor Delta Measurement Readout"
              style={{
                background: 'var(--bg-canvas)',
                border: '1px solid var(--border-subtle)',
                borderRadius: 'var(--radius-sm)',
                padding: '8px 10px',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
              }}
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
                      value={cursorAPct}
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
                      value={cursorBPct}
                      onChange={(e) =>
                        setCursorBPct(Math.max(0, Math.min(100, Number(e.target.value))))
                      }
                    />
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
                        {r.valA !== null ? `${r.valA.toFixed(2)} ${r.unit}` : 'No sample'}
                      </td>
                      <td className="mono">
                        {r.valB !== null ? `${r.valB.toFixed(2)} ${r.unit}` : 'No sample'}
                      </td>
                      <td className="mono" style={{ fontWeight: 600, color: 'var(--accent-emerald)' }}>
                        {r.dy !== null
                          ? `${r.dy >= 0 ? '+' : ''}${r.dy.toFixed(2)} ${r.unit}`
                          : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </section>
  );
};

export function pickSignalColor(index: number): string {
  return TRACE_COLORS[index % TRACE_COLORS.length];
}
