import React from 'react';
import type { EngineStatusSnapshot } from '../types';
import {
  formatShortcut,
  getFeatureAvailability,
  resolvePlatform,
} from '../utils/platformGuidance';
import { GRAPHICS_TIME_SPAN_OPTIONS } from './graphicsConfig';
import type { WorkspaceTab } from './TopToolbar';
import {
  IconBell,
  IconBellOff,
  IconClock,
  IconFileText,
  IconPlay,
  IconRefresh,
  IconSidebarRight,
  IconStop,
} from './Icons';

const VIEW_META: Record<WorkspaceTab, { title: string; subtitle: string }> = {
  trace: {
    title: 'Trace Monitor',
    subtitle: 'Live CAN, CAN FD & J1939 frames with signal decoding',
  },
  graphics: {
    title: 'Graphics Plotter',
    subtitle: 'Real-time 60 FPS signal oscilloscope & cursor analysis',
  },
  split_trace_graphics: {
    title: 'Split: Trace + Graphics',
    subtitle: 'Synchronized frame stream and live waveform oscilloscope',
  },
  dashboard: {
    title: 'Signal Dashboard',
    subtitle: 'Customizable live numeric signal cards with status & source identity',
  },
  candb: {
    title: 'CANdb++ Studio',
    subtitle: 'DBC database viewer, 8×8 bit matrix & signal editor',
  },
  vss: {
    title: 'VSS Signals',
    subtitle: 'Vehicle Signal Specification tree & DBC mappings',
  },
  transmit: {
    title: 'Transmit & Logging',
    subtitle: 'Interactive CAN TX generator, recording & offline replay',
  },
  recording_review: {
    title: 'Recording Review',
    subtitle: 'Read-only offline log timeline with synchronized Trace and Graphics',
  },
  scripts: {
    title: 'Scripts',
    subtitle: 'Read-only Python automation sandbox for bus & log analysis (no CAN TX)',
  },
  statistics: {
    title: 'Bus Statistics',
    subtitle: 'Throughput, estimated bus load, timing alerts & errors',
  },
  ets2: {
    title: 'ETS2 Telemetry',
    subtitle: 'Read-only live speed & engine RPM telemetry',
  },
  bus_config: {
    title: 'Bus & Hardware Config',
    subtitle: 'Interfaces, bitrates, DBC bindings & channel diagnostics',
  },
};

interface PulseHeaderProps {
  activeTab: WorkspaceTab;
  activeViewBadge?: string;
  status: EngineStatusSnapshot;
  onToggleMeasurement: () => void;
  onClearBuffers: () => void;
  onRefreshHardware?: () => void;
  graphicsWindowSec: number;
  onChangeGraphicsWindowSec: React.Dispatch<React.SetStateAction<number>>;
  activeLimitAlertCount: number;
  timingAlertCount: number;
  alarmsMuted: boolean;
  onToggleAlarmsMuted: () => void;
  onOpenLimits: () => void;
  onOpenPdfReport?: () => void;
  railCollapsed: boolean;
  onToggleRail: () => void;
}

export const PulseHeader: React.FC<PulseHeaderProps> = ({
  activeTab,
  activeViewBadge,
  status,
  onToggleMeasurement,
  onClearBuffers,
  onRefreshHardware,
  graphicsWindowSec,
  onChangeGraphicsWindowSec,
  activeLimitAlertCount,
  timingAlertCount,
  alarmsMuted,
  onToggleAlarmsMuted,
  onOpenLimits,
  onOpenPdfReport,
  railCollapsed,
  onToggleRail,
}) => {
  const caps = status.platform_capabilities;
  const platform = resolvePlatform(caps);
  const scriptsAvail = getFeatureAvailability(caps, 'scripts');
  const ets2Avail = getFeatureAvailability(caps, 'ets2');
  const meta = VIEW_META[activeTab];
  const subtitle =
    activeTab === 'ets2'
      ? !ets2Avail.available && ets2Avail.reason
        ? ets2Avail.reason
        : platform === 'macos'
        ? 'Read-only live speed & engine RPM via local Unix socket'
        : meta.subtitle
      : activeTab === 'scripts' && !scriptsAvail.available && scriptsAvail.reason
      ? scriptsAvail.reason
      : meta.subtitle;
  const showTimeSpan =
    activeTab === 'graphics' || activeTab === 'split_trace_graphics';
  const totalAlerts = activeLimitAlertCount + timingAlertCount;

  return (
    <header className="pulse-header" role="banner">
      <div className="pulse-header-left">
        <div className="pulse-header-titles">
          <div className="pulse-header-title-row">
            <h1 className="pulse-header-title">{meta.title}</h1>
            {activeViewBadge && (
              <span
                id="pulse-header-view-badge"
                className="pulse-header-view-badge"
                title={`Active view: ${activeViewBadge}`}
              >
                {activeViewBadge}
              </span>
            )}
          </div>
          <p className="pulse-header-subtitle">{subtitle}</p>
        </div>
      </div>

      <div className="pulse-header-actions">
        {showTimeSpan && (
          <label
            className="pulse-header-chip"
            title="Oscilloscope time span"
            style={{ padding: '0 8px', cursor: 'pointer' }}
          >
            <IconClock size={14} />
            <select
              id="sel-header-time-span"
              aria-label="Oscilloscope time span"
              value={graphicsWindowSec}
              onChange={(e) => onChangeGraphicsWindowSec(Number(e.target.value))}
              style={{
                border: 'none',
                background: 'transparent',
                color: 'var(--text-primary)',
                fontFamily: 'var(--font-mono)',
                fontSize: 'var(--text-xs)',
                fontWeight: 600,
                cursor: 'pointer',
                outline: 'none',
              }}
            >
              {GRAPHICS_TIME_SPAN_OPTIONS.map((sec) => (
                <option key={sec} value={sec}>
                  Last {sec}s
                </option>
              ))}
            </select>
          </label>
        )}

        {onOpenPdfReport && (
          <button
            id="btn-open-pdf-report"
            type="button"
            className="btn pulse-header-chip"
            onClick={onOpenPdfReport}
            title="Export multi-page offline PDF analysis report from a recorded CAN log"
          >
            <IconFileText size={14} />
            <span>PDF Report</span>
          </button>
        )}

        {activeTab === 'bus_config' && onRefreshHardware ? (
          <button
            type="button"
            className="btn pulse-header-chip"
            onClick={onRefreshHardware}
            title="Refresh detected hardware interfaces"
          >
            <IconRefresh size={14} />
            <span>Refresh</span>
          </button>
        ) : (
          <button
            type="button"
            className="btn pulse-header-chip"
            onClick={onClearBuffers}
            title={`Clear Trace and Graphics Signal Buffers (${formatShortcut('K', caps, 'text')})`}
          >
            <IconRefresh size={14} />
            <span>Clear</span>
          </button>
        )}

        {activeLimitAlertCount > 0 && (
          <button
            id="btn-nav-limit-alert-badge"
            type="button"
            className="btn btn-xs btn-stop"
            onClick={onOpenLimits}
            title="Signal limit violation active — click to open Graphics Limits"
          >
            ⚠ {activeLimitAlertCount} Alert{activeLimitAlertCount === 1 ? '' : 's'}
          </button>
        )}

        <button
          id="btn-global-mute-alarms"
          type="button"
          className={`pulse-icon-btn pulse-bell-btn ${alarmsMuted ? 'btn-active' : ''}`}
          onClick={onToggleAlarmsMuted}
          aria-label={
            alarmsMuted
              ? 'Unmute signal limit audio warnings'
              : 'Mute signal limit audio warnings'
          }
          title={
            alarmsMuted
              ? 'Alarms muted — click to unmute audio warnings'
              : totalAlerts > 0
              ? `${totalAlerts} active alarm(s) — click to mute sound`
              : 'Mute signal limit audio warnings'
          }
        >
          {alarmsMuted ? <IconBellOff size={15} /> : <IconBell size={15} />}
          {totalAlerts > 0 && !alarmsMuted && (
            <span className="pulse-bell-dot" aria-hidden="true" />
          )}
        </button>

        <button
          id="btn-toggle-measurement"
          type="button"
          className={`btn pulse-primary-cta ${status.running ? 'btn-stop' : 'btn-start'}`}
          onClick={onToggleMeasurement}
          title={`Start or Stop CAN Bus Measurement (${formatShortcut('R', caps, 'text')} / F9)`}
        >
          {status.running ? <IconStop size={13} /> : <IconPlay size={13} />}
          <span>{status.running ? 'Stop' : 'Start'}</span>
        </button>

        <button
          id="btn-toggle-rail"
          type="button"
          className="pulse-icon-btn"
          onClick={onToggleRail}
          title={railCollapsed ? 'Show Bus Status rail' : 'Hide Bus Status rail'}
          aria-label={railCollapsed ? 'Show Bus Status rail' : 'Hide Bus Status rail'}
          aria-expanded={!railCollapsed}
        >
          <IconSidebarRight size={15} />
        </button>
      </div>
    </header>
  );
};
