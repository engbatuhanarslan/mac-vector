import { useEffect, useState } from 'react';
import { getApiBase } from '../api/client';
import type { ChannelConfig, EngineStatusSnapshot } from '../types';
import { getInterfaceShortBadge } from '../utils/hardwareDiagnostics';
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
  state: 'ok' | 'late' | 'missing' | 'learning' | null;
}
interface BusStatisticsData {
  messages: MessageStat[];
  errors: {timestamp: number; channel: string; message: string}[];
}
const empty: BusStatisticsData = {messages: [], errors: []};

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

export function BusStatistics({channels, status, snapshot, error}: {
  channels: Record<string, ChannelConfig>;
  status: EngineStatusSnapshot;
  snapshot: BusStatisticsData;
  error: string;
}) {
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
  return (
    <section className="panel bus-stats" aria-label="CAN Bus Statistics">
      <div className="panel-header">
        <div className="panel-title-group">
          <h2 className="panel-title">CAN Bus Statistics</h2>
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
      <div className="panel-body">
        {error && <div role="alert" className="notice-banner notice-banner-error">{error}</div>}
        <div className="stats-channels">
          {selected.map(c => {
            const s = status.channels[c.id];
            const mode = getInterfaceShortBadge(c);
            return <article key={c.id}>
              <header><strong>{c.id}</strong><span className={'badge ' + mode.badgeClass}>{mode.label}</span>
                <span>{c.enabled ? s?.status : 'disabled'}</span></header>
              <div className="stats-metrics">
                <span>Frames/s<b>{(s?.fps ?? 0).toFixed(1)}</b></span>
                <span>Bus load (est.)<b>{(s?.bus_load_pct ?? 0).toFixed(2)}%</b></span>
                <span>RX<b>{s?.rx_count ?? 0}</b></span>
                <span>TX accepted<b>{s?.tx_count ?? 0}</b></span>
                <span>TX failed<b>{s?.tx_failed_count ?? 0}</b></span>
                <span>Bus errors<b>{s?.error_count ?? 0}</b></span>
              </div>
              {(s?.bus_warning || s?.error_message) && <div className="stats-warning">{s.bus_warning || s.error_message}</div>}
            </article>;
          })}
        </div>
        <p>Live frames only · Up to 4,096 recent ID, channel and direction combinations · TX counts driver acceptance · Bus load is estimated</p>
        <h3>Message frequency · {messages.length}</h3>
        <div className="stats-scroll">
          <table aria-label="Live message frequency">
            <thead><tr><th>Channel</th><th>CAN ID</th><th>Direction</th><th>Count</th><th>Hz</th><th>Last seen</th><th>Expected cycle</th><th>RX timing</th></tr></thead>
            <tbody>
              {messages.map(m => <tr key={[m.channel,hexId(m),m.direction].join(':')}>
                <td>{m.channel}</td><td>{hexId(m)}</td><td>{m.direction}</td><td>{m.count}</td>
                <td>{status.running ? m.hz.toFixed(1) : '0.0'}</td>
                <td>{status.running ? Math.round(m.age_ms) + ' ms ago' : '—'}</td>
                <td>{m.period_ms != null ? m.period_ms + ' ms' : '—'}</td>
                <td>{m.state && status.running && status.channels[m.channel]?.status === 'connected' ?
                  <span className={'badge ' + (m.state === 'missing' ? 'badge-coral' :
                    m.state === 'late' ? 'badge-amber' : m.state === 'ok' ? 'badge-emerald' : 'badge-sky')}>
                    {m.state.toUpperCase()}
                  </span> : '—'}</td>
              </tr>)}
            </tbody>
          </table>
          {!messages.length && <p>{onlyAlerts ? 'No late or missing messages in this selection.' : query ? 'No matching CAN ID.' : status.running ? 'Waiting for live traffic.' : 'Start measurement to collect live traffic.'}</p>}
        </div>
        <p>RX timing uses the DBC cycle or learns a stable period from incoming frames.
          Late after 1.5 cycles (at least 50 ms overdue), missing after 3 cycles (at least 150 ms overdue).</p>
        <h3>Error history · {events.length} (up to 200)</h3>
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
      </div>
    </section>
  );
}
