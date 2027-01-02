import React, { useState } from 'react';
import { hasOwnLimits, ownRange } from '../utils/plotScale';
import { hexToRgba, type PlotLayoutMode } from './graphicsConfig';
import type { PlottedSignalConfig } from './GraphicsWindow';
import { YRangeEditor } from './YRangeEditor';

const ORDER_DRAG_TYPE = 'application/x-macvector-plot-order';

interface PlottedSignalListProps {
  signals: PlottedSignalConfig[];
  /** Newest value of each signal, in the same order. Null before the first sample. */
  latestValues: Array<number | null>;
  layoutMode: PlotLayoutMode;
  /** Key of the signal that is shown alone, if any. */
  soloKey: string | null;
  onToggleSignal: (key: string, unit?: string) => void;
  onChangeColor: (key: string, color: string) => void;
  onToggleVisible: (key: string) => void;
  onChangeAxis: (key: string, axis: 'Y1' | 'Y2') => void;
  onChangeYBounds: (key: string, yMin: number | null, yMax: number | null) => void;
  onChangePane?: (key: string, pane: number) => void;
  onMoveToOwnPlot: (key: string) => void;
  onReorderSignal?: (key: string, delta: number) => void;
  onSoloSignal?: (key: string) => void;
  onClearSignals?: () => void;
}

export const PlottedSignalList: React.FC<PlottedSignalListProps> = ({
  signals,
  latestValues,
  layoutMode,
  soloKey,
  onToggleSignal,
  onChangeColor,
  onToggleVisible,
  onChangeAxis,
  onChangeYBounds,
  onChangePane,
  onMoveToOwnPlot,
  onReorderSignal,
  onSoloSignal,
  onClearSignals,
}) => {
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dropKey, setDropKey] = useState<string | null>(null);

  const panes = signals.map((s, i) => (s.pane && s.pane >= 1 ? s.pane : i + 1));
  const maxPane = Math.max(1, ...panes);
  const canReorder = Boolean(onReorderSignal) && signals.length > 1;

  const countOnSameAxis = (index: number) => {
    if (layoutMode === 'separate') return 1;
    return signals.filter(
      (s, i) =>
        s.axis === signals[index].axis && (layoutMode === 'overlay' || panes[i] === panes[index])
    ).length;
  };

  const endDrag = () => {
    setDragKey(null);
    setDropKey(null);
  };

  return (
    <div className="active-traces-box">
      <div className="active-traces-header">
        <h3 className="section-heading">Plotted signals ({signals.length})</h3>
        {onClearSignals && signals.length > 0 && (
          <button
            id="btn-graphics-clear-signals"
            type="button"
            className="btn btn-xs"
            onClick={onClearSignals}
          >
            Remove all
          </button>
        )}
      </div>

      {signals.length === 0 ? (
        <div className="text-muted-xs">
          Nothing is plotted yet. Press <strong>+ Plot</strong> on a signal below or in the Trace.
        </div>
      ) : (
        <div className="active-traces-list">
          {signals.map((sig, idx) => {
            const isVisible = sig.visible !== false;
            const isOpen = openKey === sig.key;
            const latest = latestValues[idx] ?? null;
            const sharing = countOnSameAxis(idx);
            return (
              <div
                key={sig.key}
                className={`active-trace-card ${isVisible ? '' : 'is-hidden'} ${
                  dropKey === sig.key && dragKey !== sig.key ? 'is-drop-target' : ''
                }`}
                style={{ borderColor: hexToRgba(sig.color, 0.5) }}
                onDragOver={(e) => {
                  if (!dragKey) return;
                  e.preventDefault();
                  setDropKey(sig.key);
                }}
                onDrop={(e) => {
                  if (!dragKey) return;
                  e.preventDefault();
                  const from = signals.findIndex((s) => s.key === dragKey);
                  if (from >= 0 && from !== idx) onReorderSignal?.(dragKey, idx - from);
                  endDrag();
                }}
              >
                <div className="active-trace-top">
                  {canReorder && (
                    <span
                      className="trace-drag-grip"
                      draggable
                      aria-hidden="true"
                      title="Drag to change the order"
                      onDragStart={(e) => {
                        e.dataTransfer.setData(ORDER_DRAG_TYPE, sig.key);
                        e.dataTransfer.effectAllowed = 'move';
                        setDragKey(sig.key);
                      }}
                      onDragEnd={endDrag}
                    >
                      ⋮⋮
                    </span>
                  )}
                  <input
                    type="color"
                    className="color-swatch-input compact"
                    value={sig.color}
                    aria-label={`Color of ${sig.label}`}
                    title="Change color"
                    onChange={(e) => onChangeColor(sig.key, e.target.value)}
                  />
                  <span className="active-trace-name mono" title={sig.key}>
                    {sig.label}
                  </span>
                  <button
                    id={`btn-remove-plot-${idx}`}
                    type="button"
                    className="btn btn-xs trace-icon-btn"
                    onClick={() => onToggleSignal(sig.key, sig.unit)}
                    aria-label={`Remove ${sig.label} from the chart`}
                    title="Remove from the chart"
                  >
                    ✕
                  </button>
                </div>

                <div className="active-trace-controls">
                  <span className="active-trace-value mono">
                    {latest === null ? 'waiting…' : `${latest.toFixed(2)}${sig.unit ? ` ${sig.unit}` : ''}`}
                  </span>
                  <span className="active-trace-buttons">
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() => onToggleVisible(sig.key)}
                      aria-label={`${isVisible ? 'Hide' : 'Show'} ${sig.label}`}
                    >
                      {isVisible ? 'Hide' : 'Show'}
                    </button>
                    <button
                      id={`btn-plot-more-${idx}`}
                      type="button"
                      className={`btn btn-xs ${isOpen ? 'btn-active' : ''}`}
                      aria-expanded={isOpen}
                      aria-label={`More settings for ${sig.label}`}
                      onClick={() => setOpenKey(isOpen ? null : sig.key)}
                    >
                      More {isOpen ? '▴' : '▾'}
                    </button>
                  </span>
                </div>
                {hasOwnLimits(sig) && (
                  <span className={`badge ${ownRange(sig) ? 'badge-sky' : 'badge-amber'}`}>
                    {ownRange(sig) ? `Own Y range ${sig.yMin} to ${sig.yMax}` : 'Own Y range is not valid'}
                  </span>
                )}

                {isOpen && (
                  <div className="active-trace-more">
                    {signals.length > 1 && (
                      <div className="active-trace-actions">
                        {onSoloSignal && (
                          <button
                            type="button"
                            className="btn btn-xs"
                            onClick={() => onSoloSignal(sig.key)}
                          >
                            {soloKey === sig.key ? 'Show all signals' : 'Show only this signal'}
                          </button>
                        )}
                        {canReorder && (
                          <>
                            <button
                              type="button"
                              className="btn btn-xs"
                              disabled={idx === 0}
                              onClick={() => onReorderSignal?.(sig.key, -1)}
                            >
                              ↑ Move up
                            </button>
                            <button
                              type="button"
                              className="btn btn-xs"
                              disabled={idx === signals.length - 1}
                              onClick={() => onReorderSignal?.(sig.key, 1)}
                            >
                              ↓ Move down
                            </button>
                          </>
                        )}
                        {layoutMode === 'overlay' && (
                          <button
                            type="button"
                            className="btn btn-xs"
                            onClick={() => onMoveToOwnPlot(sig.key)}
                          >
                            Move to its own plot
                          </button>
                        )}
                      </div>
                    )}

                    {layoutMode === 'grouped' && (
                      <label className="active-trace-field">
                        Draw in
                        <select
                          id={`sel-pane-${sig.key}`}
                          aria-label={`Plot of ${sig.label}`}
                          className="select select-xs"
                          value={panes[idx]}
                          onChange={(e) => {
                            if (e.target.value === 'NEW') onMoveToOwnPlot(sig.key);
                            else onChangePane?.(sig.key, Number(e.target.value));
                          }}
                        >
                          {Array.from({ length: maxPane }, (_, i) => (
                            <option key={i + 1} value={i + 1}>
                              Plot {i + 1}
                            </option>
                          ))}
                          <option value="NEW">A new plot</option>
                        </select>
                      </label>
                    )}

                    {layoutMode !== 'separate' && (
                      <label className="active-trace-field">
                        Y axis
                        <select
                          id={`sel-axis-${sig.key}`}
                          aria-label={`Y axis of ${sig.label}`}
                          className="select select-xs"
                          value={sig.axis}
                          onChange={(e) => onChangeAxis(sig.key, e.target.value as 'Y1' | 'Y2')}
                        >
                          <option value="Y1">Left (Y1)</option>
                          <option value="Y2">Right (Y2)</option>
                        </select>
                      </label>
                    )}

                    <div className="active-trace-range">
                      <span>Own Y range</span>
                      <YRangeEditor
                        idPrefix={`inp-own-y-${idx}`}
                        subject={sig.label}
                        min={sig.yMin ?? null}
                        max={sig.yMax ?? null}
                        applyLabel="Apply"
                        onApply={(r) => onChangeYBounds(sig.key, r.min, r.max)}
                      >
                        {hasOwnLimits(sig) && (
                          <button
                            type="button"
                            className="btn btn-xs"
                            onClick={() => onChangeYBounds(sig.key, null, null)}
                          >
                            Remove
                          </button>
                        )}
                      </YRangeEditor>
                      {sharing > 1 && (
                        <span className="text-muted-xs">
                          It applies to all {sharing} signals on this axis.
                        </span>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
