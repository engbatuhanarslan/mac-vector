import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { api } from '../api/client';
import type { ChannelConfig, J1939DiagnosticsResponse, LogFileMetadata } from '../types';
import {
  buildJ1939Notices,
  buildTimelineLanes,
  describeDm1Total,
  describeDtc,
  describeFaultIdentity,
  describeFaultState,
  describeLamps,
  describeTimelineEvent,
  describeUnitDm1,
  describeUnitDm2,
  describeUnitIdentity,
  formatDtc,
  formatJ1939Time,
  hasTimelineEvents,
  plural,
  unitKey,
  type J1939Identity,
} from '../utils/j1939Diagnostics';
import { LOG_FORMAT_LIST, LOG_SELECT_PROMPT } from '../utils/logImport';
import { describeReadScope } from '../utils/logReadScope';
import type { LogAnalysisErrorInfo } from '../utils/logAnalysisError';
import { createLogAnalysisSession, type LogAnalysisSession } from '../utils/logAnalysisSession';
import { AnalysisScopeInfo } from './AnalysisScopeInfo';
import { LogAnalysisErrorBanner } from './LogAnalysisErrorBanner';
import { RecordingSourceInfo, RelativeTimesBanner, WrongTimeMark } from './RecordingReadNotices';
import './J1939Diagnostics.css';

/** `unit` is the control unit that filters the result, '' for all of them. */
export type J1939AnalysisSession = LogAnalysisSession<J1939DiagnosticsResponse, { unit: string }>;

export const createJ1939AnalysisSession = (
  result: J1939DiagnosticsResponse | null = null,
  error: LogAnalysisErrorInfo | null = null,
  file = ''
): J1939AnalysisSession =>
  createLogAnalysisSession({
    file,
    result,
    error,
    analyzed: result && { filename: result.summary.filename, channel: result.summary.channel_filter },
    unit: '',
  });

interface J1939DiagnosticsPanelProps {
  channels?: Record<string, ChannelConfig>;
  /** Kept by the owner so that a visit to another tab does not discard the analysis. */
  session?: J1939AnalysisSession;
  /** Opens a recording at an absolute log time. */
  onOpenMoment?: (filename: string, timestamp: number) => void;
  initialFiles?: LogFileMetadata[];
  initialResult?: J1939DiagnosticsResponse | null;
  initialError?: LogAnalysisErrorInfo | null;
}

const IdentityCell: React.FC<{ identity: J1939Identity; children?: React.ReactNode }> = ({
  identity,
  children,
}) => (
  <td>
    <span className={identity.known ? undefined : 'j1939-unknown'}>{identity.label}</span>
    {identity.detail && <div className="j1939-sub j1939-identity-detail">{identity.detail}</div>}
    {children}
  </td>
);

export const J1939DiagnosticsPanel: React.FC<J1939DiagnosticsPanelProps> = ({
  channels = {},
  session: ownedSession,
  onOpenMoment,
  initialFiles,
  initialResult = null,
  initialError = null,
}) => {
  const [logFiles, setLogFiles] = useState<LogFileMetadata[]>(initialFiles ?? []);
  const [filesLoaded, setFilesLoaded] = useState<boolean>(Boolean(initialFiles));
  const [loadingFiles, setLoadingFiles] = useState<boolean>(false);
  const [filesError, setFilesError] = useState<LogAnalysisErrorInfo | null>(null);
  const [localSession] = useState(() =>
    createJ1939AnalysisSession(initialResult, initialError, initialFiles?.[0]?.filename)
  );
  const session = ownedSession ?? localSession;
  const state = useSyncExternalStore(session.subscribe, session.get, session.get);
  const { file: selectedFile, channel: channelFilter, result, error, unit: selectedUnit } = state;
  const analyzing = state.running !== null;
  const setSelectedUnit = (unit: string) => session.update({ unit });

  const availableChannels = useMemo(() => {
    const names = new Set([...Object.keys(channels), ...(result?.summary.channels_seen ?? [])]);
    if (channelFilter) names.add(channelFilter);
    return [...names].sort();
  }, [channels, result, channelFilter]);

  const refreshFiles = useCallback(async () => {
    setLoadingFiles(true);
    try {
      const files = await api.listLogFiles();
      setLogFiles(files);
      setFilesLoaded(true);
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
    if (!initialFiles) void refreshFiles();
  }, [initialFiles, refreshFiles]);

  const handleAnalyze = () => {
    setFilesError(null);
    void session.run((scope) => api.analyzeJ1939Log(scope), { unit: '' });
  };

  const notices = useMemo(() => (result ? buildJ1939Notices(result) : []), [result]);
  const inUnit = (item: { channel: string; source_address: number }) =>
    !selectedUnit || unitKey(item) === selectedUnit;
  const faults = (result?.faults ?? []).filter(inUnit);
  const timeline = (result?.timeline ?? []).filter(inUnit);
  const lanes = useMemo(
    () => buildTimelineLanes(result?.timeline ?? [], result?.summary.duration_s ?? 0),
    [result]
  );

  const summary = result?.summary;
  const reading = summary?.reading;
  const wrongTimes = Boolean(reading?.relative_times);
  const units = result?.control_units ?? [];
  const unitName = units.find((u) => unitKey(u) === selectedUnit);
  const shownUnits = units.filter(inUnit);
  const faultsLeftOut = shownUnits.some((u) => u.dm1_faults_left_out || u.dm2_faults_left_out);
  const scope = unitName ? ` · ${unitName.channel} ${unitName.sa_hex}` : '';
  const dm1Faults = (result?.faults ?? []).filter((f) => f.dm_type === 'DM1');
  const dm1Total = useMemo(() => (result ? describeDm1Total(result) : null), [result]);
  const clearedCount = dm1Faults.filter((f) => f.state === 'cleared').length;

  /** A log time. It opens that moment in Recording Review when the owner supports it. */
  const moment = (relS: number | null, timestamp: number | null, what: string) => {
    const text = formatJ1939Time(relS);
    if (!onOpenMoment || !summary || wrongTimes || timestamp === null) return text;
    return (
      <button
        type="button"
        className="j1939-moment"
        aria-label={`Open ${what}, ${text}, in Recording Review`}
        title="Open this moment in Recording Review"
        onClick={() => onOpenMoment(summary.filename, timestamp)}
      >
        {text}
      </button>
    );
  };

  return (
    <div className="traffic-analysis j1939-diagnostics" role="region" aria-label="J1939 Faults and Network">
      <section className="panel" aria-label="J1939 Analysis Controls">
        <div className="panel-header">
          <div className="panel-title-group">
            <h3 className="panel-title">J1939 Faults &amp; Network</h3>
            <span className="badge badge-teal">Read-Only · Local Logs</span>
          </div>
          <div className="panel-toolbar">
            <button
              id="btn-j1939-refresh-files"
              type="button"
              className="btn btn-xs"
              disabled={loadingFiles}
              onClick={() => void refreshFiles()}
            >
              ↻ Files ({logFiles.length})
            </button>
          </div>
        </div>
        <div className="traffic-controls-grid">
          <div className="form-field" style={{ margin: 0 }}>
            <label htmlFor="sel-j1939-log-file">Recorded Log File</label>
            <select
              id="sel-j1939-log-file"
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
            <label htmlFor="sel-j1939-channel">Channel Filter</label>
            <select
              id="sel-j1939-channel"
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
          <div style={{ display: 'flex', alignItems: 'flex-end' }}>
            <button
              id="btn-run-j1939-analysis"
              type="button"
              className="btn btn-xs btn-primary"
              style={{ width: '100%' }}
              disabled={analyzing || !selectedFile}
              onClick={handleAnalyze}
            >
              {analyzing ? 'Analyzing…' : 'Analyze J1939'}
            </button>
          </div>
        </div>
      </section>

      {filesLoaded && logFiles.length === 0 && !filesError && !analyzing && !error && !result && (
        <div id="j1939-empty-logs" className="notice-banner notice-banner-warn text-xs">
          <strong>No recordings yet.</strong> Record a session in Transmit &amp; Logging, or import a
          log file ({LOG_FORMAT_LIST}) in Recording Review.
        </div>
      )}

      {logFiles.length > 0 && !error && !result && !analyzing && (
        <div id="j1939-prompt" className="notice-banner text-xs">
          Select a recording and choose Analyze J1939 to list its control units, faults and address
          claims.
        </div>
      )}

      {filesError && <LogAnalysisErrorBanner id="j1939-files-error-banner" error={filesError} />}

      <AnalysisScopeInfo idPrefix="j1939" state={state} />

      {error && <LogAnalysisErrorBanner id="j1939-error-banner" error={error} />}

      {reading && (
        <RelativeTimesBanner idPrefix="j1939" reading={reading}>
          The times of faults and address claims are wrong. Timeouts of multi-packet messages use them, so
          a message can be joined wrongly or missed, and with it a fault. Do not trust a “cleared” time.
        </RelativeTimesBanner>
      )}

      {summary?.truncated && (
        <div id="j1939-truncation-banner" className="notice-banner notice-banner-warn text-xs">
          <strong>The result for “{summary.filename}” is not complete.</strong>{' '}
          {summary.truncation_reason || 'A resource limit was reached.'}
        </div>
      )}

      <RecordingSourceInfo id="j1939-source-info" reading={reading} />

      <div role="status" className="j1939-notices">
        {notices.map((n) => (
          <div
            key={n.id}
            id={`j1939-${n.id}`}
            className={`notice-banner text-xs ${n.tone === 'warn' ? 'notice-banner-warn' : ''}`}
          >
            <strong>{n.title}</strong> {n.detail}
          </div>
        ))}
      </div>

      {summary && reading && summary.j1939_frames > 0 && (
        <>
          <div className="pulse-kpi-grid">
            <div className="pulse-kpi-card">
              <span className="pulse-kpi-label">Control Units</span>
              <div className="pulse-kpi-value-row">
                <span className="pulse-kpi-value">{summary.control_unit_count}</span>
                <span className="text-muted-xs mono">
                  {units.filter((u) => u.identity_known).length} with identity
                </span>
              </div>
            </div>
            <div className="pulse-kpi-card">
              <span className="pulse-kpi-label">DM1 Faults</span>
              <div className="pulse-kpi-value-row">
                <span className="pulse-kpi-value">
                  {dm1Total ?? '—'}
                </span>
                <span className="text-muted-xs mono">
                  {dm1Total === null ? 'not known' : `${clearedCount} seen to clear`}
                </span>
              </div>
            </div>
            <div className="pulse-kpi-card">
              <span className="pulse-kpi-label">DM1 / DM2 Messages</span>
              <div className="pulse-kpi-value-row">
                <span className="pulse-kpi-value">
                  {summary.dm1_message_count.toLocaleString()} /{' '}
                  {summary.dm2_message_count.toLocaleString()}
                </span>
                <span className="text-muted-xs mono">{summary.malformed_message_count} unreadable</span>
              </div>
            </div>
            <div className="pulse-kpi-card">
              <span className="pulse-kpi-label">J1939 Frames</span>
              <div className="pulse-kpi-value-row">
                <span className="pulse-kpi-value">{summary.j1939_frames.toLocaleString()}</span>
                <span className="text-muted-xs mono">
                  of {summary.total_frames.toLocaleString()} · {formatJ1939Time(summary.duration_s)}
                  <WrongTimeMark reading={reading} />
                </span>
              </div>
            </div>
          </div>

          <section className="panel" aria-label="Control Units">
            <div className="panel-header">
              <div className="panel-title-group">
                <h3 className="panel-title">Control Units · {units.length}</h3>
                <span className="text-muted-xs">Select an address to filter faults and timeline</span>
              </div>
              <div className="panel-toolbar">
                <button
                  id="btn-j1939-all-units"
                  type="button"
                  className="btn btn-xs"
                  disabled={!selectedUnit}
                  onClick={() => setSelectedUnit('')}
                >
                  Show all units
                </button>
              </div>
            </div>
            <div className="stats-scroll" tabIndex={0} role="region" aria-label="Control unit table">
              <table id="j1939-units" aria-label="Control units">
                <thead>
                  <tr>
                    <th>Address</th>
                    <th>Identity (NAME)</th>
                    <th>DM1 Faults</th>
                    <th className="num">DM2 Faults</th>
                    <th>Seen<WrongTimeMark reading={reading} /></th>
                    <th className="num">Frames</th>
                  </tr>
                </thead>
                <tbody>
                  {units.map((u) => {
                    const key = unitKey(u);
                    return (
                      <tr key={key} className={key === selectedUnit ? 'is-selected' : undefined}>
                        <td>
                          <button
                            type="button"
                            className="j1939-unit-btn"
                            aria-pressed={key === selectedUnit}
                            aria-label={`Filter by control unit ${u.sa_hex} on ${u.channel}`}
                            onClick={() => setSelectedUnit(key === selectedUnit ? '' : key)}
                          >
                            {u.sa_hex}
                          </button>{' '}
                          <span className="text-muted-xs">{u.channel}</span>
                        </td>
                        <IdentityCell identity={describeUnitIdentity(u, summary)}>
                          <div className="j1939-badges">
                            {u.has_address_conflict && (
                              <span className="badge badge-coral">Address conflict</span>
                            )}
                            {u.cannot_claim && <span className="badge badge-coral">Cannot claim</span>}
                            {u.malformed_messages > 0 && (
                              <span className="badge badge-amber">{u.malformed_messages} unreadable</span>
                            )}
                            {u.incomplete_transfers > 0 && (
                              <span className="badge badge-amber">{u.incomplete_transfers} incomplete</span>
                            )}
                            {u.data_packets_without_transfer > 0 && (
                              <span
                                className="badge badge-amber"
                                title="Data packets that belong to no open multi-packet message"
                              >
                                {plural(u.data_packets_without_transfer, 'stray packet')}
                              </span>
                            )}
                          </div>
                        </IdentityCell>
                        <td className={u.valid_dm1_count > 0 ? undefined : 'j1939-unknown'}>
                          <div className="j1939-unit-dm1">{describeUnitDm1(u, summary)}</div>
                        </td>
                        <td className="num">{describeUnitDm2(u, summary)}</td>
                        <td>
                          {formatJ1939Time(u.first_rel_s)} – {formatJ1939Time(u.last_rel_s)}
                        </td>
                        <td className="num">{u.frame_count.toLocaleString()}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <section className="panel" aria-label="Faults">
            <div className="panel-header">
              <div className="panel-title-group">
                <h3 className="panel-title">
                  Faults · {faults.length}
                  {scope}
                </h3>
                {onOpenMoment && !wrongTimes && (
                  <span className="text-muted-xs">Select a fault or a time to open it in Recording Review</span>
                )}
              </div>
            </div>
            <div className="stats-scroll" tabIndex={0} role="region" aria-label="Fault table">
              {faults.length === 0 ? (
                <p>
                  No faults listed{selectedUnit ? ' for this control unit' : ''} {describeReadScope(summary)}.
                  {faultsLeftOut && ' Faults were reported, but the fault limit was reached.'}
                </p>
              ) : (
                <table id="j1939-faults" aria-label="Faults">
                  <thead>
                    <tr>
                      <th>Fault</th>
                      <th>Control Unit</th>
                      <th>Identity (NAME)</th>
                      <th>First Seen<WrongTimeMark reading={reading} /></th>
                      <th>State<WrongTimeMark reading={reading} /></th>
                      <th className="num">Count</th>
                      <th>Lamps of the Message</th>
                    </tr>
                  </thead>
                  <tbody>
                    {faults.map((f, idx) => {
                      const state = describeFaultState(f, wrongTimes);
                      const label = formatDtc(f);
                      const note = describeDtc(f);
                      return (
                        <tr key={idx}>
                          <td>
                            {onOpenMoment && !wrongTimes ? (
                              <button
                                type="button"
                                className="j1939-moment j1939-fault-btn"
                                title="Open the first occurrence in Recording Review"
                                aria-label={`Open first occurrence of ${label} from ${f.sa_hex} on ${f.channel} in Recording Review`}
                                onClick={() => onOpenMoment(summary.filename, f.first_seen)}
                              >
                                {label}
                              </button>
                            ) : (
                              <strong>{label}</strong>
                            )}{' '}
                            <span className={`badge ${f.dm_type === 'DM1' ? 'badge-amber' : ''}`}>
                              {f.dm_type}
                            </span>
                            {note && <div className="j1939-sub">{note}</div>}
                          </td>
                          <td>
                            {f.sa_hex} <span className="text-muted-xs">{f.channel}</span>
                          </td>
                          <IdentityCell identity={describeFaultIdentity(f, units, summary)} />
                          <td>{moment(f.first_rel_s, f.first_seen, `first occurrence of ${label}`)}</td>
                          <td className={wrongTimes ? 'j1939-wrong-time' : undefined}>
                            {state.label}{' '}
                            {moment(
                              state.timeS,
                              f.state === 'cleared' ? f.cleared_at : f.last_seen,
                              `${state.label.toLowerCase()} for ${label}`
                            )}
                          </td>
                          <td className="num">{f.occurrence_count ?? '—'}</td>
                          <td>{describeLamps(f.lamps)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </section>

          <section className="panel" aria-label="Fault and Address Timeline">
            <div className="panel-header">
              <div className="panel-title-group">
                <h3 className="panel-title">
                  Timeline · {timeline.length}
                  {scope}
                </h3>
              </div>
              {!wrongTimes && (
                <div className="pulse-legend" aria-hidden="true">
                  {(
                    [
                      ['last_seen', 'Fault, last seen'],
                      ['cleared', 'Fault, cleared'],
                      ['dm2', 'DM2'],
                      ['address', 'Address'],
                      ['problem', 'Conflict'],
                    ] as const
                  ).map(([type, text]) => (
                    <span key={type} className="pulse-legend-item">
                      <span className={`j1939-key j1939-mark-${type}`} />
                      {text}
                    </span>
                  ))}
                </div>
              )}
            </div>
            {summary.channel_filter && (
              <p id="j1939-time-note" className="stats-footnote">
                Times start at the first frame on {summary.channel_filter}. Recording Review counts
                from the first frame of the whole file.
              </p>
            )}
            {timeline.length > 0 && !wrongTimes && (
              // The table below holds the same events as text.
              <div className="j1939-lanes" aria-hidden="true">
                {lanes
                  .filter((lane) => !selectedUnit || lane.key === selectedUnit)
                  .map((lane) => (
                    <div key={lane.key} className="j1939-lane">
                      <span className="j1939-lane-label">{lane.label}</span>
                      <span className="j1939-lane-track">
                        {lane.marks.map((m, idx) => (
                          <span
                            key={idx}
                            className={`j1939-mark j1939-mark-${m.type}`}
                            style={{ left: `${m.leftPct}%`, width: m.widthPct ? `${m.widthPct}%` : undefined }}
                          />
                        ))}
                      </span>
                    </div>
                  ))}
                <div className="j1939-lane">
                  <span className="j1939-lane-label" />
                  <span className="j1939-lane-axis">
                    <span>{formatJ1939Time(0)}</span>
                    <span>{formatJ1939Time(summary.duration_s)}</span>
                  </span>
                </div>
              </div>
            )}
            <div className="stats-scroll" tabIndex={0} role="region" aria-label="Timeline table">
              {timeline.length === 0 ? (
                <p>
                  No fault or address claim events listed{selectedUnit ? ' for this control unit' : ''}{' '}
                  {describeReadScope(summary)}.
                  {shownUnits.some(hasTimelineEvents) &&
                    ' Events were left out, because the timeline limit was reached.'}
                  {faultsLeftOut && ' Faults were reported, but the fault limit was reached.'}
                </p>
              ) : (
                <table id="j1939-timeline" aria-label="Timeline">
                  <thead>
                    <tr>
                      <th>Time<WrongTimeMark reading={reading} /></th>
                      <th>Control Unit</th>
                      <th>Event</th>
                      <th>Details</th>
                      <th>Identity (NAME)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {timeline.map((ev, idx) => {
                      const text = describeTimelineEvent(ev, wrongTimes);
                      const nameHex = 'name_hex' in ev ? ev.name_hex : ev.first_seen_name_hex;
                      return (
                        <tr key={idx}>
                          <td>{moment(ev.start_rel_s, ev.start_time, text.title)}</td>
                          <td>
                            {ev.sa_hex} <span className="text-muted-xs">{ev.channel}</span>
                          </td>
                          <td>{text.title}</td>
                          <td>{text.detail}</td>
                          <td className={nameHex ? undefined : 'j1939-unknown'}>
                            {nameHex ?? 'Identity unknown'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </section>
        </>
      )}
    </div>
  );
};
