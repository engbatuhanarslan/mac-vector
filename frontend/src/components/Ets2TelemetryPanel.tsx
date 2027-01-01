import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/client';
import type { Ets2TelemetryStatus, PlatformCapabilities } from '../types';
import {
  getFeatureAvailability,
  resolvePlatform,
} from '../utils/platformGuidance';
import {
  ETS2_GAUGE_START_DEG,
  ETS2_GAUGE_SWEEP_DEG,
  ETS2_POLL_INTERVAL_MS,
  ETS2_RPM_GAUGE_MAX,
  ETS2_RPM_VSS_PATH,
  ETS2_SPEED_GAUGE_MAX_KMH,
  ETS2_SPEED_VSS_PATH,
  buildEts2Sparkline,
  computeRpmGauge,
  computeSpeedGauge,
  createInitialEts2Status,
  describeArcPath,
  formatEts2AgeMs,
  formatEts2Count,
  formatEts2IntervalMs,
  formatEts2RawMps,
  formatEts2Rpm,
  formatEts2Speed,
  getEts2StateMeta,
  polarToCartesian,
} from '../utils/ets2Telemetry';
import {
  IconAlertTriangle,
  IconInfo,
  IconPlay,
  IconRefresh,
  IconStop,
} from './Icons';
import './Ets2TelemetryPanel.css';

interface Ets2TelemetryPanelProps {
  isVisible?: boolean;
  platformCapabilities?: PlatformCapabilities;
  initialStatus?: Ets2TelemetryStatus;
  pollIntervalMs?: number;
}

const GAUGE_CX = 130;
const GAUGE_CY = 122;
const GAUGE_RADIUS = 92;
const GAUGE_END_DEG = ETS2_GAUGE_START_DEG + ETS2_GAUGE_SWEEP_DEG;
const SPARK_W = 360;
const SPARK_H = 56;
const SPEED_REDLINE_NONE = null;
const RPM_REDLINE_START = 2400;

interface RadialGaugeSvgProps {
  id: string;
  label: string;
  max: number;
  majorStep: number;
  minorStep: number;
  angleDeg: number;
  hasValue: boolean;
  progressClassName: string;
  redlineStart?: number | null;
}

const RadialGaugeSvg: React.FC<RadialGaugeSvgProps> = ({
  id,
  label,
  max,
  majorStep,
  minorStep,
  angleDeg,
  hasValue,
  progressClassName,
  redlineStart = null,
}) => {
  const trackPath = describeArcPath(
    GAUGE_CX,
    GAUGE_CY,
    GAUGE_RADIUS,
    ETS2_GAUGE_START_DEG,
    GAUGE_END_DEG
  );
  const progressPath =
    hasValue && angleDeg > ETS2_GAUGE_START_DEG + 0.1
      ? describeArcPath(GAUGE_CX, GAUGE_CY, GAUGE_RADIUS, ETS2_GAUGE_START_DEG, angleDeg)
      : '';
  const redlinePath =
    redlineStart !== null && redlineStart < max
      ? describeArcPath(
          GAUGE_CX,
          GAUGE_CY,
          GAUGE_RADIUS,
          ETS2_GAUGE_START_DEG + (redlineStart / max) * ETS2_GAUGE_SWEEP_DEG,
          GAUGE_END_DEG
        )
      : '';

  const ticks: React.ReactNode[] = [];
  for (let v = 0; v <= max; v += minorStep) {
    const isMajor = v % majorStep === 0;
    const deg = ETS2_GAUGE_START_DEG + (v / max) * ETS2_GAUGE_SWEEP_DEG;
    const outer = polarToCartesian(GAUGE_CX, GAUGE_CY, GAUGE_RADIUS - 13, deg);
    const inner = polarToCartesian(
      GAUGE_CX,
      GAUGE_CY,
      GAUGE_RADIUS - (isMajor ? 24 : 18),
      deg
    );
    ticks.push(
      <line
        key={`t-${v}`}
        x1={inner.x.toFixed(1)}
        y1={inner.y.toFixed(1)}
        x2={outer.x.toFixed(1)}
        y2={outer.y.toFixed(1)}
        className={`ets2-gauge-tick ${isMajor ? 'is-major' : ''}`}
      />
    );
    if (isMajor) {
      const lbl = polarToCartesian(GAUGE_CX, GAUGE_CY, GAUGE_RADIUS - 35, deg);
      ticks.push(
        <text
          key={`l-${v}`}
          x={lbl.x.toFixed(1)}
          y={lbl.y.toFixed(1)}
          className="ets2-gauge-tick-label"
        >
          {v >= 1000 && max >= 2000 ? `${(v / 1000).toFixed(v % 1000 === 0 ? 0 : 1)}k` : v}
        </text>
      );
    }
  }

  const needleTip = polarToCartesian(GAUGE_CX, GAUGE_CY, GAUGE_RADIUS - 20, angleDeg);

  return (
    <svg
      id={id}
      className="ets2-gauge-svg"
      viewBox="0 0 260 190"
      role="img"
      aria-label={label}
    >
      <path d={trackPath} className="ets2-gauge-track" />
      {redlinePath && <path d={redlinePath} className="ets2-gauge-redline" />}
      {progressPath && <path d={progressPath} className={progressClassName} />}
      {ticks}
      <line
        x1={GAUGE_CX}
        y1={GAUGE_CY}
        x2={needleTip.x.toFixed(2)}
        y2={needleTip.y.toFixed(2)}
        className={`ets2-gauge-needle ${hasValue ? '' : 'is-inactive'}`}
      />
      <circle cx={GAUGE_CX} cy={GAUGE_CY} r={6} className="ets2-gauge-hub" />
    </svg>
  );
};

function formatRequestError(err: unknown): string {
  if (err instanceof Error) {
    if (/404|not found/i.test(err.message)) {
      return 'ETS2 backend endpoint unavailable (HTTP 404). Make sure Phase 4.1 receiver routes are running.';
    }
    return err.message;
  }
  return 'Failed to reach ETS2 receiver endpoint.';
}

export const Ets2TelemetryPanel: React.FC<Ets2TelemetryPanelProps> = ({
  isVisible = true,
  platformCapabilities,
  initialStatus,
  pollIntervalMs = ETS2_POLL_INTERVAL_MS,
}) => {
  const ets2Availability = getFeatureAvailability(platformCapabilities, 'ets2');
  const ets2Available = ets2Availability.available;
  const platform = resolvePlatform(platformCapabilities);
  const [status, setStatus] = useState<Ets2TelemetryStatus>(
    () => initialStatus ?? createInitialEts2Status()
  );
  const [busyAction, setBusyAction] = useState<'start' | 'stop' | 'reset' | null>(null);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const isMountedRef = useRef(true);
  const pollAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      pollAbortRef.current?.abort();
    };
  }, []);

  const fetchStatus = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = await api.getEts2Status(signal);
      if (!isMountedRef.current || signal?.aborted) return;
      setStatus(next);
      setConnectionError(null);
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        return;
      }
      if (!isMountedRef.current) return;
      setConnectionError(formatRequestError(err));
    }
  }, []);

  // Initial fetch when panel becomes visible (skipped when seeded in SSR/tests)
  useEffect(() => {
    if (!isVisible || initialStatus) return;
    const controller = new AbortController();
    pollAbortRef.current?.abort();
    pollAbortRef.current = controller;
    void fetchStatus(controller.signal);
    return () => {
      controller.abort();
    };
  }, [isVisible, initialStatus, fetchStatus]);

  // Bounded 250ms polling ONLY while the ETS2 view is visible AND running
  useEffect(() => {
    if (!isVisible || !status.running) return;
    let active = true;
    let timerId: number | null = null;
    let controller: AbortController | null = null;

    const tick = async () => {
      if (!active) return;
      controller = new AbortController();
      pollAbortRef.current = controller;
      await fetchStatus(controller.signal);
      if (!active) return;
      timerId = window.setTimeout(() => {
        void tick();
      }, pollIntervalMs);
    };

    timerId = window.setTimeout(() => {
      void tick();
    }, pollIntervalMs);

    return () => {
      active = false;
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
      controller?.abort();
    };
  }, [isVisible, status.running, pollIntervalMs, fetchStatus]);

  const handleStart = async () => {
    setBusyAction('start');
    try {
      const next = await api.startEts2Receiver();
      if (!isMountedRef.current) return;
      setStatus(next);
      setConnectionError(null);
    } catch (err) {
      if (!isMountedRef.current) return;
      setConnectionError(formatRequestError(err));
    } finally {
      if (isMountedRef.current) setBusyAction(null);
    }
  };

  const handleStop = async () => {
    setBusyAction('stop');
    pollAbortRef.current?.abort();
    try {
      const next = await api.stopEts2Receiver();
      if (!isMountedRef.current) return;
      setStatus(next);
      setConnectionError(null);
    } catch (err) {
      if (!isMountedRef.current) return;
      setConnectionError(formatRequestError(err));
    } finally {
      if (isMountedRef.current) setBusyAction(null);
    }
  };

  const handleReset = async () => {
    setBusyAction('reset');
    try {
      const next = await api.resetEts2Receiver();
      if (!isMountedRef.current) return;
      setStatus(next);
      setConnectionError(null);
    } catch (err) {
      if (!isMountedRef.current) return;
      setConnectionError(formatRequestError(err));
    } finally {
      if (isMountedRef.current) setBusyAction(null);
    }
  };

  const stateMeta = getEts2StateMeta(status.state);
  const speedReading = status.signals[ETS2_SPEED_VSS_PATH];
  const rpmReading = status.signals[ETS2_RPM_VSS_PATH];

  const speedText = formatEts2Speed(speedReading, status.state);
  const rpmText = formatEts2Rpm(rpmReading, status.state);
  const rawMpsText = formatEts2RawMps(speedReading, status.state);

  const speedGauge = computeSpeedGauge(speedReading, status.state);
  const rpmGauge = computeRpmGauge(rpmReading, status.state);
  const isRpmRedline =
    rpmGauge.hasValue &&
    typeof rpmReading.value === 'number' &&
    rpmReading.value >= RPM_REDLINE_START;

  const speedSpark = useMemo(
    () =>
      buildEts2Sparkline(status.history, 'speed_kmh', {
        width: SPARK_W,
        height: SPARK_H,
        min: 0,
        max: ETS2_SPEED_GAUGE_MAX_KMH,
        useAbsoluteValue: true,
      }),
    [status.history]
  );

  const rpmSpark = useMemo(
    () =>
      buildEts2Sparkline(status.history, 'rpm', {
        width: SPARK_W,
        height: SPARK_H,
        min: 0,
        max: ETS2_RPM_GAUGE_MAX,
      }),
    [status.history]
  );

  const intervalMs = status.sample_interval_ms;

  return (
    <section
      id="ets2-telemetry-panel"
      className="ets2-panel"
      aria-label="ETS2 Live Telemetry"
    >
      <div className="ets2-toolbar-card">
        <div className="ets2-badges">
          <span
            id="ets2-state-badge"
            className={`ets2-status-badge ${stateMeta.badgeClass}`}
            role="status"
          >
            <span className={`ets2-status-dot ${stateMeta.dotClass}`} aria-hidden="true" />
            <span>{stateMeta.label}</span>
          </span>

          <span id="ets2-readonly-badge" className="ets2-readonly-badge">
            Read-Only Local Socket · No CAN TX
          </span>

          {status.is_fixture_data && (
            <span
              id="ets2-fixture-badge"
              className="ets2-fixture-badge"
              role="alert"
            >
              <IconAlertTriangle size={12} />
              <span>FIXTURE DATA</span>
            </span>
          )}
        </div>

        <div className="ets2-actions">
          <button
            id="btn-ets2-start"
            type="button"
            className="btn btn-sm btn-start"
            onClick={handleStart}
            disabled={busyAction !== null || status.running || !ets2Available}
            title={!ets2Available ? ets2Availability.reason ?? undefined : undefined}
          >
            <IconPlay size={13} />
            <span>{busyAction === 'start' ? 'Starting…' : 'Start Receiver'}</span>
          </button>

          <button
            id="btn-ets2-stop"
            type="button"
            className="btn btn-sm btn-stop"
            onClick={handleStop}
            disabled={busyAction !== null || !status.running}
          >
            <IconStop size={13} />
            <span>{busyAction === 'stop' ? 'Stopping…' : 'Stop Receiver'}</span>
          </button>

          <button
            id="btn-ets2-reset"
            type="button"
            className="btn btn-sm"
            onClick={handleReset}
            disabled={busyAction !== null}
          >
            <IconRefresh size={13} />
            <span>{busyAction === 'reset' ? 'Resetting…' : 'Reset'}</span>
          </button>
        </div>
      </div>

      <div className="ets2-socket-row">
        <span>Socket:</span>
        <code id="ets2-socket-path" className="ets2-socket-path">
          {status.socket_path || '—'}
        </code>
        {status.source && (
          <span id="ets2-source-tag" className="ets2-source-tag">
            source: {status.source}
          </span>
        )}
      </div>

      {(status.state === 'error' || status.error || connectionError) && (
        <div id="ets2-error-notice" className="ets2-notice is-error" role="alert">
          <IconAlertTriangle size={15} />
          <div>
            <strong>Receiver Error:</strong>{' '}
            {connectionError || status.error || 'Unknown receiver error.'}
          </div>
        </div>
      )}

      {status.state === 'paused' && (
        <div id="ets2-paused-notice" className="ets2-notice is-warn" role="status">
          <IconAlertTriangle size={15} />
          <div>
            <strong>Simulation Paused:</strong> Live gauge readouts are withheld as{' '}
            <code>—</code> while ETS2 is paused. Telemetry resumes automatically when the
            simulation continues.
          </div>
        </div>
      )}

      {status.state === 'disconnected' && (
        <div id="ets2-disconnected-notice" className="ets2-notice is-warn" role="status">
          <IconAlertTriangle size={15} />
          <div>
            <strong>Sender Disconnected / Stale:</strong> No recent samples received on the
            local socket. Readouts are withheld as <code>—</code> instead of showing stale
            values as live.
          </div>
        </div>
      )}

      {!ets2Available && (
        <div
          id="ets2-platform-unavailable-notice"
          className="ets2-notice is-warn"
          role="status"
        >
          <IconInfo size={15} />
          <div>
            <strong>ETS2 Telemetry Unavailable:</strong>{' '}
            {ets2Availability.reason ||
              'ETS2 telemetry receiver is not available on this platform.'}
          </div>
        </div>
      )}

      {ets2Available && (status.state === 'waiting' || status.state === 'stopped') && (
        <div id="ets2-setup-notice" className="ets2-notice is-info" role="status">
          <IconInfo size={15} />
          <div>
            <strong>
              {status.state === 'waiting'
                ? 'Waiting for ETS2 producer…'
                : 'Receiver is stopped.'}
            </strong>{' '}
            Live ETS2 telemetry requires a compatible local SCS Telemetry SDK producer
            writing to the{' '}
            {platform === 'macos'
              ? 'user-private Unix socket above'
              : 'local telemetry socket above'}{' '}
            (or{' '}
            <code>scripts/ets2_fixture_sender.py</code> for local fixture testing). This
            channel is strictly read-only and separate from raw CAN traffic.
          </div>
        </div>
      )}

      <div className="ets2-gauges-grid">
        <article id="ets2-speed-card" className="ets2-gauge-card">
          <header className="ets2-gauge-header">
            <div>
              <h2 className="ets2-gauge-title">Vehicle Speed</h2>
              <div className="ets2-vss-path">{ETS2_SPEED_VSS_PATH}</div>
            </div>
            <div className="ets2-gauge-flags">
              {speedGauge.isReverse && (
                <span id="ets2-speed-rev-badge" className="ets2-rev-badge">
                  REV
                </span>
              )}
              {speedGauge.isOverRange && (
                <span className="ets2-overrange-badge">MAX</span>
              )}
            </div>
          </header>

          <div className="ets2-gauge-visual">
            <RadialGaugeSvg
              id="ets2-speed-gauge-svg"
              label={`Vehicle Speed gauge: ${speedText} km/h`}
              max={ETS2_SPEED_GAUGE_MAX_KMH}
              majorStep={40}
              minorStep={20}
              angleDeg={speedGauge.angleDeg}
              hasValue={speedGauge.hasValue}
              progressClassName={`ets2-gauge-progress-speed ${speedGauge.isReverse ? 'is-reverse' : ''}`}
              redlineStart={SPEED_REDLINE_NONE}
            />
            <div className="ets2-readout">
              <span
                id="ets2-speed-value"
                className={`ets2-readout-value ${
                  speedGauge.hasValue ? '' : 'is-missing'
                } ${speedGauge.isReverse ? 'is-reverse' : ''}`}
              >
                {speedText}
              </span>
              <span className="ets2-readout-unit">km/h</span>
            </div>
            <div id="ets2-speed-raw" className="ets2-readout-meta">
              {rawMpsText !== '—' ? `raw: ${rawMpsText} m/s` : ' '}
            </div>
          </div>

          <div className="ets2-sparkline-box">
            <div className="ets2-sparkline-header">
              <span>Speed trend (0–{ETS2_SPEED_GAUGE_MAX_KMH} km/h)</span>
              <span>
                {speedSpark.pointCount} pts · {speedSpark.segmentCount} seg
              </span>
            </div>
            <svg
              id="ets2-speed-sparkline"
              className="ets2-sparkline-svg"
              viewBox={`0 0 ${SPARK_W} ${SPARK_H}`}
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <line x1="0" y1={SPARK_H / 2} x2={SPARK_W} y2={SPARK_H / 2} className="ets2-sparkline-grid" />
              {speedSpark.segments.map((d, idx) => (
                <path key={idx} d={d} className="ets2-sparkline-path-speed" />
              ))}
            </svg>
          </div>
        </article>

        <article id="ets2-rpm-card" className="ets2-gauge-card">
          <header className="ets2-gauge-header">
            <div>
              <h2 className="ets2-gauge-title">Engine Speed</h2>
              <div className="ets2-vss-path">{ETS2_RPM_VSS_PATH}</div>
            </div>
            <div className="ets2-gauge-flags">
              {rpmGauge.isOverRange && (
                <span className="ets2-overrange-badge">MAX</span>
              )}
            </div>
          </header>

          <div className="ets2-gauge-visual">
            <RadialGaugeSvg
              id="ets2-rpm-gauge-svg"
              label={`Engine Speed gauge: ${rpmText} rpm`}
              max={ETS2_RPM_GAUGE_MAX}
              majorStep={500}
              minorStep={250}
              angleDeg={rpmGauge.angleDeg}
              hasValue={rpmGauge.hasValue}
              progressClassName={`ets2-gauge-progress-rpm ${isRpmRedline ? 'is-redline' : ''}`}
              redlineStart={RPM_REDLINE_START}
            />
            <div className="ets2-readout">
              <span
                id="ets2-rpm-value"
                className={`ets2-readout-value ${rpmGauge.hasValue ? '' : 'is-missing'}`}
              >
                {rpmText}
              </span>
              <span className="ets2-readout-unit">rpm</span>
            </div>
            <div className="ets2-readout-meta">
              {rpmGauge.hasValue ? 'diesel range 0–3000 rpm' : ' '}
            </div>
          </div>

          <div className="ets2-sparkline-box">
            <div className="ets2-sparkline-header">
              <span>RPM trend (0–{ETS2_RPM_GAUGE_MAX} rpm)</span>
              <span>
                {rpmSpark.pointCount} pts · {rpmSpark.segmentCount} seg
              </span>
            </div>
            <svg
              id="ets2-rpm-sparkline"
              className="ets2-sparkline-svg"
              viewBox={`0 0 ${SPARK_W} ${SPARK_H}`}
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <line x1="0" y1={SPARK_H / 2} x2={SPARK_W} y2={SPARK_H / 2} className="ets2-sparkline-grid" />
              {rpmSpark.segments.map((d, idx) => (
                <path key={idx} d={d} className="ets2-sparkline-path-rpm" />
              ))}
            </svg>
          </div>
        </article>
      </div>

      <div className="ets2-diagnostics-strip" aria-label="ETS2 session diagnostics">
        <div className="ets2-stat-card">
          <span className="ets2-stat-label">Samples</span>
          <span id="ets2-stat-samples" className="ets2-stat-value">
            {formatEts2Count(status.sample_count)}
          </span>
        </div>
        <div className="ets2-stat-card">
          <span className="ets2-stat-label">Dropped</span>
          <span id="ets2-stat-dropped" className="ets2-stat-value">
            {formatEts2Count(status.dropped_count)}
          </span>
        </div>
        <div className="ets2-stat-card">
          <span className="ets2-stat-label">Segment #</span>
          <span id="ets2-stat-segment" className="ets2-stat-value">
            {formatEts2Count(status.segment_id)}
          </span>
        </div>
        <div className="ets2-stat-card">
          <span className="ets2-stat-label">Sequence #</span>
          <span id="ets2-stat-sequence" className="ets2-stat-value">
            {formatEts2Count(status.sequence)}
          </span>
        </div>
        <div className="ets2-stat-card">
          <span className="ets2-stat-label">Sample Interval</span>
          <span id="ets2-stat-interval" className="ets2-stat-value">
            {formatEts2IntervalMs(intervalMs)}
          </span>
        </div>
        <div className="ets2-stat-card">
          <span className="ets2-stat-label">Freshness Age</span>
          <span id="ets2-stat-age" className="ets2-stat-value">
            {formatEts2AgeMs(status.last_received_age_ms)}
          </span>
        </div>
      </div>
    </section>
  );
};
