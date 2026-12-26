import React, { useEffect, useMemo, useState } from 'react';
import { api, getApiBase } from '../api/client';
import type {
  ChannelConfig,
  DbcDetail,
  EngineStatusSnapshot,
  TransmitJobInfo,
} from '../types';
import {
  describeBusWarningOrTxError,
  formatJobDiagReason,
  getChannelTxCounters,
  getInterfaceModeLabel,
  getInterfaceShortBadge,
  getJobTxCounters,
  isPhysicalHardwareInterface,
  summarizeChannelConnection,
} from '../utils/hardwareDiagnostics';

interface TransmitReplayProps {
  channels: Record<string, ChannelConfig>;
  dbcDetails: Record<string, DbcDetail>;
  status: EngineStatusSnapshot;
  onStatusChange: () => Promise<void>;
  onOpenBusConfig?: () => void;
}

interface ParsedRawFrameValidation {
  valid: boolean;
  arbitrationId: number | null;
  normalizedHexPayload: string;
  byteCount: number;
  idError: string | null;
  payloadError: string | null;
}

function validateRawFrameInputs(
  rawIdText: string,
  isExtended: boolean,
  isFd: boolean,
  channelAllowsFd: boolean,
  rawHexText: string
): ParsedRawFrameValidation {
  const trimmedId = rawIdText.trim();
  let arbitrationId: number | null = null;
  let idError: string | null = null;

  if (!trimmedId) {
    idError = 'Enter a CAN Arbitration ID (e.g. 0x123 or 291).';
  } else if (/^0x[0-9a-f]+$/i.test(trimmedId)) {
    arbitrationId = Number.parseInt(trimmedId.slice(2), 16);
  } else if (/^\d+$/.test(trimmedId)) {
    arbitrationId = Number.parseInt(trimmedId, 10);
  } else {
    idError = `Invalid CAN ID "${trimmedId}". Use hex with 0x prefix (e.g. 0x123) or decimal digits (e.g. 291).`;
  }

  if (arbitrationId !== null) {
    const maxId = isExtended ? 0x1fffffff : 0x7ff;
    if (!Number.isSafeInteger(arbitrationId) || arbitrationId < 0) {
      idError = 'CAN ID must be a non-negative integer.';
      arbitrationId = null;
    } else if (arbitrationId > maxId) {
      idError = isExtended
        ? `Extended 29-bit CAN ID cannot exceed 0x1FFFFFFF (got 0x${arbitrationId.toString(16).toUpperCase()}).`
        : `Standard 11-bit CAN ID cannot exceed 0x7FF (got 0x${arbitrationId.toString(16).toUpperCase()}). Enable "29-bit Ext" for extended IDs.`;
      arbitrationId = null;
    }
  }

  const trimmedPayload = rawHexText.trim();
  let payloadError: string | null = null;
  let normalizedHexPayload = '';
  let byteCount = 0;

  if (isFd && !channelAllowsFd) {
    payloadError = 'Target channel has CAN FD disabled. Enable CAN FD on the channel in Bus & Hardware Config or uncheck CAN FD.';
  }

  if (trimmedPayload.length > 0) {
    const tokens = trimmedPayload
      .replace(/,/g, ' ')
      .split(/\s+/)
      .filter(Boolean)
      .map((tok) => (tok.toLowerCase().startsWith('0x') ? tok.slice(2) : tok));

    const joined = tokens.join('');
    if (!tokens.length || tokens.some((token) => !/^[0-9a-fA-F]+$/.test(token))) {
      payloadError = 'Payload must contain valid hexadecimal characters (0-9, A-F) separated by spaces.';
    } else if (tokens.some((token) => token.length % 2 !== 0)) {
      payloadError = 'Hex payload must have an even number of hex digits (2 hex digits per byte).';
    } else {
      const bytes: string[] = [];
      for (let i = 0; i < joined.length; i += 2) {
        bytes.push(joined.slice(i, i + 2).toUpperCase());
      }
      byteCount = bytes.length;
      normalizedHexPayload = bytes.join(' ');
      const maxBytes = isFd ? 64 : 8;
      if (byteCount > maxBytes) {
        payloadError = isFd
          ? `CAN FD payload cannot exceed 64 bytes (currently ${byteCount} bytes).`
          : `Classic CAN payload cannot exceed 8 bytes (currently ${byteCount} bytes). Enable "CAN FD" for up to 64 bytes.`;
      }
    }
  }

  return {
    valid: idError === null && payloadError === null && arbitrationId !== null,
    arbitrationId,
    normalizedHexPayload,
    byteCount,
    idError,
    payloadError,
  };
}

export const TransmitReplay: React.FC<TransmitReplayProps> = ({
  channels,
  dbcDetails,
  status,
  onStatusChange,
  onOpenBusConfig,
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

  // Default to Single-Shot (periodic = false) to prevent unintended cyclic bus flooding
  const [periodic, setPeriodic] = useState<boolean>(false);
  const [periodMs, setPeriodMs] = useState<number>(100);
  const [physicalTxConfirmed, setPhysicalTxConfirmed] = useState<boolean>(false);
  const [sending, setSending] = useState<boolean>(false);

  const [jobs, setJobs] = useState<TransmitJobInfo[]>([]);
  const [txNotice, setTxNotice] = useState<{
    text: string;
    kind: 'info' | 'ok' | 'warn' | 'error';
  } | null>(null);

  // Logging & Replay state
  const [logFormat, setLogFormat] = useState<'asc' | 'blf' | 'csv'>('asc');
  const [logFilename, setLogFilename] = useState<string>('');
  const [logFiles, setLogFiles] = useState<
    { filename: string; format: string; size_bytes: number; modified_at: number }[]
  >([]);
  const [replaySpeed, setReplaySpeed] = useState<number>(1.0);

  // Keep txChannel pointing at an existing channel if channel map changes
  useEffect(() => {
    const channelKeys = Object.keys(channels);
    if (channelKeys.length > 0 && !channels[txChannel]) {
      setTxChannel(channelKeys[0]);
    }
  }, [channels, txChannel]);

  const targetCfg = channels[txChannel];
  const targetStats = status.channels[txChannel];
  const targetConn = summarizeChannelConnection(targetCfg, status, targetStats);
  const isPhysicalTarget = targetCfg ? isPhysicalHardwareInterface(targetCfg.interface) : false;
  const targetTxCounters = getChannelTxCounters(targetStats);
  const targetBusAlert = describeBusWarningOrTxError(
    targetStats?.bus_warning,
    targetStats?.last_tx_error
  );

  const availableDbcs = useMemo(() => Object.values(dbcDetails), [dbcDetails]);
  const currentDbc = dbcDetails[selectedDbcId] || availableDbcs[0] || null;

  const encodableMessages = useMemo(() => {
    if (!currentDbc) return [];
    return currentDbc.messages.filter((m) => m.dlc <= 8 || m.is_fd);
  }, [currentDbc]);

  const selectedMsg = useMemo(() => {
    if (!currentDbc || encodableMessages.length === 0) return null;
    return (
      encodableMessages.find((m) => m.frame_id === selectedFrameId) || encodableMessages[0]
    );
  }, [currentDbc, encodableMessages, selectedFrameId]);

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

  const rawValidation = useMemo(
    () =>
      validateRawFrameInputs(
        rawIdHex,
        rawExtended,
        rawFd,
        Boolean(targetCfg?.fd),
        rawDataHex
      ),
    [rawIdHex, rawExtended, rawFd, targetCfg?.fd, rawDataHex]
  );

  // Confirmation applies only to this connection, frame and schedule.
  useEffect(() => {
    setPhysicalTxConfirmed(false);
  }, [
    txChannel, targetCfg?.interface, targetCfg?.hardware_channel, targetCfg?.bitrate,
    targetCfg?.fd, targetCfg?.data_bitrate, targetConn.canTransmit, periodic, periodMs,
    txMode, selectedDbcId, selectedFrameId, signalInputs, rawIdHex, rawExtended, rawFd, rawDataHex,
  ]);

  const validPeriodMs = Number.isInteger(periodMs) && periodMs >= 10 && periodMs <= 60000;

  // Compute current frame signature to detect active duplicate cyclic jobs on the same channel
  const currentTargetFrameInfo = useMemo(() => {
    if (txMode === 'signals') {
      if (!selectedMsg) return null;
      return {
        arbitrationId: selectedMsg.frame_id,
        isExtended: Boolean(selectedMsg.is_extended),
        isFd: Boolean(selectedMsg.is_fd),
        label: `${selectedMsg.name} (${selectedMsg.id_hex})`,
      };
    }
    if (rawValidation.arbitrationId === null) return null;
    const hexLabel =
      '0x' +
      rawValidation.arbitrationId
        .toString(16)
        .toUpperCase()
        .padStart(rawExtended ? 8 : 3, '0');
    return {
      arbitrationId: rawValidation.arbitrationId,
      isExtended: rawExtended,
      isFd: rawFd,
      label: hexLabel,
    };
  }, [txMode, selectedMsg, rawValidation.arbitrationId, rawExtended, rawFd]);

  const matchingActiveJob = useMemo(() => {
    if (!currentTargetFrameInfo) return null;
    return (
      jobs.find(
        (j) =>
          j.active &&
          j.channel === txChannel &&
          j.arbitration_id === currentTargetFrameInfo.arbitrationId &&
          Boolean(j.is_extended) === currentTargetFrameInfo.isExtended
      ) || null
    );
  }, [jobs, txChannel, currentTargetFrameInfo]);

  const activeJobsCount = useMemo(() => jobs.filter((j) => j.active).length, [jobs]);

  const signalsModeError = useMemo(() => {
    if (txMode !== 'signals') return null;
    if (!currentDbc) {
      return 'No DBC database is loaded. Load a .dbc file first or explicitly switch to Raw Hex Mode.';
    }
    if (!selectedMsg) {
      return `Selected DBC (${currentDbc.filename}) has no encodable CAN messages.`;
    }
    if (selectedMsg.is_fd && targetCfg && !targetCfg.fd) {
      return `Message "${selectedMsg.name}" requires CAN FD, which is disabled on ${txChannel}.`;
    }
    for (const [sigName, val] of Object.entries(signalInputs)) {
      if (!Number.isFinite(val)) {
        return `Signal "${sigName}" has an invalid numeric value.`;
      }
    }
    return null;
  }, [txMode, currentDbc, selectedMsg, signalInputs, targetCfg, txChannel]);

  const preflightBlocker = useMemo(() => {
    if (!targetConn.canTransmit) {
      return targetConn.reasonIfBlocked || 'Target channel is not ready for transmission.';
    }
    if (txMode === 'signals' && signalsModeError) {
      return signalsModeError;
    }
    if (txMode === 'raw' && !rawValidation.valid) {
      return rawValidation.idError || rawValidation.payloadError || 'Invalid raw CAN frame fields.';
    }
    if (periodic && !validPeriodMs) {
      return 'Cycle period must be between 10 ms and 60,000 ms for cyclic transmission.';
    }
    if (periodic && matchingActiveJob) {
      return `Cyclic job for ${matchingActiveJob.id_hex}${
        matchingActiveJob.message_name ? ` (${matchingActiveJob.message_name})` : ''
      } is already active on ${txChannel} (${matchingActiveJob.period_ms} ms). Stop it first to avoid duplicate cyclic transmission.`;
    }
    if (isPhysicalTarget && !physicalTxConfirmed) {
      return `Confirm physical CAN bus ${
        periodic ? `cyclic (${periodMs} ms)` : 'single-shot'
      } transmission to ${txChannel} (${targetCfg?.interface}:${targetCfg?.hardware_channel}) below before sending.`;
    }
    return null;
  }, [
    targetConn,
    txMode,
    signalsModeError,
    rawValidation,
    periodic,
    validPeriodMs,
    matchingActiveJob,
    isPhysicalTarget,
    physicalTxConfirmed,
    txChannel,
    targetCfg,
    periodMs,
  ]);

  const handleTransmit = async (forcePeriodic?: boolean) => {
    const isPeriodic = forcePeriodic !== undefined ? forcePeriodic : periodic;

    if (sending || preflightBlocker || (isPhysicalTarget && isPeriodic !== periodic)) return;

    const targetLabel = `${txChannel} (${targetCfg.interface}:${targetCfg.hardware_channel})`;
    const wireDisclaimer = isPhysicalTarget
      ? 'Driver acceptance only; peer ACK / reception on the wire is not confirmed.'
      : '';

    setSending(true);
    try {
      if (txMode === 'signals') {
        // Strict Signal Mode: NEVER silently fall back to raw hex transmission
        if (!currentDbc || !selectedMsg || signalsModeError) {
          setTxNotice({
            text: `Transmit blocked in DBC Signals Mode: ${
              signalsModeError || 'Select a valid DBC database and message before sending.'
            }`,
            kind: 'error',
          });
          return;
        }

        const res = await api.sendTransmit({
          channel: txChannel,
          arbitration_id: selectedMsg.frame_id,
          is_extended: selectedMsg.is_extended,
          is_fd: selectedMsg.is_fd,
          periodic: isPeriodic,
          period_ms: isPeriodic ? periodMs : 100,
          mode: 'signals',
          dbc_id: currentDbc.dbc_id,
          signal_values: signalInputs,
        });

        const jobReason = formatJobDiagReason(res.last_error, res.active);
        const resCounters = getJobTxCounters(res);
        const hasWriteFailure = resCounters.failed > 0 || Boolean(res.last_error);
        setTxNotice({
          text: isPeriodic
            ? `Cyclic TX job ${res.active ? 'started' : 'stopped'} on ${targetLabel}: ${selectedMsg.name} (${res.id_hex}) every ${periodMs} ms.${
                jobReason ? ` ${jobReason}.` : ''
              } ${wireDisclaimer}`
            : hasWriteFailure
            ? `Single-shot TX write issue on ${targetLabel}: ${selectedMsg.name} (${res.id_hex}) — attempts ${resCounters.attempts}, driver-accepted ${resCounters.accepted}, failed ${resCounters.failed}.${
                res.last_error ? ` Error: ${res.last_error}` : ''
              }`
            : `Single-shot TX accepted by driver on ${targetLabel}: ${selectedMsg.name} (${res.id_hex}) [${res.data_hex || '0 bytes'}]. ${wireDisclaimer}`,
          kind: hasWriteFailure || (isPeriodic && !res.active) ? 'warn' : 'ok',
        });
      } else {
        // Strict Raw Mode: Reject invalid IDs or hex bytes instead of silently sending 0x123
        if (!rawValidation.valid || rawValidation.arbitrationId === null) {
          setTxNotice({
            text: `Transmit blocked in Raw Hex Mode: ${
              rawValidation.idError || rawValidation.payloadError || 'Invalid CAN ID or payload.'
            }`,
            kind: 'error',
          });
          return;
        }

        const res = await api.sendTransmit({
          channel: txChannel,
          arbitration_id: rawValidation.arbitrationId,
          is_extended: rawExtended,
          is_fd: rawFd,
          periodic: isPeriodic,
          period_ms: isPeriodic ? periodMs : 100,
          mode: 'raw',
          data_hex: rawValidation.normalizedHexPayload,
        });

        const jobReason = formatJobDiagReason(res.last_error, res.active);
        const resCounters = getJobTxCounters(res);
        const hasWriteFailure = resCounters.failed > 0 || Boolean(res.last_error);
        setTxNotice({
          text: isPeriodic
            ? `Cyclic raw TX job ${res.active ? 'started' : 'stopped'} on ${targetLabel}: ${res.id_hex} every ${periodMs} ms [${res.data_hex || '0 bytes'}].${
                jobReason ? ` ${jobReason}.` : ''
              } ${wireDisclaimer}`
            : hasWriteFailure
            ? `Single-shot raw TX write issue on ${targetLabel}: ${res.id_hex} — attempts ${resCounters.attempts}, driver-accepted ${resCounters.accepted}, failed ${resCounters.failed}.${
                res.last_error ? ` Error: ${res.last_error}` : ''
              }`
            : `Single-shot raw TX accepted by driver on ${targetLabel}: ${res.id_hex} [${res.data_hex || '0 bytes'}]. ${wireDisclaimer}`,
          kind: hasWriteFailure || (isPeriodic && !res.active) ? 'warn' : 'ok',
        });
      }

      await refreshJobsAndLogs();
      await onStatusChange().catch(() => {
        setTxNotice({
          text: `TX write submitted to driver on ${targetLabel}. Status refresh failed; check channel counters and Trace before retrying.`,
          kind: 'warn',
        });
      });
    } catch (err) {
      setTxNotice({
        text: `Transmit failed on ${targetLabel}: ${err instanceof Error ? err.message : String(err)}`,
        kind: 'error',
      });
    } finally {
      setPhysicalTxConfirmed(false);
      setSending(false);
    }
  };

  const handleStopJob = async (jobId: string) => {
    try {
      await api.stopTxJob(jobId);
      await refreshJobsAndLogs();
      setTxNotice({ text: `Stopped periodic transmit job ${jobId}.`, kind: 'info' });
    } catch (err) {
      setTxNotice({
        text: `Failed to stop job ${jobId}: ${err instanceof Error ? err.message : String(err)}`,
        kind: 'error',
      });
    }
  };

  const handleStopAllJobs = async () => {
    try {
      await Promise.all(jobs.map((j) => api.stopTxJob(j.job_id)));
      await refreshJobsAndLogs();
      setTxNotice({ text: 'Stopped all active periodic transmit jobs.', kind: 'info' });
    } catch (err) {
      setTxNotice({
        text: `Failed stopping jobs: ${err instanceof Error ? err.message : String(err)}`,
        kind: 'error',
      });
    }
  };

  const handleStartLogging = async () => {
    try {
      await api.startLogging(logFormat, logFilename.trim() || undefined);
      await onStatusChange();
      await refreshJobsAndLogs();
    } catch (err) {
      setTxNotice({
        text: `Logging error: ${err instanceof Error ? err.message : String(err)}`,
        kind: 'error',
      });
    }
  };

  const handleStopLogging = async () => {
    try {
      const res = await api.stopLogging();
      setTxNotice({
        text: `Saved log ${res.filename} (${res.frame_count} frames)`,
        kind: 'ok',
      });
      await onStatusChange();
      await refreshJobsAndLogs();
    } catch (err) {
      setTxNotice({
        text: `Stop logging error: ${err instanceof Error ? err.message : String(err)}`,
        kind: 'error',
      });
    }
  };

  const handleReplay = async (filename: string) => {
    try {
      await api.startReplay(filename, replaySpeed);
      setTxNotice({
        text: `Replaying ${filename} at ${replaySpeed}x speed into Trace & Graphics (offline replay, not transmitted on physical wire).`,
        kind: 'info',
      });
      await onStatusChange();
    } catch (err) {
      setTxNotice({
        text: `Replay error: ${err instanceof Error ? err.message : String(err)}`,
        kind: 'error',
      });
    }
  };

  const targetModeBadge = targetCfg ? getInterfaceShortBadge(targetCfg) : null;

  return (
    <div className="split-grid" style={{ flex: 1 }}>
      {/* Left Pane: Interactive Generator (Transmit) */}
      <section className="panel" aria-label="Interactive CAN Transmit Generator">
        <div className="panel-header">
          <div className="panel-title-group">
            <h2 className="panel-title">Interactive Transmit Generator</h2>
            <span className={`badge ${activeJobsCount > 0 ? 'badge-emerald' : ''}`}>
              {activeJobsCount} cyclic {activeJobsCount === 1 ? 'job' : 'jobs'} running
            </span>
            <span className={`badge ${periodic ? 'badge-amber' : 'badge-sky'}`}>
              {periodic ? `MODE: CYCLIC (${periodMs} ms)` : 'MODE: SINGLE-SHOT'}
            </span>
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
              className={`notice-banner ${
                txNotice.kind === 'error'
                  ? 'notice-banner-error'
                  : txNotice.kind === 'warn'
                  ? 'notice-banner-warn'
                  : txNotice.kind === 'ok'
                  ? 'notice-banner-ok'
                  : ''
              }`}
            >
              {txNotice.text}
            </div>
          )}

          {/* Target Bus Readiness & Physical vs Simulation Summary */}
          <div
            className={`diag-callout ${
              !targetConn.canTransmit
                ? 'diag-callout-error'
                : isPhysicalTarget
                ? 'diag-callout-warn'
                : 'diag-callout-ok'
            }`}
            aria-label="Transmit Target Readiness"
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                <strong className="mono">Target: {txChannel}</strong>
                {targetCfg && targetModeBadge && (
                  <span className={`badge ${targetModeBadge.badgeClass}`}>
                    {getInterfaceModeLabel(targetCfg)}
                  </span>
                )}
                <span className={`badge ${targetConn.badgeClass}`}>{targetConn.stateLabel}</span>
                {targetCfg && (
                  <span className="mono text-muted-xs">
                    {targetCfg.interface}:{targetCfg.hardware_channel || '<none>'} @{' '}
                    {Math.round(targetCfg.bitrate / 1000)} kbps
                  </span>
                )}
                {targetBusAlert && (
                  <span className={`badge ${targetBusAlert.badgeClass}`} title={targetBusAlert.headline}>
                    ⚠ {targetBusAlert.shortBadge}
                  </span>
                )}
              </div>
              <div className="mono text-xs" style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
                <span>Rx: {targetStats?.rx_count ?? 0}</span>
                {targetTxCounters.hasAttemptBreakdown ? (
                  <>
                    <span title="Total software transmit write attempts on this channel">
                      Tx Attempts: {targetTxCounters.attempts}
                    </span>
                    <span
                      style={{ color: 'var(--accent-amber)' }}
                      title="Frames accepted into python-can / adapter TX queue (does NOT prove wire ACK)"
                    >
                      Driver-Accepted: {targetTxCounters.accepted}
                    </span>
                    <span
                      style={{
                        color: targetTxCounters.failed > 0 ? 'var(--accent-coral)' : 'var(--text-muted)',
                      }}
                      title="Driver write calls rejected or failed"
                    >
                      Write Failed: {targetTxCounters.failed}
                    </span>
                  </>
                ) : (
                  <span
                    style={{ color: 'var(--accent-amber)' }}
                    title="Frames accepted into python-can / adapter TX queue (does NOT prove wire ACK)"
                  >
                    Tx Driver-Accepted: {targetTxCounters.accepted}
                  </span>
                )}
                <span
                  style={{
                    color: (targetStats?.error_count ?? 0) > 0 ? 'var(--accent-coral)' : 'var(--text-muted)',
                  }}
                >
                  Bus Err: {targetStats?.error_count ?? 0}
                </span>
                {onOpenBusConfig && (
                  <button type="button" className="btn btn-xs" onClick={onOpenBusConfig}>
                    Configure Bus
                  </button>
                )}
              </div>
            </div>

            {!targetConn.canTransmit ? (
              <div>
                <strong>TX Disabled:</strong> {targetConn.reasonIfBlocked}
              </div>
            ) : targetCfg?.interface === 'udp_multicast' ? (
              <div>Network bridge enabled. Frames can reach other devices on the network.</div>
            ) : isPhysicalTarget ? (
              <div>
                <strong>Physical CAN Hardware Active:</strong> Frames sent here are passed to the{' '}
                <code className="mono">{targetCfg?.interface}</code> driver for{' '}
                <code className="mono">{targetCfg?.hardware_channel}</code>. <strong>Driver-Accepted</strong> counts
                adapter queue acceptance only, not wire delivery; without a terminated 120 Ω bus and a peer node at the
                same bitrate, frames may lack ACK and trigger controller retries or warnings such as{' '}
                <code className="mono">BUSHEAVY</code>.
              </div>
            ) : (
              <div>
                <strong>Simulation / Virtual Bus:</strong> Frames sent here stay inside MacVector&apos;s{' '}
                <code className="mono">{targetCfg?.interface}</code> transport (no physical vehicle/ECU wire traffic).
              </div>
            )}
          </div>

          {/* Live Channel Controller / PCAN Warning & TX Write Error Callout */}
          {targetBusAlert && (
            <div
              role="alert"
              aria-label="Live CAN Controller Warning"
              className={`diag-callout ${targetBusAlert.calloutClass}`}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <span className={`badge ${targetBusAlert.badgeClass}`}>{targetBusAlert.shortBadge}</span>
                <strong>
                  {txChannel} Live Bus / TX Diagnostic: {targetBusAlert.headline}
                </strong>
              </div>
              <div>{targetBusAlert.guidance}</div>
              {targetStats?.bus_warning && targetStats?.last_tx_error && (
                <div className="mono text-xs" style={{ color: 'var(--text-secondary)' }}>
                  Last TX write error: {targetStats.last_tx_error}
                </div>
              )}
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
                {Object.values(channels).map((ch) => {
                  const chSt = status.channels[ch.id];
                  const conn = summarizeChannelConnection(ch, status, chSt);
                  const mode = isPhysicalHardwareInterface(ch.interface)
                    ? `HW:${ch.interface}`
                    : ch.interface === 'virtual'
                    ? 'SIM'
                    : ch.interface;
                  return (
                    <option key={ch.id} value={ch.id}>
                      {ch.id} [{mode} · {ch.hardware_channel || 'no-dev'} · {conn.stateLabel}]
                    </option>
                  );
                })}
              </select>
            </div>

            <div className="form-field">
              <label id="lbl-tx-schedule">Transmit Mode &amp; Cycle Time (PCAN-View Style)</label>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <div
                  className="segmented-toggle"
                  role="group"
                  aria-labelledby="lbl-tx-schedule"
                  style={{ height: '29px' }}
                >
                  <button
                    id="btn-schedule-single"
                    type="button"
                    aria-pressed={!periodic}
                    className={`segmented-btn ${!periodic ? 'active' : ''}`}
                    onClick={() => setPeriodic(false)}
                    title="Send exactly one CAN frame per click (default)"
                  >
                    Single-Shot (1×)
                  </button>
                  <button
                    id="btn-schedule-cyclic"
                    type="button"
                    aria-pressed={periodic}
                    className={`segmented-btn ${periodic ? 'active' : ''}`}
                    onClick={() => setPeriodic(true)}
                    title="Repeat CAN frame on a fixed cycle interval until stopped (does not auto-send on selection)"
                  >
                    Cyclic (Periodic)
                  </button>
                </div>

                {periodic ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flex: 1, minWidth: '145px' }}>
                    <span className="text-xs" style={{ color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
                      Cycle:
                    </span>
                    <input
                      id="inp-tx-period-ms"
                      name="tx_period_ms"
                      type="number"
                      min={10}
                      max={60000}
                      className="input mono"
                      style={{
                        width: '86px',
                        borderColor: !validPeriodMs ? 'var(--accent-coral)' : undefined,
                      }}
                      value={periodMs}
                      onChange={(e) => setPeriodMs(Number(e.target.value))}
                      title="Cyclic transmit period in milliseconds (10–60000 ms)"
                    />
                    <span className="text-muted-xs mono" style={{ whiteSpace: 'nowrap' }}>
                      ms ({validPeriodMs && periodMs > 0 ? `${(1000 / periodMs).toFixed(periodMs >= 1000 ? 2 : 1)} Hz` : '10–60000 ms'})
                    </span>
                  </div>
                ) : (
                  <span className="text-muted-xs mono">Manual trigger · Cycle: Paused</span>
                )}
              </div>
            </div>
          </div>

          {txMode === 'signals' && (
            <>
              {!currentDbc ? (
                <div className="diag-callout diag-callout-warn" role="alert">
                  <strong>No DBC Database Loaded for Signals Mode:</strong>
                  <span>
                    DBC Signals Mode never falls back to raw frames. Load a <code>.dbc</code> file in{' '}
                    <strong>Bus &amp; Hardware Config</strong> (or <code>⌘O</code>), or switch to{' '}
                    <strong>Raw Hex Mode</strong> above.
                  </span>
                </div>
              ) : (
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
                          const firstMsg = nextDbc?.messages.find((m) => m.dlc <= 8 || m.is_fd);
                          if (firstMsg) {
                            setSelectedFrameId(firstMsg.frame_id);
                          }
                        }}
                      >
                        {availableDbcs.map((d) => (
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
                        {encodableMessages.map((m) => (
                          <option key={m.frame_id} value={m.frame_id}>
                            {m.name} ({m.id_hex} · {m.dlc}B)
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {targetCfg && !targetCfg.dbc_ids.includes(currentDbc.dbc_id) && (
                    <div className="diag-callout diag-callout-warn">
                      <span>
                        Note: <strong className="mono">{currentDbc.filename}</strong> is not bound to{' '}
                        <strong className="mono">{txChannel}</strong>, so transmitted frames will appear undecoded in
                        Trace unless bound in Bus &amp; Hardware Config.
                      </span>
                    </div>
                  )}

                  {selectedMsg ? (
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
                                setSignalInputs({
                                  ...signalInputs,
                                  [sig.name]: e.target.value === '' ? Number.NaN : Number(e.target.value),
                                })
                              }
                            />
                          )}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="diag-callout diag-callout-warn">
                      Selected DBC database contains no encodable single-frame CAN messages.
                    </div>
                  )}
                </>
              )}
            </>
          )}

          {txMode === 'raw' && (
            <div className="form-grid">
              <div className="form-field">
                <label htmlFor="inp-tx-raw-id">
                  CAN ID (Hex <code>0x...</code> or Decimal)
                </label>
                <input
                  id="inp-tx-raw-id"
                  name="tx_raw_id"
                  className="input mono"
                  placeholder={rawExtended ? '0x18FEF100' : '0x123'}
                  style={
                    rawValidation.idError
                      ? { borderColor: 'var(--accent-coral)' }
                      : undefined
                  }
                  value={rawIdHex}
                  onChange={(e) => setRawIdHex(e.target.value)}
                />
                {rawValidation.idError ? (
                  <span className="text-xs" style={{ color: 'var(--accent-coral)' }}>
                    {rawValidation.idError}
                  </span>
                ) : (
                  rawValidation.arbitrationId !== null && (
                    <span className="text-muted-xs mono">
                      Parsed ID: 0x
                      {rawValidation.arbitrationId
                        .toString(16)
                        .toUpperCase()
                        .padStart(rawExtended ? 8 : 3, '0')}{' '}
                      ({rawValidation.arbitrationId})
                    </span>
                  )
                )}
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
                <label htmlFor="inp-tx-raw-hex">
                  Payload Bytes (Hex, max {rawFd ? 64 : 8} bytes)
                </label>
                <input
                  id="inp-tx-raw-hex"
                  name="tx_raw_hex"
                  className="input mono"
                  placeholder="11 22 33 44 55 66 77 88 (or leave empty for DLC 0)"
                  style={
                    rawValidation.payloadError
                      ? { borderColor: 'var(--accent-coral)' }
                      : undefined
                  }
                  value={rawDataHex}
                  onChange={(e) => setRawDataHex(e.target.value)}
                />
                {rawValidation.payloadError ? (
                  <span className="text-xs" style={{ color: 'var(--accent-coral)' }}>
                    {rawValidation.payloadError}
                  </span>
                ) : (
                  <span className="text-muted-xs mono">
                    DLC: {rawValidation.byteCount} {rawValidation.byteCount === 1 ? 'byte' : 'bytes'}
                    {rawValidation.normalizedHexPayload
                      ? ` · [${rawValidation.normalizedHexPayload}]`
                      : ' · [empty payload]'}
                  </span>
                )}
              </div>
            </div>
          )}

          {/* Explicit Physical Bus Confirmation Guard */}
          {isPhysicalTarget && targetCfg && (
            <label
              htmlFor="chk-confirm-physical-tx"
              className="diag-callout diag-callout-warn"
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: '8px',
                cursor: 'pointer',
                userSelect: 'none',
              }}
            >
              <input
                id="chk-confirm-physical-tx"
                type="checkbox"
                disabled={!targetConn.canTransmit || sending}
                checked={physicalTxConfirmed}
                onChange={(e) => setPhysicalTxConfirmed(e.target.checked)}
              />
              <span>
                I confirm transmitting {periodic ? `cyclic (${periodMs} ms)` : 'single-shot'} frames onto physical CAN
                bus <strong className="mono">{txChannel}</strong> (
                <code className="mono">
                  {targetCfg.interface}:{targetCfg.hardware_channel || '<none>'}
                </code>{' '}
                @ <span className="mono">{Math.round(targetCfg.bitrate / 1000)} kbps</span>).
              </span>
            </label>
          )}

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            {!periodic ? (
              <button
                id="btn-tx-send-single"
                type="button"
                className="btn btn-primary"
                disabled={sending || Boolean(preflightBlocker)}
                onClick={() => void handleTransmit(false)}
                title={
                  preflightBlocker ||
                  `Submit one frame to ${txChannel} (${targetCfg?.interface || 'bus'}) driver`
                }
              >
                {sending ? 'Sending...' : `Send Single Shot → ${txChannel}`}
              </button>
            ) : matchingActiveJob ? (
              <button
                id="btn-tx-stop-matching-cyclic"
                type="button"
                className="btn btn-stop"
                onClick={() => void handleStopJob(matchingActiveJob.job_id)}
                title={`Stop active cyclic job ${matchingActiveJob.id_hex} (${matchingActiveJob.period_ms} ms) on ${txChannel}`}
              >
                ■ Stop Active Cyclic ({matchingActiveJob.id_hex} @ {matchingActiveJob.period_ms} ms)
              </button>
            ) : (
              <button
                id="btn-tx-start-periodic"
                type="button"
                className="btn btn-start"
                disabled={sending || Boolean(preflightBlocker)}
                onClick={() => void handleTransmit(true)}
                title={
                  preflightBlocker ||
                  `Start cyclic transmission every ${periodMs} ms on ${txChannel}`
                }
              >
                {sending
                  ? 'Starting Cyclic Job...'
                  : `▶ Start Cyclic TX (${periodMs} ms) → ${txChannel}`}
              </button>
            )}

            {activeJobsCount > 0 && (
              <button
                id="btn-tx-stop-all"
                type="button"
                className="btn btn-stop"
                onClick={() => void handleStopAllJobs()}
                title="Stop all running cyclic transmit jobs immediately"
              >
                ■ Stop All Running ({activeJobsCount})
              </button>
            )}
          </div>

          {preflightBlocker && targetConn.canTransmit && (
            <div className="text-xs" style={{ color: 'var(--accent-amber)' }}>
              {preflightBlocker}
            </div>
          )}

          {/* Cyclic Transmit Watchlist (PCAN-View Style) */}
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginBottom: '6px', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <h3 className="section-heading">Cyclic Transmit Jobs</h3>
                <span className="text-muted-xs">
                  Counts reflect software attempts vs. driver-accepted writes (never peer ACK)
                </span>
              </div>
              {jobs.some((j) => !j.active) && (
                <button
                  id="btn-tx-clear-stopped"
                  type="button"
                  className="btn btn-xs"
                  onClick={() =>
                    void Promise.all(
                      jobs.filter((j) => !j.active).map((j) => api.stopTxJob(j.job_id))
                    ).then(refreshJobsAndLogs)
                  }
                >
                  Clear Stopped ({jobs.filter((j) => !j.active).length})
                </button>
              )}
            </div>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Target</th>
                  <th>ID / Message</th>
                  <th>Cycle</th>
                  <th>Payload</th>
                  <th title="Total write attempts / Driver-accepted writes / Failed driver writes">
                    Attempts / Driver-Accepted / Failed
                  </th>
                  <th>Status &amp; Bus Reason</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {jobs.length === 0 && (
                  <tr>
                    <td colSpan={7} style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '14px' }}>
                      No cyclic transmit jobs configured. Switch schedule above to{' '}
                      <strong>Cyclic (Periodic)</strong> and click <strong>Start Cyclic TX</strong> to run a
                      repeating frame.
                    </td>
                  </tr>
                )}
                {jobs.map((job) => {
                  const jobCh = channels[job.channel];
                  const jobStats = status.channels[job.channel];
                  const jobPhys = jobCh ? isPhysicalHardwareInterface(jobCh.interface) : false;
                  const counts = getJobTxCounters(job);
                  const jobDiag = formatJobDiagReason(job.last_error, job.active);
                  const chWarn =
                    job.active && !jobDiag
                      ? describeBusWarningOrTxError(jobStats?.bus_warning, jobStats?.last_tx_error)
                      : null;

                  return (
                    <tr key={job.job_id}>
                      <td className="mono">
                        <strong>{job.channel}</strong>{' '}
                        {jobCh && (
                          <span className={`badge ${jobPhys ? 'badge-teal' : 'badge-sky'}`}>
                            {jobPhys ? jobCh.interface : 'sim'}
                          </span>
                        )}
                      </td>
                      <td className="mono">
                        <strong>{job.id_hex}</strong> {job.message_name ? `(${job.message_name})` : ''}
                      </td>
                      <td className="mono">{job.period_ms} ms</td>
                      <td className="mono">{job.data_hex || '—'}</td>
                      <td className="mono">
                        {counts.hasAttemptBreakdown ? (
                          <span>
                            <span title="Total transmit attempts">{counts.attempts} att</span>
                            {' · '}
                            <span
                              style={{ color: 'var(--accent-emerald)' }}
                              title="Accepted by python-can / adapter driver queue (not confirmed on wire)"
                            >
                              {counts.accepted} acc
                            </span>
                            {' · '}
                            <span
                              style={{
                                color: counts.failed > 0 ? 'var(--accent-coral)' : 'var(--text-muted)',
                              }}
                              title="Driver write calls that failed or were rejected"
                            >
                              {counts.failed} fail
                            </span>
                          </span>
                        ) : (
                          <span
                            style={{ color: 'var(--accent-emerald)' }}
                            title="Accepted by python-can / adapter driver queue (not confirmed on wire)"
                          >
                            {counts.accepted} driver-accepted
                          </span>
                        )}
                      </td>
                      <td style={{ whiteSpace: 'normal', minWidth: '180px' }}>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                            <span className={`badge ${job.active ? 'badge-emerald' : 'badge-coral'}`}>
                              {job.active ? `● Running (${job.period_ms} ms)` : '■ Stopped'}
                            </span>
                            {chWarn && (
                              <span className={`badge ${chWarn.badgeClass}`} title={chWarn.guidance}>
                                ⚠ {chWarn.shortBadge}
                              </span>
                            )}
                          </div>
                          {jobDiag && (
                            <span
                              className="text-xs mono"
                              style={{
                                color: job.active ? 'var(--accent-amber)' : 'var(--accent-coral)',
                              }}
                            >
                              {jobDiag}
                            </span>
                          )}
                          {!jobDiag && chWarn && (
                            <span className="text-xs" style={{ color: 'var(--accent-amber)' }}>
                              {chWarn.headline} (possible missing ACK / peer)
                            </span>
                          )}
                        </div>
                      </td>
                      <td>
                        <button
                          id={`btn-stop-tx-${job.job_id}`}
                          type="button"
                          className={`btn btn-xs ${job.active ? 'btn-stop' : ''}`}
                          onClick={() => void handleStopJob(job.job_id)}
                        >
                          {job.active ? '■ Stop' : 'Dismiss'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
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
            <h3 className="section-heading">Record Live Bus Traffic</h3>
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
            <h3 className="section-heading">Recorded Log Files & Offline Replay</h3>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <label htmlFor="sel-replay-speed" className="text-xs" style={{ color: 'var(--text-secondary)' }}>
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
                    No log files recorded yet. Start a measurement and click &quot;Start Recording&quot; above.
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
