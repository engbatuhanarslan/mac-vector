import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { api } from '../api/client';
import type {
  ChannelConfig,
  LogFileMetadata,
  TrafficAnalysisResponse,
} from '../types';
import type { LogAnalysisErrorInfo } from '../utils/logAnalysisError';
import { LOG_FORMAT_LIST, LOG_SELECT_PROMPT } from '../utils/logImport';
import { describeLostData, describeReadScope, isReadCompletely } from '../utils/logReadScope';
import { describeUnknownDirections } from '../utils/recordingSource';
import { createLogAnalysisSession, type LogAnalysisSession } from '../utils/logAnalysisSession';
import {
  DEFAULT_CYCLE_TOLERANCE,
  describeTolerance,
  parseCycleTolerance,
} from '../utils/cycleCheck';
import type { RecordingGap } from '../utils/recordingReview';
import { AnalysisScopeInfo } from './AnalysisScopeInfo';
import { CycleCheckSection } from './CycleCheckSection';
import { LogAnalysisErrorBanner } from './LogAnalysisErrorBanner';
import { RecordingSourceInfo, RelativeTimesBanner, WrongTimeMark } from './RecordingReadNotices';
import {
  buildTimelineSvgPath,
  buildTrafficIdsCsv,
  filterAndSortTrafficIds,
  formatAnomalyTypeLabel,
  formatBusLoadPct,
  formatIntervalMs,
  getAnomalyBadgeClass,
  selectTopTalkers,
  type TrafficIdSortDir,
  type TrafficIdSortField,
} from '../utils/trafficAnalysis';

interface TrafficViewState {
  /** Value of the bitrate selector, '' for none. */
  bitrate: string;
  /** Text of the tolerance field. It can be invalid. */
  tolerance: string;
  /** Tolerance of the analysis that runs now. */
  runningTolerance: number | null;
}

export type TrafficAnalysisSession = LogAnalysisSession<TrafficAnalysisResponse, TrafficViewState>;

export const createTrafficAnalysisSession = (
  result: TrafficAnalysisResponse | null = null,
  error: LogAnalysisErrorInfo | null = null,
  file = ''
): TrafficAnalysisSession =>
  createLogAnalysisSession<TrafficAnalysisResponse, TrafficViewState>({
    file,
    result,
    error,
    analyzed: result && { filename: result.summary.filename, channel: result.summary.channel_filter },
    bitrate: '',
    tolerance: result ? String(result.cycle_check.tolerance_pct) : DEFAULT_CYCLE_TOLERANCE,
    runningTolerance: null,
  });

interface TrafficAnalysisPanelProps {
  channels?: Record<string, ChannelConfig>;
  /** Kept by the owner so that a visit to another tab does not discard the analysis. */
  session?: TrafficAnalysisSession;
  /** Opens a recording at an absolute log time, with the whole interval. */
  onOpenMoment?: (filename: string, timestamp: number, gap?: RecordingGap) => void;
  initialFiles?: LogFileMetadata[];
  initialResult?: TrafficAnalysisResponse | null;
  initialError?: LogAnalysisErrorInfo | null;
}

const BITRATE_OPTIONS: { label: string; value: string }[] = [
  { label: 'None (omit load %)', value: '' },
  { label: '125 kbps', value: '125000' },
  { label: '250 kbps', value: '250000' },
  { label: '500 kbps', value: '500000' },
  { label: '1 Mbps', value: '1000000' },
];

export const TrafficAnalysisPanel: React.FC<TrafficAnalysisPanelProps> = ({
  channels = {},
  session: ownedSession,
  onOpenMoment,
  initialFiles,
  initialResult = null,
  initialError = null,
}) => {
  const [logFiles, setLogFiles] = useState<LogFileMetadata[]>(initialFiles ?? []);
  const [loadingFiles, setLoadingFiles] = useState<boolean>(false);
  const [filesError, setFilesError] = useState<LogAnalysisErrorInfo | null>(null);
  const [localSession] = useState(() =>
    createTrafficAnalysisSession(initialResult, initialError, initialFiles?.[0]?.filename)
  );
  const session = ownedSession ?? localSession;
  const state = useSyncExternalStore(session.subscribe, session.get, session.get);
  const { file: selectedFile, channel: channelFilter, result, error, bitrate: bitrateValue } = state;
  const analyzing = state.running !== null;
  const readScope = result ? describeReadScope(result.summary) : '';
  const reading = result?.summary.reading;
  const tolerance = parseCycleTolerance(state.tolerance);
  const toleranceNotice = describeTolerance(state);

  // Per-ID table controls
  const [query, setQuery] = useState<string>('');
  const [directionFilter, setDirectionFilter] = useState<'all' | 'Rx' | 'Tx'>('all');
  const [onlyAnomalies, setOnlyAnomalies] = useState<boolean>(false);
  const [sortField, setSortField] = useState<TrafficIdSortField>('frame_count');
  const [sortDir, setSortDir] = useState<TrafficIdSortDir>('desc');

  const availableChannels = useMemo(() => {
    const names = new Set<string>(Object.keys(channels));
    for (const ch of result?.summary.channels_seen ?? []) {
      names.add(ch.channel);
    }
    if (channelFilter) names.add(channelFilter);
    return Array.from(names).sort();
  }, [channels, result, channelFilter]);

  const refreshFiles = useCallback(async () => {
    setLoadingFiles(true);
    try {
      const files = await api.listLogFiles();
      setLogFiles(files);
      setFilesError(null);
      session.syncFiles(files.map((f) => f.filename));
    } catch (err) {
      setFilesError({
        title: 'Could not load the list of recordings.',
        detail: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setLoadingFiles(false);
    }
  }, [session]);

  useEffect(() => {
    if (!initialFiles) {
      void refreshFiles();
    }
  }, [initialFiles, refreshFiles]);

  const canAnalyze = !analyzing && Boolean(selectedFile) && tolerance.value !== null;

  const handleAnalyze = () => {
    if (!canAnalyze || tolerance.value === null) return;
    const cycle_tolerance_pct = tolerance.value;
    setFilesError(null);
    session.update({ runningTolerance: cycle_tolerance_pct });
    const bitrate = bitrateValue ? Number.parseInt(bitrateValue, 10) : null;
    void session.run((scope) => api.analyzeTrafficLog({ ...scope, bitrate, cycle_tolerance_pct }));
  };

  const filteredIds = useMemo(
    () =>
      filterAndSortTrafficIds(result?.id_stats ?? [], {
        query,
        direction: directionFilter,
        onlyAnomalies,
        sortField,
        sortDir,
      }),
    [result, query, directionFilter, onlyAnomalies, sortField, sortDir]
  );

  const topTalkers = useMemo(
    () => selectTopTalkers(result?.id_stats ?? [], 8),
    [result]
  );

  const maxTimelineFps = useMemo(() => {
    const peak = Math.max(0, ...(result?.timeline ?? []).map((b) => b.fps));
    return Math.max(10, peak * 1.12);
  }, [result]);

  const timelinePath = useMemo(
    () => buildTimelineSvgPath(result?.timeline ?? [], 540, 130, maxTimelineFps),
    [result, maxTimelineFps]
  );

  const handleToggleSort = (field: TrafficIdSortField) => {
    if (sortField === field) {
      setSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortField(field);
      setSortDir('desc');
    }
  };

  const handleExportCsv = () => {
    if (!result || filteredIds.length === 0) return;
    const csv = buildTrafficIdsCsv(filteredIds);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const stem = result.summary.filename.replace(/\.[^.]+$/, '');
    a.download = `${stem}_traffic_analysis.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="traffic-analysis" role="region" aria-label="Offline Log Traffic Analysis">
      {/* Controls Bar */}
      <section className="panel" aria-label="Traffic Analysis Controls">
        <div className="panel-header">
          <div className="panel-title-group">
            <h3 className="panel-title">Offline Log Traffic Profiler &amp; Anomaly Inspector</h3>
            <span className="badge badge-teal">Read-Only · Local Logs</span>
          </div>
          <div className="panel-toolbar">
            <button
              id="btn-traffic-refresh-files"
              type="button"
              className="btn btn-xs"
              disabled={loadingFiles}
              onClick={() => void refreshFiles()}
            >
              ↻ Files ({logFiles.length})
            </button>
            <button
              id="btn-export-traffic-csv"
              type="button"
              className="btn btn-xs"
              disabled={!result || filteredIds.length === 0}
              title={result ? `Export the IDs of “${result.summary.filename}”` : undefined}
              onClick={handleExportCsv}
            >
              Export IDs CSV
            </button>
          </div>
        </div>

        <div className="traffic-controls-grid">
          <div className="form-field" style={{ margin: 0 }}>
            <label htmlFor="sel-traffic-log-file">Recorded Log File</label>
            <select
              id="sel-traffic-log-file"
              className="select select-xs mono"
              value={selectedFile}
              onChange={(e) => session.update({ file: e.target.value })}
            >
              <option value="">{LOG_SELECT_PROMPT}</option>
              {/* The list is still loading after a return to this tab. */}
              {selectedFile && !logFiles.some((f) => f.filename === selectedFile) && (
                <option value={selectedFile}>{selectedFile}</option>
              )}
              {logFiles.map((f) => (
                <option key={f.filename} value={f.filename}>
                  {f.filename} ({f.format.toUpperCase()})
                </option>
              ))}
            </select>
          </div>

          <div className="form-field" style={{ margin: 0 }}>
            <label htmlFor="sel-traffic-channel">Channel Filter</label>
            <select
              id="sel-traffic-channel"
              className="select select-xs mono"
              value={channelFilter}
              onChange={(e) => session.update({ channel: e.target.value })}
            >
              <option value="">All channels</option>
              {availableChannels.map((ch) => (
                <option key={ch} value={ch}>
                  {ch}
                </option>
              ))}
            </select>
          </div>

          <div className="form-field" style={{ margin: 0 }}>
            <label htmlFor="sel-traffic-bitrate">Classic CAN Bitrate (Load Est.)</label>
            <select
              id="sel-traffic-bitrate"
              className="select select-xs mono"
              value={bitrateValue}
              onChange={(e) => session.update({ bitrate: e.target.value })}
            >
              {BITRATE_OPTIONS.map((opt) => (
                <option key={opt.value || 'none'} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="form-field" style={{ margin: 0 }}>
            <label htmlFor="inp-traffic-tolerance">Cycle Time Tolerance (%)</label>
            <input
              id="inp-traffic-tolerance"
              type="text"
              inputMode="decimal"
              autoComplete="off"
              className="input input-xs mono"
              value={state.tolerance}
              title="Allowed delay over the DBC cycle time, 0 to 1000 %"
              aria-invalid={tolerance.error !== null}
              aria-describedby={tolerance.error ? 'traffic-tolerance-error' : undefined}
              onChange={(e) => session.update({ tolerance: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleAnalyze();
              }}
            />
            {tolerance.error && (
              <span id="traffic-tolerance-error" className="field-error" role="alert">
                {tolerance.error}
              </span>
            )}
          </div>

          <div className="traffic-run">
            <button
              id="btn-run-traffic-analysis"
              type="button"
              className="btn btn-xs btn-primary"
              style={{ width: '100%' }}
              disabled={!canAnalyze}
              onClick={handleAnalyze}
            >
              {analyzing ? 'Analyzing…' : 'Analyze Traffic'}
            </button>
          </div>
        </div>
      </section>

      {/* Empty logs notice */}
      {logFiles.length === 0 && !loadingFiles && !analyzing && !filesError && !error && !result && (
        <div id="traffic-empty-logs" className="notice-banner notice-banner-warn text-xs">
          No recorded local log files ({LOG_FORMAT_LIST}) are available yet. Record a session in
          Transmit &amp; Logging first to run offline traffic profiling.
        </div>
      )}

      {filesError && <LogAnalysisErrorBanner id="traffic-files-error-banner" error={filesError} />}

      <AnalysisScopeInfo idPrefix="traffic" state={state} />

      <div role="status" className="analysis-scope-status">
        {toleranceNotice && (
          <div
            id={`traffic-${toleranceNotice.id}`}
            className={`notice-banner text-xs ${
              toleranceNotice.id === 'tolerance-not-analyzed' ? 'notice-banner-warn' : ''
            }`}
          >
            <strong>{toleranceNotice.title}</strong> {toleranceNotice.detail}
          </div>
        )}
      </div>

      {/* Error banner */}
      {error && (
        <LogAnalysisErrorBanner id="traffic-error-banner" error={error} />
      )}

      {reading && (
        <RelativeTimesBanner idPrefix="traffic" reading={reading}>
          Duration, rates, bus load, intervals, gaps, bursts and cycle times cannot be used, also in the
          exported CSV. Frame counts, IDs and data do not depend on the times.
        </RelativeTimesBanner>
      )}

      {/* Truncation banner */}
      {result?.summary.truncated && (
        <div id="traffic-truncation-banner" className="notice-banner notice-banner-warn text-xs">
          {result.summary.reading.source && describeLostData(result.summary)
            ? `The result for “${result.summary.filename}” is not complete:`
            : `Analysis of “${result.summary.filename}” bounded/truncated:`}{' '}
          <strong>{result.summary.truncation_reason || 'Resource limit reached.'}</strong>
        </div>
      )}

      <RecordingSourceInfo id="traffic-source-info" reading={reading} />

      {reading && reading.recording_pause_count > 0 && (
        <div id="traffic-recording-pauses" className="notice-banner text-xs">
          <strong>
            The recording has {reading.recording_pause_count.toLocaleString('en-US')}{' '}
            {reading.recording_pause_count === 1 ? 'pause' : 'pauses'}.
          </strong>{' '}
          Nothing was recorded during a pause. The list of anomalies can show a pause as an interval gap,
          and the average rates include the pauses. The result does not show which gap is a pause.
        </div>
      )}

      {result && reading && (
        <>
          {/* KPI Summary Row */}
          <div className="pulse-kpi-grid">
            <div className="pulse-kpi-card">
              <span className="pulse-kpi-label">Total Frames</span>
              <div className="pulse-kpi-value-row">
                <span className="pulse-kpi-value">
                  {result.summary.total_frames.toLocaleString()}
                </span>
                <span className="text-muted-xs mono">
                  RX {result.summary.rx_frames.toLocaleString()} · TX{' '}
                  {result.summary.tx_frames.toLocaleString()}
                </span>
              </div>
              {describeUnknownDirections(reading) && (
                <span id="traffic-unknown-directions" className="text-muted-xs">
                  {describeUnknownDirections(reading)}
                </span>
              )}
            </div>

            <div className="pulse-kpi-card">
              <span className="pulse-kpi-label">Avg / Peak 1s FPS<WrongTimeMark reading={reading} /></span>
              <div className="pulse-kpi-value-row">
                <span className="pulse-kpi-value">{result.summary.avg_fps.toFixed(1)}</span>
                <span className="text-muted-xs mono">
                  peak {result.summary.peak_1s_fps.toFixed(0)} · {result.summary.duration_s.toFixed(2)}s
                </span>
              </div>
            </div>

            <div className="pulse-kpi-card">
              <span className="pulse-kpi-label">Est. Bus Load<WrongTimeMark reading={reading} /></span>
              <div className="pulse-kpi-value-row">
                <span className="pulse-kpi-value">
                  {formatBusLoadPct(result.summary.estimated_bus_load_pct)}
                </span>
                <span className="text-muted-xs mono">
                  {result.summary.bitrate
                    ? `peak ${formatBusLoadPct(result.summary.peak_bucket_bus_load_pct)} · at ${result.summary.bitrate / 1000} kbps`
                    : 'bitrate omitted'}
                </span>
              </div>
            </div>

            <div className="pulse-kpi-card">
              <span className="pulse-kpi-label">Unique IDs / Errors</span>
              <div className="pulse-kpi-value-row">
                <span className="pulse-kpi-value">{result.summary.unique_ids}</span>
                <span
                  className="text-muted-xs mono"
                  style={{
                    color:
                      result.summary.error_frames > 0
                        ? 'var(--accent-coral)'
                        : 'var(--text-muted)',
                  }}
                >
                  err {result.summary.error_frames} · fd {result.summary.fd_frames}
                </span>
              </div>
            </div>
          </div>

          <CycleCheckSection
            result={result}
            outdated={toleranceNotice !== null}
            onOpenMoment={onOpenMoment}
          />

          {result.summary.total_frames === 0 ? (
            <div id="traffic-empty-frames" className="notice-banner notice-banner-warn text-xs">
              {!isReadCompletely(result.summary)
                ? `There are no CAN frames ${readScope}.`
                : `“${result.summary.filename}” has no CAN frames${
                    result.summary.channel_filter ? ` on ${result.summary.channel_filter}` : ''
                  }.`}
            </div>
          ) : (
            <>
              {/* Timeline + Top Talkers Row */}
              <div className="stats-charts-grid">
                <div className="pulse-card">
                  <div className="pulse-card-head">
                    <div>
                      <h3 className="pulse-card-title">
                        Traffic Timeline
                        <WrongTimeMark reading={reading} />
                      </h3>
                      <p className="pulse-card-subtitle">
                        FPS across {result.timeline.length} time bucket(s) · red markers = error buckets
                      </p>
                    </div>
                    <div className="pulse-legend">
                      <span className="pulse-legend-item">
                        <span
                          className="pulse-legend-dot"
                          style={{ background: 'var(--accent-blue)' }}
                        />
                        FPS
                      </span>
                      <span className="pulse-legend-item">
                        <span
                          className="pulse-legend-dot"
                          style={{ background: 'var(--accent-coral)' }}
                        />
                        Errors
                      </span>
                    </div>
                  </div>
                  <div className="stats-svg-wrap">
                    <svg
                      viewBox="0 0 540 130"
                      preserveAspectRatio="none"
                      aria-label="Offline traffic FPS timeline"
                    >
                      {[0.25, 0.5, 0.75, 1].map((frac) => (
                        <line
                          key={frac}
                          x1="8"
                          x2="532"
                          y1={10 + (1 - frac) * 110}
                          y2={10 + (1 - frac) * 110}
                          stroke="var(--border-subtle)"
                          strokeDasharray="3 3"
                        />
                      ))}
                      {timelinePath && (
                        <path
                          d={timelinePath}
                          fill="none"
                          stroke="var(--accent-blue)"
                          strokeWidth="2.2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      )}
                      {result.timeline.map((b, idx) => {
                        if (b.error_count <= 0) return null;
                        const x =
                          result.timeline.length === 1
                            ? 270
                            : 8 + (idx / (result.timeline.length - 1)) * 524;
                        const y =
                          10 +
                          110 -
                          (Math.min(maxTimelineFps, Math.max(0, b.fps)) / maxTimelineFps) * 110;
                        return (
                          <circle
                            key={`err-${idx}`}
                            cx={x}
                            cy={y}
                            r="4"
                            fill="var(--accent-coral)"
                          />
                        );
                      })}
                    </svg>
                    <div className="stats-svg-axis">
                      <span>{Math.round(maxTimelineFps)} fps</span>
                      <span>0</span>
                    </div>
                  </div>
                </div>

                <div className="pulse-card">
                  <div className="pulse-card-head">
                    <div>
                      <h3 className="pulse-card-title">Top Talkers (Top {topTalkers.length})</h3>
                      <p className="pulse-card-subtitle">
                        Share of total frames by CAN ID &amp; direction
                      </p>
                    </div>
                  </div>
                  <div className="traffic-talkers-list">
                    {topTalkers.map((row) => (
                      <div
                        key={`${row.channel}:${row.id_hex}:${row.direction}`}
                        className="traffic-talker-row"
                      >
                        <div className="traffic-talker-meta">
                          <span className="mono" style={{ fontWeight: 600 }}>
                            {row.id_hex}
                          </span>
                          <span className="text-muted-xs">
                            {row.channel} · {row.direction}
                            {row.dbc_message_name ? ` · ${row.dbc_message_name}` : ''}
                          </span>
                          <span className="mono" style={{ marginLeft: 'auto' }}>
                            {row.share_pct.toFixed(1)}% ({row.frame_count.toLocaleString()})
                          </span>
                        </div>
                        <div className="traffic-talker-bar-bg">
                          <div
                            className="traffic-talker-bar-fill"
                            style={{ width: `${Math.min(100, Math.max(1, row.share_pct))}%` }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              {/* Per-ID Analytics Table */}
              <section className="panel" aria-label="Per-ID Traffic Analytics">
                <div className="panel-header">
                  <div className="panel-title-group">
                    <h3 className="panel-title">
                      Per-ID Breakdown · {filteredIds.length} of {result.id_stats.length}
                    </h3>
                  </div>
                  <div className="panel-toolbar">
                    <label style={{ display: 'flex', gap: 5, alignItems: 'center', fontSize: 'var(--text-sm)' }}>
                      <input
                        id="chk-traffic-only-anomalies"
                        type="checkbox"
                        checked={onlyAnomalies}
                        onChange={(e) => setOnlyAnomalies(e.target.checked)}
                      />
                      Flagged only
                    </label>
                    <select
                      id="sel-traffic-direction"
                      aria-label="Filter by direction"
                      className="select select-xs"
                      value={directionFilter}
                      onChange={(e) => setDirectionFilter(e.target.value as 'all' | 'Rx' | 'Tx')}
                    >
                      <option value="all">Rx &amp; Tx</option>
                      <option value="Rx">Rx only</option>
                      <option value="Tx">Tx only</option>
                    </select>
                    <input
                      id="inp-traffic-id-query"
                      type="search"
                      className="input input-xs"
                      placeholder="Filter ID, DBC, flag…"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                    />
                  </div>
                </div>

                <div className="stats-scroll" tabIndex={0} role="region" aria-label="Per-ID traffic table">
                  <table aria-label="Per-ID traffic analytics">
                    <thead>
                      <tr>
                        <th>ID / Source</th>
                        <th>DBC Message</th>
                        <th className="num">
                          <button
                            type="button"
                            className="traffic-sort-btn"
                            onClick={() => handleToggleSort('frame_count')}
                          >
                            Frames {sortField === 'frame_count' ? (sortDir === 'desc' ? '↓' : '↑') : ''}
                          </button>
                        </th>
                        <th className="num">
                          <button
                            type="button"
                            className="traffic-sort-btn"
                            onClick={() => handleToggleSort('share_pct')}
                          >
                            Share {sortField === 'share_pct' ? (sortDir === 'desc' ? '↓' : '↑') : ''}
                          </button>
                        </th>
                        <th className="num">
                          <button
                            type="button"
                            className="traffic-sort-btn"
                            onClick={() => handleToggleSort('avg_hz')}
                          >
                            Avg Hz<WrongTimeMark reading={reading} /> {sortField === 'avg_hz' ? (sortDir === 'desc' ? '↓' : '↑') : ''}
                          </button>
                        </th>
                        <th className="num">DLC</th>
                        <th className="num">Δ Bytes</th>
                        <th className="num">Mean Δt<WrongTimeMark reading={reading} /></th>
                        <th className="num">P95 Δt<WrongTimeMark reading={reading} /></th>
                        <th className="num">Max Δt<WrongTimeMark reading={reading} /></th>
                        <th className="num">σ (ms)<WrongTimeMark reading={reading} /></th>
                        <th>Flags</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredIds.map((row) => (
                        <tr key={`${row.channel}:${row.arbitration_id}:${row.is_extended}:${row.direction}`}>
                          <td className="mono">
                            <strong>{row.id_hex}</strong>{' '}
                            <span className="text-muted-xs">
                              {row.channel} · {row.direction}
                            </span>
                          </td>
                          <td>
                            {row.dbc_message_name ? (
                              <span>{row.dbc_message_name}</span>
                            ) : (
                              <span className="stats-unavailable">—</span>
                            )}
                          </td>
                          <td className="num">{row.frame_count.toLocaleString()}</td>
                          <td className="num">{row.share_pct.toFixed(2)}%</td>
                          <td className="num">{row.avg_hz.toFixed(2)}</td>
                          <td className="num">
                            {row.dlc_varied ? `${row.min_dlc}–${row.max_dlc}` : String(row.max_dlc)}
                          </td>
                          <td className="num">{row.changing_byte_count}/8</td>
                          <td className="num">{formatIntervalMs(row.mean_interval_ms)}</td>
                          <td className="num">{formatIntervalMs(row.p95_interval_ms)}</td>
                          <td className="num">{formatIntervalMs(row.max_interval_ms)}</td>
                          <td className="num">{formatIntervalMs(row.interval_variation_ms)}</td>
                          <td>
                            {row.anomaly_flags.length > 0 ? (
                              <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                                {row.anomaly_flags.map((flag) => (
                                  <span key={flag} className="badge badge-amber mono">
                                    {flag}
                                  </span>
                                ))}
                              </div>
                            ) : (
                              <span className="stats-unavailable">—</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {filteredIds.length === 0 && <p>No listed CAN IDs {readScope} match the current filter.</p>}
                </div>
              </section>

              {/* Factual Anomalies & Bursts Table */}
              <section className="panel" aria-label="Observed Anomalies and Bursts">
                <div className="panel-header">
                  <div className="panel-title-group">
                    <h3 className="panel-title">
                      Factual Anomalies &amp; Bursts · {result.anomalies.length}
                    </h3>
                  </div>
                </div>
                <div className="stats-scroll" tabIndex={0} role="region" aria-label="Anomalies table">
                  {result.anomalies.length === 0 ? (
                    <p>
                      No burst windows, error clusters, RX interval gaps, or DLC changes observed{' '}
                      {readScope}.
                    </p>
                  ) : (
                    <table aria-label="Observed anomalies and bursts">
                      <thead>
                        <tr>
                          <th>Rel Time<WrongTimeMark reading={reading} /></th>
                          <th>Type</th>
                          <th>Channel / ID</th>
                          <th>Observed Event</th>
                        </tr>
                      </thead>
                      <tbody>
                        {result.anomalies.map((a, idx) => (
                          <tr key={`${a.type}-${a.timestamp}-${idx}`}>
                            <td className="mono">+{a.relative_time.toFixed(3)}s</td>
                            <td>
                              <span className={`badge ${getAnomalyBadgeClass(a.type)}`}>
                                {formatAnomalyTypeLabel(a.type)}
                              </span>
                            </td>
                            <td className="mono">
                              {a.channel}
                              {a.id_hex ? ` · ${a.id_hex}` : ''}
                            </td>
                            <td className="stats-warning">
                              <div>{a.summary}</div>
                              <div className="text-muted-xs">{a.details}</div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </section>
            </>
          )}
        </>
      )}
    </div>
  );
};
