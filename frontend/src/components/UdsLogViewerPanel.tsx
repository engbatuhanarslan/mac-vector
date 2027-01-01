import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import type {
  ChannelConfig,
  LogFileMetadata,
  UdsLogInspectResponse,
  UdsRecordStatus,
} from '../types';
import { LOG_FORMAT_LIST, LOG_SELECT_PROMPT } from '../utils/logImport';
import { describeLostData } from '../utils/logReadScope';
import { RecordingSourceInfo } from './RecordingReadNotices';
import {
  filterUdsRecords,
  formatIsoTpBadge,
  formatUdsStatusLabel,
  formatUdsTimestamp,
  getUdsStatusBadgeClass,
  validateUdsInspectForm,
} from '../utils/udsLogViewer';

interface UdsLogViewerPanelProps {
  channels?: Record<string, ChannelConfig>;
  initialFilename?: string | null;
  initialFiles?: LogFileMetadata[];
  initialResult?: UdsLogInspectResponse | null;
}

export const UdsLogViewerPanel: React.FC<UdsLogViewerPanelProps> = ({
  channels = {},
  initialFilename = null,
  initialFiles,
  initialResult = null,
}) => {
  const [logFiles, setLogFiles] = useState<LogFileMetadata[]>(initialFiles ?? []);
  const [selectedFile, setSelectedFile] = useState<string>(
    initialFilename || initialFiles?.[0]?.filename || ''
  );
  const [channel, setChannel] = useState<string>(() => Object.keys(channels)[0] || 'CAN1');
  const [isExtended, setIsExtended] = useState<boolean>(false);
  const [requestIdText, setRequestIdText] = useState<string>('0x7E0');
  const [responseIdText, setResponseIdText] = useState<string>('0x7E8');
  const [loadingFiles, setLoadingFiles] = useState<boolean>(false);
  const [inspecting, setInspecting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<UdsLogInspectResponse | null>(initialResult);

  // Table view filters
  const [query, setQuery] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<'all' | UdsRecordStatus>('all');
  const [roleFilter, setRoleFilter] = useState<'all' | 'request' | 'response'>('all');
  const [timeMode, setTimeMode] = useState<'rel' | 'abs'>('rel');

  const channelSuggestions = useMemo(() => {
    const keys = Object.keys(channels);
    const merged = new Set<string>(keys.length > 0 ? keys : ['CAN1', 'CAN2']);
    if (channel.trim()) merged.add(channel.trim());
    return Array.from(merged);
  }, [channels, channel]);

  useEffect(() => {
    if (initialFilename) {
      setSelectedFile(initialFilename);
    }
  }, [initialFilename]);

  const refreshFiles = useCallback(async () => {
    setLoadingFiles(true);
    try {
      const files = await api.listLogFiles();
      setLogFiles(files);
      setSelectedFile((prev) => {
        if (prev && files.some((f) => f.filename === prev)) return prev;
        return files[0]?.filename || '';
      });
    } catch (err) {
      setError(
        `Could not load recorded log files: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setLoadingFiles(false);
    }
  }, []);

  useEffect(() => {
    if (!initialFiles) {
      void refreshFiles();
    }
  }, [initialFiles, refreshFiles]);

  const handleFormatChange = (nextExtended: boolean) => {
    setIsExtended(nextExtended);
    // Keep user-entered custom values if they modified them, or switch defaults cleanly
    if (nextExtended && requestIdText.trim().toUpperCase() === '0X7E0' && responseIdText.trim().toUpperCase() === '0X7E8') {
      setRequestIdText('0x18DA10F1');
      setResponseIdText('0x18DAF110');
    } else if (
      !nextExtended &&
      requestIdText.trim().toUpperCase() === '0X18DA10F1' &&
      responseIdText.trim().toUpperCase() === '0X18DAF110'
    ) {
      setRequestIdText('0x7E0');
      setResponseIdText('0x7E8');
    }
  };

  const handleInspect = async () => {
    const check = validateUdsInspectForm({
      filename: selectedFile,
      channel,
      requestIdText,
      responseIdText,
      isExtended,
    });
    if (!check.valid || check.requestId === null || check.responseId === null) {
      setError(check.error || 'Invalid UDS inspection parameters.');
      return;
    }

    setInspecting(true);
    setError(null);
    try {
      const res = await api.inspectUdsLog({
        filename: selectedFile,
        channel: check.channel,
        request_id: check.requestId,
        response_id: check.responseId,
        is_extended: isExtended,
      });
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setInspecting(false);
    }
  };

  const filteredRecords = useMemo(
    () =>
      filterUdsRecords(result?.records ?? [], {
        query,
        status: statusFilter,
        role: roleFilter,
      }),
    [result, query, statusFilter, roleFilter]
  );

  const lostData = result?.reading ? describeLostData({ reading: result.reading }) : '';

  return (
    <div
      role="region"
      aria-label="Passive UDS Log Viewer"
      style={{
        background: 'var(--bg-canvas)',
        border: '1px solid var(--border-subtle)',
        borderRadius: 'var(--radius-sm)',
        padding: '10px',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
      }}
    >
      {/* Header */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <h3 className="section-heading">Passive UDS Log Viewer (ISO-TP Classic CAN)</h3>
          <span className="badge badge-teal">Read-Only · Offline Log Only</span>
        </div>
        <button
          id="btn-uds-refresh-files"
          type="button"
          className="btn btn-xs"
          disabled={loadingFiles}
          onClick={() => void refreshFiles()}
          title="Refresh recorded log files"
        >
          ↻ Files ({logFiles.length})
        </button>
      </div>

      {/* Explicit user parameters to avoid false detection */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))',
          gap: '8px',
          alignItems: 'end',
          background: 'var(--bg-panel)',
          border: '1px solid var(--border-subtle)',
          borderRadius: 'var(--radius-xs)',
          padding: '8px',
        }}
      >
        <div className="form-field" style={{ margin: 0 }}>
          <label htmlFor="sel-uds-log-file">Recorded Log File</label>
          <select
            id="sel-uds-log-file"
            className="select select-xs mono"
            value={selectedFile}
            onChange={(e) => setSelectedFile(e.target.value)}
          >
            <option value="">{LOG_SELECT_PROMPT}</option>
            {logFiles.map((f) => (
              <option key={f.filename} value={f.filename}>
                {f.filename} ({f.format.toUpperCase()})
              </option>
            ))}
          </select>
        </div>

        <div className="form-field" style={{ margin: 0 }}>
          <label htmlFor="inp-uds-channel">Channel</label>
          <input
            id="inp-uds-channel"
            list="uds-channel-suggestions"
            className="input input-xs mono"
            value={channel}
            placeholder="CAN1"
            onChange={(e) => setChannel(e.target.value)}
          />
          <datalist id="uds-channel-suggestions">
            {channelSuggestions.map((ch) => (
              <option key={ch} value={ch} />
            ))}
          </datalist>
        </div>

        <div className="form-field" style={{ margin: 0 }}>
          <label htmlFor="sel-uds-id-format">CAN ID Format</label>
          <select
            id="sel-uds-id-format"
            className="select select-xs"
            value={isExtended ? 'extended' : 'standard'}
            onChange={(e) => handleFormatChange(e.target.value === 'extended')}
          >
            <option value="standard">Standard 11-bit (Classic)</option>
            <option value="extended">Extended 29-bit (Classic)</option>
          </select>
        </div>

        <div className="form-field" style={{ margin: 0 }}>
          <label htmlFor="inp-uds-req-id">Request CAN ID</label>
          <input
            id="inp-uds-req-id"
            className="input input-xs mono"
            value={requestIdText}
            placeholder={isExtended ? '0x18DA10F1' : '0x7E0'}
            onChange={(e) => setRequestIdText(e.target.value)}
          />
        </div>

        <div className="form-field" style={{ margin: 0 }}>
          <label htmlFor="inp-uds-res-id">Response CAN ID</label>
          <input
            id="inp-uds-res-id"
            className="input input-xs mono"
            value={responseIdText}
            placeholder={isExtended ? '0x18DAF110' : '0x7E8'}
            onChange={(e) => setResponseIdText(e.target.value)}
          />
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <button
            id="btn-run-uds-inspect"
            type="button"
            className="btn btn-xs btn-primary"
            style={{ width: '100%' }}
            disabled={inspecting || !selectedFile}
            onClick={() => void handleInspect()}
          >
            {inspecting ? 'Decoding…' : 'Decode UDS Log'}
          </button>
        </div>
      </div>

      {/* Empty log directory notice */}
      {logFiles.length === 0 && !error && !result && (
        <div className="notice-banner notice-banner-warn text-xs">
          No recorded local log files ({LOG_FORMAT_LIST}) are available yet. Record a session in
          Transmit &amp; Logging first to inspect UDS diagnostic traffic offline.
        </div>
      )}

      {/* Validation / API error */}
      {error && (
        <div id="uds-error-banner" className="notice-banner notice-banner-error text-xs">
          {error}
        </div>
      )}

      {/* Truncation notice */}
      {result?.truncated && (
        <div id="uds-truncation-banner" className="notice-banner notice-banner-warn text-xs">
          {lostData ? (
            <>
              The result is not complete: <strong>{result.truncation_reason}</strong>
            </>
          ) : (
            <>
              Output truncated for bounded analysis:{' '}
              <strong>{result.truncation_reason || 'Limit reached.'}</strong>{' '}
              (Limit: {result.limits.max_frames.toLocaleString()} frames /{' '}
              {result.limits.max_records.toLocaleString()} records)
            </>
          )}
        </div>
      )}

      <RecordingSourceInfo id="uds-source-info" reading={result?.reading} />

      {/* Summary & Filters */}
      {result && (
        <>
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: '6px',
              alignItems: 'center',
              justifyContent: 'space-between',
            }}
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' }}>
              <span className="badge mono">
                {result.channel} · {result.request_id_hex} ↔ {result.response_id_hex}
              </span>
              <span className="badge mono">
                Scanned: {result.summary.scanned_frames.toLocaleString()}
              </span>
              <span className="badge mono">
                Matched: {result.summary.matched_frames.toLocaleString()}
              </span>
              {result.summary.flow_control_frames > 0 && (
                <span className="badge mono">FC: {result.summary.flow_control_frames}</span>
              )}
              <span className="badge badge-emerald mono">
                Decoded: {result.summary.decoded_count}
              </span>
              {result.summary.negative_response_count > 0 && (
                <span className="badge badge-coral mono">
                  NRC: {result.summary.negative_response_count}
                </span>
              )}
              {result.summary.unsupported_count > 0 && (
                <span className="badge mono">
                  Unsupported: {result.summary.unsupported_count}
                </span>
              )}
              {result.summary.malformed_count + result.summary.incomplete_count > 0 && (
                <span className="badge badge-amber mono">
                  Issues: {result.summary.malformed_count + result.summary.incomplete_count}
                </span>
              )}
              {result.summary.skipped_non_classic_frames > 0 && (
                <span className="badge mono" title="CAN FD or >8 byte frames skipped by classic CAN ISO-TP viewer">
                  Skipped FD: {result.summary.skipped_non_classic_frames}
                </span>
              )}
            </div>

            <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                id="inp-uds-filter-query"
                type="text"
                className="input input-xs"
                style={{ width: '170px' }}
                placeholder="Filter service, DID, NRC, hex…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <select
                id="sel-uds-filter-status"
                aria-label="Filter by status"
                className="select select-xs"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as 'all' | UdsRecordStatus)}
              >
                <option value="all">All Statuses</option>
                <option value="decoded">Decoded</option>
                <option value="negative_response">Negative Resp</option>
                <option value="unsupported">Unsupported</option>
                <option value="malformed">Malformed</option>
                <option value="incomplete">Incomplete</option>
              </select>
              <select
                id="sel-uds-filter-role"
                aria-label="Filter by direction role"
                className="select select-xs"
                value={roleFilter}
                onChange={(e) => setRoleFilter(e.target.value as 'all' | 'request' | 'response')}
              >
                <option value="all">Req &amp; Resp</option>
                <option value="request">Requests Only</option>
                <option value="response">Responses Only</option>
              </select>
              <button
                id="btn-uds-time-mode"
                type="button"
                className="btn btn-xs mono"
                onClick={() => setTimeMode((m) => (m === 'rel' ? 'abs' : 'rel'))}
                title="Toggle relative vs absolute log timestamp"
              >
                {timeMode === 'rel' ? 'Time: Rel' : 'Time: Abs'}
              </button>
            </div>
          </div>

          {/* Empty results state */}
          {result.records.length === 0 ? (
            <div
              id="uds-empty-results"
              style={{
                padding: '18px',
                textAlign: 'center',
                color: 'var(--text-muted)',
                background: 'var(--bg-panel)',
                border: '1px solid var(--border-subtle)',
                borderRadius: 'var(--radius-xs)',
                fontSize: 'var(--text-xs)',
              }}
            >
              No classic CAN UDS records matched <strong className="mono">{result.channel}</strong>{' '}
              with Request <strong className="mono">{result.request_id_hex}</strong> and Response{' '}
              <strong className="mono">{result.response_id_hex}</strong> ({result.is_extended ? '29-bit' : '11-bit'}).
              Scanned {result.summary.scanned_frames.toLocaleString()} frame(s).
              {lostData && ' Frames are missing in this recording, so there may have been UDS messages.'}
            </div>
          ) : filteredRecords.length === 0 ? (
            <div
              style={{
                padding: '14px',
                textAlign: 'center',
                color: 'var(--text-muted)',
                background: 'var(--bg-panel)',
                border: '1px solid var(--border-subtle)',
                borderRadius: 'var(--radius-xs)',
                fontSize: 'var(--text-xs)',
              }}
            >
              No decoded records match the current filter ({result.records.length} total record
              {result.records.length === 1 ? '' : 's'}).
            </div>
          ) : (
            <div
              style={{
                maxHeight: '280px',
                overflowY: 'auto',
                border: '1px solid var(--border-subtle)',
                borderRadius: 'var(--radius-xs)',
                background: 'var(--bg-panel)',
              }}
            >
              <table className="data-table" aria-label="Decoded UDS Log Records">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Time</th>
                    <th>Role / Dir</th>
                    <th>CAN ID</th>
                    <th>ISO-TP</th>
                    <th>Status</th>
                    <th>Service / DID / NRC</th>
                    <th>Payload (Hex)</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredRecords.map((rec) => (
                    <tr key={rec.index}>
                      <td className="mono text-muted-xs">{rec.index}</td>
                      <td className="mono">
                        {formatUdsTimestamp(rec.timestamp, rec.relative_time, timeMode)}
                      </td>
                      <td>
                        <span className={`badge mono ${rec.role === 'request' ? 'badge-teal' : ''}`}>
                          {rec.role === 'request' ? 'REQ' : 'RESP'} · {rec.direction}
                        </span>
                      </td>
                      <td className="mono">{rec.id_hex}</td>
                      <td>
                        <span className="badge mono">
                          {formatIsoTpBadge(rec.isotp_type, rec.frame_count)}
                        </span>
                      </td>
                      <td>
                        <span className={`badge ${getUdsStatusBadgeClass(rec.status)}`}>
                          {formatUdsStatusLabel(rec.status)}
                        </span>
                      </td>
                      <td>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                          <span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>
                            {rec.summary}
                          </span>
                          <span className="mono text-muted-xs">
                            {rec.service_hex ? `SID ${rec.service_hex}` : 'No SID'}
                            {rec.did_hex ? ` · DID ${rec.did_hex}` : ''}
                            {rec.nrc_hex ? ` · NRC ${rec.nrc_hex}` : ''}
                          </span>
                          {rec.issue && (
                            <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--accent-amber)' }}>
                              {rec.issue}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="mono" style={{ maxWidth: '220px', wordBreak: 'break-all' }}>
                        {rec.payload_hex || '—'}
                        {rec.payload_truncated && (
                          <span className="text-muted-xs"> … ({rec.payload_length} B total)</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
};
