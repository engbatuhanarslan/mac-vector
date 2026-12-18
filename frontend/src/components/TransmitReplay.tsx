import React, { useEffect, useMemo, useState } from 'react';
import { api, getApiBase } from '../api/client';
import type {
  ChannelConfig,
  DbcDetail,
  EngineStatusSnapshot,
  TransmitJobInfo,
} from '../types';

interface TransmitReplayProps {
  channels: Record<string, ChannelConfig>;
  dbcDetails: Record<string, DbcDetail>;
  status: EngineStatusSnapshot;
  onStatusChange: () => Promise<void>;
}

export const TransmitReplay: React.FC<TransmitReplayProps> = ({
  channels,
  dbcDetails,
  status,
  onStatusChange,
}) => {
  const [txChannel, setTxChannel] = useState<string>('CAN1');
  const [txMode, setTxMode] = useState<'signals' | 'raw'>('signals');
  const [selectedDbcId, setSelectedDbcId] = useState<string>('dbc_powertrain_ev');
  const [selectedFrameId, setSelectedFrameId] = useState<number>(256);
  const [signalInputs, setSignalInputs] = useState<Record<string, number>>({});
  const [rawIdHex, setRawIdHex] = useState<string>('0x123');
  const [rawExtended, setRawExtended] = useState<boolean>(false);
  const [rawFd, setRawFd] = useState<boolean>(false);
  const [rawDataHex, setRawDataHex] = useState<string>('11 22 33 44 55 66 77 88');
  const [periodic, setPeriodic] = useState<boolean>(true);
  const [periodMs, setPeriodMs] = useState<number>(100);
  const [jobs, setJobs] = useState<TransmitJobInfo[]>([]);
  const [txNotice, setTxNotice] = useState<string>('');

  // Logging & Replay state
  const [logFormat, setLogFormat] = useState<'asc' | 'blf' | 'csv'>('asc');
  const [logFilename, setLogFilename] = useState<string>('');
  const [logFiles, setLogFiles] = useState<
    { filename: string; format: string; size_bytes: number; modified_at: number }[]
  >([]);
  const [replaySpeed, setReplaySpeed] = useState<number>(1.0);

  const currentDbc = dbcDetails[selectedDbcId] || Object.values(dbcDetails)[0];
  const selectedMsg = useMemo(() => {
    if (!currentDbc) return null;
    return (
      currentDbc.messages.find((m) => m.frame_id === selectedFrameId) || currentDbc.messages[0]
    );
  }, [currentDbc, selectedFrameId]);

  useEffect(() => {
    if (!selectedMsg) return;
    if (selectedMsg.frame_id !== selectedFrameId) {
      setSelectedFrameId(selectedMsg.frame_id);
    }
    const defaults: Record<string, number> = {};
    for (const sig of selectedMsg.signals) {
      defaults[sig.name] = sig.minimum !== null && sig.minimum > 0 ? sig.minimum : 0;
    }
    setSignalInputs(defaults);
  }, [selectedMsg, selectedFrameId]);

  const refreshJobsAndLogs = async () => {
    try {
      const [j, f] = await Promise.all([api.listTxJobs(), api.listLogFiles()]);
      setJobs(j);
      setLogFiles(f);
    } catch {
      // ignore transient startup
    }
  };

  useEffect(() => {
    refreshJobsAndLogs();
    const timer = window.setInterval(refreshJobsAndLogs, 1000);
    return () => window.clearInterval(timer);
  }, []);

  const handleTransmit = async (forceSingleShot?: boolean) => {
    const isPeriodic = forceSingleShot ? false : periodic;
    try {
      if (txMode === 'signals' && currentDbc && selectedMsg) {
        const res = await api.sendTransmit({
          channel: txChannel,
          arbitration_id: selectedMsg.frame_id,
          is_extended: selectedMsg.is_extended,
          is_fd: selectedMsg.is_fd,
          periodic: isPeriodic,
          period_ms: periodMs,
          mode: 'signals',
          dbc_id: currentDbc.dbc_id,
          signal_values: signalInputs,
        });
        setTxNotice(
          isPeriodic
            ? `Started periodic TX: ${selectedMsg.name} (${res.id_hex}) every ${periodMs} ms on ${txChannel}`
            : `Sent single-shot frame: ${selectedMsg.name} (${res.id_hex}) [${res.data_hex}]`
        );
      } else {
        const parsedId = rawIdHex.trim().toLowerCase().startsWith('0x')
          ? parseInt(rawIdHex.trim(), 16)
          : parseInt(rawIdHex.trim(), 10);
        const res = await api.sendTransmit({
          channel: txChannel,
          arbitration_id: Number.isNaN(parsedId) ? 0x123 : parsedId,
          is_extended: rawExtended,
          is_fd: rawFd,
          periodic: isPeriodic,
          period_ms: periodMs,
          mode: 'raw',
          data_hex: rawDataHex,
        });
        setTxNotice(
          isPeriodic
            ? `Started periodic raw TX ${res.id_hex} every ${periodMs} ms on ${txChannel}`
            : `Sent single-shot raw frame ${res.id_hex} [${res.data_hex}]`
        );
      }
      await refreshJobsAndLogs();
      await onStatusChange();
    } catch (err) {
      setTxNotice(`Transmit error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleStopJob = async (jobId: string) => {
    await api.stopTxJob(jobId);
    await refreshJobsAndLogs();
  };

  const handleStartLogging = async () => {
    await api.startLogging(logFormat, logFilename.trim() || undefined);
    await onStatusChange();
    await refreshJobsAndLogs();
  };

  const handleStopLogging = async () => {
    const res = await api.stopLogging();
    setTxNotice(`Saved log ${res.filename} (${res.frame_count} frames)`);
    await onStatusChange();
    await refreshJobsAndLogs();
  };

  const handleReplay = async (filename: string) => {
    await api.startReplay(filename, replaySpeed);
    setTxNotice(`Replaying ${filename} at ${replaySpeed}x speed into Trace & Graphics`);
    await onStatusChange();
  };

  return (
    <div className="split-grid" style={{ flex: 1 }}>
      {/* Left Pane: Interactive Generator (Transmit) */}
      <section className="panel" aria-label="Interactive CAN Transmit Generator">
        <div className="panel-header">
          <div className="panel-title-group">
            <h2 className="panel-title">Interactive Transmit Generator</h2>
            <span className="badge badge-amber">{jobs.length} cyclic jobs</span>
          </div>
          <div className="panel-toolbar">
            <button
              id="btn-tx-mode-signals"
              type="button"
              className={`btn btn-xs ${txMode === 'signals' ? 'btn-primary' : ''}`}
              onClick={() => setTxMode('signals')}
            >
              DBC Signals Mode
            </button>
            <button
              id="btn-tx-mode-raw"
              type="button"
              className={`btn btn-xs ${txMode === 'raw' ? 'btn-primary' : ''}`}
              onClick={() => setTxMode('raw')}
            >
              Raw Hex Mode
            </button>
          </div>
        </div>

        <div className="panel-body" style={{ padding: '12px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
          {txNotice && (
            <div
              role="status"
              style={{
                padding: '7px 10px',
                background: 'var(--accent-sky-dim)',
                color: 'var(--accent-sky)',
                border: '1px solid hsla(199, 88%, 54%, 0.35)',
                borderRadius: 'var(--radius-sm)',
                fontSize: '12px',
              }}
            >
              {txNotice}
            </div>
          )}

          <div className="form-grid">
            <div className="form-field">
              <label htmlFor="sel-tx-channel">Target Channel</label>
              <select
                id="sel-tx-channel"
                name="tx_channel"
                className="select mono"
                value={txChannel}
                onChange={(e) => setTxChannel(e.target.value)}
              >
                {Object.keys(channels).map((ch) => (
                  <option key={ch} value={ch}>
                    {ch}
                  </option>
                ))}
              </select>
            </div>

            <div className="form-field">
              <label htmlFor="inp-tx-period-ms">Cycle Period (ms)</label>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '12px' }}>
                  <input
                    id="chk-tx-periodic"
                    type="checkbox"
                    checked={periodic}
                    onChange={(e) => setPeriodic(e.target.checked)}
                  />
                  Cyclic
                </label>
                <input
                  id="inp-tx-period-ms"
                  name="tx_period_ms"
                  type="number"
                  min={10}
                  max={60000}
                  className="input mono"
                  style={{ flex: 1 }}
                  value={periodMs}
                  onChange={(e) => setPeriodMs(Number(e.target.value))}
                />
              </div>
            </div>
          </div>

          {txMode === 'signals' && currentDbc && (
            <>
              <div className="form-grid">
                <div className="form-field">
                  <label htmlFor="sel-tx-dbc">DBC Database</label>
                  <select
                    id="sel-tx-dbc"
                    name="tx_dbc"
                    className="select"
                    value={currentDbc.dbc_id}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setSelectedDbcId(nextId);
                      const nextDbc = dbcDetails[nextId];
                      if (nextDbc?.messages[0]) {
                        setSelectedFrameId(nextDbc.messages[0].frame_id);
                      }
                    }}
                  >
                    {Object.values(dbcDetails).map((d) => (
                      <option key={d.dbc_id} value={d.dbc_id}>
                        {d.filename}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="form-field">
                  <label htmlFor="sel-tx-message">DBC Message</label>
                  <select
                    id="sel-tx-message"
                    name="tx_message"
                    className="select mono"
                    value={selectedMsg?.frame_id || 0}
                    onChange={(e) => setSelectedFrameId(Number(e.target.value))}
                  >
                    {currentDbc.messages
                      .filter((m) => m.dlc <= 8)
                      .map((m) => (
                        <option key={m.frame_id} value={m.frame_id}>
                          {m.name} ({m.id_hex})
                        </option>
                      ))}
                  </select>
                </div>
              </div>

              {selectedMsg && (
                <div
                  style={{
                    background: 'var(--bg-canvas)',
                    border: '1px solid var(--border-subtle)',
                    borderRadius: 'var(--radius-sm)',
                    padding: '10px',
                    display: 'grid',
                    gridTemplateColumns: '1fr 1fr',
                    gap: '8px',
                  }}
                >
                  {selectedMsg.signals.map((sig) => (
                    <div key={sig.name} className="form-field">
                      <label htmlFor={`inp-tx-sig-${sig.name}`}>
                        {sig.name} {sig.unit ? `(${sig.unit})` : ''}
                      </label>
                      {sig.choices ? (
                        <select
                          id={`inp-tx-sig-${sig.name}`}
                          name={`tx_sig_${sig.name}`}
                          className="select"
                          value={signalInputs[sig.name] ?? 0}
                          onChange={(e) =>
                            setSignalInputs({ ...signalInputs, [sig.name]: Number(e.target.value) })
                          }
                        >
                          {Object.entries(sig.choices).map(([numVal, label]) => (
                            <option key={numVal} value={numVal}>
                              {numVal}: {label}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          id={`inp-tx-sig-${sig.name}`}
                          name={`tx_sig_${sig.name}`}
                          type="number"
                          step="any"
                          className="input mono"
                          value={signalInputs[sig.name] ?? 0}
                          onChange={(e) =>
                            setSignalInputs({ ...signalInputs, [sig.name]: Number(e.target.value) })
                          }
                        />
                      )}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {txMode === 'raw' && (
            <div className="form-grid">
              <div className="form-field">
                <label htmlFor="inp-tx-raw-id">CAN ID (Hex or Dec)</label>
                <input
                  id="inp-tx-raw-id"
                  name="tx_raw_id"
                  className="input mono"
                  value={rawIdHex}
                  onChange={(e) => setRawIdHex(e.target.value)}
                />
              </div>
              <div className="form-field">
                <label>Frame Flags</label>
                <div style={{ display: 'flex', gap: '12px', alignItems: 'center', height: '29px' }}>
                  <label style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
                    <input
                      id="chk-tx-ext"
                      type="checkbox"
                      checked={rawExtended}
                      onChange={(e) => setRawExtended(e.target.checked)}
                    />
                    29-bit Ext
                  </label>
                  <label style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
                    <input
                      id="chk-tx-fd"
                      type="checkbox"
                      checked={rawFd}
                      onChange={(e) => setRawFd(e.target.checked)}
                    />
                    CAN FD
                  </label>
                </div>
              </div>
              <div className="form-field full">
                <label htmlFor="inp-tx-raw-hex">Payload Bytes (Hex)</label>
                <input
                  id="inp-tx-raw-hex"
                  name="tx_raw_hex"
                  className="input mono"
                  value={rawDataHex}
                  onChange={(e) => setRawDataHex(e.target.value)}
                />
              </div>
            </div>
          )}

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button
              id="btn-tx-send-single"
              type="button"
              className="btn"
              onClick={() => handleTransmit(true)}
            >
              Send Single Shot
            </button>
            <button
              id="btn-tx-start-periodic"
              type="button"
              className="btn btn-primary"
              onClick={() => handleTransmit(false)}
            >
              {periodic ? `▶ Start Periodic TX (${periodMs} ms)` : 'Send Frame'}
            </button>
          </div>

          {/* Active Cyclic Jobs Table */}
          <div>
            <div style={{ fontSize: '11.5px', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '6px' }}>
              Active Periodic Transmit Jobs
            </div>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Ch</th>
                  <th>ID / Message</th>
                  <th>Period</th>
                  <th>Payload</th>
                  <th>Sent</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {jobs.length === 0 && (
                  <tr>
                    <td colSpan={6} style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '14px' }}>
                      No cyclic transmit jobs active.
                    </td>
                  </tr>
                )}
                {jobs.map((job) => (
                  <tr key={job.job_id}>
                    <td className="mono">{job.channel}</td>
                    <td className="mono">
                      <strong>{job.id_hex}</strong> {job.message_name ? `(${job.message_name})` : ''}
                    </td>
                    <td className="mono">{job.period_ms} ms</td>
                    <td className="mono">{job.data_hex}</td>
                    <td className="mono">{job.sent_count}</td>
                    <td>
                      <button
                        id={`btn-stop-tx-${job.job_id}`}
                        type="button"
                        className="btn btn-stop btn-xs"
                        onClick={() => handleStopJob(job.job_id)}
                      >
                        Stop
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* Right Pane: Bus Session Logging (.asc, .blf, .csv) & Offline Replay */}
      <section className="panel" aria-label="Bus Session Logging and Offline Replay">
        <div className="panel-header">
          <div className="panel-title-group">
            <h2 className="panel-title">Bus Logging (.asc / .blf / .csv) & Offline Replay</h2>
            {status.recording && <span className="badge badge-coral">RECORDING</span>}
          </div>
        </div>

        <div className="panel-body" style={{ padding: '12px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div
            style={{
              background: 'var(--bg-canvas)',
              border: '1px solid var(--border-subtle)',
              borderRadius: 'var(--radius-sm)',
              padding: '12px',
              display: 'flex',
              flexDirection: 'column',
              gap: '10px',
            }}
          >
            <strong style={{ fontSize: '12.5px' }}>Record Live Bus Traffic</strong>
            <div className="form-grid">
              <div className="form-field">
                <label htmlFor="sel-log-format">Automotive Log Format</label>
                <select
                  id="sel-log-format"
                  name="log_format"
                  className="select mono"
                  value={logFormat}
                  onChange={(e) => setLogFormat(e.target.value as 'asc' | 'blf' | 'csv')}
                >
                  <option value="asc">.asc — Vector ASCII Log Format</option>
                  <option value="blf">.blf — Vector Binary Logging Format</option>
                  <option value="csv">.csv — Comma-Separated Frame Log</option>
                </select>
              </div>
              <div className="form-field">
                <label htmlFor="inp-log-filename">Optional Filename</label>
                <input
                  id="inp-log-filename"
                  name="log_filename"
                  className="input mono"
                  placeholder={`capture_session.${logFormat}`}
                  value={logFilename}
                  onChange={(e) => setLogFilename(e.target.value)}
                />
              </div>
            </div>

            <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
              {!status.recording ? (
                <button
                  id="btn-start-logging"
                  type="button"
                  className="btn btn-start"
                  onClick={handleStartLogging}
                >
                  ● Start Recording (.{logFormat})
                </button>
              ) : (
                <button
                  id="btn-stop-logging"
                  type="button"
                  className="btn btn-stop"
                  onClick={handleStopLogging}
                >
                  ■ Stop Recording ({status.recording_frames ?? 0} frames)
                </button>
              )}
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong style={{ fontSize: '12.5px' }}>Recorded Log Files & Offline Replay</strong>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <label htmlFor="sel-replay-speed" style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>
                Replay Speed:
              </label>
              <select
                id="sel-replay-speed"
                name="replay_speed"
                className="select mono"
                value={replaySpeed}
                onChange={(e) => setReplaySpeed(Number(e.target.value))}
              >
                <option value={0.5}>0.5x</option>
                <option value={1.0}>1.0x</option>
                <option value={2.0}>2.0x</option>
                <option value={5.0}>5.0x</option>
              </select>
              {status.replaying && (
                <button
                  id="btn-stop-replay"
                  type="button"
                  className="btn btn-stop btn-xs"
                  onClick={async () => {
                    await api.stopReplay();
                    await onStatusChange();
                  }}
                >
                  Stop Replay
                </button>
              )}
            </div>
          </div>

          <table className="data-table">
            <thead>
              <tr>
                <th>Filename</th>
                <th>Format</th>
                <th>Size</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {logFiles.length === 0 && (
                <tr>
                  <td colSpan={4} style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '18px' }}>
                    No log files recorded yet. Start a measurement and click "Start Recording" above.
                  </td>
                </tr>
              )}
              {logFiles.map((f) => (
                <tr key={f.filename}>
                  <td className="mono">{f.filename}</td>
                  <td>
                    <span className="badge mono">{f.format.toUpperCase()}</span>
                  </td>
                  <td className="mono">{(f.size_bytes / 1024).toFixed(1)} KB</td>
                  <td style={{ display: 'flex', gap: '6px' }}>
                    <button
                      id={`btn-replay-${f.filename}`}
                      type="button"
                      className="btn btn-primary btn-xs"
                      onClick={() => handleReplay(f.filename)}
                    >
                      ▶ Replay Offline
                    </button>
                    <a
                      className="btn btn-xs"
                      href={`${getApiBase()}/api/logging/download/${encodeURIComponent(f.filename)}`}
                      download={f.filename}
                      style={{ textDecoration: 'none' }}
                    >
                      Download
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};
