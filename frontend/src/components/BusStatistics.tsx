import { useEffect, useRef, useState } from 'react';
import { getApiBase } from '../api/client';
import type { ChannelConfig, EngineStatusSnapshot } from '../types';
import { getInterfaceShortBadge } from '../utils/hardwareDiagnostics';
import { describeRxTimingReason } from '../utils/hardwareStatusUi';
import type { RecordingGap } from '../utils/recordingReview';
import {
  J1939DiagnosticsPanel,
  createJ1939AnalysisSession,
  type J1939AnalysisSession,
} from './J1939DiagnosticsPanel';
import {
  TrafficAnalysisPanel,
  createTrafficAnalysisSession,
  type TrafficAnalysisSession,
} from './TrafficAnalysisPanel';
import './BusStatistics.css';

export interface MessageStat {
  channel: string;
  arbitration_id: number;
  is_extended: boolean;
  direction: 'Rx' | 'Tx';
  count: number;
  hz: number;
  age_ms: number;
  period_ms: number | null;
  interval_variation_ms?: number | null;
  max_gap_ms?: number | null;
  state: 'ok' | 'late' | 'missing' | 'learning' | null;
}
interface BusStatisticsData {
  messages: MessageStat[];
  errors: {timestamp: number; channel: string; message: string}[];
}
export type BusStatisticsTab = 'live' | 'traffic' | 'j1939';

/** View state that outlives a visit to another workspace tab. */
export interface BusStatisticsMemory {
  tab?: BusStatisticsTab;
  j1939: J1939AnalysisSession;
  traffic: TrafficAnalysisSession;
}

export const createBusStatisticsMemory = (): BusStatisticsMemory => ({
  j1939: createJ1939AnalysisSession(),
  traffic: createTrafficAnalysisSession(),
});

const empty: BusStatisticsData = {messages: [], errors: []};
const HISTORY_LEN = 30;
const SERIES_COLORS = ['#0b74de', '#16a34a', '#f59e0b', '#ef4444'];

export function useBusStatistics(visible: boolean, running: boolean, project: number) {
  const [snapshot, setSnapshot] = useState(empty);
  const [error, setError] = useState('');
  useEffect(() => {
    setSnapshot(empty);
    setError('');
    if (!visible) return;
    const controller = new AbortController();
    let timer: number;
    const poll = async () => {
      try {
        const res = await fetch(getApiBase() + '/api/statistics', {signal: controller.signal, cache:'no-store'});
        if (!res.ok) throw new Error('Statistics unavailable. Check the backend connection.');
        const data = await res.json();
        if (!controller.signal.aborted) {
          setSnapshot(data);
          setError('');
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          setSnapshot(empty);
          setError(e instanceof Error ? e.message : 'Statistics unavailable.');
        }
      }
      if (!controller.signal.aborted && running) timer = window.setTimeout(poll, 500);
    };
    void poll();
    return () => {controller.abort(); window.clearTimeout(timer);};
  }, [visible, running, project]);
  return {snapshot, error};
}

export function timingKey(m: Pick<MessageStat, 'channel' | 'arbitration_id' | 'is_extended' | 'direction'>) {
  return [m.channel, m.arbitration_id, m.is_extended, m.direction].join(':');
}

export function timingAlerts(messages: MessageStat[]) {
  const alerts = new Map<string, MessageStat>();
  for (const m of messages) {
    if (m.direction === 'Rx' && (m.state === 'late' || m.state === 'missing')) alerts.set(timingKey(m), m);
  }
  return alerts;
}

function hexId(m: MessageStat) {
  return '0x' + m.arbitration_id.toString(16).toUpperCase().padStart(m.is_extended ? 8 : 3, '0');
}

export function formatRxIntervalMs(
  direction: MessageStat['direction'],
  value: number | null | undefined,
): string | null {
  if (direction !== 'Rx') return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  if (value === 0) return '0.0 ms';
  if (value < 0.1) return `${value.toFixed(2)} ms`;
  return `${value.toFixed(1)} ms`;
}

function buildPolylinePath(values: number[], width: number, height: number, maxVal: number): string {
  if (values.length === 0) return '';
  const padX = 6;
  const padY = 8;
  const innerW = width - padX * 2;
  const innerH = height - padY * 2;
  const denom = Math.max(1e-6, maxVal);
  if (values.length === 1) {
    const y = padY + innerH - (values[0] / denom) * innerH;
    return `M ${padX} ${y.toFixed(1)} L ${(width - padX).toFixed(1)} ${y.toFixed(1)}`;
  }
  return values
    .map((v, idx) => {
      const x = padX + (idx / (HISTORY_LEN - 1)) * innerW;
      const clamped = Math.max(0, Math.min(denom, v));
      const y = padY + innerH - (clamped / denom) * innerH;
      return `${idx === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(' ');
}

function DeltaLabel({ delta, unit, invertGood }: { delta: number | null; unit: string; invertGood?: boolean }) {
  if (delta === null || !Number.isFinite(delta) || Math.abs(delta) < 0.05) {
    return <span className="pulse-kpi-delta is-flat">→ 0{unit}</span>;
  }
  const positive = delta > 0;
  const isGood = invertGood ? !positive : positive;
  return (
    <span className={`pulse-kpi-delta ${isGood ? 'is-good' : 'is-bad'}`}>
      {positive ? '↗ +' : '↘ '}
      {delta.toFixed(1)}
      {unit}
    </span>
  );
}

interface TrendPoint {
  fps: number;
  loads: Record<string, number>;
}

export function BusStatistics({channels, status, snapshot, error, uniqueIds, initialTab = 'live', memory: ownedMemory, onOpenRecordingMoment}: {
  channels: Record<string, ChannelConfig>;
  status: EngineStatusSnapshot;
  snapshot: BusStatisticsData;
  error: string;
  uniqueIds?: number;
  initialTab?: BusStatisticsTab;
  memory?: BusStatisticsMemory;
  onOpenRecordingMoment?: (filename: string, timestamp: number, gap?: RecordingGap) => void;
}) {
  const [localMemory] = useState(createBusStatisticsMemory);
  const memory = ownedMemory ?? localMemory;
  const [activeTab, setActiveTab] = useState<BusStatisticsTab>(memory.tab ?? initialTab);
  useEffect(() => {
    memory.tab = activeTab;
  }, [memory, activeTab]);
  const [channel, setChannel] = useState('');
  const [query, setQuery] = useState('');
  const [onlyAlerts, setOnlyAlerts] = useState(false);

  const selected = Object.values(channels).filter(c => !channel || c.id === channel);
  const matching = snapshot.messages.filter(m => (!channel || channel === m.channel) &&
    hexId(m).toLowerCase().includes(query.trim().toLowerCase()));
  const alerts = timingAlerts(matching);
  const messages = onlyAlerts ? Array.from(alerts.values()) : matching;
  const events = snapshot.errors.filter(e => !channel || channel === e.channel)
    .sort((a,b) => b.timestamp-a.timestamp);

  // Aggregate KPI metrics across selected channels
  const totalFps = selected.reduce((sum, c) => sum + (status.channels[c.id]?.fps ?? 0), 0);
  const enabledSelected = selected.filter(c => c.enabled);
  const avgLoad = enabledSelected.length > 0
    ? enabledSelected.reduce((sum, c) => sum + (status.channels[c.id]?.bus_load_pct ?? 0), 0) / enabledSelected.length
    : 0;
  const totalErrors = selected.reduce(
    (sum, c) => sum + (status.channels[c.id]?.error_count ?? 0) + (status.channels[c.id]?.tx_failed_count ?? 0),
    0
  );
  const totalUnique = uniqueIds ?? snapshot.messages.length;

  const prevRef = useRef<{ fps: number; load: number; errors: number; unique: number } | null>(null);
  const [deltas, setDeltas] = useState<{ fps: number | null; load: number | null; errors: number | null; unique: number | null }>({
    fps: null,
    load: null,
    errors: null,
    unique: null,
  });
  const [history, setHistory] = useState<TrendPoint[]>([]);

  useEffect(() => {
    const loads: Record<string, number> = {};
    for (const c of selected) {
      loads[c.id] = status.channels[c.id]?.bus_load_pct ?? 0;
    }
    if (prevRef.current) {
      setDeltas({
        fps: totalFps - prevRef.current.fps,
        load: avgLoad - prevRef.current.load,
        errors: totalErrors - prevRef.current.errors,
        unique: totalUnique - prevRef.current.unique,
      });
    }
    prevRef.current = { fps: totalFps, load: avgLoad, errors: totalErrors, unique: totalUnique };
    if (status.running) {
      setHistory(prev => [...prev, { fps: totalFps, loads }].slice(-HISTORY_LEN));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot, status.running, channel]);

  const maxLoad = Math.max(
    10,
    ...history.flatMap(pt => selected.map(c => pt.loads[c.id] ?? 0))
  );
  const maxFps = Math.max(50, ...history.map(pt => pt.fps)) * 1.15;

  return (
    <section className="bus-stats" aria-label="CAN Bus Statistics">
      <div className="bus-stats-tabs">
        <div className="segmented-toggle" role="tablist" aria-label="Bus Statistics Views">
          <button
            id="tab-stats-live"
            type="button"
            role="tab"
            aria-selected={activeTab === 'live'}
            className={`segmented-btn ${activeTab === 'live' ? 'active' : ''}`}
            onClick={() => setActiveTab('live')}
          >
            Live Bus Statistics
          </button>
          <button
            id="tab-stats-traffic"
            type="button"
            role="tab"
            aria-selected={activeTab === 'traffic'}
            className={`segmented-btn ${activeTab === 'traffic' ? 'active' : ''}`}
            onClick={() => setActiveTab('traffic')}
          >
            Log Traffic Analysis
          </button>
          <button
            id="tab-stats-j1939"
            type="button"
            role="tab"
            aria-selected={activeTab === 'j1939'}
            className={`segmented-btn ${activeTab === 'j1939' ? 'active' : ''}`}
            onClick={() => setActiveTab('j1939')}
          >
            J1939 Faults
          </button>
        </div>
      </div>

      {activeTab === 'traffic' ? (
        <TrafficAnalysisPanel
          channels={channels}
          session={memory.traffic}
          onOpenMoment={onOpenRecordingMoment}
        />
      ) : activeTab === 'j1939' ? (
        <J1939DiagnosticsPanel
          channels={channels}
          session={memory.j1939}
          onOpenMoment={onOpenRecordingMoment}
        />
      ) : (
        <>
      {error && <div role="alert" className="notice-banner notice-banner-error">{error}</div>}

      {/* Pulse KPI Tile Row */}
      <div className="pulse-kpi-grid">
        <div className="pulse-kpi-card">
          <span className="pulse-kpi-label">Avg Bus Load (est.)</span>
          <div className="pulse-kpi-value-row">
            <span className="pulse-kpi-value">{avgLoad.toFixed(1)}%</span>
            <DeltaLabel delta={deltas.load} unit="%" invertGood />
          </div>
        </div>
        <div className="pulse-kpi-card">
          <span className="pulse-kpi-label">Frame Throughput</span>
          <div className="pulse-kpi-value-row">
            <span className="pulse-kpi-value">{totalFps.toFixed(0)} fps</span>
            <DeltaLabel delta={deltas.fps} unit="" />
          </div>
        </div>
        <div className="pulse-kpi-card">
          <span className="pulse-kpi-label">Errors & TX Failed</span>
          <div className="pulse-kpi-value-row">
            <span className="pulse-kpi-value" style={{ color: totalErrors > 0 ? 'var(--accent-coral)' : 'var(--text-primary)' }}>
              {totalErrors}
            </span>
            <DeltaLabel delta={deltas.errors} unit="" invertGood />
          </div>
        </div>
        <div className="pulse-kpi-card">
          <span className="pulse-kpi-label">Unique IDs / PGNs</span>
          <div className="pulse-kpi-value-row">
            <span className="pulse-kpi-value">{totalUnique}</span>
            <DeltaLabel delta={deltas.unique} unit="" />
          </div>
        </div>
      </div>

      {/* Pulse Chart Cards Row */}
      <div className="stats-charts-grid">
        <div className="pulse-card">
          <div className="pulse-card-head">
            <div>
              <h3 className="pulse-card-title">Bus Load Trend</h3>
              <p className="pulse-card-subtitle">Estimated utilization (%) over recent polls</p>
            </div>
            <div className="pulse-legend">
              {selected.map((c, idx) => (
                <span key={c.id} className="pulse-legend-item">
                  <span className="pulse-legend-dot" style={{ background: SERIES_COLORS[idx % SERIES_COLORS.length] }} />
                  {c.id}
                </span>
              ))}
            </div>
          </div>
          <div className="stats-svg-wrap">
            <svg viewBox="0 0 360 120" preserveAspectRatio="none" aria-label="Bus load trend chart">
              {[0.25, 0.5, 0.75, 1].map((frac) => (
                <line
                  key={frac}
                  x1="6"
                  x2="354"
                  y1={8 + (1 - frac) * 104}
                  y2={8 + (1 - frac) * 104}
                  stroke="var(--border-subtle)"
                  strokeDasharray="3 3"
                />
              ))}
              {selected.map((c, idx) => {
                const vals = history.map(pt => pt.loads[c.id] ?? 0);
                const d = buildPolylinePath(vals, 360, 120, maxLoad);
                return d ? (
                  <path
                    key={c.id}
                    d={d}
                    fill="none"
                    stroke={SERIES_COLORS[idx % SERIES_COLORS.length]}
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                ) : null;
              })}
            </svg>
            <div className="stats-svg-axis">
              <span>{maxLoad.toFixed(0)}%</span>
              <span>0%</span>
            </div>
          </div>
        </div>

        <div className="pulse-card">
          <div className="pulse-card-head">
            <div>
              <h3 className="pulse-card-title">Frame Throughput</h3>
              <p className="pulse-card-subtitle">Total frames per second across selected channels</p>
            </div>
            <div className="pulse-legend">
              <span className="pulse-legend-item">
                <span className="pulse-legend-dot" style={{ background: 'var(--accent-blue)' }} />
                Frames/s
              </span>
            </div>
          </div>
          <div className="stats-svg-wrap">
            <svg viewBox="0 0 360 120" preserveAspectRatio="none" aria-label="Frame throughput chart">
              {[0.25, 0.5, 0.75, 1].map((frac) => (
                <line
                  key={frac}
                  x1="6"
                  x2="354"
                  y1={8 + (1 - frac) * 104}
                  y2={8 + (1 - frac) * 104}
                  stroke="var(--border-subtle)"
                  strokeDasharray="3 3"
                />
              ))}
              {history.length > 0 && (
                <path
                  d={buildPolylinePath(history.map(pt => pt.fps), 360, 120, maxFps)}
                  fill="none"
                  stroke="var(--accent-blue)"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )}
            </svg>
            <div className="stats-svg-axis">
              <span>{Math.round(maxFps)} fps</span>
              <span>0</span>
            </div>
          </div>
        </div>
      </div>

      {/* Per-channel Detail Cards */}
      <div className="stats-channels">
        {selected.map(c => {
          const s = status.channels[c.id];
          const mode = getInterfaceShortBadge(c);
          const load = s?.bus_load_pct ?? 0;
          const loadClass = load > 75 ? 'high' : load > 40 ? 'warn' : '';
          return (
            <article key={c.id} className="pulse-card">
              <header className="stats-channel-head">
                <span className="pulse-rail-channel-id">
                  <span className={`status-dot ${s?.status === 'connected' && status.running ? 'live' : s?.status === 'error' ? 'error' : ''}`} />
                  <strong>{c.id}</strong>
                </span>
                <span className={'badge ' + mode.badgeClass}>{mode.label}</span>
                <span className="text-muted-xs" style={{ marginLeft: 'auto' }}>
                  {c.enabled ? s?.status || 'ready' : 'disabled'} · {Math.round(c.bitrate / 1000)}k
                </span>
              </header>
              <div className="load-meter" style={{ marginTop: 10 }}>
                <div className={`load-meter-fill ${loadClass}`} style={{ width: `${Math.min(100, load)}%` }} />
              </div>
              <div className="stats-metrics">
                <span>Frames/s<b>{(s?.fps ?? 0).toFixed(1)}</b></span>
                <span>Bus load (est.)<b>{load.toFixed(2)}%</b></span>
                <span>RX<b>{s?.rx_count ?? 0}</b></span>
                <span>TX accepted<b>{s?.tx_count ?? 0}</b></span>
                <span>TX failed<b>{s?.tx_failed_count ?? 0}</b></span>
                <span>Bus errors<b>{s?.error_count ?? 0}</b></span>
              </div>
              {(s?.bus_warning || s?.error_message) && <div className="stats-warning" style={{ marginTop: 8 }}>{s.bus_warning || s.error_message}</div>}
            </article>
          );
        })}
      </div>

      {/* Message Frequency Card */}
      <section className="panel" aria-label="Live message frequency card">
        <div className="panel-header">
          <div className="panel-title-group">
            <h3 className="panel-title">Message frequency · {messages.length}</h3>
            <span className={'badge ' + (status.running ? 'badge-emerald' : 'badge-amber')}>
              {status.running ? 'Live · 500 ms refresh' : 'Measurement stopped'}
            </span>
          </div>
          <div className="panel-toolbar">
            <label style={{display:'flex',gap:5,alignItems:'center',fontSize:'var(--text-sm)'}}>
              <input type="checkbox" checked={onlyAlerts} onChange={e => setOnlyAlerts(e.target.checked)} />
              Late or missing ({alerts.size})
            </label>
            <select className="select" aria-label="Statistics channel" value={channel} onChange={e => setChannel(e.target.value)}>
              <option value="">All channels</option>
              {Object.keys(channels).map(id => <option key={id}>{id}</option>)}
            </select>
            <input className="input" type="search" aria-label="Filter statistics by CAN ID" value={query}
              onChange={e => setQuery(e.target.value)} placeholder="Filter hex ID" />
          </div>
        </div>
        <div className="stats-scroll stats-frequency" tabIndex={0} role="region" aria-label="Message timing and frequency">
          <table aria-label="Live message frequency">
            <thead>
              <tr>
                <th scope="col" className="stats-identity" title="CAN ID, channel and direction">CAN ID <span>Source</span></th>
                <th className="num">Count</th>
                <th className="num">Hz</th>
                <th className="num">Last seen</th>
                <th className="num">Expected cycle</th>
                <th
                  className="num"
                  title="Population standard deviation (ms) of valid observed RX inter-frame intervals since measurement start (requires at least 2 valid intervals)"
                >
                  RX variation (σ)
                </th>
                <th
                  className="num"
                  title="Longest valid observed RX inter-frame gap (ms) since measurement start"
                >
                  Max RX gap
                </th>
                <th>RX timing</th>
              </tr>
            </thead>
            <tbody>
              {messages.map(m => {
                const variationLabel = formatRxIntervalMs(m.direction, m.interval_variation_ms);
                const maxGapLabel = formatRxIntervalMs(m.direction, m.max_gap_ms);
                const timingActive =
                  Boolean(m.state) &&
                  status.running &&
                  status.channels[m.channel]?.status === 'connected';
                const timingReason = timingActive ? describeRxTimingReason(m) : null;
                return (
                  <tr key={timingKey(m)}>
                    <th scope="row" className="stats-identity">
                      {hexId(m)} <span title={m.channel}>{m.channel} · {m.direction}</span>
                    </th>
                    <td className="num">{m.count}</td>
                    <td className="num">{status.running ? m.hz.toFixed(1) : '0.0'}</td>
                    <td className="num">{status.running ? Math.round(m.age_ms) + ' ms ago' : '—'}</td>
                    <td className="num">
                      {m.period_ms != null ? (
                        <span className="stats-metric-val">{m.period_ms + ' ms'}</span>
                      ) : (
                        <span className="stats-unavailable">—</span>
                      )}
                    </td>
                    <td className="num">
                      {variationLabel !== null ? (
                        <span className="stats-metric-val">{variationLabel}</span>
                      ) : (
                        <span
                          className="stats-unavailable"
                          title={m.direction === 'Rx' ? 'Unavailable until at least 2 valid RX intervals are measured' : 'RX only'}
                        >
                          —
                        </span>
                      )}
                    </td>
                    <td className="num">
                      {maxGapLabel !== null ? (
                        <span className="stats-metric-val">{maxGapLabel}</span>
                      ) : (
                        <span
                          className="stats-unavailable"
                          title={m.direction === 'Rx' ? 'Unavailable until at least 1 valid RX interval is measured' : 'RX only'}
                        >
                          —
                        </span>
                      )}
                    </td>
                    <td>{timingActive && m.state ? (
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span
                          className={'badge ' + (m.state === 'missing' ? 'badge-coral' :
                            m.state === 'late' ? 'badge-amber' : m.state === 'ok' ? 'badge-emerald' : 'badge-sky')}
                          title={timingReason?.tooltip}
                        >
                          {m.state.toUpperCase()}
                        </span>
                        {timingReason && timingReason.isIntervalLate && (
                          <span className="text-muted-xs" title={timingReason.tooltip}>
                            {timingReason.shortReason}
                          </span>
                        )}
                      </div>
                    ) : <span className="stats-unavailable">—</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!messages.length && <p>{onlyAlerts ? 'No late or missing messages in this selection.' : query ? 'No matching CAN ID.' : status.running ? 'Waiting for live traffic.' : 'Start measurement to collect live traffic.'}</p>}
        </div>
        <p className="stats-footnote">
          Live frames only · Up to 4,096 recent ID, channel, format and direction combinations · TX counts driver acceptance · RX timing flags late when last seen exceeds 1.5 cycles (≥50 ms) or when the measured interval exceeds 1.5 cycles (≥5 ms), and missing after 3 cycles (≥150 ms) · RX variation (σ) is the population standard deviation (ms) of valid observed RX inter-frame intervals since measurement start (≥2 intervals) · Max RX gap is the longest valid observed RX inter-frame interval (ms) since measurement start (— = unavailable).
        </p>
      </section>

      {/* Error History Card */}
      <section className="panel" aria-label="Channel error history card">
        <div className="panel-header">
          <h3 className="panel-title">Error history · {events.length} (up to 200)</h3>
        </div>
        <div className="stats-scroll">
          {!events.length ? <p>No errors recorded for the selected channels.</p> :
            <table aria-label="Channel error history">
              <thead><tr><th>Time</th><th>Channel</th><th>Event</th></tr></thead>
              <tbody>{events.map((e,i) => <tr key={i}>
                <td>{new Date(e.timestamp*1000).toLocaleTimeString()}</td><td>{e.channel}</td>
                <td className="stats-warning">{e.message}</td>
              </tr>)}</tbody>
            </table>}
        </div>
      </section>
        </>
      )}
    </section>
  );
}
