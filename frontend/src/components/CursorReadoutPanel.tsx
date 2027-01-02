import React from 'react';
import { formatCursorTime, type CursorMode } from '../utils/cursorMode';
import {
  formatDeltaRate,
  formatReading,
  formatSignedReading,
  type IntervalStats,
} from '../utils/plotInspect';
import type { PlotLayoutMode } from './graphicsConfig';
import type { PlottedSignalConfig } from './GraphicsWindow';

export interface CursorReadoutRow extends PlottedSignalConfig {
  resolvedPane: number;
  valA: number | null;
  valB: number | null;
  dy: number | null;
  stats: IntervalStats | null;
}

interface CursorReadoutPanelProps {
  mode: CursorMode;
  onChangeMode: (mode: CursorMode) => void;
  layoutMode: PlotLayoutMode;
  rows: CursorReadoutRow[];
  tA: number;
  tB: number;
  /** Time of the newest sample, or null while the chart is paused. */
  newest: number | null;
  aPct: number;
  bPct: number;
  onChangeAPct: (pct: number) => void;
  onChangeBPct: (pct: number) => void;
  colorA: string;
  colorB: string;
  snapToSamples: boolean;
  onChangeSnap: (snap: boolean) => void;
}

const reading = (v: number | null, unit: string) => (v === null ? 'No sample' : formatReading(v, unit));

function PositionField(p: {
  id: string;
  label: string;
  color: string;
  value: number;
  onChange: (pct: number) => void;
}) {
  return (
    <label className="cursor-field">
      <span style={{ color: p.color, fontWeight: 700 }}>{p.label}</span> position (%)
      <input
        id={p.id}
        type="number"
        min={0}
        max={100}
        step={0.5}
        className="input input-xs mono"
        value={Math.round(p.value * 10) / 10}
        onChange={(e) => p.onChange(Math.max(0, Math.min(100, Number(e.target.value))))}
      />
    </label>
  );
}

/** Times and values at the cursors. It never switches a cursor on by itself. */
export const CursorReadoutPanel: React.FC<CursorReadoutPanelProps> = (p) => {
  if (p.mode === 'off') {
    return (
      <div id="cursors-off-help" className="cursor-help" role="region" aria-label="Cursor readout">
        <div>
          <button
            id="btn-cursors-start-one"
            type="button"
            className="btn btn-xs btn-primary"
            onClick={() => p.onChangeMode('one')}
          >
            One cursor
          </button>
          <span>Read the value of every signal at one point in time. You can also click the chart.</span>
        </div>
        <div>
          <button
            id="btn-cursors-start-two"
            type="button"
            className="btn btn-xs"
            onClick={() => p.onChangeMode('two')}
          >
            Two cursors
          </button>
          <span>Measure the time and the change of each value between two points.</span>
        </div>
      </div>
    );
  }

  const two = p.mode === 'two';
  const dt = p.tB - p.tA;
  return (
    <div className="cursor-readout" role="region" aria-label="Cursor readout">
      <div className="cursor-readout-line mono">
        <span>
          {two ? 'Cursor A' : 'Cursor'}:{' '}
          <strong style={{ color: p.colorA }}>{formatCursorTime(p.tA, two ? null : p.newest)}</strong>
        </span>
        {two && (
          <>
            <span>
              Cursor B: <strong style={{ color: p.colorB }}>{formatCursorTime(p.tB, null)}</strong>
            </span>
            <span>
              Δt:{' '}
              <strong style={{ color: 'var(--accent-emerald)' }}>
                {dt.toFixed(3)} s ({(dt * 1000).toFixed(1)} ms)
              </strong>
            </span>
            <span title="Frequency if A and B mark one period">
              1/Δt: <strong>{formatDeltaRate(dt) ?? '—'}</strong>
            </span>
          </>
        )}
      </div>
      <div className="cursor-readout-line">
        <PositionField
          id="inp-cursor-a-pos"
          label={two ? 'A' : 'Cursor'}
          color={p.colorA}
          value={p.aPct}
          onChange={p.onChangeAPct}
        />
        {two && (
          <PositionField
            id="inp-cursor-b-pos"
            label="B"
            color={p.colorB}
            value={p.bPct}
            onChange={p.onChangeBPct}
          />
        )}
        <label className="cursor-field">
          <input
            id="chk-cursors-snap"
            type="checkbox"
            checked={p.snapToSamples}
            onChange={(e) => p.onChangeSnap(e.target.checked)}
          />
          Snap to samples while paused
        </label>
        {two && (
          <button
            id="btn-cursors-reset"
            type="button"
            className="btn btn-xs"
            onClick={() => {
              p.onChangeAPct(30);
              p.onChangeBPct(75);
            }}
          >
            Reset positions
          </button>
        )}
        <button
          id="btn-cursors-remove"
          type="button"
          className="btn btn-xs"
          onClick={() => p.onChangeMode('off')}
        >
          {two ? 'Remove cursors' : 'Remove cursor'}
        </button>
        <span className="text-muted-xs">
          {two
            ? 'Drag a cursor to move it. Esc on the chart removes both.'
            : 'Click or drag on the chart to move it. Shift+click adds a second one. Esc removes it.'}
        </span>
      </div>

      <table className="data-table">
        <thead>
          <tr>
            <th>Signal</th>
            <th>{p.layoutMode === 'overlay' ? 'Axis' : 'Plot'}</th>
            {two ? (
              <>
                <th>Value @ Cursor A</th>
                <th>Value @ Cursor B</th>
                <th>Delta (ΔY = B − A)</th>
                <th title="Lowest recorded sample between A and B">Min A–B</th>
                <th title="Highest recorded sample between A and B">Max A–B</th>
                <th title="Average of the recorded samples between A and B">Mean A–B</th>
              </>
            ) : (
              <th>Value at the cursor</th>
            )}
          </tr>
        </thead>
        <tbody>
          {p.rows.map((r, i) => (
            <tr key={r.key} style={{ opacity: r.visible === false ? 0.5 : 1 }}>
              <td className="mono" style={{ fontWeight: 600, color: r.color }}>
                {r.label}
              </td>
              <td className="mono">
                {p.layoutMode === 'overlay'
                  ? r.axis
                  : `Plot ${p.layoutMode === 'grouped' ? r.resolvedPane : i + 1}`}
              </td>
              <td className="mono">{reading(r.valA, r.unit)}</td>
              {two && (
                <>
                  <td className="mono">{reading(r.valB, r.unit)}</td>
                  <td className="mono" style={{ fontWeight: 600, color: 'var(--accent-emerald)' }}>
                    {formatSignedReading(r.dy, r.unit)}
                  </td>
                  <td className="mono">{formatReading(r.stats?.min ?? null, r.unit)}</td>
                  <td className="mono">{formatReading(r.stats?.max ?? null, r.unit)}</td>
                  <td className="mono" title={`${r.stats?.count ?? 0} samples`}>
                    {formatReading(r.stats?.mean ?? null, r.unit)}
                  </td>
                </>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};
