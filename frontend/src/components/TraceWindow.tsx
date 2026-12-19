import React, { useMemo, useRef, useState } from 'react';
import type { CanFrameRecord } from '../types';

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

interface TraceWindowProps {
  scrollFrames: CanFrameRecord[];
  overwriteMap: Map<string, OverwriteEntry>;
  displayMode?: 'overwrite' | 'scroll';
  onChangeDisplayMode?: (mode: 'overwrite' | 'scroll') => void;
  filterText?: string;
  onChangeFilterText?: (text: string) => void;
  channelFilter?: string;
  onChangeChannelFilter?: (channel: string) => void;
  onPlotSignal?: (signalKey: string) => void;
}

const ROW_HEIGHT = 31;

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

function matchesFilter(f: CanFrameRecord, query: string, channelFilter: string): boolean {
  if (channelFilter !== 'ALL' && f.channel !== channelFilter) return false;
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

export const TraceWindow: React.FC<TraceWindowProps> = ({
  scrollFrames,
  overwriteMap,
  displayMode: controlledDisplayMode,
  onChangeDisplayMode,
  filterText: controlledFilterText,
  onChangeFilterText,
  channelFilter: controlledChannelFilter,
  onChangeChannelFilter,
  onPlotSignal,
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

  const [paused, setPaused] = useState(false);
  const [frozenScroll, setFrozenScroll] = useState<CanFrameRecord[]>([]);
  const [frozenOverwrite, setFrozenOverwrite] = useState<OverwriteEntry[]>([]);
  const [idFormat, setIdFormat] = useState<'hex' | 'dec'>('hex');
  const [timeFormat, setTimeFormat] = useState<'rel' | 'abs' | 'dt'>('rel');
  const [showAscii, setShowAscii] = useState(false);
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(new Set());
  const [scrollTop, setScrollTop] = useState(0);
  const viewportRef = useRef<HTMLDivElement | null>(null);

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

  const activeRows = useMemo(() => {
    if (displayMode === 'overwrite') {
      const list = paused ? frozenOverwrite : Array.from(overwriteMap.values());
      return list
        .filter((entry) => matchesFilter(entry.frame, filterText, channelFilter))
        .sort(
          (a, b) =>
            a.frame.channel.localeCompare(b.frame.channel) ||
            a.frame.arbitration_id - b.frame.arbitration_id ||
            a.frame.direction.localeCompare(b.frame.direction)
        );
    } else {
      const list = paused ? frozenScroll : scrollFrames;
      // Show newest frames at top so real-time monitoring & DOM inspection never have to chase bottom scroll
      const filtered: OverwriteEntry[] = [];
      for (let i = list.length - 1; i >= 0; i--) {
        const f = list[i];
        if (matchesFilter(f, filterText, channelFilter)) {
          const dtMs = f.dt > 0 ? f.dt * 1000 : null;
          filtered.push({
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
      return filtered;
    }
  }, [displayMode, paused, frozenOverwrite, overwriteMap, frozenScroll, scrollFrames, filterText, channelFilter]);

  const viewportHeight = 560;
  const hasExpanded = expandedKeys.size > 0;
  // Virtualize when collapsed in scroll mode with large frame lists
  const useVirtual = displayMode === 'scroll' && !hasExpanded && activeRows.length > 80;
  const startIndex = useVirtual ? Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - 5) : 0;
  const endIndex = useVirtual
    ? Math.min(activeRows.length, startIndex + Math.ceil(viewportHeight / ROW_HEIGHT) + 15)
    : Math.min(activeRows.length, 250);

  const visibleRows = activeRows.slice(startIndex, endIndex);
  const topSpacerHeight = useVirtual ? startIndex * ROW_HEIGHT : 0;
  const bottomSpacerHeight = useVirtual ? Math.max(0, (activeRows.length - endIndex) * ROW_HEIGHT) : 0;
  const colCount = displayMode === 'overwrite' ? 12 : 11;

  return (
    <section className="panel" aria-label="CAN Trace Monitor">
      <div className="panel-header">
        <div className="panel-title-group">
          <h2 className="panel-title">Trace Window</h2>
          <span className="badge badge-sky mono">
            {displayMode === 'overwrite'
              ? `${activeRows.length} unique IDs`
              : `${activeRows.length} frames`}
          </span>
          {displayMode === 'overwrite' && (
            <span className="badge badge-teal" title="Fixed in-place rows updated per CAN ID / PGN with live cycle time">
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
            onClick={() => setDisplayMode('overwrite')}
            title="Fixed Overwrite Mode: one row per CAN ID / J1939 PGN with live Cycle Time, Count, and byte diff"
          >
            Overwrite Mode
          </button>
          <button
            id="btn-trace-mode-scroll"
            type="button"
            className={`btn btn-xs ${displayMode === 'scroll' ? 'btn-primary' : ''}`}
            onClick={() => setDisplayMode('scroll')}
            title="Chronological Scroll Mode: append every frame in arrival order"
          >
            Chronological Mode
          </button>

          <select
            id="sel-trace-channel"
            name="trace_channel_filter"
            className="select"
            value={channelFilter}
            onChange={(e) => setChannelFilter(e.target.value)}
            title="Filter by CAN Channel"
          >
            <option value="ALL">All Channels</option>
            <option value="CAN1">CAN1</option>
            <option value="CAN2">CAN2</option>
          </select>

          <input
            id="inp-trace-filter"
            name="trace_filter"
            type="text"
            className="input mono"
            style={{ width: '215px' }}
            placeholder="Filter ID, PGN (61444 / F004), msg, /regex/"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
          />
          {filterText && (
            <button
              id="btn-trace-clear-filter"
              type="button"
              className="btn btn-xs"
              onClick={() => setFilterText('')}
            >
              Reset Filter
            </button>
          )}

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
        </div>
      </div>

      {/* UXAgent Polish: One-Click J1939 PGN & Protocol Quick-Filter Presets */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: '6px',
          padding: '5px 12px',
          background: 'var(--bg-canvas)',
          borderBottom: '1px solid var(--border-subtle)',
          flexWrap: 'wrap',
          fontSize: '11px',
        }}
      >
        <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>Quick Filter Presets:</span>
        <button
          id="btn-preset-all"
          type="button"
          className={`btn btn-xs ${filterText === '' && channelFilter === 'ALL' ? 'btn-primary' : ''}`}
          onClick={() => {
            setChannelFilter('ALL');
            setFilterText('');
          }}
        >
          All Traffic
        </button>
        <button
          id="btn-preset-pgn-61444"
          type="button"
          className={`btn btn-xs ${filterText === '61444' ? 'btn-primary' : ''}`}
          onClick={() => setFilterText('61444')}
          title="Filter SAE J1939 PGN 61444 Electronic Engine Controller 1 (EEC1)"
        >
          PGN 61444 (EEC1)
        </button>
        <button
          id="btn-preset-pgn-65265"
          type="button"
          className={`btn btn-xs ${filterText === '65265' ? 'btn-primary' : ''}`}
          onClick={() => setFilterText('65265')}
          title="Filter SAE J1939 PGN 65265 Cruise Control / Vehicle Speed 1 (CCVS1)"
        >
          PGN 65265 (CCVS1)
        </button>
        <button
          id="btn-preset-j1939-tp"
          type="button"
          className={`btn btn-xs ${filterText === 'tp' ? 'btn-primary' : ''}`}
          onClick={() => setFilterText('tp')}
          title="Filter Multi-Packet J1939 Transport Protocol (BAM & RTS/CTS)"
        >
          J1939 Multi-Packet TP
        </button>
        <button
          id="btn-preset-ev-drive"
          type="button"
          className={`btn btn-xs ${filterText === '0x100' ? 'btn-primary' : ''}`}
          onClick={() => setFilterText('0x100')}
          title="Filter EV VCU_DriveCommand (0x100)"
        >
          EV 0x100 (VCU)
        </button>
      </div>

      <div
        ref={viewportRef}
        className="panel-body"
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
      >
        <table className="data-table" aria-label="CAN Frame Trace Table">
          <thead>
            {displayMode === 'overwrite' ? (
              <tr>
                <th style={{ width: '34px' }}>Sig</th>
                <th>Ch</th>
                <th>Dir</th>
                <th>CAN ID</th>
                <th title="Measured per-ID update cycle time (EMA). Hover a value for Last / Min / Max / Hz.">
                  Cycle
                </th>
                <th>Time</th>
                <th>Count</th>
                <th>DLC</th>
                <th>Data ({showAscii ? 'Hex + ASCII' : 'Hex'})</th>
                <th>Message &amp; Decoded Signals</th>
                <th>J1939 PGN / SA→DA</th>
                <th>Type</th>
              </tr>
            ) : (
              <tr>
                <th style={{ width: '34px' }}>Sig</th>
                <th>Time</th>
                <th>Δt (ms)</th>
                <th>Ch</th>
                <th>Dir</th>
                <th>CAN ID</th>
                <th>Type</th>
                <th>J1939 PGN / SA→DA</th>
                <th>DLC</th>
                <th>Data ({showAscii ? 'Hex + ASCII' : 'Hex'})</th>
                <th>Message &amp; Decoded Signals</th>
              </tr>
            )}
          </thead>
          <tbody>
            {topSpacerHeight > 0 && (
              <tr style={{ height: `${topSpacerHeight}px` }}>
                <td colSpan={colCount} />
              </tr>
            )}

            {visibleRows.length === 0 && (
              <tr>
                <td colSpan={colCount} style={{ textAlign: 'center', padding: '32px', color: 'var(--text-muted)' }}>
                  {scrollFrames.length === 0
                    ? 'No frames captured yet. Click "▶ Start Measurement" in the toolbar to stream live CAN & SAE J1939 traffic.'
                    : `No frames match filter "${filterText}".`}
                </td>
              </tr>
            )}

            {visibleRows.map((entry) => {
              const { key, frame, count, avgCycleMs, changedByteMask } = entry;
              const signalEntries = Object.entries(frame.signals);
              const isExpanded = expandedKeys.has(key);
              const timeText =
                timeFormat === 'rel'
                  ? `${frame.rel_time.toFixed(3)}s`
                  : timeFormat === 'dt'
                  ? `${(frame.dt * 1000).toFixed(1)} ms`
                  : new Date(frame.timestamp * 1000).toISOString().slice(11, 23);

              const dataBytes = frame.data_hex.trim() ? frame.data_hex.trim().split(/\s+/) : [];

              const expandCell = (
                <td>
                  {signalEntries.length > 0 ? (
                    <button
                      id={`btn-expand-${key}`}
                      type="button"
                      className="btn btn-xs"
                      style={{ padding: '1px 6px' }}
                      onClick={() => toggleExpand(key)}
                      title={`Inspect ${signalEntries.length} decoded signals`}
                    >
                      {isExpanded ? '▾' : '▸'}
                    </button>
                  ) : (
                    <span style={{ color: 'var(--text-muted)', paddingLeft: '6px' }}>·</span>
                  )}
                </td>
              );

              const dataCell = (
                <td className="mono">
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
                    <span>{frame.data_hex}</span>
                  )}
                  {showAscii && (
                    <span style={{ marginLeft: '8px', color: 'var(--accent-amber)' }}>
                      |{frame.data_ascii}|
                    </span>
                  )}
                </td>
              );

              const j1939Cell = (
                <td className="mono">
                  {frame.j1939 ? (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                      <span className="badge badge-teal" title={frame.j1939.pgn_label}>
                        PGN {frame.j1939.pgn} ({frame.j1939.pgn_hex})
                      </span>
                      <span style={{ color: 'var(--text-muted)', fontSize: '11px' }}>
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

              const messageCell = (
                <td>
                  {frame.message_name ? (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                      <strong style={{ color: 'var(--text-primary)' }}>{frame.message_name}</strong>
                      <span className="signal-inline-list">
                        {signalEntries.slice(0, 3).map(([sName, sVal]) => (
                          <span key={sName} className="signal-chip">
                            {sName}=<strong>{sVal.value}</strong>
                            {sVal.unit ? ` ${sVal.unit}` : ''}
                            {sVal.label ? <em> ({sVal.label})</em> : ''}
                          </span>
                        ))}
                        {signalEntries.length > 3 && (
                          <span style={{ color: 'var(--text-muted)', fontSize: '11px' }}>
                            +{signalEntries.length - 3} more
                          </span>
                        )}
                      </span>
                    </span>
                  ) : (
                    <span style={{ color: 'var(--text-muted)' }}>Raw Frame</span>
                  )}
                </td>
              );

              return (
                <React.Fragment key={key}>
                  <tr
                    className={isExpanded ? 'row-selected' : ''}
                    onDoubleClick={() => {
                      if (signalEntries.length > 0) toggleExpand(key);
                    }}
                  >
                    {displayMode === 'overwrite' ? (
                      <>
                        {expandCell}
                        <td className="mono">
                          <strong>{frame.channel}</strong>
                        </td>
                        <td>
                          <span className={`badge ${frame.direction === 'Tx' ? 'badge-amber' : 'badge-emerald'}`}>
                            {frame.direction}
                          </span>
                        </td>
                        <td className="mono" style={{ color: 'var(--accent-sky)', fontWeight: 600 }}>
                          {idFormat === 'hex' ? frame.id_hex : frame.arbitration_id}
                        </td>
                        <td className="mono">
                          <span
                            className={getCycleTierClass(avgCycleMs)}
                            title={buildCycleTooltip(entry)}
                          >
                            {formatCycleTime(avgCycleMs)}
                          </span>
                        </td>
                        <td className="mono" style={{ color: 'var(--text-secondary)' }}>
                          {timeText}
                        </td>
                        <td className="mono" style={{ color: 'var(--text-secondary)' }}>
                          {count}
                        </td>
                        <td className="mono">{frame.dlc}</td>
                        {dataCell}
                        {messageCell}
                        {j1939Cell}
                        <td>
                          <span className="badge">{frame.frame_type}</span>
                        </td>
                      </>
                    ) : (
                      <>
                        {expandCell}
                        <td className="mono">{timeText}</td>
                        <td className="mono" style={{ color: 'var(--text-secondary)' }}>
                          {(frame.dt * 1000).toFixed(1)}
                        </td>
                        <td className="mono">
                          <strong>{frame.channel}</strong>
                        </td>
                        <td>
                          <span className={`badge ${frame.direction === 'Tx' ? 'badge-amber' : 'badge-emerald'}`}>
                            {frame.direction}
                          </span>
                        </td>
                        <td className="mono" style={{ color: 'var(--accent-sky)', fontWeight: 600 }}>
                          {idFormat === 'hex' ? frame.id_hex : frame.arbitration_id}
                        </td>
                        <td>
                          <span className="badge">{frame.frame_type}</span>
                        </td>
                        {j1939Cell}
                        <td className="mono">{frame.dlc}</td>
                        {dataCell}
                        {messageCell}
                      </>
                    )}
                  </tr>

                  {isExpanded && signalEntries.length > 0 && (
                    <tr>
                      <td colSpan={colCount} style={{ padding: 0 }}>
                        <div className="expanded-signals-box">
                          {signalEntries.map(([sName, sVal]) => {
                            const fullSignalKey = `${frame.channel}.${frame.message_name || frame.id_hex}.${sName}`;
                            return (
                              <div
                                key={sName}
                                className="mono"
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                  gap: '8px',
                                  padding: '3px 6px',
                                  background: 'var(--bg-panel)',
                                  borderRadius: 'var(--radius-xs)',
                                  border: '1px solid var(--border-subtle)',
                                }}
                              >
                                <span style={{ fontSize: '11.5px' }}>
                                  <span style={{ color: 'var(--text-secondary)' }}>{sName}: </span>
                                  <strong style={{ color: 'var(--accent-sky)' }}>{sVal.value}</strong>
                                  {sVal.unit ? ` ${sVal.unit}` : ''}
                                  {sVal.label ? (
                                    <span style={{ color: 'var(--accent-amber)' }}> [{sVal.label}]</span>
                                  ) : null}
                                  {sVal.spn ? (
                                    <span style={{ color: 'var(--text-muted)' }}> (SPN {sVal.spn})</span>
                                  ) : null}
                                </span>
                                {onPlotSignal && typeof sVal.value === 'number' && (
                                  <button
                                    id={`btn-plot-from-trace-${sName}`}
                                    type="button"
                                    className="btn btn-xs"
                                    onClick={() => onPlotSignal(fullSignalKey)}
                                    title={`Add ${sName} to Graphics Oscilloscope`}
                                  >
                                    Plot
                                  </button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}

            {bottomSpacerHeight > 0 && (
              <tr style={{ height: `${bottomSpacerHeight}px` }}>
                <td colSpan={colCount} />
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
};
