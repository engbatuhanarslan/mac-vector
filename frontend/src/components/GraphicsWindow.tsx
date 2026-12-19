import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { DbcDetail, SignalSamplePoint } from '../types';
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
  visible?: boolean;
  yMin?: number | null;
  yMax?: number | null;
}

interface GraphicsWindowProps {
  signalBuffersRef: React.MutableRefObject<Map<string, SignalSamplePoint[]>>;
  availableSignals: { key: string; channel: string; message: string; signal: string; unit: string }[];
  dbcDetails: Record<string, DbcDetail>;
  selectedSignals: PlottedSignalConfig[];
  onToggleSignal: (key: string, unit?: string) => void;
  onChangeAxis: (key: string, axis: 'Y1' | 'Y2') => void;
  onChangeColor: (key: string, color: string) => void;
  onToggleVisible: (key: string) => void;
  onChangeYBounds: (key: string, yMin: number | null, yMax: number | null) => void;
}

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

function getPlotHorizontalGeometry(width: number, layoutMode: PlotLayoutMode) {
  const padL = 68;
  const padR = layoutMode === 'overlay' ? 68 : 18;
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
  selectedSignals,
  onToggleSignal,
  onChangeAxis,
  onChangeColor,
  onToggleVisible,
  onChangeYBounds,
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

  // Merge signals from loaded DBCs and live received signals so user can pick before or after Start
  const catalogSignals = useMemo(() => {
    const map = new Map<
      string,
      { key: string; channel: string; message: string; signal: string; unit: string }
    >();
    for (const item of availableSignals) {
      map.set(item.key, item);
    }
    for (const detail of Object.values(dbcDetails)) {
      const defaultCh = detail.filename.toLowerCase().includes('j1939') ? 'CAN2' : 'CAN1';
      for (const msg of detail.messages) {
        for (const sig of msg.signals) {
          const key = `${defaultCh}.${msg.name}.${sig.name}`;
          if (!map.has(key)) {
            map.set(key, {
              key,
              channel: defaultCh,
              message: msg.name,
              signal: sig.name,
              unit: sig.unit || '',
            });
          }
        }
      }
    }
    const q = signalSearch.trim().toLowerCase();
    return Array.from(map.values()).filter(
      (s) =>
        !q ||
        s.signal.toLowerCase().includes(q) ||
        s.message.toLowerCase().includes(q) ||
        s.channel.toLowerCase().includes(q)
    );
  }, [availableSignals, dbcDetails, signalSearch]);

  // Periodic readout refresh at 5 Hz for semantic HTML Cursor Delta Measurement table
  useEffect(() => {
    if (paused) return;
    const timer = window.setInterval(() => setReadoutTick((n) => n + 1), 200);
    return () => window.clearInterval(timer);
  }, [paused]);

  // 60 FPS Canvas Oscilloscope Renderer (Supports Separate Stacked Lanes & Overlay Modes)
  useEffect(() => {
    let rafId = 0;

    const computeSignalAutoRange = (
      sigKey: string,
      tMin: number,
      tMax: number
    ): [number, number] | null => {
      const pts = signalBuffersRef.current.get(sigKey) || [];
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = pts.length - 1; i >= 0; i--) {
        const p = pts[i];
        if (p.t < tMin) break;
        if (p.t <= tMax) {
          if (p.v < lo) lo = p.v;
          if (p.v > hi) hi = p.v;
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

      // Minor sub-grid (2x subdivisions)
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

      // Major grid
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
      const wrap = wrapRef.current;
      if (canvas) {
        const dpr = window.devicePixelRatio || 1;
        const containerW = wrap ? wrap.clientWidth : 720;
        const containerH = wrap ? wrap.clientHeight : 320;
        const padT = 26;
        const padB = 26;
        const laneGap = 10;

        let targetHeight = Math.max(240, containerH);
        if (settings.layoutMode === 'separate' && visibleSignals.length > 0) {
          const minNeeded =
            padT +
            padB +
            visibleSignals.length * 112 +
            Math.max(0, visibleSignals.length - 1) * laneGap;
          targetHeight = Math.max(containerH, minNeeded);
        }

        const width = Math.max(300, containerW);
        const height = targetHeight;

        if (canvas.style.height !== `${height}px`) {
          canvas.style.height = `${height}px`;
        }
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
            ? 'rgba(15, 23, 42, 0.14)'
            : 'rgba(148, 163, 184, 0.16)';
          const laneFillColor = lightBg
            ? 'rgba(15, 23, 42, 0.025)'
            : 'rgba(255, 255, 255, 0.015)';
          const badgeBg = lightBg ? 'rgba(255, 255, 255, 0.88)' : 'rgba(12, 16, 23, 0.82)';

          ctx.save();
          ctx.scale(dpr, dpr);
          ctx.fillStyle = settings.canvasBgColor;
          ctx.fillRect(0, 0, width, height);

          const { padL, plotW } = getPlotHorizontalGeometry(width, settings.layoutMode);
          const totalPlotH = Math.max(80, height - padT - padB);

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
              padT,
              plotW,
              totalPlotH,
              settings.gridXDivisions,
              settings.gridYDivisions
            );
            ctx.fillStyle = axisLabelColor;
            ctx.font = '12.5px "Inter", sans-serif';
            ctx.textAlign = 'center';
            ctx.fillText(
              'Select or unhide signals from the left sidebar to plot waveforms',
              padL + plotW / 2,
              padT + totalPlotH / 2
            );
          } else if (settings.layoutMode === 'separate') {
            // =================================================================
            // SEPARATE STACKED SUBPLOTS MODE — Each signal gets its own lane & Y-axis
            // =================================================================
            const n = visibleSignals.length;
            const laneH = (totalPlotH - laneGap * (n - 1)) / n;

            visibleSignals.forEach((sig, idx) => {
              const laneY = padT + idx * (laneH + laneGap);

              // Subtle lane card surface & border
              ctx.fillStyle = laneFillColor;
              ctx.fillRect(padL, laneY, plotW, laneH);
              ctx.strokeStyle = laneBorderColor;
              ctx.lineWidth = 1;
              ctx.strokeRect(padL, laneY, plotW, laneH);

              // Compute independent Y range for this signal
              let range: [number, number];
              const hasManualBounds =
                !autoScale &&
                sig.yMin !== undefined &&
                sig.yMin !== null &&
                sig.yMax !== undefined &&
                sig.yMax !== null &&
                sig.yMax > sig.yMin;

              if (hasManualBounds) {
                range = [sig.yMin as number, sig.yMax as number];
              } else if (autoScale || forceFitNow || !frozenSignalRangesRef.current.has(sig.key)) {
                const autoR = computeSignalAutoRange(sig.key, tMin, tMax);
                if (autoR) {
                  frozenSignalRangesRef.current.set(sig.key, autoR);
                  range = autoR;
                } else {
                  range = frozenSignalRangesRef.current.get(sig.key) ?? [0, 100];
                }
              } else {
                range = frozenSignalRangesRef.current.get(sig.key) ?? [0, 100];
              }

              const [yMin, yMax] = range;

              // Draw grid inside this lane
              drawGridLines(
                ctx,
                padL,
                laneY,
                plotW,
                laneH,
                settings.gridXDivisions,
                settings.gridYDivisions
              );

              // Draw Y-axis labels for this lane
              ctx.font = '10px "JetBrains Mono", monospace';
              ctx.fillStyle = axisLabelColor;
              ctx.textAlign = 'right';
              const yDivs = settings.gridYDivisions;
              const labelStep = yDivs > 8 ? 2 : 1;
              for (let i = 0; i <= yDivs; i++) {
                if (i !== 0 && i !== yDivs && i % labelStep !== 0) continue;
                const y = laneY + (laneH * i) / yDivs;
                const val = yMax - ((yMax - yMin) * i) / yDivs;
                const yText = i === 0 ? y + 8 : i === yDivs ? y - 2 : y + 3;
                ctx.fillText(formatAxisValue(val), padL - 6, yText);
              }

              // Draw waveform
              const pts = signalBuffersRef.current.get(sig.key) || [];
              drawPolyline(ctx, pts, sig.color, padL, laneY, plotW, laneH, tMin, tMax, yMin, yMax);

              // Draw cursor intersection dots on this lane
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

              // Draw top-left lane header badge (Signal name + latest value)
              const latestPt = pts.length > 0 ? pts[pts.length - 1] : null;
              const latestText = latestPt
                ? `${latestPt.v.toFixed(2)}${sig.unit ? ` ${sig.unit}` : ''}`
                : 'waiting...';
              const titleText = `${sig.label}  ·  ${latestText}`;
              ctx.font = '600 10.5px "JetBrains Mono", monospace';
              const textW = ctx.measureText(titleText).width;
              const pillW = Math.min(plotW - 16, textW + 24);
              const pillH = 18;
              const pillX = padL + 7;
              const pillY = laneY + 6;

              drawRoundedRect(ctx, pillX, pillY, pillW, pillH, 4);
              ctx.fillStyle = badgeBg;
              ctx.fill();
              ctx.strokeStyle = hexToRgba(sig.color, 0.55);
              ctx.lineWidth = 1;
              ctx.stroke();

              // Color dot
              ctx.beginPath();
              ctx.arc(pillX + 9, pillY + pillH / 2, 3.5, 0, Math.PI * 2);
              ctx.fillStyle = sig.color;
              ctx.fill();

              // Label text
              ctx.fillStyle = lightBg ? '#0f172a' : '#e2e8f0';
              ctx.textAlign = 'left';
              ctx.fillText(titleText, pillX + 17, pillY + 12.5);
            });
          } else {
            // =================================================================
            // OVERLAY MODE — Shared canvas with Y1 (left) and Y2 (right) axes
            // =================================================================
            const computeAxisRange = (axis: 'Y1' | 'Y2'): [number, number] => {
              if (!autoScale && !forceFitNow) {
                return frozenAxisRangesRef.current[axis];
              }
              let lo = Infinity;
              let hi = -Infinity;
              for (const s of visibleSignals) {
                if (s.axis !== axis) continue;
                const pts = signalBuffersRef.current.get(s.key) || [];
                for (let i = pts.length - 1; i >= 0; i--) {
                  const p = pts[i];
                  if (p.t < tMin) break;
                  if (p.t <= tMax) {
                    if (p.v < lo) lo = p.v;
                    if (p.v > hi) hi = p.v;
                  }
                }
              }
              if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
                return frozenAxisRangesRef.current[axis];
              }
              const computed: [number, number] =
                Math.abs(hi - lo) < 1e-3
                  ? [lo - 5, hi + 5]
                  : [lo - (hi - lo) * 0.12, hi + (hi - lo) * 0.12];
              frozenAxisRangesRef.current[axis] = computed;
              return computed;
            };

            const [y1Min, y1Max] = computeAxisRange('Y1');
            const [y2Min, y2Max] = computeAxisRange('Y2');

            drawGridLines(
              ctx,
              padL,
              padT,
              plotW,
              totalPlotH,
              settings.gridXDivisions,
              settings.gridYDivisions
            );

            ctx.font = '10.5px "JetBrains Mono", monospace';
            const yDivs = settings.gridYDivisions;
            const hasY2 = visibleSignals.some((s) => s.axis === 'Y2');
            for (let i = 0; i <= yDivs; i++) {
              const y = padT + (totalPlotH * i) / yDivs;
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
                padT,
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
                  padT,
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
          ctx.font = '10.5px "JetBrains Mono", monospace';
          ctx.fillStyle = timeLabelColor;
          ctx.textAlign = 'center';
          const xDivs = settings.gridXDivisions;
          const xLabelStep = xDivs > 12 ? 2 : 1;
          for (let i = 0; i <= xDivs; i++) {
            if (i !== 0 && i !== xDivs && i % xLabelStep !== 0) continue;
            const x = padL + (plotW * i) / xDivs;
            const tVal = tMin + ((tMax - tMin) * i) / xDivs;
            ctx.fillText(`${tVal.toFixed(1)}s`, x, padT + totalPlotH + 17);
          }

          // =================================================================
          // SYNCHRONIZED DRAGGABLE MEASUREMENT CURSORS A & B (Across All Lanes)
          // =================================================================
          if (cursorsEnabled) {
            // Subtle shaded delta band between A and B
            const bandLeft = Math.min(xA, xB);
            const bandW = Math.abs(xB - xA);
            if (bandW > 1) {
              ctx.fillStyle = hexToRgba(settings.cursorAColor, lightBg ? 0.06 : 0.045);
              ctx.fillRect(bandLeft, padT, bandW, totalPlotH);
            }

            const drawCursor = (
              id: 'A' | 'B',
              x: number,
              color: string
            ) => {
              const isActive =
                draggingCursorRef.current === id || hoveredCursorRef.current === id;

              // Vertical dashed cursor line
              ctx.save();
              ctx.setLineDash(isActive ? [6, 3] : [5, 4]);
              ctx.strokeStyle = color;
              ctx.lineWidth = isActive ? 2.1 : 1.4;
              ctx.beginPath();
              ctx.moveTo(x, padT);
              ctx.lineTo(x, padT + totalPlotH);
              ctx.stroke();
              ctx.setLineDash([]);

              // Top draggable pill handle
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
              ctx.font = '700 10.5px "JetBrains Mono", monospace';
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

    const rows = selectedSignals.map((sig) => {
      const pts = signalBuffersRef.current.get(sig.key) || [];
      const valA = interpolateAt(pts, tA);
      const valB = interpolateAt(pts, tB);
      const dy = valA !== null && valB !== null ? valB - valA : null;
      return {
        ...sig,
        valA,
        valB,
        dy,
      };
    });

    return { tA, tB, dt, rows };
  }, [selectedSignals, signalBuffersRef, windowSec, panOffsetSec, cursorAPct, cursorBPct, readoutTick]);

  // Pointer interaction helpers for smooth direct dragging of BOTH Cursor A and Cursor B
  const computePctFromClientX = (clientX: number, rect: DOMRect) => {
    const { padL, plotW } = getPlotHorizontalGeometry(rect.width, settings.layoutMode);
    const rawPct = ((clientX - rect.left - padL) / plotW) * 100;
    const clamped = Math.max(0, Math.min(100, rawPct));
    return Math.round(clamped * 10) / 10;
  };

  const hitTestCursor = (clientX: number, rect: DOMRect): 'A' | 'B' | null => {
    if (!cursorsEnabled) return null;
    const { padL, plotW } = getPlotHorizontalGeometry(rect.width, settings.layoutMode);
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
      // Pick whichever cursor is closer so both A and B can be moved effortlessly with a click/drag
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

  return (
    <section className="panel" aria-label="Graphics Real-Time Signal Plotter">
      <div className="panel-header" style={{ position: 'relative' }}>
        <div className="panel-title-group">
          <h2 className="panel-title">Graphics Window (60 FPS Oscilloscope)</h2>
          <span className="badge badge-sky">
            {visibleSignals.length}/{selectedSignals.length} active traces
          </span>
        </div>

        <div className="panel-toolbar">
          {/* Separate vs Overlay Plot Layout Toggle */}
          <div className="segmented-toggle" role="group" aria-label="Plot Layout Mode">
            <button
              id="btn-graphics-layout-separate"
              type="button"
              className={`segmented-btn ${settings.layoutMode === 'separate' ? 'active' : ''}`}
              onClick={() => updateSettings({ ...settings, layoutMode: 'separate' })}
              title="View each signal in its own separate subplot with an independent Y-axis"
            >
              Separate
            </button>
            <button
              id="btn-graphics-layout-overlay"
              type="button"
              className={`segmented-btn ${settings.layoutMode === 'overlay' ? 'active' : ''}`}
              onClick={() => updateSettings({ ...settings, layoutMode: 'overlay' })}
              title="Overlay all signals on a shared canvas with dual Y1/Y2 axes"
            >
              Overlay
            </button>
          </div>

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
                ? 'Auto-Scale Y is active (each signal scales independently in Separate mode)'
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
            Measure Delta (Cursors A/B)
          </button>

          <button
            id="btn-graphics-pause"
            type="button"
            className={`btn btn-xs ${paused ? 'btn-active' : ''}`}
            onClick={() => setPaused((p) => !p)}
          >
            {paused ? '▶ Resume Plot' : '⏸ Pause Plot'}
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
            Export PNG
          </button>
          <button id="btn-graphics-export-csv" type="button" className="btn btn-xs" onClick={handleExportCsv}>
            Export CSV
          </button>
        </div>
      </div>

      <div className="graphics-layout">
        {/* Left Sidebar: DBC Signal Selector + Per-Signal Color, Visibility & Y-Scale Controls */}
        <aside className="signal-picker-sidebar" aria-label="DBC Signal Picker">
          <div style={{ fontSize: '11.5px', fontWeight: 600, color: 'var(--text-secondary)' }}>
            Quick Multi-Signal Presets
          </div>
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

          <div style={{ fontSize: '11.5px', fontWeight: 600, color: 'var(--text-secondary)', marginTop: '4px' }}>
            Select Signals to Plot
          </div>
          <input
            id="inp-graphics-signal-search"
            name="graphics_signal_search"
            title="Search DBC Signal to Plot"
            type="text"
            className="input"
            placeholder="Search signal (e.g. EngineSpeed, RPM)..."
            value={signalSearch}
            onChange={(e) => setSignalSearch(e.target.value)}
          />

          <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', overflow: 'auto' }}>
            {catalogSignals.map((item) => {
              const active = selectedSignals.find((s) => s.key === item.key);
              const isVisible = active ? active.visible !== false : false;
              return (
                <div
                  key={item.key}
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData('text/plain', JSON.stringify({ key: item.key, unit: item.unit }));
                  }}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '5px',
                    padding: '5px 7px',
                    borderRadius: 'var(--radius-xs)',
                    background: active ? 'var(--bg-row-selected)' : 'var(--bg-panel)',
                    border: `1px solid ${active ? hexToRgba(active.color, 0.45) : 'var(--border-subtle)'}`,
                    opacity: active && !isVisible ? 0.58 : 1,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, flex: 1 }}>
                      {active && (
                        <input
                          type="color"
                          className="color-swatch-input compact"
                          value={active.color}
                          title={`Change trace color for ${item.signal}`}
                          onChange={(e) => onChangeColor(item.key, e.target.value)}
                        />
                      )}
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div
                          className="mono"
                          style={{
                            fontSize: '11.5px',
                            fontWeight: 600,
                            color: active ? active.color : 'var(--text-primary)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {item.signal} {item.unit ? `(${item.unit})` : ''}
                        </div>
                        <div style={{ fontSize: '10.5px', color: 'var(--text-muted)' }}>
                          {item.channel} · {item.message}
                        </div>
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                      {active && (
                        <button
                          type="button"
                          className="btn btn-xs"
                          style={{ padding: '2px 5px', fontSize: '10px' }}
                          onClick={() => onToggleVisible(item.key)}
                          title={isVisible ? 'Hide trace temporarily' : 'Show trace'}
                        >
                          {isVisible ? 'Hide' : 'Show'}
                        </button>
                      )}
                      {active && settings.layoutMode === 'overlay' && (
                        <select
                          id={`sel-axis-${item.signal}`}
                          name={`axis_${item.signal}`}
                          className="select mono"
                          style={{ padding: '2px 4px', fontSize: '10.5px' }}
                          value={active.axis}
                          onChange={(e) => onChangeAxis(item.key, e.target.value as 'Y1' | 'Y2')}
                        >
                          <option value="Y1">Y1</option>
                          <option value="Y2">Y2</option>
                        </select>
                      )}
                      <button
                        id={`btn-toggle-plot-${item.channel}-${item.signal}`}
                        type="button"
                        className={`btn btn-xs ${active ? 'btn-primary' : ''}`}
                        onClick={() => onToggleSignal(item.key, item.unit)}
                      >
                        {active ? 'Plotted' : '+ Plot'}
                      </button>
                    </div>
                  </div>

                  {/* Manual Y Min/Max Controls when Auto-Scale is OFF in Separate Mode */}
                  {active && !autoScale && settings.layoutMode === 'separate' && (
                    <div className="signal-manual-bounds">
                      <span style={{ fontSize: '10px', color: 'var(--text-muted)' }}>Y:</span>
                      <input
                        type="number"
                        className="input mono"
                        style={{ width: '58px', padding: '1px 4px', fontSize: '10.5px' }}
                        placeholder="Min"
                        value={active.yMin ?? ''}
                        onChange={(e) => {
                          const v = e.target.value === '' ? null : Number(e.target.value);
                          onChangeYBounds(item.key, Number.isFinite(v) ? v : null, active.yMax ?? null);
                        }}
                      />
                      <span style={{ fontSize: '10px', color: 'var(--text-muted)' }}>to</span>
                      <input
                        type="number"
                        className="input mono"
                        style={{ width: '58px', padding: '1px 4px', fontSize: '10.5px' }}
                        placeholder="Max"
                        value={active.yMax ?? ''}
                        onChange={(e) => {
                          const v = e.target.value === '' ? null : Number(e.target.value);
                          onChangeYBounds(item.key, active.yMin ?? null, Number.isFinite(v) ? v : null);
                        }}
                      />
                      {(active.yMin != null || active.yMax != null) && (
                        <button
                          type="button"
                          className="btn btn-xs"
                          style={{ padding: '1px 4px', fontSize: '10px' }}
                          onClick={() => onChangeYBounds(item.key, null, null)}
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
        </aside>

        {/* Right Stage: 60 FPS Canvas + Semantic Cursor Delta Readout */}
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
              // Only zoom time span when Ctrl/Meta is held or when not vertically scrolling stacked lanes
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
            <canvas
              ref={canvasRef}
              onPointerDown={handleCanvasPointerDown}
              onPointerMove={handleCanvasPointerMove}
              onPointerUp={handleCanvasPointerUp}
              onPointerCancel={handleCanvasPointerUp}
              onPointerLeave={handleCanvasPointerLeave}
              style={{
                width: '100%',
                height: '100%',
                display: 'block',
                cursor: canvasCursor,
                touchAction: 'none',
              }}
            />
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
                <div className="mono" style={{ fontSize: '12px', display: 'flex', gap: '14px', flexWrap: 'wrap', alignItems: 'center' }}>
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
                  <span style={{ fontSize: '10.5px', color: 'var(--text-muted)', fontFamily: 'var(--font-sans)' }}>
                    Drag A / B handles on graph · Shift+Click for B
                  </span>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                  <label style={{ fontSize: '11px', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '5px' }}>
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
                  <label style={{ fontSize: '11px', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '5px' }}>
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
                    <th>{settings.layoutMode === 'separate' ? 'Scale' : 'Axis'}</th>
                    <th>Value @ Cursor A</th>
                    <th>Value @ Cursor B</th>
                    <th>Delta (ΔY = B − A)</th>
                  </tr>
                </thead>
                <tbody>
                  {cursorMetrics.rows.map((r) => (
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
                            ? 'Own (Auto)'
                            : r.yMin != null && r.yMax != null
                              ? `${r.yMin}..${r.yMax}`
                              : 'Own (Held)'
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
