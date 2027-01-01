import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, getApiBase } from '../api/client';
import type {
  ChannelConfig,
  DbcDetail,
  EngineStatusSnapshot,
  TransmitJobInfo,
  TransmitMessageDefinition,
  TransmitMessagePayload,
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
import { formatShortcut } from '../utils/platformGuidance';
import {
  buildDefaultSignalValuesForMessage,
  buildRowPhysicalConfirmToken,
  coerceSavedSignalValues,
  countPayloadHexBytes,
  findConflictingActiveJob,
  formatCanFrameFormatBadge,
  formatCanIdHex,
  normalizeDisplayDataHex,
  pruneStaleRowConfirmations,
  resolveDefinitionDbcMessage,
  summarizeSignalValuesPreview,
} from '../utils/txMessageList';
import type { ActiveCatalogSignal } from '../utils/activeSignalCatalog';
import {
  formatLogByteSize,
  LOG_IMPORT_ACCEPT,
  validateLogImportFile,
} from '../utils/logImport';
import { RecordingTriggerControl } from './RecordingTriggerControl';
import { UdsLogViewerPanel } from './UdsLogViewerPanel';

interface TransmitReplayProps {
  channels: Record<string, ChannelConfig>;
  dbcDetails: Record<string, DbcDetail>;
  status: EngineStatusSnapshot;
  availableSignals?: ActiveCatalogSignal[];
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

export function validateRawFrameInputs(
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
    payloadError =
      'Target channel has CAN FD disabled. Enable CAN FD on the channel in Bus & Hardware Config or uncheck CAN FD.';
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

interface RowRunOutcome {
  sentCount: number;
  attemptCount: number;
  failedCount: number;
  hasAttemptBreakdown: boolean;
  lastError: string | null;
  dataHex?: string;
}

export const TransmitReplay: React.FC<TransmitReplayProps> = ({
  channels,
  dbcDetails,
  status,
  availableSignals = [],
  onStatusChange,
  onOpenBusConfig,
}) => {
  const [txChannel, setTxChannel] = useState<string>('CAN1');
  const [txMode, setTxMode] = useState<'signals' | 'raw'>('signals');
  const [messageLabel, setMessageLabel] = useState<string>('');
  const [selectedDbcId, setSelectedDbcId] = useState<string>('dbc_powertrain_ev');
  const [selectedFrameId, setSelectedFrameId] = useState<number>(256);
  const [signalInputs, setSignalInputs] = useState<Record<string, number>>({});
  const [editMissingDbcId, setEditMissingDbcId] = useState<string | null>(null);
  const [rawIdHex, setRawIdHex] = useState<string>('0x123');
  const [rawExtended, setRawExtended] = useState<boolean>(false);
  const [rawFd, setRawFd] = useState<boolean>(false);
  const [rawDataHex, setRawDataHex] = useState<string>('11 22 33 44 55 66 77 88');

  // Default to Single-Shot (periodic = false) to prevent unintended cyclic bus flooding
  const [periodic, setPeriodic] = useState<boolean>(false);
  const [periodMs, setPeriodMs] = useState<number>(100);
  // The backend's confirmation for the exact frame in the editor. The reset below also drops late replies.
  const [quickSendGrant, setQuickSendGrant] = useState<string | null>(null);
  const quickSendGrantSeq = useRef(0);
  const physicalTxConfirmed = quickSendGrant !== null;
  const [sending, setSending] = useState<boolean>(false);

  // PCAN-View TX Message List state
  const [txDefinitions, setTxDefinitions] = useState<TransmitMessageDefinition[]>([]);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [savingDefinition, setSavingDefinition] = useState<boolean>(false);
  const [busyRowId, setBusyRowId] = useState<string | null>(null);
  const [rowPhysicalConfirmTokens, setRowPhysicalConfirmTokens] = useState<Record<string, string>>({});
  const rowPhysicalGrants = useRef<Record<string, string>>({});
  const [rowRunOutcomes, setRowRunOutcomes] = useState<Record<string, RowRunOutcome>>({});
  const pendingSignalDraftRef = useRef<{
    dbcId: string | null;
    frameId: number;
    values: Record<string, number | string>;
  } | null>(null);

  const [jobs, setJobs] = useState<TransmitJobInfo[]>([]);
  const [txNotice, setTxNotice] = useState<{
    text: string;
    kind: 'info' | 'ok' | 'warn' | 'error';
  } | null>(null);

  // Logging & Replay state
  const [loggingPaneTab, setLoggingPaneTab] = useState<'logging' | 'uds'>('logging');
  const [udsInspectFilename, setUdsInspectFilename] = useState<string | null>(null);
  const [logFormat, setLogFormat] = useState<'asc' | 'blf' | 'csv'>('asc');
  const [logFilename, setLogFilename] = useState<string>('');
  const [logFiles, setLogFiles] = useState<
    { filename: string; format: string; size_bytes: number; modified_at: number }[]
  >([]);
  const [replaySpeed, setReplaySpeed] = useState<number>(1.0);
  const [importingLog, setImportingLog] = useState<boolean>(false);
  const [logImportNotice, setLogImportNotice] = useState<{
    text: string;
    kind: 'ok' | 'error';
  } | null>(null);
  const logImportInputRef = useRef<HTMLInputElement | null>(null);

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

  // Populate signal inputs cleanly: preserve saved DBC signal draft values when loading a row for editing
  useEffect(() => {
    if (!selectedMsg) return;
    if (selectedMsg.frame_id !== selectedFrameId) {
      setSelectedFrameId(selectedMsg.frame_id);
      return;
    }

    const pending = pendingSignalDraftRef.current;
    if (
      pending &&
      pending.frameId === selectedMsg.frame_id &&
      (!pending.dbcId || !currentDbc || pending.dbcId === currentDbc.dbc_id)
    ) {
      pendingSignalDraftRef.current = null;
      setSignalInputs(coerceSavedSignalValues(selectedMsg, pending.values));
      return;
    }

    setSignalInputs(buildDefaultSignalValuesForMessage(selectedMsg));
  }, [selectedMsg, selectedFrameId, currentDbc]);

  const refreshTxMessages = useCallback(async () => {
    try {
      const defs = await api.listTxMessages();
      if (Array.isArray(defs)) {
        setTxDefinitions(defs);
      }
    } catch {
      // Backend endpoint warming up or older API fallback
    }
  }, []);

  const refreshJobsAndLogs = useCallback(async () => {
    try {
      const [j, f] = await Promise.all([api.listTxJobs(), api.listLogFiles()]);
      setJobs(j);
      setLogFiles(f);
    } catch {
      // ignore transient startup
    }
  }, []);

  // Refresh saved TX message definitions on mount, when channels/DBCs reload (e.g. project restore), and poll live jobs/logs
  useEffect(() => {
    void refreshTxMessages();
  }, [refreshTxMessages, channels, dbcDetails]);

  useEffect(() => {
    void refreshJobsAndLogs();
    const timer = window.setInterval(() => {
      void refreshJobsAndLogs();
    }, 1000);
    return () => window.clearInterval(timer);
  }, [refreshJobsAndLogs]);

  // Automatically invalidate per-row physical confirmations whenever a row is edited,
  // removed, disconnected, measurement stops, or channel settings change.
  useEffect(() => {
    setRowPhysicalConfirmTokens((prev) =>
      pruneStaleRowConfirmations(prev, txDefinitions, channels, status)
    );
  }, [txDefinitions, channels, status]);

  // If the row currently being edited was removed externally, exit edit mode cleanly
  useEffect(() => {
    if (editingMessageId && !txDefinitions.some((d) => d.id === editingMessageId)) {
      setEditingMessageId(null);
    }
  }, [editingMessageId, txDefinitions]);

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

  // Editor direct-send physical confirmation applies only to this exact connection, frame, and schedule
  useEffect(() => {
    quickSendGrantSeq.current += 1;
    setQuickSendGrant(null);
  }, [
    txChannel,
    targetCfg?.interface,
    targetCfg?.hardware_channel,
    targetCfg?.bitrate,
    targetCfg?.fd,
    targetCfg?.data_bitrate,
    targetConn.canTransmit,
    periodic,
    periodMs,
    txMode,
    selectedDbcId,
    selectedFrameId,
    signalInputs,
    rawIdHex,
    rawExtended,
    rawFd,
    rawDataHex,
  ]);

  const validPeriodMs = Number.isInteger(periodMs) && periodMs >= 10 && periodMs <= 60000;

  // Compute current editor frame signature to detect active duplicate cyclic jobs on the same channel/ID/format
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
    const hexLabel = formatCanIdHex(rawValidation.arbitrationId, rawExtended);
    return {
      arbitrationId: rawValidation.arbitrationId,
      isExtended: rawExtended,
      isFd: rawFd,
      label: hexLabel,
    };
  }, [txMode, selectedMsg, rawValidation.arbitrationId, rawExtended, rawFd]);

  const jobsById = useMemo(() => {
    const map = new Map<string, TransmitJobInfo>();
    for (const j of jobs) {
      map.set(j.job_id, j);
    }
    return map;
  }, [jobs]);

  const matchingActiveJob = useMemo(() => {
    if (!currentTargetFrameInfo) return null;
    return findConflictingActiveJob(
      {
        channel: txChannel,
        arbitration_id: currentTargetFrameInfo.arbitrationId,
        is_extended: currentTargetFrameInfo.isExtended,
        is_fd: currentTargetFrameInfo.isFd,
      },
      jobs
    );
  }, [jobs, txChannel, currentTargetFrameInfo]);

  const activeJobsCount = useMemo(() => jobs.filter((j) => j.active).length, [jobs]);

  // Ad-hoc jobs started directly via quick-send (whose job_id is not a saved TX Message List row)
  const adHocJobs = useMemo(() => {
    const savedIds = new Set(txDefinitions.map((d) => d.id));
    return jobs.filter((j) => !savedIds.has(j.job_id));
  }, [jobs, txDefinitions]);

  const editingDefinition = useMemo(
    () => (editingMessageId ? txDefinitions.find((d) => d.id === editingMessageId) || null : null),
    [editingMessageId, txDefinitions]
  );

  const isEditingRowActive = useMemo(() => {
    if (!editingMessageId) return false;
    return Boolean(jobsById.get(editingMessageId)?.active);
  }, [editingMessageId, jobsById]);

  const signalsModeError = useMemo(() => {
    if (txMode !== 'signals') return null;
    if (editMissingDbcId && !dbcDetails[editMissingDbcId]) {
      return `Referenced DBC (${editMissingDbcId}) is not currently loaded. Re-import the .dbc file or select an available DBC / Raw Hex Mode before saving.`;
    }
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
  }, [txMode, editMissingDbcId, dbcDetails, currentDbc, selectedMsg, signalInputs, targetCfg, txChannel]);

  // Validation error for saving/adding a message definition (works even when measurement is stopped!)
  const definitionFormError = useMemo(() => {
    if (!targetCfg) {
      return 'Select a valid target CAN channel.';
    }
    if (txMode === 'signals' && signalsModeError) {
      return signalsModeError;
    }
    if (txMode === 'raw' && !rawValidation.valid) {
      return rawValidation.idError || rawValidation.payloadError || 'Invalid raw CAN frame fields.';
    }
    if (periodic && !validPeriodMs) {
      return 'Cycle period must be between 10 ms and 60,000 ms for cyclic messages.';
    }
    return null;
  }, [targetCfg, txMode, signalsModeError, rawValidation, periodic, validPeriodMs]);

  // Preflight blocker for immediate live bus transmission from the editor
  const preflightBlocker = useMemo(() => {
    if (!targetConn.canTransmit) {
      return targetConn.reasonIfBlocked || 'Target channel is not ready for transmission.';
    }
    if (definitionFormError) {
      return definitionFormError;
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
    definitionFormError,
    periodic,
    matchingActiveJob,
    isPhysicalTarget,
    physicalTxConfirmed,
    txChannel,
    targetCfg,
    periodMs,
  ]);

  const buildPayloadFromEditor = (overridePeriodic?: boolean): TransmitMessagePayload | null => {
    const isPeriodic = overridePeriodic !== undefined ? overridePeriodic : periodic;
    const trimmedName = messageLabel.trim();

    if (txMode === 'signals') {
      if (!currentDbc || !selectedMsg || signalsModeError) return null;
      return {
        ...(trimmedName ? { name: trimmedName } : {}),
        channel: txChannel,
        arbitration_id: selectedMsg.frame_id,
        is_extended: selectedMsg.is_extended,
        is_fd: selectedMsg.is_fd,
        periodic: isPeriodic,
        period_ms: isPeriodic ? periodMs : 100,
        mode: 'signals',
        dbc_id: currentDbc.dbc_id,
        signal_values: signalInputs,
      };
    }

    if (!rawValidation.valid || rawValidation.arbitrationId === null) return null;
    return {
      ...(trimmedName ? { name: trimmedName } : {}),
      channel: txChannel,
      arbitration_id: rawValidation.arbitrationId,
      is_extended: rawExtended,
      is_fd: rawFd,
      periodic: isPeriodic,
      period_ms: isPeriodic ? periodMs : 100,
      mode: 'raw',
      data_hex: rawValidation.normalizedHexPayload,
    };
  };

  // Save new TX Message List row or update existing row WITHOUT transmitting on the bus
  const handleSaveDefinition = async (saveAsNew = false) => {
    if (savingDefinition) return;
    if (definitionFormError) {
      setTxNotice({
        text: `Cannot save TX message definition: ${definitionFormError}`,
        kind: 'error',
      });
      return;
    }

    const isUpdating = Boolean(editingMessageId && !saveAsNew);
    if (isUpdating && isEditingRowActive) {
      setTxNotice({
        text: 'Stop the active cyclic TX row before saving edits to its definition.',
        kind: 'warn',
      });
      return;
    }

    const payload = buildPayloadFromEditor();
    if (!payload) return;

    setSavingDefinition(true);
    try {
      if (isUpdating && editingMessageId) {
        const saved = await api.updateTxMessage(editingMessageId, payload);
        setTxDefinitions((prev) => prev.map((item) => (item.id === saved.id ? saved : item)));
        // Explicitly clear row physical confirmation when edited
        setRowPhysicalConfirmTokens((prev) => {
          if (!(saved.id in prev)) return prev;
          const next = { ...prev };
          delete next[saved.id];
          return next;
        });
        setEditingMessageId(null);
        setMessageLabel('');
        setTxNotice({
          text: `Updated TX list row "${saved.name}" on ${saved.channel} (${
            saved.id_hex || formatCanIdHex(saved.arbitration_id, saved.is_extended)
          } · ${saved.periodic ? `Cyclic ${saved.period_ms} ms` : 'Single-Shot'}). Not transmitted automatically.`,
          kind: 'ok',
        });
      } else {
        const created = await api.createTxMessage(payload);
        setTxDefinitions((prev) => {
          const exists = prev.some((item) => item.id === created.id);
          return exists ? prev.map((item) => (item.id === created.id ? created : item)) : [...prev, created];
        });
        if (saveAsNew) {
          setEditingMessageId(null);
        }
        setMessageLabel('');
        setTxNotice({
          text: `Added "${created.name}" to TX Message List for ${created.channel} (${
            created.id_hex || formatCanIdHex(created.arbitration_id, created.is_extended)
          } · ${created.periodic ? `Cyclic ${created.period_ms} ms` : 'Single-Shot'}). Ready to trigger when measurement is live.`,
          kind: 'ok',
        });
      }
      await refreshTxMessages();
    } catch (err) {
      setTxNotice({
        text: `Failed to save TX message definition: ${err instanceof Error ? err.message : String(err)}`,
        kind: 'error',
      });
    } finally {
      setSavingDefinition(false);
    }
  };

  const handleLoadRowIntoEditor = (def: TransmitMessageDefinition) => {
    const activeJob = jobsById.get(def.id);
    if (activeJob?.active) {
      setTxNotice({
        text: `Row "${def.name}" is currently running cyclic TX. Stop it first before editing.`,
        kind: 'warn',
      });
      return;
    }

    setEditingMessageId(def.id);
    setMessageLabel(def.name || '');
    if (channels[def.channel]) {
      setTxChannel(def.channel);
    }
    setPeriodic(Boolean(def.periodic));
    setPeriodMs(def.period_ms >= 10 ? def.period_ms : 100);

    if (def.mode === 'signals') {
      setTxMode('signals');
      const hasExactDbc = Boolean(def.dbc_id && dbcDetails[def.dbc_id]);
      if (def.dbc_id && !hasExactDbc) {
        setEditMissingDbcId(def.dbc_id);
        pendingSignalDraftRef.current = {
          dbcId: def.dbc_id,
          frameId: def.arbitration_id,
          values: def.signal_values ? { ...def.signal_values } : {},
        };
        setSignalInputs(coerceSavedSignalValues(null, def.signal_values));
      } else {
        setEditMissingDbcId(null);
        const targetDbcId = hasExactDbc
          ? (def.dbc_id as string)
          : availableDbcs[0]?.dbc_id || selectedDbcId;
        const resolvedDbc = dbcDetails[targetDbcId] || null;
        const resolvedMsg =
          resolvedDbc?.messages.find((m) => m.frame_id === def.arbitration_id) || null;

        pendingSignalDraftRef.current = {
          dbcId: targetDbcId || null,
          frameId: def.arbitration_id,
          values: def.signal_values ? { ...def.signal_values } : {},
        };
        if (targetDbcId) {
          setSelectedDbcId(targetDbcId);
        }
        setSelectedFrameId(def.arbitration_id);
        if (resolvedMsg) {
          setSignalInputs(coerceSavedSignalValues(resolvedMsg, def.signal_values));
        } else if (def.signal_values) {
          setSignalInputs(coerceSavedSignalValues(null, def.signal_values));
        }
      }
    } else {
      setEditMissingDbcId(null);
      pendingSignalDraftRef.current = null;
      setTxMode('raw');
      setRawExtended(Boolean(def.is_extended));
      setRawFd(Boolean(def.is_fd));
      setRawIdHex(def.id_hex || formatCanIdHex(def.arbitration_id, Boolean(def.is_extended)));
      setRawDataHex(normalizeDisplayDataHex(def.data_hex));
    }

    setTxNotice({
      text: `Editing "${def.name}" (${
        def.id_hex || formatCanIdHex(def.arbitration_id, def.is_extended)
      } on ${def.channel}). Modify fields above and click "Update TX Message" (no frames are sent while editing).`,
      kind: 'info',
    });
  };

  const handleCancelEdit = () => {
    pendingSignalDraftRef.current = null;
    setEditMissingDbcId(null);
    setEditingMessageId(null);
    setMessageLabel('');
  };

  const handleDeleteDefinition = async (def: TransmitMessageDefinition) => {
    if (busyRowId) return;
    const activeJob = jobsById.get(def.id);
    if (activeJob?.active) {
      setTxNotice({
        text: `Stop active cyclic transmission on "${def.name}" before removing it from the TX list.`,
        kind: 'warn',
      });
      return;
    }

    setBusyRowId(def.id);
    try {
      await api.deleteTxMessage(def.id);
      setTxDefinitions((prev) => prev.filter((item) => item.id !== def.id));
      setRowPhysicalConfirmTokens((prev) => {
        if (!(def.id in prev)) return prev;
        const next = { ...prev };
        delete next[def.id];
        return next;
      });
      setRowRunOutcomes((prev) => {
        if (!(def.id in prev)) return prev;
        const next = { ...prev };
        delete next[def.id];
        return next;
      });
      if (editingMessageId === def.id) {
        setEditingMessageId(null);
        setMessageLabel('');
      }
      setTxNotice({
        text: `Removed "${def.name}" from TX Message List.`,
        kind: 'info',
      });
      await refreshTxMessages();
    } catch (err) {
      setTxNotice({
        text: `Failed to remove "${def.name}": ${err instanceof Error ? err.message : String(err)}`,
        kind: 'error',
      });
    } finally {
      setBusyRowId(null);
    }
  };

  const handleToggleRowPhysicalConfirm = async (def: TransmitMessageDefinition, checked: boolean) => {
    const chCfg = channels[def.channel];
    const token = buildRowPhysicalConfirmToken(def, chCfg, status, status.channels[def.channel]);
    let confirmed = false;
    if (checked && token) {
      try {
        const grant = await api.confirmTxMessage(def.id);
        rowPhysicalGrants.current[def.id] = grant.confirmation_token;
        confirmed = true;
      } catch (err) {
        setTxNotice({
          text: `Could not confirm "${def.name}": ${err instanceof Error ? err.message : String(err)}`,
          kind: 'error',
        });
      }
    }
    if (!confirmed) delete rowPhysicalGrants.current[def.id];
    setRowPhysicalConfirmTokens((prev) => {
      const next = { ...prev };
      if (confirmed && token) {
        next[def.id] = token;
      } else {
        delete next[def.id];
      }
      return next;
    });
  };

  const handleTriggerDefinitionRow = async (def: TransmitMessageDefinition) => {
    if (busyRowId || sending) return;

    const rowCh = channels[def.channel];
    const rowStats = status.channels[def.channel];
    const rowConn = summarizeChannelConnection(rowCh, status, rowStats);
    const rowIsPhys = rowCh ? isPhysicalHardwareInterface(rowCh.interface) : false;

    if (!rowConn.canTransmit || !rowCh) {
      setTxNotice({
        text: `Cannot transmit "${def.name}": ${
          rowConn.reasonIfBlocked || `Channel ${def.channel} is not ready.`
        }`,
        kind: 'error',
      });
      return;
    }

    if (def.periodic) {
      const conflict = findConflictingActiveJob(
        {
          excludeJobId: def.id,
          channel: def.channel,
          arbitration_id: def.arbitration_id,
          is_extended: def.is_extended,
          is_fd: def.is_fd,
        },
        jobs
      );
      if (conflict) {
        setTxNotice({
          text: `Cannot start "${def.name}": another cyclic job (${conflict.id_hex}) with the same channel/ID/format is already running on ${def.channel}. Stop it first.`,
          kind: 'warn',
        });
        return;
      }
    }

    if (rowIsPhys) {
      const expectedToken = buildRowPhysicalConfirmToken(def, rowCh, status, rowStats);
      const isConfirmed = Boolean(expectedToken && rowPhysicalConfirmTokens[def.id] === expectedToken);
      if (!isConfirmed) {
        setTxNotice({
          text: `Check the physical bus confirmation box on row "${def.name}" before sending to ${def.channel} (${rowCh.interface}:${rowCh.hardware_channel}).`,
          kind: 'warn',
        });
        return;
      }
    }

    const targetLabel = `${def.channel} (${rowCh.interface}:${rowCh.hardware_channel})`;
    const wireDisclaimer = rowIsPhys
      ? 'Driver acceptance only; peer ACK / reception on the wire is not confirmed.'
      : '';

    setBusyRowId(def.id);
    try {
      const res = await api.startTxMessage(def.id, rowPhysicalGrants.current[def.id]);
      const resCounters = getJobTxCounters(res);
      setRowRunOutcomes((prev) => ({
        ...prev,
        [def.id]: {
          sentCount: resCounters.accepted,
          attemptCount: resCounters.attempts,
          failedCount: resCounters.failed,
          hasAttemptBreakdown: resCounters.hasAttemptBreakdown,
          lastError: res.last_error ?? null,
          dataHex: res.data_hex || def.data_hex,
        },
      }));

      const jobReason = formatJobDiagReason(res.last_error, res.active);
      const hasWriteFailure = resCounters.failed > 0 || Boolean(res.last_error);

      setTxNotice({
        text: def.periodic
          ? `Cyclic TX row "${def.name}" (${res.id_hex}) ${
              res.active ? `started every ${res.period_ms} ms` : 'stopped'
            } on ${targetLabel}.${jobReason ? ` ${jobReason}.` : ''} ${wireDisclaimer}`
          : hasWriteFailure
          ? `Single-shot TX issue for "${def.name}" (${res.id_hex}) on ${targetLabel} — attempts ${resCounters.attempts}, driver-accepted ${resCounters.accepted}, failed ${resCounters.failed}.${
              res.last_error ? ` Error: ${res.last_error}` : ''
            }`
          : `Single-shot TX accepted by driver for "${def.name}" (${res.id_hex}) on ${targetLabel} [${
              res.data_hex || '0 bytes'
            }]. ${wireDisclaimer}`,
        kind: hasWriteFailure || (def.periodic && !res.active) ? 'warn' : 'ok',
      });

      await Promise.all([refreshJobsAndLogs(), refreshTxMessages()]);
      await onStatusChange().catch(() => {
        setTxNotice({
          text: `TX write submitted to driver on ${targetLabel}. Status refresh failed; check channel counters and Trace before retrying.`,
          kind: 'warn',
        });
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      setRowRunOutcomes((prev) => {
        const existing = prev[def.id];
        return {
          ...prev,
          [def.id]: {
            sentCount: existing?.sentCount ?? 0,
            attemptCount: (existing?.attemptCount ?? 0) + 1,
            failedCount: (existing?.failedCount ?? 0) + 1,
            hasAttemptBreakdown: true,
            lastError: errMsg,
            dataHex: existing?.dataHex ?? def.data_hex,
          },
        };
      });
      setTxNotice({
        text: `Transmit failed for "${def.name}" on ${targetLabel}: ${errMsg}`,
        kind: 'error',
      });
      await refreshJobsAndLogs();
    } finally {
      // Consume physical confirmation on each explicit physical transmit/start action
      if (rowIsPhys) {
        delete rowPhysicalGrants.current[def.id];
        setRowPhysicalConfirmTokens((prev) => {
          if (!(def.id in prev)) return prev;
          const next = { ...prev };
          delete next[def.id];
          return next;
        });
      }
      setBusyRowId(null);
    }
  };

  // One builder for confirming and sending, so both describe the same frame.
  const buildQuickSendPayload = (isPeriodic: boolean): TransmitMessagePayload | null => {
    const schedule = { periodic: isPeriodic, period_ms: isPeriodic ? periodMs : 100 };
    if (txMode === 'signals') {
      if (!currentDbc || !selectedMsg || signalsModeError) return null;
      return {
        channel: txChannel,
        arbitration_id: selectedMsg.frame_id,
        is_extended: selectedMsg.is_extended,
        is_fd: selectedMsg.is_fd,
        ...schedule,
        mode: 'signals',
        dbc_id: currentDbc.dbc_id,
        signal_values: signalInputs,
      };
    }
    if (!rawValidation.valid || rawValidation.arbitrationId === null) return null;
    return {
      channel: txChannel,
      arbitration_id: rawValidation.arbitrationId,
      is_extended: rawExtended,
      is_fd: rawFd,
      ...schedule,
      mode: 'raw',
      data_hex: rawValidation.normalizedHexPayload,
    };
  };

  const quickSendInputError = () =>
    txMode === 'signals'
      ? signalsModeError || 'Select a valid DBC database and message before sending.'
      : rawValidation.idError || rawValidation.payloadError || 'Invalid CAN ID or payload.';

  const handleToggleQuickSendConfirm = async (checked: boolean) => {
    const seq = ++quickSendGrantSeq.current;
    setQuickSendGrant(null);
    if (!checked) return;
    const payload = buildQuickSendPayload(periodic);
    if (!payload) {
      setTxNotice({ text: `Cannot confirm this message: ${quickSendInputError()}`, kind: 'error' });
      return;
    }
    try {
      const grant = await api.confirmTransmit(payload);
      if (seq === quickSendGrantSeq.current) setQuickSendGrant(grant.confirmation_token);
    } catch (err) {
      if (seq !== quickSendGrantSeq.current) return;
      setTxNotice({
        text: `Could not confirm this message: ${err instanceof Error ? err.message : String(err)}`,
        kind: 'error',
      });
    }
  };

  // Immediate Quick-Send from Editor (preserves direct Single-Shot & ad-hoc workflow)
  const handleTransmit = async (forcePeriodic?: boolean) => {
    const isPeriodic = forcePeriodic !== undefined ? forcePeriodic : periodic;

    if (sending || preflightBlocker || !targetCfg || (isPhysicalTarget && isPeriodic !== periodic)) {
      return;
    }

    const targetLabel = `${txChannel} (${targetCfg.interface}:${targetCfg.hardware_channel})`;
    const wireDisclaimer = isPhysicalTarget
      ? 'Driver acceptance only; peer ACK / reception on the wire is not confirmed.'
      : '';

    setSending(true);
    try {
      const payload = buildQuickSendPayload(isPeriodic);
      if (!payload) {
        setTxNotice({
          text: `Transmit blocked in ${
            txMode === 'signals' ? 'DBC Signals' : 'Raw Hex'
          } Mode: ${quickSendInputError()}`,
          kind: 'error',
        });
        return;
      }
      const res = await api.sendTransmit({
        ...payload,
        confirmation_token: quickSendGrant ?? undefined,
      });

      if (txMode === 'signals') {
        const messageName = selectedMsg?.name ?? res.message_name ?? '';
        const jobReason = formatJobDiagReason(res.last_error, res.active);
        const resCounters = getJobTxCounters(res);
        const hasWriteFailure = resCounters.failed > 0 || Boolean(res.last_error);
        setTxNotice({
          text: isPeriodic
            ? `Cyclic TX job ${res.active ? 'started' : 'stopped'} on ${targetLabel}: ${messageName} (${res.id_hex}) every ${periodMs} ms.${
                jobReason ? ` ${jobReason}.` : ''
              } ${wireDisclaimer}`
            : hasWriteFailure
            ? `Single-shot TX write issue on ${targetLabel}: ${messageName} (${res.id_hex}) — attempts ${resCounters.attempts}, driver-accepted ${resCounters.accepted}, failed ${resCounters.failed}.${
                res.last_error ? ` Error: ${res.last_error}` : ''
              }`
            : `Single-shot TX accepted by driver on ${targetLabel}: ${messageName} (${res.id_hex}) [${res.data_hex || '0 bytes'}]. ${wireDisclaimer}`,
          kind: hasWriteFailure || (isPeriodic && !res.active) ? 'warn' : 'ok',
        });
      } else {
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
      quickSendGrantSeq.current += 1;
      setQuickSendGrant(null);
      setSending(false);
    }
  };

  const handleStopJob = async (jobId: string, label?: string) => {
    setBusyRowId(jobId);
    try {
      const existingJob = jobsById.get(jobId);
      if (existingJob) {
        const counts = getJobTxCounters(existingJob);
        setRowRunOutcomes((prev) => ({
          ...prev,
          [jobId]: {
            sentCount: counts.accepted,
            attemptCount: counts.attempts,
            failedCount: counts.failed,
            hasAttemptBreakdown: counts.hasAttemptBreakdown,
            lastError: existingJob.last_error ?? null,
            dataHex: existingJob.data_hex,
          },
        }));
      }
      await api.stopTxJob(jobId);
      await refreshJobsAndLogs();
      setTxNotice({
        text: `Stopped cyclic transmit ${label ? `for "${label}"` : `job ${jobId}`}.`,
        kind: 'info',
      });
    } catch (err) {
      setTxNotice({
        text: `Failed to stop ${label || jobId}: ${err instanceof Error ? err.message : String(err)}`,
        kind: 'error',
      });
    } finally {
      setBusyRowId(null);
    }
  };

  const handleStopAllJobs = async () => {
    const runningJobs = jobs.filter((j) => j.active);
    const targets = runningJobs.length > 0 ? runningJobs : jobs;
    try {
      await Promise.all(targets.map((j) => api.stopTxJob(j.job_id)));
      await refreshJobsAndLogs();
      setTxNotice({ text: 'Stopped all active cyclic transmit jobs.', kind: 'info' });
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

  const handleImportLogFile = async (file: File) => {
    if (importingLog) return;
    const precheck = validateLogImportFile(file);
    if (!precheck.valid) {
      setLogImportNotice({
        text: precheck.error || 'Unsupported log file.',
        kind: 'error',
      });
      return;
    }

    setImportingLog(true);
    setLogImportNotice(null);
    try {
      const uploaded = await api.uploadLogFile(file);
      await refreshJobsAndLogs();
      setLogImportNotice({
        text: `Imported "${uploaded.filename}" (${formatLogByteSize(uploaded.size_bytes)}) — ready for Offline Replay, UDS Viewer, Scripts, and PDF reports.`,
        kind: 'ok',
      });
    } catch (err) {
      setLogImportNotice({
        text: err instanceof Error ? err.message : 'Failed to import log file.',
        kind: 'error',
      });
    } finally {
      setImportingLog(false);
    }
  };

  const targetModeBadge = targetCfg ? getInterfaceShortBadge(targetCfg) : null;
  const defaultGeneratedName =
    txMode === 'signals' && selectedMsg
      ? selectedMsg.name
      : rawValidation.arbitrationId !== null
      ? `Frame ${formatCanIdHex(rawValidation.arbitrationId, rawExtended)}`
      : 'Custom TX Frame';

  return (
    <div className="split-grid" style={{ flex: 1 }}>
      {/* Left Pane: Interactive Generator & PCAN-View Style TX Message List */}
      <section className="panel" aria-label="Interactive CAN Transmit Generator">
        <div className="panel-header">
          <div className="panel-title-group">
            <h2 className="panel-title">Transmit Editor &amp; TX Message List</h2>
            <span className="badge badge-sky">
              {txDefinitions.length} saved {txDefinitions.length === 1 ? 'msg' : 'msgs'}
            </span>
            <span className={`badge ${activeJobsCount > 0 ? 'badge-emerald' : ''}`}>
              {activeJobsCount} cyclic {activeJobsCount === 1 ? 'job' : 'jobs'} running
            </span>
            <span className={`badge ${periodic ? 'badge-amber' : 'badge-sky'}`}>
              {periodic ? `EDITOR: CYCLIC (${periodMs} ms)` : 'EDITOR: SINGLE-SHOT'}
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
              onClick={() => {
                setEditMissingDbcId(null);
                setTxMode('raw');
              }}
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
                <strong>Live TX Disabled:</strong> {targetConn.reasonIfBlocked}{' '}
                <span style={{ color: 'var(--text-secondary)' }}>
                  (You can still prepare, add, and edit rows in the <strong>TX Message List</strong> below without
                  transmitting.)
                </span>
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

          {/* Active Row Edit Banner */}
          {editingDefinition && (
            <div
              className="diag-callout"
              style={{
                borderColor: 'hsla(199, 88%, 54%, 0.45)',
                background: 'var(--accent-sky-dim)',
                flexDirection: 'row',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '8px',
              }}
            >
              <div>
                <strong style={{ color: 'var(--accent-sky)' }}>
                  Editing TX List Row: {editingDefinition.name}
                </strong>{' '}
                <span className="mono text-xs" style={{ color: 'var(--text-secondary)' }}>
                  ({editingDefinition.channel} ·{' '}
                  {editingDefinition.id_hex ||
                    formatCanIdHex(editingDefinition.arbitration_id, editingDefinition.is_extended)}
                  ) — saving updates the definition only and resets physical confirmation.
                </span>
              </div>
              <button
                id="btn-tx-cancel-edit"
                type="button"
                className="btn btn-xs"
                onClick={handleCancelEdit}
              >
                Cancel Edit
              </button>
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
              <label htmlFor="inp-tx-msg-name">Row Label / Comment (Optional)</label>
              <input
                id="inp-tx-msg-name"
                name="tx_msg_name"
                type="text"
                className="input"
                placeholder={`e.g. ${defaultGeneratedName}`}
                value={messageLabel}
                onChange={(e) => setMessageLabel(e.target.value)}
              />
            </div>

            <div className="form-field full">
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
                    title="Send one CAN frame on manual trigger (default)"
                  >
                    Single-Shot (1×)
                  </button>
                  <button
                    id="btn-schedule-cyclic"
                    type="button"
                    aria-pressed={periodic}
                    className={`segmented-btn ${periodic ? 'active' : ''}`}
                    onClick={() => setPeriodic(true)}
                    title="Repeat CAN frame on a fixed cycle interval when started (does not auto-send)"
                  >
                    Cyclic (Periodic)
                  </button>
                </div>

                {periodic ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flex: 1, minWidth: '165px' }}>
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
                      ms (
                      {validPeriodMs && periodMs > 0
                        ? `${(1000 / periodMs).toFixed(periodMs >= 1000 ? 2 : 1)} Hz`
                        : '10–60000 ms'}
                      )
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
                    <strong>Bus &amp; Hardware Config</strong> (or <code>{formatShortcut('O', status.platform_capabilities)}</code>), or switch to{' '}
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
                          setEditMissingDbcId(null);
                          pendingSignalDraftRef.current = null;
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
                        onChange={(e) => {
                          pendingSignalDraftRef.current = null;
                          setSelectedFrameId(Number(e.target.value));
                        }}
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
                              value={
                                Number.isNaN(signalInputs[sig.name])
                                  ? ''
                                  : (signalInputs[sig.name] ?? 0)
                              }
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
                  style={rawValidation.idError ? { borderColor: 'var(--accent-coral)' } : undefined}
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
                      Parsed ID: {formatCanIdHex(rawValidation.arbitrationId, rawExtended)} (
                      {rawValidation.arbitrationId})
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
                    rawValidation.payloadError ? { borderColor: 'var(--accent-coral)' } : undefined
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

          {/* Explicit Physical Bus Confirmation Guard for Immediate Editor Quick-Send */}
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
                onChange={(e) => void handleToggleQuickSendConfirm(e.target.checked)}
              />
              <span>
                <strong>Quick-Send Guard:</strong> I confirm immediately transmitting{' '}
                {periodic ? `cyclic (${periodMs} ms)` : 'single-shot'} frames from the editor onto physical CAN bus{' '}
                <strong className="mono">{txChannel}</strong> (
                <code className="mono">
                  {targetCfg.interface}:{targetCfg.hardware_channel || '<none>'}
                </code>{' '}
                @ <span className="mono">{Math.round(targetCfg.bitrate / 1000)} kbps</span>).{' '}
                <span className="text-muted-xs">(Not needed to save/edit rows in the TX Message List.)</span>
              </span>
            </label>
          )}

          {/* Editor Action Bar: Save/Update TX List (works offline!) + Direct Quick-Send */}
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            {editingMessageId ? (
              <>
                <button
                  id="btn-tx-update-message"
                  type="button"
                  className="btn btn-primary"
                  disabled={savingDefinition || Boolean(definitionFormError) || isEditingRowActive}
                  onClick={() => void handleSaveDefinition(false)}
                  title={
                    isEditingRowActive
                      ? 'Stop the active cyclic row before updating its definition'
                      : definitionFormError || 'Save edits to this TX Message List row without transmitting'
                  }
                >
                  {savingDefinition ? 'Saving...' : '✓ Update TX Message'}
                </button>
                <button
                  id="btn-tx-save-as-new"
                  type="button"
                  className="btn"
                  disabled={savingDefinition || Boolean(definitionFormError)}
                  onClick={() => void handleSaveDefinition(true)}
                  title={definitionFormError || 'Add a new row to TX Message List with these values (no TX)'}
                >
                  + Save as New Row
                </button>
                <button
                  id="btn-tx-cancel-edit-inline"
                  type="button"
                  className="btn"
                  disabled={savingDefinition}
                  onClick={handleCancelEdit}
                >
                  Cancel
                </button>
              </>
            ) : (
              <button
                id="btn-tx-add-to-list"
                type="button"
                className="btn btn-primary"
                disabled={savingDefinition || Boolean(definitionFormError)}
                onClick={() => void handleSaveDefinition(false)}
                title={
                  definitionFormError ||
                  'Add message definition to TX Message List without transmitting (works while stopped or running)'
                }
              >
                {savingDefinition ? 'Adding...' : '+ Add to TX List'}
              </button>
            )}

            <span
              aria-hidden="true"
              style={{
                width: '1px',
                height: '22px',
                background: 'var(--border-default)',
                margin: '0 2px',
              }}
            />

            {!periodic ? (
              <button
                id="btn-tx-send-single"
                type="button"
                className="btn"
                disabled={sending || Boolean(preflightBlocker)}
                onClick={() => void handleTransmit(false)}
                title={
                  preflightBlocker ||
                  `Immediately submit one single-shot frame to ${txChannel} (${targetCfg?.interface || 'bus'}) driver`
                }
              >
                {sending ? 'Sending...' : `Send Single Shot Now → ${txChannel}`}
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
                  `Immediately start ad-hoc cyclic transmission every ${periodMs} ms on ${txChannel}`
                }
              >
                {sending
                  ? 'Starting Cyclic Job...'
                  : `▶ Quick-Start Cyclic (${periodMs} ms) → ${txChannel}`}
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
                ■ Stop All Cyclic ({activeJobsCount})
              </button>
            )}
          </div>

          {definitionFormError && (
            <div className="text-xs" style={{ color: 'var(--accent-coral)' }}>
              {definitionFormError}
            </div>
          )}
          {!definitionFormError && preflightBlocker && targetConn.canTransmit && (
            <div className="text-xs" style={{ color: 'var(--accent-amber)' }}>
              Quick-Send note: {preflightBlocker}
            </div>
          )}

          {/* =====================================================================
              PCAN-View Style TX Message List (Saved Editable Definitions + Live TX)
             ===================================================================== */}
          <div>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '8px',
                marginBottom: '6px',
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <h3 className="section-heading" id="tx-message-list-heading">
                  TX Message List ({txDefinitions.length})
                </h3>
                <span className="text-muted-xs">
                  Add/edit rows anytime (no auto-TX) · Per-row physical guard · Counts show attempts / driver-accepted /
                  failed (never wire ACK)
                </span>
              </div>
              {activeJobsCount > 0 && (
                <button
                  id="btn-tx-list-stop-all"
                  type="button"
                  className="btn btn-stop btn-xs"
                  onClick={() => void handleStopAllJobs()}
                >
                  ■ Stop All Running ({activeJobsCount})
                </button>
              )}
            </div>

            <div style={{ overflowX: 'auto' }}>
              <table className="data-table" aria-labelledby="tx-message-list-heading">
                <thead>
                  <tr>
                    <th>Channel</th>
                    <th>ID / Name &amp; Format</th>
                    <th>Schedule</th>
                    <th>Payload &amp; Signals</th>
                    <th title="Total write attempts / Driver-accepted writes / Failed driver writes">
                      Attempts / Accepted / Failed
                    </th>
                    <th>Status &amp; Physical Guard</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {txDefinitions.length === 0 && (
                    <tr>
                      <td colSpan={7} style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '16px' }}>
                        TX Message List is empty. Configure a Raw Hex or DBC Signal frame above and click{' '}
                        <strong>+ Add to TX List</strong> (works while measurement is stopped or running, without
                        transmitting).
                      </td>
                    </tr>
                  )}

                  {txDefinitions.map((def) => {
                    const rowCh = channels[def.channel];
                    const rowStats = status.channels[def.channel];
                    const rowConn = summarizeChannelConnection(rowCh, status, rowStats);
                    const rowIsPhys = rowCh ? isPhysicalHardwareInterface(rowCh.interface) : false;
                    const liveJob = jobsById.get(def.id) || null;
                    const isActive = Boolean(liveJob?.active);
                    const isEditingThis = editingMessageId === def.id;
                    const isRowBusy = busyRowId === def.id;

                    const idHexDisplay =
                      def.id_hex || formatCanIdHex(def.arbitration_id, Boolean(def.is_extended));
                    const formatBadge = formatCanFrameFormatBadge(
                      Boolean(def.is_extended),
                      Boolean(def.is_fd)
                    );
                    const { dbc: rowDbc, message: rowDbcMsg } = resolveDefinitionDbcMessage(
                      def,
                      dbcDetails
                    );
                    const displayHex = normalizeDisplayDataHex(
                      liveJob?.data_hex || rowRunOutcomes[def.id]?.dataHex || def.data_hex
                    );
                    const dlcBytes = countPayloadHexBytes(displayHex);
                    const signalPreview = summarizeSignalValuesPreview(def, dbcDetails, 3);

                    const liveCounts = liveJob ? getJobTxCounters(liveJob) : null;
                    const lastOutcome = rowRunOutcomes[def.id] || null;
                    const hasCounts = Boolean(liveCounts || lastOutcome);
                    const attempts = liveCounts?.attempts ?? lastOutcome?.attemptCount ?? 0;
                    const accepted = liveCounts?.accepted ?? lastOutcome?.sentCount ?? 0;
                    const failed = liveCounts?.failed ?? lastOutcome?.failedCount ?? 0;
                    const showBreakdown =
                      liveCounts?.hasAttemptBreakdown ?? lastOutcome?.hasAttemptBreakdown ?? false;

                    const rawLastErr = liveJob
                      ? liveJob.last_error
                      : lastOutcome?.lastError ?? null;
                    const rowDiag = formatJobDiagReason(rawLastErr, isActive);
                    const chWarn =
                      isActive && !rowDiag
                        ? describeBusWarningOrTxError(rowStats?.bus_warning, rowStats?.last_tx_error)
                        : null;

                    const conflictJob =
                      !isActive && def.periodic
                        ? findConflictingActiveJob(
                            {
                              excludeJobId: def.id,
                              channel: def.channel,
                              arbitration_id: def.arbitration_id,
                              is_extended: def.is_extended,
                              is_fd: def.is_fd,
                            },
                            jobs
                          )
                        : null;

                    const expectedPhysToken = rowIsPhys
                      ? buildRowPhysicalConfirmToken(def, rowCh, status, rowStats)
                      : null;
                    const rowPhysConfirmed = Boolean(
                      expectedPhysToken && rowPhysicalConfirmTokens[def.id] === expectedPhysToken
                    );

                    const startDisabledReason = !rowConn.canTransmit
                      ? rowConn.reasonIfBlocked || `${def.channel} is not ready for TX.`
                      : conflictJob
                      ? `Duplicate active cyclic job (${conflictJob.id_hex} @ ${conflictJob.period_ms} ms) is already running on ${def.channel} with the same ID/format.`
                      : rowIsPhys && !rowPhysConfirmed
                      ? `Confirm physical TX on this row before sending to ${def.channel} (${rowCh?.interface}:${rowCh?.hardware_channel}).`
                      : null;

                    return (
                      <tr
                        key={def.id}
                        id={`tx-msg-row-${def.id}`}
                        className={isEditingThis ? 'row-selected' : undefined}
                      >
                        {/* Channel & Bus Type */}
                        <td className="mono">
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                              <strong>{def.channel}</strong>
                              {rowCh && (
                                <span className={`badge ${rowIsPhys ? 'badge-teal' : 'badge-sky'}`}>
                                  {rowIsPhys ? `HW:${rowCh.interface}` : rowCh.interface === 'virtual' ? 'SIM' : rowCh.interface}
                                </span>
                              )}
                            </div>
                            {rowCh && (
                              <span className="text-muted-xs">
                                {rowCh.hardware_channel || 'no-dev'} · {Math.round(rowCh.bitrate / 1000)}k
                              </span>
                            )}
                          </div>
                        </td>

                        {/* ID / Name / Mode / Format */}
                        <td style={{ whiteSpace: 'normal', minWidth: '155px' }}>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' }}>
                              <strong className="mono">{idHexDisplay}</strong>
                              <span className="badge mono">{formatBadge}</span>
                              <span className={`badge ${def.mode === 'signals' ? 'badge-sky' : ''}`}>
                                {def.mode === 'signals' ? 'DBC' : 'RAW'}
                              </span>
                            </div>
                            <span className="text-xs" style={{ color: 'var(--text-primary)', fontWeight: 600 }}>
                              {def.name}
                            </span>
                            {def.mode === 'signals' && (rowDbcMsg || def.dbc_id) && (
                              <span className="text-muted-xs mono">
                                {rowDbc ? rowDbc.filename : def.dbc_id}
                                {rowDbcMsg && rowDbcMsg.name !== def.name ? ` · ${rowDbcMsg.name}` : ''}
                              </span>
                            )}
                          </div>
                        </td>

                        {/* Schedule & Period */}
                        <td className="mono">
                          {def.periodic ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                              <span className="badge badge-amber">Cyclic · {def.period_ms} ms</span>
                              <span className="text-muted-xs">
                                {def.period_ms > 0
                                  ? `${(1000 / def.period_ms).toFixed(def.period_ms >= 1000 ? 2 : 1)} Hz`
                                  : '—'}
                              </span>
                            </div>
                          ) : (
                            <span className="badge badge-sky">Single (1×)</span>
                          )}
                        </td>

                        {/* Encoded Payload & Signal Preview */}
                        <td style={{ whiteSpace: 'normal', minWidth: '185px' }}>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                            <div className="mono text-xs">
                              <span className="text-muted-xs">[{dlcBytes}B]</span>{' '}
                              <span style={{ color: 'var(--text-primary)' }}>
                                {displayHex || (dlcBytes === 0 ? '(empty 0B)' : '—')}
                              </span>
                            </div>
                            {signalPreview && (
                              <div
                                className="mono text-muted-xs"
                                title={Object.entries(def.signal_values || {})
                                  .map(([k, v]) => `${k}=${v}`)
                                  .join(', ')}
                              >
                                {signalPreview}
                              </div>
                            )}
                          </div>
                        </td>

                        {/* Live Attempts / Driver-Accepted / Failed Counters */}
                        <td className="mono">
                          {!hasCounts ? (
                            <span className="text-muted-xs">0 (not sent)</span>
                          ) : showBreakdown ? (
                            <span>
                              <span title="Total software transmit write attempts">{attempts} att</span>
                              {' · '}
                              <span
                                style={{ color: 'var(--accent-emerald)' }}
                                title="Accepted by python-can / adapter driver queue (never confirms peer ACK)"
                              >
                                {accepted} acc
                              </span>
                              {' · '}
                              <span
                                style={{
                                  color: failed > 0 ? 'var(--accent-coral)' : 'var(--text-muted)',
                                }}
                                title="Driver write calls rejected or failed"
                              >
                                {failed} fail
                              </span>
                            </span>
                          ) : (
                            <span
                              style={{ color: 'var(--accent-emerald)' }}
                              title="Accepted by python-can / adapter driver queue (never confirms peer ACK)"
                            >
                              {accepted} driver-accepted
                            </span>
                          )}
                        </td>

                        {/* Row Status, Errors, Conflict Warning & Per-Row Physical Confirmation */}
                        <td style={{ whiteSpace: 'normal', minWidth: '200px' }}>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' }}>
                              {isActive ? (
                                <span className="badge badge-emerald">
                                  ● Running ({liveJob?.period_ms ?? def.period_ms} ms)
                                </span>
                              ) : liveJob && !liveJob.active ? (
                                <span className="badge badge-coral">■ Stopped</span>
                              ) : (
                                <span className="badge">
                                  {rowConn.canTransmit ? 'Ready (Idle)' : rowConn.stateLabel}
                                </span>
                              )}
                              {isEditingThis && <span className="badge badge-sky">Editing</span>}
                              {chWarn && (
                                <span className={`badge ${chWarn.badgeClass}`} title={chWarn.guidance}>
                                  ⚠ {chWarn.shortBadge}
                                </span>
                              )}
                            </div>

                            {conflictJob && (
                              <span className="text-xs" style={{ color: 'var(--accent-amber)' }}>
                                Duplicate ID/format active on {def.channel} ({conflictJob.period_ms} ms)
                              </span>
                            )}

                            {rowDiag && (
                              <span
                                className="text-xs mono"
                                style={{
                                  color: isActive ? 'var(--accent-amber)' : 'var(--accent-coral)',
                                }}
                              >
                                {rowDiag}
                              </span>
                            )}

                            {!rowDiag && chWarn && (
                              <span className="text-xs" style={{ color: 'var(--accent-amber)' }}>
                                {chWarn.headline} (possible missing ACK / peer)
                              </span>
                            )}

                            {/* Explicit Per-Row Physical Bus Confirmation (resets on edit/disconnect/channel change) */}
                            {rowIsPhys && !isActive && rowCh && (
                              <label
                                htmlFor={`chk-row-phys-${def.id}`}
                                className="text-xs"
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '5px',
                                  color: rowConn.canTransmit
                                    ? 'var(--accent-amber)'
                                    : 'var(--text-muted)',
                                  cursor: rowConn.canTransmit ? 'pointer' : 'not-allowed',
                                  userSelect: 'none',
                                }}
                                title={
                                  rowConn.canTransmit
                                    ? `Explicitly confirm sending ${
                                        def.periodic ? `cyclic (${def.period_ms} ms)` : 'single-shot'
                                      } onto physical ${rowCh.interface}:${rowCh.hardware_channel}`
                                    : rowConn.reasonIfBlocked || 'Connect channel before confirming physical TX'
                                }
                              >
                                <input
                                  id={`chk-row-phys-${def.id}`}
                                  type="checkbox"
                                  disabled={!rowConn.canTransmit || isRowBusy}
                                  checked={rowPhysConfirmed}
                                  onChange={(e) =>
                                    void handleToggleRowPhysicalConfirm(def, e.target.checked)
                                  }
                                />
                                <span>
                                  Confirm physical {rowCh.interface} TX
                                </span>
                              </label>
                            )}
                          </div>
                        </td>

                        {/* Independent Row Controls: Start/Stop Cyclic, Send Single, Edit, Remove */}
                        <td>
                          <div style={{ display: 'flex', gap: '5px', alignItems: 'center', flexWrap: 'wrap' }}>
                            {isActive ? (
                              <button
                                id={`btn-tx-row-stop-${def.id}`}
                                type="button"
                                className="btn btn-stop btn-xs"
                                disabled={isRowBusy}
                                onClick={() => void handleStopJob(def.id, def.name)}
                                title={`Stop cyclic transmission for "${def.name}"`}
                              >
                                {isRowBusy ? 'Stopping...' : '■ Stop'}
                              </button>
                            ) : def.periodic ? (
                              <button
                                id={`btn-tx-row-start-${def.id}`}
                                type="button"
                                className="btn btn-start btn-xs"
                                disabled={isRowBusy || Boolean(startDisabledReason)}
                                onClick={() => void handleTriggerDefinitionRow(def)}
                                title={
                                  startDisabledReason ||
                                  `Start cyclic transmission (${def.period_ms} ms) for "${def.name}"`
                                }
                              >
                                {isRowBusy ? 'Starting...' : '▶ Start'}
                              </button>
                            ) : (
                              <button
                                id={`btn-tx-row-send-${def.id}`}
                                type="button"
                                className="btn btn-primary btn-xs"
                                disabled={isRowBusy || Boolean(startDisabledReason)}
                                onClick={() => void handleTriggerDefinitionRow(def)}
                                title={
                                  startDisabledReason ||
                                  `Send one single-shot frame for "${def.name}"`
                                }
                              >
                                {isRowBusy ? 'Sending...' : 'Send 1×'}
                              </button>
                            )}

                            <button
                              id={`btn-tx-row-edit-${def.id}`}
                              type="button"
                              className={`btn btn-xs ${isEditingThis ? 'btn-active' : ''}`}
                              disabled={isActive || isRowBusy}
                              onClick={() => handleLoadRowIntoEditor(def)}
                              title={
                                isActive
                                  ? 'Stop active cyclic transmission before editing this row'
                                  : `Load "${def.name}" into editor above`
                              }
                            >
                              Edit
                            </button>

                            <button
                              id={`btn-tx-row-delete-${def.id}`}
                              type="button"
                              className="btn btn-xs btn-danger-ghost"
                              disabled={isActive || isRowBusy}
                              onClick={() => void handleDeleteDefinition(def)}
                              title={
                                isActive
                                  ? 'Stop active cyclic transmission before removing this row'
                                  : `Remove "${def.name}" from TX Message List`
                              }
                            >
                              Remove
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Ad-Hoc Cyclic Jobs Section (only shown if quick-started cyclic jobs exist outside the saved list) */}
          {adHocJobs.length > 0 && (
            <div>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: '8px',
                  marginBottom: '6px',
                  flexWrap: 'wrap',
                }}
              >
                <h3 className="section-heading">Ad-Hoc Cyclic Jobs ({adHocJobs.length})</h3>
                {adHocJobs.some((j) => !j.active) && (
                  <button
                    id="btn-tx-clear-stopped"
                    type="button"
                    className="btn btn-xs"
                    onClick={() =>
                      void Promise.all(
                        adHocJobs.filter((j) => !j.active).map((j) => api.stopTxJob(j.job_id))
                      ).then(refreshJobsAndLogs)
                    }
                  >
                    Clear Stopped ({adHocJobs.filter((j) => !j.active).length})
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
                    <th>Attempts / Driver-Accepted / Failed</th>
                    <th>Status &amp; Bus Reason</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {adHocJobs.map((job) => {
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
                          <strong>{job.id_hex}</strong>{' '}
                          {job.message_name ? `(${job.message_name})` : ''}
                        </td>
                        <td className="mono">{job.period_ms} ms</td>
                        <td className="mono">{job.data_hex || '—'}</td>
                        <td className="mono">
                          {counts.hasAttemptBreakdown ? (
                            <span>
                              <span>{counts.attempts} att</span>
                              {' · '}
                              <span style={{ color: 'var(--accent-emerald)' }}>
                                {counts.accepted} acc
                              </span>
                              {' · '}
                              <span
                                style={{
                                  color:
                                    counts.failed > 0
                                      ? 'var(--accent-coral)'
                                      : 'var(--text-muted)',
                                }}
                              >
                                {counts.failed} fail
                              </span>
                            </span>
                          ) : (
                            <span style={{ color: 'var(--accent-emerald)' }}>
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
          )}
        </div>
      </section>

      {/* Right Pane: Bus Session Logging (.asc, .blf, .csv) & Offline Replay */}
      <section className="panel" aria-label="Bus Session Logging and Offline Replay">
        <div className="panel-header">
          <div className="panel-title-group">
            <h2 className="panel-title">Bus Logging (.asc / .blf / .csv) &amp; Offline Replay</h2>
            {status.recording && <span className="badge badge-coral">RECORDING</span>}
          </div>
          <div className="segmented-toggle" role="tablist" aria-label="Logging Analysis Mode">
            <button
              id="tab-logging-record-replay"
              type="button"
              role="tab"
              aria-selected={loggingPaneTab === 'logging'}
              className={`segmented-btn ${loggingPaneTab === 'logging' ? 'active' : ''}`}
              onClick={() => setLoggingPaneTab('logging')}
            >
              Record &amp; Replay
            </button>
            <button
              id="tab-logging-uds-viewer"
              type="button"
              role="tab"
              aria-selected={loggingPaneTab === 'uds'}
              className={`segmented-btn ${loggingPaneTab === 'uds' ? 'active' : ''}`}
              onClick={() => setLoggingPaneTab('uds')}
            >
              UDS Log Viewer
            </button>
          </div>
        </div>

        <div className="panel-body" style={{ padding: '12px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
          {loggingPaneTab === 'uds' ? (
            <UdsLogViewerPanel channels={channels} initialFilename={udsInspectFilename} />
          ) : (
            <>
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

          <RecordingTriggerControl
            status={status}
            availableSignals={availableSignals}
            channels={channels}
            dbcDetails={dbcDetails}
          />

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <h3 className="section-heading">Recorded Log Files &amp; Offline Replay</h3>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <input
                ref={logImportInputRef}
                id="input-import-log-file"
                type="file"
                accept={LOG_IMPORT_ACCEPT}
                hidden
                aria-label="Import external CAN log file (.asc, .blf, .csv)"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) void handleImportLogFile(file);
                }}
              />
              <button
                id="btn-import-log-file"
                type="button"
                className="btn btn-xs btn-primary"
                disabled={importingLog}
                onClick={() => logImportInputRef.current?.click()}
                title="Import an external .asc, .blf, or .csv CAN log into the recordings folder"
              >
                {importingLog ? 'Importing…' : '↑ Import Log (.asc/.blf/.csv)'}
              </button>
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

          {logImportNotice && (
            <div
              id="log-import-status"
              role={logImportNotice.kind === 'error' ? 'alert' : 'status'}
              className={`notice-banner ${
                logImportNotice.kind === 'error' ? 'notice-banner-error' : 'notice-banner-ok'
              }`}
            >
              {logImportNotice.text}
            </div>
          )}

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
                    No log files yet. Start a recording above or click &quot;Import Log&quot; to load an external .asc, .blf, or .csv file.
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
                    <button
                      id={`btn-uds-${f.filename}`}
                      type="button"
                      className="btn btn-xs"
                      onClick={() => {
                        setUdsInspectFilename(f.filename);
                        setLoggingPaneTab('uds');
                      }}
                    >
                      UDS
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
            </>
          )}
        </div>
      </section>
    </div>
  );
};
