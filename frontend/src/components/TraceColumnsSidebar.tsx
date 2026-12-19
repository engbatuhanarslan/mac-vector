import React, { useState } from 'react';
import {
  TRACE_COLUMN_DEFINITIONS,
  TRACE_COLUMN_PRESETS,
  getDefaultTraceColumns,
  type TraceColumnId,
  type TraceColumnPreset,
  type TraceColumnState,
} from './traceConfig';

interface TraceColumnsSidebarProps {
  columns: TraceColumnState[];
  onChangeColumns: (next: TraceColumnState[]) => void;
  onClose: () => void;
}

export const TraceColumnsSidebar: React.FC<TraceColumnsSidebarProps> = ({
  columns,
  onChangeColumns,
  onClose,
}) => {
  const [dragColId, setDragColId] = useState<TraceColumnId | null>(null);
  const [dragOverColId, setDragOverColId] = useState<TraceColumnId | null>(null);

  const visibleCount = columns.filter((c) => c.visible).length;

  const handleToggleVisible = (id: TraceColumnId) => {
    onChangeColumns(
      columns.map((c) => {
        if (c.id !== id) return c;
        if (c.visible && visibleCount <= 1) return c;
        return { ...c, visible: !c.visible };
      })
    );
  };

  const handleMove = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= columns.length) return;
    const next = [...columns];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    onChangeColumns(next);
  };

  const handleDropOn = (targetId: TraceColumnId) => {
    if (!dragColId || dragColId === targetId) {
      setDragColId(null);
      setDragOverColId(null);
      return;
    }
    const fromIdx = columns.findIndex((c) => c.id === dragColId);
    const toIdx = columns.findIndex((c) => c.id === targetId);
    if (fromIdx < 0 || toIdx < 0) return;
    const next = [...columns];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    onChangeColumns(next);
    setDragColId(null);
    setDragOverColId(null);
  };

  const handleChangeWidth = (id: TraceColumnId, width: number) => {
    const def = TRACE_COLUMN_DEFINITIONS[id];
    const clamped = Math.max(def.minWidth, Math.min(def.maxWidth, Math.round(width)));
    onChangeColumns(columns.map((c) => (c.id === id ? { ...c, width: clamped } : c)));
  };

  const handleApplyPreset = (preset: TraceColumnPreset) => {
    const currentById = new Map(columns.map((c) => [c.id, c]));
    const visibleSet = new Set(preset.visible);
    const next: TraceColumnState[] = [];
    for (const id of preset.order) {
      const existing = currentById.get(id);
      const def = TRACE_COLUMN_DEFINITIONS[id];
      next.push({
        id,
        visible: visibleSet.has(id),
        width: existing?.width ?? def.defaultWidth,
      });
    }
    onChangeColumns(next);
  };

  return (
    <aside className="trace-columns-sidebar" aria-label="Trace Column Layout Customizer">
      <div className="trace-sidebar-header">
        <div>
          <h3 className="trace-sidebar-title">Column &amp; Header Layout</h3>
          <span className="text-muted-xs">
            {visibleCount} of {columns.length} columns visible
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
          <button
            id="btn-trace-columns-reset"
            type="button"
            className="btn btn-xs"
            onClick={() => onChangeColumns(getDefaultTraceColumns())}
            title="Reset column order, visibility, and widths to defaults"
          >
            Reset
          </button>
          <button
            id="btn-trace-columns-close"
            type="button"
            className="btn btn-xs"
            onClick={onClose}
            aria-label="Close column customizer sidebar"
          >
            ✕
          </button>
        </div>
      </div>

      <div className="trace-sidebar-section">
        <span className="graphics-settings-label">Layout Presets</span>
        <div className="graphics-preset-row">
          {TRACE_COLUMN_PRESETS.map((preset) => (
            <button
              key={preset.id}
              id={`btn-col-preset-${preset.id}`}
              type="button"
              className="btn btn-xs"
              onClick={() => handleApplyPreset(preset)}
              title={preset.description}
            >
              {preset.name}
            </button>
          ))}
        </div>
      </div>

      <div className="trace-sidebar-hint text-muted-xs">
        Drag items or use ↑/↓ to reorder columns (Sig, Time, Δt ms, Cycle, Ch, CAN ID, PGN…). You
        can also drag or resize headers directly on the table bar.
      </div>

      <div className="trace-column-list" role="list">
        {columns.map((col, idx) => {
          const def = TRACE_COLUMN_DEFINITIONS[col.id];
          const isDragOver = dragOverColId === col.id && dragColId !== col.id;
          return (
            <div
              key={col.id}
              role="listitem"
              draggable
              onDragStart={() => setDragColId(col.id)}
              onDragOver={(e) => {
                e.preventDefault();
                if (dragOverColId !== col.id) setDragOverColId(col.id);
              }}
              onDragLeave={() => {
                if (dragOverColId === col.id) setDragOverColId(null);
              }}
              onDrop={(e) => {
                e.preventDefault();
                handleDropOn(col.id);
              }}
              onDragEnd={() => {
                setDragColId(null);
                setDragOverColId(null);
              }}
              className={`trace-column-card ${!col.visible ? 'is-hidden' : ''} ${
                isDragOver ? 'is-drag-over' : ''
              }`}
            >
              <div className="trace-column-card-top">
                <span className="trace-drag-grip" title="Drag to reorder column">
                  ⋮⋮
                </span>
                <label className="trace-column-check" title={def.description}>
                  <input
                    id={`chk-trace-col-${col.id}`}
                    type="checkbox"
                    checked={col.visible}
                    disabled={col.visible && visibleCount <= 1}
                    onChange={() => handleToggleVisible(col.id)}
                  />
                  <span className="trace-column-name">{def.shortLabel}</span>
                </label>

                <div className="trace-column-order-btns">
                  <button
                    id={`btn-col-up-${col.id}`}
                    type="button"
                    className="btn btn-xs trace-icon-btn"
                    disabled={idx === 0}
                    onClick={() => handleMove(idx, -1)}
                    title={`Move ${def.shortLabel} left`}
                  >
                    ↑
                  </button>
                  <button
                    id={`btn-col-down-${col.id}`}
                    type="button"
                    className="btn btn-xs trace-icon-btn"
                    disabled={idx === columns.length - 1}
                    onClick={() => handleMove(idx, 1)}
                    title={`Move ${def.shortLabel} right`}
                  >
                    ↓
                  </button>
                </div>
              </div>

              {col.visible && (
                <div className="trace-column-width-row">
                  <span className="text-muted-xs">Width</span>
                  <input
                    id={`rng-col-width-${col.id}`}
                    type="range"
                    min={def.minWidth}
                    max={def.maxWidth}
                    step={2}
                    value={col.width}
                    onChange={(e) => handleChangeWidth(col.id, Number(e.target.value))}
                  />
                  <span className="mono text-xs">{col.width}px</span>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </aside>
  );
};
