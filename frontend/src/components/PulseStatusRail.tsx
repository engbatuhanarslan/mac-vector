import React, { useEffect, useState } from 'react';
import type { ChannelConfig, EngineStatusSnapshot } from '../types';
import {
  describeBusWarningOrTxError,
  getChannelTxCounters,
  getInterfaceShortBadge,
} from '../utils/hardwareDiagnostics';
import { formatStreamDropNotice } from '../utils/hardwareStatusUi';
import { formatRelativeTime, type ActivityEvent } from '../utils/pulseTheme';
import {
  IconActivity,
  IconAlertCircle,
  IconAlertTriangle,
  IconCheckCircle,
  IconInfo,
  IconX,
} from './Icons';

interface PulseStatusRailProps {
  channels: Record<string, ChannelConfig>;
  status: EngineStatusSnapshot;
  wsConnected: boolean;
  bufferedFrames: number;
  uniqueIds: number;
  activity: ActivityEvent[];
  activeLimitAlertCount: number;
  timingAlertCount: number;
  showCloseButton?: boolean;
  onClose?: () => void;
}

export const PulseStatusRail: React.FC<PulseStatusRailProps> = ({
  channels,
  status,
  wsConnected,
  bufferedFrames,
  uniqueIds,
  activity,
  activeLimitAlertCount,
  timingAlertCount,
  showCloseButton = false,
  onClose,
}) => {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 15000);
    return () => window.clearInterval(id);
  }, []);

  const channelList = Object.values(channels);
  const streamDropNotice = formatStreamDropNotice(status.stream_dropped);
  const hasChannelError = channelList.some(
    (c) => c.enabled && status.channels[c.id]?.status === 'error'
  );
  const hasWarning =
    activeLimitAlertCount > 0 ||
    timingAlertCount > 0 ||
    channelList.some((c) => {
      const st = status.channels[c.id];
      return Boolean(c.enabled && (st?.bus_warning || st?.last_tx_error));
    });

  const overallState = !wsConnected
    ? { label: 'Disconnected', cls: 'is-error', dot: 'error' }
    : hasChannelError
    ? { label: 'Error', cls: 'is-error', dot: 'error' }
    : hasWarning
    ? { label: 'Degraded', cls: 'is-degraded', dot: 'warn' }
    : status.running
    ? { label: 'Operational', cls: 'is-operational', dot: 'live' }
    : { label: 'Standby', cls: '', dot: '' };

  return (
    <aside className="pulse-rail" aria-label="Bus Status and Recent Activity">
      <div className="pulse-rail-header">
        <h2 className="pulse-rail-title">Bus Status</h2>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span className={`pulse-rail-status ${overallState.cls}`}>
            <span className={`status-dot ${overallState.dot}`} />
            {overallState.label}
          </span>
          {showCloseButton && onClose && (
            <button
              id="btn-close-rail-overlay"
              type="button"
              className="pulse-icon-btn"
              style={{ width: 26, height: 26 }}
              onClick={onClose}
              title="Close Bus Status panel"
              aria-label="Close Bus Status panel"
            >
              <IconX size={13} />
            </button>
          )}
        </div>
      </div>

      <div className="pulse-rail-body">
        {/* Per-channel metric tiles */}
        {channelList.map((cfg) => {
          const st = status.channels[cfg.id];
          const isConnected = st?.status === 'connected' && status.running;
          const load = st?.bus_load_pct ?? 0;
          const loadClass = load > 75 ? 'high' : load > 40 ? 'warn' : '';
          const modeBadge = getInterfaceShortBadge(cfg);
          const txCounters = getChannelTxCounters(st);
          const busAlert = describeBusWarningOrTxError(
            st?.bus_warning,
            st?.last_tx_error
          );
          const txTooltip = txCounters.hasAttemptBreakdown
            ? `Rx ${st?.rx_count ?? 0} · Tx attempts ${txCounters.attempts} / accepted ${txCounters.accepted} / failed ${txCounters.failed}`
            : `Rx ${st?.rx_count ?? 0} · Tx accepted ${txCounters.accepted}`;
          const pillTitle = [
            `${cfg.id}: ${cfg.interface} (${cfg.hardware_channel || 'no device channel'})`,
            !cfg.enabled
              ? 'Disabled'
              : !status.running
              ? 'Measurement stopped'
              : st?.status === 'error'
              ? `Error: ${st.error_message || 'Connection failed'}`
              : st?.status || 'disconnected',
            txTooltip,
            busAlert ? `${busAlert.headline} — ${busAlert.guidance}` : null,
          ]
            .filter(Boolean)
            .join(' — ');

          return (
            <section
              key={cfg.id}
              id={`telemetry-pill-${cfg.id}`}
              className="pulse-rail-tile"
              title={pillTitle}
              style={{ opacity: cfg.enabled ? 1 : 0.6 }}
            >
              <div className="pulse-rail-tile-top">
                <span className="pulse-rail-channel-id">
                  <span
                    className={`status-dot ${
                      isConnected
                        ? 'live'
                        : st?.status === 'error'
                        ? 'error'
                        : busAlert
                        ? 'warn'
                        : ''
                    }`}
                  />
                  {cfg.id}
                </span>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <span className={`badge ${modeBadge.badgeClass}`}>
                    {modeBadge.label}
                  </span>
                  <span className="mono text-muted-xs">
                    {Math.round(cfg.bitrate / 1000)}k
                  </span>
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
                <div>
                  <div className="pulse-rail-kv" style={{ marginBottom: 2 }}>
                    <span>Bus Load</span>
                  </div>
                  <div className="pulse-rail-load-val">{load.toFixed(1)}%</div>
                </div>
                <span className="mono text-muted-xs">
                  {!cfg.enabled
                    ? 'Disabled'
                    : st?.status === 'error'
                    ? 'Error'
                    : isConnected
                    ? `${(st?.fps ?? 0).toFixed(0)} fps`
                    : 'Ready'}
                </span>
              </div>

              <div className="load-meter" aria-label={`${cfg.id} bus load ${load.toFixed(1)}%`}>
                <div
                  className={`load-meter-fill ${loadClass}`}
                  style={{ width: `${Math.min(100, load)}%` }}
                />
              </div>

              {st?.status === 'error' && (
                <span className="badge badge-coral">CONNECTION ERROR</span>
              )}
              {st?.status !== 'error' && busAlert && (
                <span className={`badge ${busAlert.badgeClass}`}>
                  ⚠ {busAlert.shortBadge}
                </span>
              )}

              <div className="pulse-rail-kv-row">
                <div className="pulse-rail-kv">
                  <span>Rx</span>
                  <b>{st?.rx_count ?? 0}</b>
                </div>
                <div className="pulse-rail-kv">
                  <span>Tx</span>
                  <b>
                    {txCounters.accepted}
                    {txCounters.failed > 0 ? ` (${txCounters.failed}!)` : ''}
                  </b>
                </div>
                <div className="pulse-rail-kv">
                  <span>Err</span>
                  <b
                    style={{
                      color:
                        (st?.error_count ?? 0) > 0
                          ? 'var(--accent-coral)'
                          : 'var(--text-primary)',
                    }}
                  >
                    {st?.error_count ?? 0}
                  </b>
                </div>
              </div>
            </section>
          );
        })}

        {/* Active Recording / Replay & IPC Stream Summary */}
        <section className="pulse-rail-tile pulse-rail-ipc" aria-label="IPC Stream Status">
          <div className="pulse-rail-ipc-row">
            <span>Mode</span>
            <span className="badge badge-teal">
              {status.running ? 'ONLINE · LIVE' : 'OFFLINE · READY'}
            </span>
          </div>
          {status.recording && (
            <div className="pulse-rail-ipc-row">
              <span>Recording</span>
              <span className="badge badge-coral">
                ● REC ({status.recording_frames ?? 0})
              </span>
            </div>
          )}
          {status.replaying && (
            <div className="pulse-rail-ipc-row">
              <span>Replay</span>
              <span className="badge badge-amber">
                ▶ {status.replay_progress || 'Active'}
              </span>
            </div>
          )}
          <div className="pulse-rail-ipc-row">
            <span>IPC Stream</span>
            <strong>{wsConnected ? '● 33Hz WS' : '○ Reconnecting'}</strong>
          </div>
          <div className="pulse-rail-ipc-row">
            <span>Buffered Frames</span>
            <strong>{bufferedFrames.toLocaleString()}</strong>
          </div>
          <div className="pulse-rail-ipc-row">
            <span>Unique IDs / PGNs</span>
            <strong>{uniqueIds}</strong>
          </div>
          {streamDropNotice && (
            <div className="pulse-rail-ipc-row" id="rail-stream-dropped-row" title={streamDropNotice.detail}>
              <span>Live Display</span>
              <span className="badge badge-amber">⚠ {streamDropNotice.shortLabel}</span>
            </div>
          )}
        </section>

        {/* Recent Activity Feed */}
        <div className="pulse-rail-section-head">
          <IconActivity size={14} />
          <span>Recent Activity</span>
        </div>
        <div className="pulse-activity-list" role="log" aria-live="polite">
          {activity.length === 0 ? (
            <div className="pulse-activity-item">
              <span className="pulse-activity-icon is-info">
                <IconInfo size={13} />
              </span>
              <div className="pulse-activity-text">
                <span className="pulse-activity-msg">Waiting for bus activity</span>
                <span className="pulse-activity-time">Ready</span>
              </div>
            </div>
          ) : (
            activity.map((ev) => {
              const iconCls =
                ev.severity === 'error'
                  ? 'is-error'
                  : ev.severity === 'warn'
                  ? 'is-warn'
                  : ev.severity === 'ok'
                  ? 'is-ok'
                  : 'is-info';
              return (
                <div key={ev.id} className="pulse-activity-item">
                  <span className={`pulse-activity-icon ${iconCls}`}>
                    {ev.severity === 'error' ? (
                      <IconAlertCircle size={13} />
                    ) : ev.severity === 'warn' ? (
                      <IconAlertTriangle size={13} />
                    ) : ev.severity === 'ok' ? (
                      <IconCheckCircle size={13} />
                    ) : (
                      <IconInfo size={13} />
                    )}
                  </span>
                  <div className="pulse-activity-text">
                    <span className="pulse-activity-msg">{ev.message}</span>
                    <span className="pulse-activity-time">
                      {formatRelativeTime(ev.timestampMs, nowMs)}
                    </span>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </aside>
  );
};
