import React, { useRef } from 'react';
import type { ChannelConfig, EngineStatusSnapshot } from '../types';
import {
  describeBusWarningOrTxError,
  getChannelTxCounters,
  getInterfaceShortBadge,
} from '../utils/hardwareDiagnostics';
import { formatShortcut } from '../utils/platformGuidance';

export type WorkspaceTab =
  | 'trace'
  | 'graphics'
  | 'dashboard'
  | 'candb'
  | 'vss'
  | 'transmit'
  | 'recording_review'
  | 'scripts'
  | 'statistics'
  | 'ets2'
  | 'bus_config'
  | 'split_trace_graphics';

interface TopToolbarProps {
  projectControls?: React.ReactNode;
  status: EngineStatusSnapshot;
  channels: Record<string, ChannelConfig>;
  activeTab: WorkspaceTab;
  onSelectTab: (tab: WorkspaceTab) => void;
  onToggleMeasurement: () => void;
  onClearBuffers: () => void;
  onUploadDbc: (filename: string, content: string) => void;
  alarmsMuted?: boolean;
  activeLimitAlertCount?: number;
  onToggleAlarmsMuted?: () => void;
  onOpenPdfReport?: () => void;
}

export const TopToolbar: React.FC<TopToolbarProps> = ({
  projectControls,
  status,
  channels,
  activeTab,
  onSelectTab,
  onToggleMeasurement,
  onClearBuffers,
  onUploadDbc,
  alarmsMuted = false,
  activeLimitAlertCount = 0,
  onToggleAlarmsMuted,
  onOpenPdfReport,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleOpenDbc = async () => {
    if (window.macvectorDesktop?.openDbcDialog) {
      const picked = await window.macvectorDesktop.openDbcDialog();
      if (picked) {
        onUploadDbc(picked.filename, picked.content);
      }
      return;
    }
    fileInputRef.current?.click();
  };

  const handleFileInput = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    onUploadDbc(file.name, text);
    e.target.value = '';
  };

  return (
    <>
      <header className="top-toolbar" role="banner">
        <div className="brand-cluster">
          <span className="brand-mark" aria-hidden="true">
            MV
          </span>
          <div>
            <h1 className="brand-title">MacVector</h1>
            <span className="brand-subtitle">
              CAN · CAN FD · SAE J1939 · CANdb++ Studio
            </span>
          </div>
        </div>

        <div className="channel-strip" aria-label="CAN Bus Live Telemetry">
          {Object.values(channels).map((cfg) => {
            const st = status.channels[cfg.id];
            const isConnected = st?.status === 'connected' && status.running;
            const load = st?.bus_load_pct ?? 0;
            const loadClass = load > 75 ? 'high' : load > 40 ? 'warn' : '';
            const modeBadge = getInterfaceShortBadge(cfg);
            const txCounters = getChannelTxCounters(st);
            const busAlert = describeBusWarningOrTxError(st?.bus_warning, st?.last_tx_error);
            const txTooltip = txCounters.hasAttemptBreakdown
              ? `Rx ${st?.rx_count ?? 0} · Tx attempts ${txCounters.attempts} / driver-accepted ${txCounters.accepted} / write-failed ${txCounters.failed}`
              : `Rx ${st?.rx_count ?? 0} · Tx driver-accepted ${txCounters.accepted}`;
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
              <div
                key={cfg.id}
                className="channel-pill"
                id={`telemetry-pill-${cfg.id}`}
                title={pillTitle}
                style={{ opacity: cfg.enabled ? 1 : 0.58 }}
              >
                <span
                  className={`status-dot ${isConnected ? 'live' : st?.status === 'error' ? 'error' : ''}`}
                />
                <strong className="mono">{cfg.id}</strong>
                <span className={`badge ${modeBadge.badgeClass}`}>{modeBadge.label}</span>
                {st?.status === 'error' ? (
                  <span className="badge badge-coral">CONNECTION ERROR</span>
                ) : busAlert && (
                  <span className={`badge ${busAlert.badgeClass}`}>⚠ {busAlert.shortBadge}</span>
                )}
                <span className="mono" style={{ color: 'var(--text-muted)' }}>
                  {Math.round(cfg.bitrate / 1000)}k
                </span>
                <div className="load-meter" title={`Bus Load: ${load.toFixed(1)}%`}>
                  <div
                    className={`load-meter-fill ${loadClass}`}
                    style={{ width: `${Math.min(100, load)}%` }}
                  />
                </div>
                <span className="mono">{load.toFixed(1)}%</span>
                <span className="mono" style={{ color: 'var(--text-secondary)' }}>
                  Rx {st?.rx_count ?? 0} / Tx {txCounters.accepted}
                  {txCounters.failed > 0 ? ` (${txCounters.failed} fail)` : ''}
                </span>
                <span
                  className="mono"
                  style={{ color: (st?.error_count ?? 0) > 0 ? 'var(--accent-coral)' : 'var(--text-muted)' }}
                >
                  Err {st?.error_count ?? 0}
                </span>
              </div>
            );
          })}
        </div>

        <div className="toolbar-controls">
          {projectControls}
          <button
            id="btn-toggle-measurement"
            type="button"
            className={`btn ${status.running ? 'btn-stop' : 'btn-start'}`}
            onClick={onToggleMeasurement}
            title={`Start or Stop CAN Bus Measurement (${formatShortcut('R', status.platform_capabilities, 'text')} / F9)`}
          >
            {status.running
              ? `■ Stop Measurement (${formatShortcut('R', status.platform_capabilities)})`
              : `▶ Start Measurement (${formatShortcut('R', status.platform_capabilities)})`}
          </button>

          <button
            id="btn-global-load-dbc"
            type="button"
            className="btn"
            onClick={handleOpenDbc}
            title={`Load a .dbc Database File (${formatShortcut('O', status.platform_capabilities, 'text')})`}
          >
            Load .dbc File ({formatShortcut('O', status.platform_capabilities)})
          </button>
          <input
            ref={fileInputRef}
            id="input-global-dbc-file"
            type="file"
            accept=".dbc"
            title="Select .dbc file to upload"
            style={{ display: 'none' }}
            onChange={handleFileInput}
          />

          {onOpenPdfReport && (
            <button
              id="btn-toolbar-pdf-report"
              type="button"
              className="btn"
              onClick={onOpenPdfReport}
              title="Export multi-page offline PDF analysis report from a recorded CAN log"
            >
              PDF Report
            </button>
          )}

          <button
            id="btn-clear-buffers"
            type="button"
            className="btn"
            onClick={onClearBuffers}
            title={`Clear Trace and Graphics Signal Buffers (${formatShortcut('K', status.platform_capabilities, 'text')})`}
          >
            Clear Trace ({formatShortcut('K', status.platform_capabilities)})
          </button>
        </div>
      </header>

      <nav className="workspace-nav" aria-label="Workspace Windows">
        <div className="nav-tabs">
          <button
            id="tab-trace"
            type="button"
            className={`nav-tab ${activeTab === 'trace' ? 'active' : ''}`}
            onClick={() => onSelectTab('trace')}
            title={`Trace Monitor (${formatShortcut('1', status.platform_capabilities, 'text')})`}
          >
            Trace Monitor <span className="kbd-hint">{formatShortcut('1', status.platform_capabilities)}</span>
          </button>
          <button
            id="tab-graphics"
            type="button"
            className={`nav-tab ${activeTab === 'graphics' ? 'active' : ''}`}
            onClick={() => onSelectTab('graphics')}
            title={`Graphics Plotter (${formatShortcut('2', status.platform_capabilities, 'text')})`}
          >
            Graphics Plotter <span className="kbd-hint">{formatShortcut('2', status.platform_capabilities)}</span>
          </button>
          <button
            id="tab-split-trace-graphics"
            type="button"
            className={`nav-tab ${activeTab === 'split_trace_graphics' ? 'active' : ''}`}
            onClick={() => onSelectTab('split_trace_graphics')}
            title={`Split Trace and Graphics View (${formatShortcut('3', status.platform_capabilities, 'text')})`}
          >
            Split: Trace + Graphics <span className="kbd-hint">{formatShortcut('3', status.platform_capabilities)}</span>
          </button>
          <button
            id="tab-dashboard"
            type="button"
            className={`nav-tab ${activeTab === 'dashboard' ? 'active' : ''}`}
            onClick={() => onSelectTab('dashboard')}
            title={`Live Signal Dashboard (${formatShortcut('6', status.platform_capabilities, 'text')})`}
          >
            Signal Dashboard <span className="kbd-hint">{formatShortcut('6', status.platform_capabilities)}</span>
          </button>
          <button
            id="tab-candb"
            type="button"
            className={`nav-tab ${activeTab === 'candb' ? 'active' : ''}`}
            onClick={() => onSelectTab('candb')}
            title={`CANdb++ Studio (${formatShortcut('4', status.platform_capabilities, 'text')})`}
          >
            CANdb++ Studio <span className="kbd-hint">{formatShortcut('4', status.platform_capabilities)}</span>
          </button>
          <button
            id="tab-transmit"
            type="button"
            className={`nav-tab ${activeTab === 'transmit' ? 'active' : ''}`}
            onClick={() => onSelectTab('transmit')}
            title={`Transmit and Logging (${formatShortcut('5', status.platform_capabilities, 'text')})`}
          >
            Transmit & Logging <span className="kbd-hint">{formatShortcut('5', status.platform_capabilities)}</span>
          </button>
          <button
            id="tab-scripts"
            type="button"
            className={`nav-tab ${activeTab === 'scripts' ? 'active' : ''}`}
            onClick={() => onSelectTab('scripts')}
            title={`Python Script Editor (${formatShortcut('7', status.platform_capabilities, 'text')})`}
          >
            Scripts <span className="kbd-hint">{formatShortcut('7', status.platform_capabilities)}</span>
          </button>
          <button type="button" id="tab-vss"
            className={`nav-tab ${activeTab === 'vss' ? 'active' : ''}`}
            onClick={() => onSelectTab('vss')}>VSS Signals</button>
          <button type="button" id="tab-statistics"
            className={`nav-tab ${activeTab === 'statistics' ? 'active' : ''}`}
            onClick={() => onSelectTab('statistics')}>Bus Statistics</button>
          <button
            id="tab-ets2"
            type="button"
            className={`nav-tab ${activeTab === 'ets2' ? 'active' : ''}`}
            onClick={() => onSelectTab('ets2')}
            title={`ETS2 Live Telemetry (${formatShortcut('8', status.platform_capabilities, 'text')})`}
          >
            ETS2 Telemetry <span className="kbd-hint">{formatShortcut('8', status.platform_capabilities)}</span>
          </button>
          <button
            id="tab-bus-config"
            type="button"
            className={`nav-tab ${activeTab === 'bus_config' ? 'active' : ''}`}
            onClick={() => onSelectTab('bus_config')}
            title="Bus and Hardware Configuration"
          >
            Bus & Hardware Config
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          {activeLimitAlertCount > 0 && (
            <button
              id="btn-nav-limit-alert-badge"
              type="button"
              className="btn btn-xs btn-stop"
              onClick={() => onSelectTab('graphics')}
              title="Signal limit violation active — click to open Graphics Limits"
            >
              ⚠ Limit Alert ({activeLimitAlertCount})
            </button>
          )}
          {onToggleAlarmsMuted && (
            <button
              id="btn-global-mute-alarms"
              type="button"
              className={`btn btn-xs ${alarmsMuted ? 'btn-active' : ''}`}
              onClick={onToggleAlarmsMuted}
              title={
                alarmsMuted
                  ? 'Signal limit audio warnings are muted across the workspace — click to unmute'
                  : 'Mute signal limit audio warnings across the workspace'
              }
            >
              {alarmsMuted ? '🔇 Alarms Muted' : '🔔 Alarms'}
            </button>
          )}
          {status.recording && (
            <span className="badge badge-coral">
              ● REC {status.recording_file} ({status.recording_frames ?? 0})
            </span>
          )}
          {status.replaying && (
            <span className="badge badge-amber">
              ▶ REPLAY {status.replay_file} ({status.replay_progress})
            </span>
          )}
          <span className="badge badge-teal">
            {status.running ? 'ONLINE · LIVE' : 'OFFLINE · READY'}
          </span>
        </div>
      </nav>
    </>
  );
};
