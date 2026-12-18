import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { DbcDetail, SignalSamplePoint } from '../types';

export interface PlottedSignalConfig {
  key: string; // e.g. "CAN1.VCU_DriveCommand.TorqueRequestNm"
  label: string;
  unit: string;
  color: string;
  axis: 'Y1' | 'Y2';
}

interface GraphicsWindowProps {
  signalBuffersRef: React.MutableRefObject<Map<string, SignalSamplePoint[]>>;
  availableSignals: { key: string; channel: string; message: string; signal: string; unit: string }[];
  dbcDetails: Record<string, DbcDetail>;
  selectedSignals: PlottedSignalConfig[];
  onToggleSignal: (key: string, unit?: string) => void;
  onChangeAxis: (key: string, axis: 'Y1' | 'Y2') => void;
}

const TRACE_COLORS = [
  '#38bdf8',
  '#34d399',
  '#fbbf24',
  '#fb923c',
  '#2dd4bf',
  '#f87171',
  '#a3e635',
  '#60a5fa',
];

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

export const GraphicsWindow: React.FC<GraphicsWindowProps> = ({
  signalBuffersRef,
  availableSignals,
  dbcDetails,
  selectedSignals,
  onToggleSignal,
  onChangeAxis,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [windowSec, setWindowSec] = useState<number>(15);
  const [panOffsetSec, setPanOffsetSec] = useState<number>(0);
  const [paused, setPaused] = useState<boolean>(false);
  const [autoScale, setAutoScale] = useState<boolean>(true);
  const [cursorsEnabled, setCursorsEnabled] = useState<boolean>(true);
  const [cursorAPct, setCursorAPct] = useState<number>(30);
  const [cursorBPct, setCursorBPct] = useState<number>(75);
  const [signalSearch, setSignalSearch] = useState<string>('');
  const [readoutTick, setReadoutTick] = useState<number>(0);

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

  // 60 FPS Canvas Oscilloscope Renderer
  useEffect(() => {
    let rafId = 0;
    const render = () => {
      const canvas = canvasRef.current;
      if (canvas) {
        const parent = canvas.parentElement;
        const dpr = window.devicePixelRatio || 1;
        const width = parent ? parent.clientWidth : 720;
        const height = parent ? parent.clientHeight : 320;
        if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
          canvas.width = Math.floor(width * dpr);
          canvas.height = Math.floor(height * dpr);
        }
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.save();
          ctx.scale(dpr, dpr);
          ctx.fillStyle = '#0c1017';
          ctx.fillRect(0, 0, width, height);

          const padL = 62;
          const padR = 62;
          const padT = 18;
          const padB = 28;
          const plotW = Math.max(80, width - padL - padR);
          const plotH = Math.max(60, height - padT - padB);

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

          // Compute Y1 and Y2 ranges
          const computeRange = (axis: 'Y1' | 'Y2'): [number, number] => {
            if (!autoScale) return axis === 'Y1' ? [-400, 2500] : [0, 1000];
            let lo = Infinity;
            let hi = -Infinity;
            for (const s of selectedSignals) {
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
            if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [0, 100];
            if (Math.abs(hi - lo) < 1e-3) return [lo - 5, hi + 5];
            const margin = (hi - lo) * 0.12;
            return [lo - margin, hi + margin];
          };

          const [y1Min, y1Max] = computeRange('Y1');
          const [y2Min, y2Max] = computeRange('Y2');

          // Draw oscilloscope graticule grid
          ctx.strokeStyle = 'rgba(148, 163, 184, 0.12)';
          ctx.lineWidth = 1;
          ctx.font = '10.5px "JetBrains Mono", monospace';
          for (let i = 0; i <= 5; i++) {
            const y = padT + (plotH * i) / 5;
            ctx.beginPath();
            ctx.moveTo(padL, y);
            ctx.lineTo(padL + plotW, y);
            ctx.stroke();

            const y1Val = y1Max - ((y1Max - y1Min) * i) / 5;
            ctx.fillStyle = '#94a3b8';
            ctx.textAlign = 'right';
            ctx.fillText(y1Val.toFixed(1), padL - 6, y + 3);

            if (selectedSignals.some((s) => s.axis === 'Y2')) {
              const y2Val = y2Max - ((y2Max - y2Min) * i) / 5;
              ctx.fillStyle = '#fbbf24';
              ctx.textAlign = 'left';
              ctx.fillText(y2Val.toFixed(1), padL + plotW + 6, y + 3);
            }
          }

          for (let i = 0; i <= 6; i++) {
            const x = padL + (plotW * i) / 6;
            ctx.beginPath();
            ctx.moveTo(x, padT);
            ctx.lineTo(x, padT + plotH);
            ctx.stroke();

            const tVal = tMin + ((tMax - tMin) * i) / 6;
            ctx.fillStyle = '#64748b';
            ctx.textAlign = 'center';
            ctx.fillText(`${tVal.toFixed(1)}s`, x, padT + plotH + 17);
          }

          // Plot signal polylines
          ctx.save();
          ctx.beginPath();
          ctx.rect(padL, padT, plotW, plotH);
          ctx.clip();

          for (const sig of selectedSignals) {
            const pts = signalBuffersRef.current.get(sig.key);
            if (!pts || pts.length === 0) continue;
            const [yMin, yMax] = sig.axis === 'Y1' ? [y1Min, y1Max] : [y2Min, y2Max];
            ctx.strokeStyle = sig.color;
            ctx.lineWidth = 1.8;
            ctx.beginPath();
            let started = false;
            for (let i = 0; i < pts.length; i++) {
              const p = pts[i];
              if (p.t < tMin - 0.5) continue;
              if (p.t > tMax + 0.5) break;
              const x = padL + ((p.t - tMin) / Math.max(0.001, tMax - tMin)) * plotW;
              const y = padT + (1 - (p.v - yMin) / Math.max(1e-6, yMax - yMin)) * plotH;
              if (!started) {
                ctx.moveTo(x, y);
                started = true;
              } else {
                ctx.lineTo(x, y);
              }
            }
            ctx.stroke();
          }

          // Draw Measurement Cursors A & B
          if (cursorsEnabled) {
            const xA = padL + (cursorAPct / 100) * plotW;
            const xB = padL + (cursorBPct / 100) * plotW;

            ctx.setLineDash([5, 4]);
            ctx.strokeStyle = '#38bdf8';
            ctx.lineWidth = 1.3;
            ctx.beginPath();
            ctx.moveTo(xA, padT);
            ctx.lineTo(xA, padT + plotH);
            ctx.stroke();

            ctx.strokeStyle = '#fbbf24';
            ctx.beginPath();
            ctx.moveTo(xB, padT);
            ctx.lineTo(xB, padT + plotH);
            ctx.stroke();
            ctx.setLineDash([]);

            ctx.fillStyle = '#38bdf8';
            ctx.fillText('A', xA + 4, padT + 12);
            ctx.fillStyle = '#fbbf24';
            ctx.fillText('B', xB + 4, padT + 12);
          }

          ctx.restore();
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
    signalBuffersRef,
    windowSec,
    panOffsetSec,
    paused,
    autoScale,
    cursorsEnabled,
    cursorAPct,
    cursorBPct,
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

  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const padL = 62;
    const padR = 62;
    const plotW = Math.max(80, rect.width - padL - padR);
    const pct = Math.max(0, Math.min(100, ((e.clientX - rect.left - padL) / plotW) * 100));
    setCursorsEnabled(true);
    if (e.shiftKey) {
      setCursorBPct(Math.round(pct));
    } else {
      setCursorAPct(Math.round(pct));
    }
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
      <div className="panel-header">
        <div className="panel-title-group">
          <h2 className="panel-title">Graphics Window (60 FPS Oscilloscope)</h2>
          <span className="badge badge-sky">{selectedSignals.length} active traces</span>
        </div>

        <div className="panel-toolbar">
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
          >
            Auto-Scale Y
          </button>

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

          <button id="btn-graphics-export-png" type="button" className="btn btn-xs" onClick={handleExportPng}>
            Export PNG
          </button>
          <button id="btn-graphics-export-csv" type="button" className="btn btn-xs" onClick={handleExportCsv}>
            Export CSV
          </button>
        </div>
      </div>

      <div className="graphics-layout">
        {/* Left Sidebar: DBC Signal Selector + UXAgent One-Click Calibration Pair Presets */}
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
              title="Plot EV MotorRPM and TorqueRequestNm on dual Y1/Y2 axes"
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
              title="Plot J1939 EngineSpeed and WheelBasedVehicleSpeed on dual axes"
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
                    border: `1px solid ${active ? 'hsla(199, 88%, 54%, 0.4)' : 'var(--border-subtle)'}`,
                  }}
                >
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

                  <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                    {active && (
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
            className="oscilloscope-canvas-wrap"
            onWheel={(e) => {
              e.preventDefault();
              setWindowSec((prev) =>
                e.deltaY > 0 ? Math.min(60, prev + 5) : Math.max(5, prev - 5)
              );
            }}
          >
            <canvas
              ref={canvasRef}
              onClick={handleCanvasClick}
              style={{ width: '100%', height: '100%', display: 'block', cursor: 'crosshair' }}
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
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '12px' }}>
                <div className="mono" style={{ fontSize: '12px', display: 'flex', gap: '14px', flexWrap: 'wrap' }}>
                  <span>
                    Cursor A: <strong style={{ color: '#38bdf8' }}>{cursorMetrics.tA.toFixed(3)} s</strong>
                  </span>
                  <span>
                    Cursor B: <strong style={{ color: '#fbbf24' }}>{cursorMetrics.tB.toFixed(3)} s</strong>
                  </span>
                  <span>
                    Δt:{' '}
                    <strong style={{ color: 'var(--accent-emerald)' }}>
                      {cursorMetrics.dt.toFixed(3)} s ({(cursorMetrics.dt * 1000).toFixed(1)} ms)
                    </strong>
                  </span>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                  <label style={{ fontSize: '11px', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '5px' }}>
                    Cursor A (%):
                    <input
                      id="inp-cursor-a-pos"
                      name="cursor_a_pct"
                      title="Cursor A Time Position Percent"
                      type="number"
                      min={0}
                      max={100}
                      className="input mono"
                      style={{ width: '58px', padding: '2px 6px' }}
                      value={cursorAPct}
                      onChange={(e) => setCursorAPct(Math.max(0, Math.min(100, Number(e.target.value))))}
                    />
                  </label>
                  <label style={{ fontSize: '11px', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '5px' }}>
                    Cursor B (%):
                    <input
                      id="inp-cursor-b-pos"
                      name="cursor_b_pct"
                      title="Cursor B Time Position Percent"
                      type="number"
                      min={0}
                      max={100}
                      className="input mono"
                      style={{ width: '58px', padding: '2px 6px' }}
                      value={cursorBPct}
                      onChange={(e) => setCursorBPct(Math.max(0, Math.min(100, Number(e.target.value))))}
                    />
                  </label>
                </div>
              </div>

              <table className="data-table">
                <thead>
                  <tr>
                    <th>Signal</th>
                    <th>Axis</th>
                    <th>Value @ Cursor A</th>
                    <th>Value @ Cursor B</th>
                    <th>Delta (ΔY = B − A)</th>
                  </tr>
                </thead>
                <tbody>
                  {cursorMetrics.rows.map((r) => (
                    <tr key={r.key}>
                      <td className="mono" style={{ color: r.color, fontWeight: 600 }}>
                        {r.label}
                      </td>
                      <td className="mono">{r.axis}</td>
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
