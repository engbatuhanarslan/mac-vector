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
  getJobTxCounters,
  isPhysicalHardwareInterface,
  summarizeChannelConnection,
} from '../utils/hardwareDiagnostics';
import { formatShortcut } from '../utils/platformGuidance';
import {
  duplicateDraft,
  needsConfirmation,
  parsePeriodMs,
  planSignature,
  planStart,
  runStart,
  runStop,
  summarizeStart,
  summarizeStop,
  toDraft,
  type TxStartPlan,
  type TxStopResult,
} from '../utils/txBatch';
import {
  buildDefaultSignalValuesForMessage,
  coerceSavedSignalValues,
  findConflictingActiveJob,
  formatCanIdHex,
  normalizeDisplayDataHex,
} from '../utils/txMessageList';
import type { ActiveCatalogSignal } from '../utils/activeSignalCatalog';
import {
  formatLogByteSize,
  LOG_FORMAT_CHOICE,
  LOG_FORMAT_LIST,
  LOG_IMPORT_ACCEPT,
  SUPPORTED_LOG_EXTENSIONS,
  validateLogImportFile,
} from '../utils/logImport';
import { ReplayNoticeBanner, type ReplayNotice } from './ReplayNoticeBanner';
import { RecordingTriggerControl } from './RecordingTriggerControl';
import { TxConfirmDialog } from './TxConfirmDialog';
import { NOT_PROOF_OF_RECEPTION, TxMessageList, type RowRunOutcome, type TxNotice } from './TxMessageList';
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
        : `Standard 11-bit CAN ID cannot exceed 0x7FF (got 0x${arbitrationId.toString(16).toUpperCase()}). Select "29-bit ID" for longer IDs.`;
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

  // Saved message list
  const [txDefinitions, setTxDefinitions] = useState<TransmitMessageDefinition[]>([]);
  const [selectedRows, setSelectedRows] = useState<ReadonlySet<string>>(new Set());
  const [editorOpen, setEditorOpen] = useState<boolean>(false);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [savingDefinition, setSavingDefinition] = useState<boolean>(false);
  const [busyRowId, setBusyRowId] = useState<string | null>(null);
  const [rowRunOutcomes, setRowRunOutcomes] = useState<Record<string, RowRunOutcome>>({});
  const [starting, setStarting] = useState<boolean>(false);
  const [stopping, setStopping] = useState<boolean>(false);
  const [confirmation, setConfirmation] = useState<{ ids: string[]; plan: TxStartPlan } | null>(null);
  const startRun = useRef<{ cancelled: boolean; done: Promise<void> } | null>(null);
  const pendingSaves = useRef(new Set<Promise<void>>());
  const failedSave = useRef<string | null>(null);
  const latest = useRef({ channels, status });
  latest.current = { channels, status };
  const editorHeading = useRef<HTMLHeadingElement | null>(null);
  const editorOpener = useRef<HTMLElement | null>(null);
  const pendingSignalDraftRef = useRef<{
    dbcId: string | null;
    frameId: number;
    values: Record<string, number | string>;
  } | null>(null);

  const [jobs, setJobs] = useState<TransmitJobInfo[]>([]);
  const [txNotice, setTxNotice] = useState<TxNotice | null>(null);

  // Logging & Replay state
  const [loggingPaneTab, setLoggingPaneTab] = useState<'logging' | 'uds'>('logging');
  const [udsInspectFilename, setUdsInspectFilename] = useState<string | null>(null);
  const [logFormat, setLogFormat] = useState<'asc' | 'blf' | 'csv'>('asc');
  const [logFilename, setLogFilename] = useState<string>('');
  const [logFiles, setLogFiles] = useState<
    { filename: string; format: string; size_bytes: number; modified_at: number }[]
  >([]);
  const [replaySpeed, setReplaySpeed] = useState<number>(1.0);
  const [replayChannel, setReplayChannel] = useState<string>('');
  const [replayNotice, setReplayNotice] = useState<ReplayNotice | null>(null);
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

  // Leaving this screen stops a running batch before its next message.
  useEffect(() => () => {
    if (startRun.current) startRun.current.cancelled = true;
  }, []);

  // A removed message cannot stay selected or open in the editor
  useEffect(() => {
    const exists = (id: string) => txDefinitions.some((def) => def.id === id);
    setSelectedRows((prev) => ([...prev].every(exists) ? prev : new Set([...prev].filter(exists))));
    if (editingMessageId && !exists(editingMessageId)) {
      setEditingMessageId(null);
      setEditorOpen(false);
    }
  }, [editingMessageId, txDefinitions]);

  // Opening the editor moves the focus to it
  useEffect(() => {
    if (editorOpen) editorHeading.current?.focus();
  }, [editorOpen, editingMessageId]);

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
      return `Referenced DBC (${editMissingDbcId}) is not currently loaded. Load the .dbc file again, or choose another DBC file or Raw data before you save.`;
    }
    if (!currentDbc) {
      return 'No DBC file is loaded. Load a .dbc file or choose Raw data.';
    }
    if (!selectedMsg) {
      return `${currentDbc.filename} has no message that can be sent.`;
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
      return 'Choose a channel.';
    }
    if (txMode === 'signals' && signalsModeError) {
      return signalsModeError;
    }
    if (txMode === 'raw' && !rawValidation.valid) {
      return rawValidation.idError || rawValidation.payloadError || 'Invalid raw CAN frame fields.';
    }
    if (periodic && !validPeriodMs) {
      return 'Enter a cycle time from 10 to 60000 ms.';
    }
    return null;
  }, [targetCfg, txMode, signalsModeError, rawValidation, periodic, validPeriodMs]);

  // Preflight blocker for immediate live bus transmission from the editor
  const preflightBlocker = useMemo(() => {
    if (!targetConn.canTransmit) {
      return targetConn.reasonIfBlocked || 'The channel is not ready.';
    }
    if (definitionFormError) {
      return definitionFormError;
    }
    if (periodic && matchingActiveJob) {
      return `${matchingActiveJob.id_hex} is already sent every ${matchingActiveJob.period_ms} ms on ${txChannel}. Stop it first.`;
    }
    if (isPhysicalTarget && !physicalTxConfirmed) {
      return 'Confirm the real CAN bus below first.';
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
        text: `The message was not saved: ${definitionFormError}`,
        kind: 'error',
      });
      return;
    }

    const isUpdating = Boolean(editingMessageId && !saveAsNew);
    if (isUpdating && isEditingRowActive) {
      setTxNotice({
        text: 'Stop this message before you change it.',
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
        forgetOutcome(saved.id);
        closeEditor();
        setTxNotice({
          text: `Saved "${saved.name}". Nothing was sent.`,
          kind: 'ok',
        });
      } else {
        const created = await api.createTxMessage(payload);
        setTxDefinitions((prev) => {
          const exists = prev.some((item) => item.id === created.id);
          return exists ? prev.map((item) => (item.id === created.id ? created : item)) : [...prev, created];
        });
        if (editingMessageId) closeEditor();
        else setMessageLabel(''); // Stay open, so several messages can be added in a row.
        setTxNotice({
          text: `Added "${created.name}" to the list. Nothing was sent.`,
          kind: 'ok',
        });
      }
      await refreshTxMessages();
    } catch (err) {
      setTxNotice({
        text: `The message was not saved: ${err instanceof Error ? err.message : String(err)}`,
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
        text: `Stop "${def.name}" before you edit it.`,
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

    editorOpener.current = document.activeElement as HTMLElement | null;
    setTxNotice(null);
    setEditorOpen(true);
  };

  const handleNewMessage = () => {
    if (editingMessageId) handleCancelEdit();
    editorOpener.current = document.activeElement as HTMLElement | null;
    if (!availableDbcs.length) setTxMode('raw');
    setEditorOpen(true);
    editorHeading.current?.focus();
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
        text: `Stop "${def.name}" before you remove it.`,
        kind: 'warn',
      });
      return;
    }

    setBusyRowId(def.id);
    try {
      await api.deleteTxMessage(def.id);
      setTxDefinitions((prev) => prev.filter((item) => item.id !== def.id));
      forgetOutcome(def.id);
      setTxNotice({
        text: `Removed "${def.name}".`,
        kind: 'info',
      });
      await refreshTxMessages();
    } catch (err) {
      setTxNotice({
        text: `"${def.name}" was not removed: ${err instanceof Error ? err.message : String(err)}`,
        kind: 'error',
      });
    } finally {
      setBusyRowId(null);
    }
  };

  const describeError = (err: unknown) => (err instanceof Error ? err.message : String(err));

  const forgetOutcome = (id: string) =>
    setRowRunOutcomes(({ [id]: _old, ...rest }) => rest);

  // Save a name or a cycle time edited in the list. The same click can leave the field and press
  // Start, so a start waits for this and does not run with a value the user just tried to change.
  const saveInline = (def: TransmitMessageDefinition, readChange: () => Parameters<typeof toDraft>[1]) => {
    const earlier = [...pendingSaves.current];
    const save = async () => {
      try {
        const change = readChange();
        // Saving replaces the whole message, so start from what an earlier edit just saved.
        await Promise.all(earlier);
        const current = (await api.listTxMessages()).find((item) => item.id === def.id);
        if (!current) throw new Error('It is no longer in the list.');
        const saved = await api.updateTxMessage(def.id, toDraft(current, change));
        failedSave.current = null;
        setTxDefinitions((prev) => prev.map((item) => (item.id === saved.id ? saved : item)));
        forgetOutcome(saved.id);
      } catch (err) {
        failedSave.current = `"${def.name}" was not changed: ${describeError(err)}`;
        setTxNotice({ text: failedSave.current, kind: 'error' });
      }
    };
    const saving = save().finally(() => pendingSaves.current.delete(saving));
    pendingSaves.current.add(saving);
    return saving;
  };

  const handleRename = (def: TransmitMessageDefinition, name: string) =>
    saveInline(def, () => {
      if (!name) throw new Error('Enter a name.');
      return { name };
    });

  const handleChangePeriod = (def: TransmitMessageDefinition, text: string) =>
    saveInline(def, () => {
      const period = parsePeriodMs(text);
      if (period === null) throw new Error('Enter a cycle time from 10 to 60000 ms.');
      return { period_ms: period };
    });

  const handleDuplicate = async (def: TransmitMessageDefinition) => {
    try {
      const created = await api.createTxMessage(duplicateDraft(def, txDefinitions));
      setTxDefinitions((prev) => [...prev.filter((item) => item.id !== created.id), created]);
      setTxNotice({ text: `Added "${created.name}". Nothing was sent.`, kind: 'ok' });
    } catch (err) {
      setTxNotice({ text: `"${def.name}" was not duplicated: ${describeError(err)}`, kind: 'error' });
    }
  };

  const keepOutcome = (job: TransmitJobInfo) => {
    const counts = getJobTxCounters(job);
    setRowRunOutcomes((prev) => ({
      ...prev,
      [job.job_id]: {
        sentCount: counts.accepted,
        attemptCount: counts.attempts,
        failedCount: counts.failed,
        lastError: job.last_error ?? null,
        dataHex: job.data_hex,
      },
    }));
  };

  const refreshStatus = () => onStatusChange().catch(() => undefined);

  // Runs only from a click: Start, Send once, Start selected, or the confirmation of the dialog.
  const runPlan = async (plan: TxStartPlan) => {
    if (startRun.current) return;
    const run = { cancelled: false, done: Promise.resolve() };
    startRun.current = run;
    setStarting(true);
    run.done = (async () => {
      try {
        const result = await runStart(plan, {
          readCurrent: async () => {
            const [current, definitions] = await Promise.all([api.getChannels(), api.listTxMessages()]);
            return { channels: current.configs, status: current.status, definitions };
          },
          confirm: api.confirmTxMessage,
          start: api.startTxMessage,
          isCancelled: () => run.cancelled,
          onStarted: (_def, job) => keepOutcome(job),
          onFailed: (def, reason) =>
            setRowRunOutcomes((prev) => ({
              ...prev,
              [def.id]: {
                sentCount: prev[def.id]?.sentCount ?? 0,
                attemptCount: prev[def.id]?.attemptCount ?? 0,
                failedCount: prev[def.id]?.failedCount ?? 0,
                lastError: reason,
                dataHex: def.data_hex,
              },
            })),
        });
        setTxNotice(summarizeStart(result));
        await Promise.all([refreshJobsAndLogs(), refreshTxMessages()]);
      } finally {
        startRun.current = null;
        setStarting(false);
      }
    })();
    await run.done;
    void refreshStatus();
  };

  const handleStart = async (ids: string[]) => {
    if (startRun.current || confirmation) return;
    await Promise.all(pendingSaves.current);
    if (failedSave.current) {
      setTxNotice({ text: `0 started. ${failedSave.current}`, kind: 'error' });
      failedSave.current = null;
      return;
    }
    let definitions: TransmitMessageDefinition[];
    let currentJobs: TransmitJobInfo[];
    try {
      [definitions, currentJobs] = await Promise.all([api.listTxMessages(), api.listTxJobs()]);
    } catch (err) {
      setTxNotice({ text: `0 started. The engine did not answer: ${describeError(err)}`, kind: 'error' });
      return;
    }
    setTxDefinitions(definitions);
    setJobs(currentJobs);
    const plan = planStart(ids, { ...latest.current, definitions, jobs: currentJobs });
    if (needsConfirmation(plan)) {
      setTxNotice(null);
      setConfirmation({ ids, plan });
    } else {
      await runPlan(plan);
    }
  };

  // The dialog must show what will be sent. Close it as soon as a message or a connection changes.
  const currentPlan = confirmation
    ? planStart(confirmation.ids, { definitions: txDefinitions, channels, status, jobs })
    : null;
  const confirmationChanged = Boolean(
    confirmation && currentPlan && planSignature(currentPlan) !== planSignature(confirmation.plan)
  );
  useEffect(() => {
    if (!confirmationChanged) return;
    setConfirmation(null);
    setTxNotice({
      text: '0 started. A selected message or its connection changed while you were checking. Press Start to check again.',
      kind: 'warn',
    });
  }, [confirmationChanged]);

  const isConfirming = confirmation !== null;
  useEffect(() => {
    if (!isConfirming) return undefined;
    const timer = window.setInterval(() => void refreshTxMessages(), 1000);
    return () => window.clearInterval(timer);
  }, [isConfirming, refreshTxMessages]);

  const handleConfirmStart = () => {
    if (!confirmation || confirmationChanged) return;
    const { plan } = confirmation;
    setConfirmation(null);
    void runPlan(plan);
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

    setSending(true);
    try {
      const payload = buildQuickSendPayload(isPeriodic);
      if (!payload) {
        setTxNotice({ text: `Nothing was sent: ${quickSendInputError()}`, kind: 'error' });
        return;
      }
      const res = await api.sendTransmit({
        ...payload,
        confirmation_token: quickSendGrant ?? undefined,
      });
      const counts = getJobTxCounters(res);
      const failed = counts.failed > 0 || Boolean(res.last_error) || (isPeriodic && !res.active);
      const name = res.message_name ? `${res.message_name} (${res.id_hex})` : res.id_hex;
      setTxNotice(
        failed
          ? {
              text: `${name} on ${txChannel}: ${counts.attempts} tried, ${counts.accepted} accepted by the driver, ${
                counts.failed
              } failed.${res.last_error ? ` ${res.last_error}` : ''}`,
              kind: 'warn',
            }
          : {
              text: isPeriodic
                ? `Started ${name} on ${txChannel} every ${periodMs} ms.`
                : `The driver accepted ${name} on ${txChannel}.${isPhysicalTarget ? ` ${NOT_PROOF_OF_RECEPTION}` : ''}`,
              kind: 'ok',
            }
      );

      await refreshJobsAndLogs();
      await onStatusChange().catch(() => {
        setTxNotice({
          text: `The message was given to the driver, but the status could not be read. Check Trace before you send it again.`,
          kind: 'warn',
        });
      });
    } catch (err) {
      setTxNotice({
        text: `Not sent on ${txChannel}: ${describeError(err)}`,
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
      if (existingJob) keepOutcome(existingJob);
      await api.stopTxJob(jobId);
      await refreshJobsAndLogs();
      setTxNotice({ text: `Stopped ${label ? `"${label}"` : jobId}.`, kind: 'info' });
    } catch (err) {
      setTxNotice({ text: `"${label || jobId}" was not stopped: ${describeError(err)}`, kind: 'error' });
    } finally {
      setBusyRowId(null);
    }
  };

  const handleStopAllJobs = async () => {
    setStopping(true);
    const names = new Map(txDefinitions.map((def) => [def.id, def.name]));
    const tried = new Set<string>();
    const total: TxStopResult = { stopped: 0, failed: [] };
    const stopActive = async (known: TransmitJobInfo[]) => {
      const active = known.filter((job) => job.active && !tried.has(job.job_id));
      active.forEach((job) => {
        tried.add(job.job_id);
        keepOutcome(job);
      });
      const result = await runStop(
        active.map((job) => ({ id: job.job_id, name: names.get(job.job_id) ?? job.id_hex })),
        api.stopTxJob
      );
      total.stopped += result.stopped;
      total.failed.push(...result.failed);
    };
    try {
      const run = startRun.current;
      if (run) run.cancelled = true;
      await stopActive(jobs);
      // A message can have started since the last refresh, or be starting right now.
      await run?.done;
      await stopActive(await api.listTxJobs());
      setTxNotice(summarizeStop(total));
    } catch (err) {
      const { text } = summarizeStop(total);
      setTxNotice({
        text: `${text} Could not check that everything stopped: ${describeError(err)}`,
        kind: 'error',
      });
    } finally {
      await refreshJobsAndLogs();
      setStopping(false);
      void refreshStatus();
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

  // A channel that was removed meanwhile must not be used.
  const selectedReplayChannel = replayChannel in channels ? replayChannel : '';

  const handleReplay = async (filename: string) => {
    try {
      const started = await api.startReplay(filename, replaySpeed, selectedReplayChannel || undefined);
      setReplayNotice({
        warning: started.warning,
        text: `Replaying ${filename} at ${replaySpeed}x speed into Trace & Graphics (offline replay, not transmitted on physical wire).`,
        kind: 'info',
      });
      await onStatusChange();
    } catch (err) {
      setReplayNotice({
        text: err instanceof Error ? err.message : String(err),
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

  const defaultGeneratedName =
    txMode === 'signals' && selectedMsg
      ? selectedMsg.name
      : rawValidation.arbitrationId !== null
      ? `Frame ${formatCanIdHex(rawValidation.arbitrationId, rawExtended)}`
      : 'Custom TX Frame';

  const closeEditor = () => {
    handleCancelEdit();
    setEditorOpen(false);
    editorOpener.current?.focus();
  };

  return (
    <div
      className="tx-layout"
      onPointerDownCapture={() => {
        failedSave.current = null; // Only a failed edit in this same click holds back a start.
      }}
    >
      <TxMessageList
        definitions={txDefinitions}
        unsavedJobs={adHocJobs}
        jobs={jobs}
        channels={channels}
        status={status}
        dbcDetails={dbcDetails}
        outcomes={rowRunOutcomes}
        notice={txNotice}
        selected={selectedRows}
        onSelect={setSelectedRows}
        editingId={editingMessageId}
        starting={starting}
        stopping={stopping}
        busyId={busyRowId}
        onNew={handleNewMessage}
        onStart={(ids) => void handleStart(ids)}
        onStop={(id, name) => void handleStopJob(id, name)}
        onStopAll={() => void handleStopAllJobs()}
        onClearStopped={() =>
          void Promise.allSettled(
            adHocJobs.filter((job) => !job.active).map((job) => api.stopTxJob(job.job_id))
          ).then(refreshJobsAndLogs)
        }
        onEdit={handleLoadRowIntoEditor}
        onDuplicate={(def) => void handleDuplicate(def)}
        onRemove={(def) => void handleDeleteDefinition(def)}
        onRename={handleRename}
        onChangePeriod={handleChangePeriod}
        onOpenBusConfig={onOpenBusConfig}
      />
      {confirmation && !confirmationChanged && (
        <TxConfirmDialog
          plan={confirmation.plan}
          onConfirm={handleConfirmStart}
          onCancel={() => {
            setConfirmation(null);
            setTxNotice({ text: 'Cancelled. Nothing was sent.', kind: 'info' });
          }}
        />
      )}

      {editorOpen && (
        <section className="panel tx-editor" aria-labelledby="tx-editor-heading">
          <div className="panel-header">
            <div className="panel-title-group">
              <h2 className="panel-title" id="tx-editor-heading" ref={editorHeading} tabIndex={-1}>
                {editingDefinition ? `Edit ${editingDefinition.name}` : 'New message'}
              </h2>
              {status.recording && <span className="badge badge-coral">RECORDING</span>}
            </div>
            <div className="panel-toolbar">
              <div className="segmented-toggle" role="group" aria-label="How to enter the data">
                <button
                  id="btn-tx-mode-signals"
                  type="button"
                  aria-pressed={txMode === 'signals'}
                  className={`segmented-btn ${txMode === 'signals' ? 'active' : ''}`}
                  onClick={() => setTxMode('signals')}
                >
                  DBC signals
                </button>
                <button
                  id="btn-tx-mode-raw"
                  type="button"
                  aria-pressed={txMode === 'raw'}
                  className={`segmented-btn ${txMode === 'raw' ? 'active' : ''}`}
                  onClick={() => {
                    setEditMissingDbcId(null);
                    setTxMode('raw');
                  }}
                >
                  Raw data
                </button>
              </div>
              <button id="btn-tx-cancel-edit" type="button" className="btn btn-xs" onClick={closeEditor}>
                Close
              </button>
            </div>
          </div>

          <div className="panel-body">
            <div className="tx-fields">
              <div className="form-field">
                <label htmlFor="sel-tx-channel">Channel</label>
                <select
                  id="sel-tx-channel"
                  name="tx_channel"
                  className="select mono"
                  value={txChannel}
                  onChange={(e) => setTxChannel(e.target.value)}
                >
                  {Object.values(channels).map((ch) => (
                    <option key={ch.id} value={ch.id}>
                      {ch.id} ({ch.interface}:{ch.hardware_channel || 'no device'})
                    </option>
                  ))}
                </select>
              </div>

              <div className="form-field">
                <label htmlFor="inp-tx-msg-name">Name (optional)</label>
                <input
                  id="inp-tx-msg-name"
                  name="tx_msg_name"
                  type="text"
                  className="input"
                  maxLength={128}
                  placeholder={defaultGeneratedName}
                  value={messageLabel}
                  onChange={(e) => setMessageLabel(e.target.value)}
                />
              </div>

              <div className="form-field tx-wide">
                <span id="lbl-tx-schedule">Sending</span>
                <div className="tx-check-row">
                  <div className="segmented-toggle" role="group" aria-labelledby="lbl-tx-schedule">
                    <button
                      id="btn-schedule-single"
                      type="button"
                      aria-pressed={!periodic}
                      className={`segmented-btn ${!periodic ? 'active' : ''}`}
                      onClick={() => setPeriodic(false)}
                    >
                      Once
                    </button>
                    <button
                      id="btn-schedule-cyclic"
                      type="button"
                      aria-pressed={periodic}
                      className={`segmented-btn ${periodic ? 'active' : ''}`}
                      onClick={() => setPeriodic(true)}
                    >
                      Cyclic
                    </button>
                  </div>
                  {periodic && (
                    <label htmlFor="inp-tx-period-ms" className="tx-check">
                      every
                      <input
                        id="inp-tx-period-ms"
                        name="tx_period_ms"
                        type="number"
                        min={10}
                        max={60000}
                        className="input mono"
                        style={{ width: '86px' }}
                        aria-invalid={!validPeriodMs}
                        value={periodMs}
                        onChange={(e) => setPeriodMs(Number(e.target.value))}
                      />
                      ms
                    </label>
                  )}
                </div>
              </div>

              {txMode === 'signals' && currentDbc && (
                <>
                  <div className="form-field">
                    <label htmlFor="sel-tx-dbc">DBC file</label>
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
                    <label htmlFor="sel-tx-message">DBC message</label>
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
                          {m.name} ({m.id_hex}, {m.dlc} bytes)
                        </option>
                      ))}
                    </select>
                  </div>

                  {selectedMsg?.signals.map((sig) => (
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
                          value={Number.isNaN(signalInputs[sig.name]) ? '' : (signalInputs[sig.name] ?? 0)}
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
                </>
              )}

              {txMode === 'raw' && (
                <>
                  <div className="form-field">
                    <label htmlFor="inp-tx-raw-id">CAN ID (0x123 or decimal)</label>
                    <input
                      id="inp-tx-raw-id"
                      name="tx_raw_id"
                      className="input mono"
                      placeholder={rawExtended ? '0x18FEF100' : '0x123'}
                      aria-invalid={Boolean(rawValidation.idError)}
                      value={rawIdHex}
                      onChange={(e) => setRawIdHex(e.target.value)}
                    />
                  </div>
                  <div className="form-field">
                    <span id="lbl-tx-flags">Format</span>
                    <div className="tx-check-row" role="group" aria-labelledby="lbl-tx-flags">
                      <label className="tx-check">
                        <input
                          id="chk-tx-ext"
                          type="checkbox"
                          checked={rawExtended}
                          onChange={(e) => setRawExtended(e.target.checked)}
                        />
                        29-bit ID
                      </label>
                      <label className="tx-check">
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
                  <div className="form-field tx-wide">
                    <label htmlFor="inp-tx-raw-hex">
                      Data (hex, {rawValidation.byteCount} of {rawFd ? 64 : 8} bytes)
                    </label>
                    <input
                      id="inp-tx-raw-hex"
                      name="tx_raw_hex"
                      className="input mono"
                      placeholder="11 22 33 44 (empty sends no data)"
                      aria-invalid={Boolean(rawValidation.payloadError)}
                      value={rawDataHex}
                      onChange={(e) => setRawDataHex(e.target.value)}
                    />
                  </div>
                </>
              )}
            </div>

            {txMode === 'signals' && !currentDbc && (
              <div className="diag-callout diag-callout-warn">
                No DBC file is loaded. Load one ({formatShortcut('O', status.platform_capabilities)}) or choose Raw
                data above.
              </div>
            )}
            {txMode === 'signals' && currentDbc && targetCfg && !targetCfg.dbc_ids.includes(currentDbc.dbc_id) && (
              <p className="tx-help">
                {currentDbc.filename} is not assigned to {txChannel}, so Trace will not decode this message.
              </p>
            )}
            {definitionFormError && (
              <div className="tx-field-error" role="alert">
                {definitionFormError}
              </div>
            )}

            <div className="tx-editor-actions">
              {editingMessageId ? (
                <>
                  <button
                    id="btn-tx-update-message"
                    type="button"
                    className="btn btn-primary"
                    disabled={savingDefinition || Boolean(definitionFormError) || isEditingRowActive}
                    onClick={() => void handleSaveDefinition(false)}
                    title={isEditingRowActive ? 'Stop this message first' : undefined}
                  >
                    {savingDefinition ? 'Saving…' : 'Save changes'}
                  </button>
                  <button
                    id="btn-tx-save-as-new"
                    type="button"
                    className="btn"
                    disabled={savingDefinition || Boolean(definitionFormError)}
                    onClick={() => void handleSaveDefinition(true)}
                  >
                    Save as new message
                  </button>
                </>
              ) : (
                <button
                  id="btn-tx-add-to-list"
                  type="button"
                  className="btn btn-primary"
                  disabled={savingDefinition || Boolean(definitionFormError)}
                  onClick={() => void handleSaveDefinition(false)}
                >
                  {savingDefinition ? 'Adding…' : 'Add to list'}
                </button>
              )}
              <span className="tx-help">Saving sends nothing. To send without saving:</span>
              {!periodic ? (
                <button
                  id="btn-tx-send-single"
                  type="button"
                  className="btn"
                  disabled={sending || Boolean(preflightBlocker)}
                  onClick={() => void handleTransmit(false)}
                  title={preflightBlocker ?? undefined}
                >
                  {sending ? 'Sending…' : `Send once on ${txChannel}`}
                </button>
              ) : matchingActiveJob ? (
                <button
                  id="btn-tx-stop-matching-cyclic"
                  type="button"
                  className="btn btn-stop"
                  onClick={() => void handleStopJob(matchingActiveJob.job_id, matchingActiveJob.id_hex)}
                >
                  Stop {matchingActiveJob.id_hex} ({matchingActiveJob.period_ms} ms)
                </button>
              ) : (
                <button
                  id="btn-tx-start-periodic"
                  type="button"
                  className="btn"
                  disabled={sending || Boolean(preflightBlocker)}
                  onClick={() => void handleTransmit(true)}
                  title={preflightBlocker ?? undefined}
                >
                  {sending ? 'Starting…' : `Start every ${periodMs} ms on ${txChannel}`}
                </button>
              )}
            </div>

            {isPhysicalTarget && targetCfg && (
              <label htmlFor="chk-confirm-physical-tx" className="tx-check">
                <input
                  id="chk-confirm-physical-tx"
                  type="checkbox"
                  disabled={!targetConn.canTransmit || sending}
                  checked={physicalTxConfirmed}
                  onChange={(e) => void handleToggleQuickSendConfirm(e.target.checked)}
                />
                <span>
                  I confirm sending this message {periodic ? `every ${periodMs} ms` : 'once'} without saving, on the real
                  CAN bus {txChannel} ({targetCfg.interface}:{targetCfg.hardware_channel || '—'},{' '}
                  {Math.round(targetCfg.bitrate / 1000)} kbit/s).
                </span>
              </label>
            )}
            {!definitionFormError && preflightBlocker && (
              <p className="tx-help">Sending without saving is off: {preflightBlocker}</p>
            )}
            {targetCfg?.interface === 'udp_multicast' && (
              <p className="tx-help">This channel is a network bridge. Other devices on the network can receive these messages.</p>
            )}
            {targetBusAlert && (
              <div
                role="alert"
                className={`diag-callout ${targetBusAlert.calloutClass}`}
              >
                <strong>
                  {txChannel}: {targetBusAlert.headline}
                </strong>
                <div>{targetBusAlert.guidance}</div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* Hidden, not removed, while the editor is open: a log import or a UDS view keeps its state. */}
      <section className="panel tx-recorder" aria-label="Bus Session Logging and Offline Replay" hidden={editorOpen}>
        <div className="panel-header">
          <div className="panel-title-group">
            <h2 className="panel-title">Bus Logging &amp; Offline Replay</h2>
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

        <div className="panel-body">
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
                aria-label={`Import external CAN log file (${LOG_FORMAT_LIST})`}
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
                title={`Import an external ${LOG_FORMAT_CHOICE} CAN log into the recordings folder`}
              >
                {importingLog ? 'Importing…' : `↑ Import Log (${SUPPORTED_LOG_EXTENSIONS.join('/')})`}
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
              <label htmlFor="sel-replay-channel" className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                Replay Channel:
              </label>
              <select
                id="sel-replay-channel"
                name="replay_channel"
                className="select mono"
                value={selectedReplayChannel}
                title="Replay every frame on its own channel, or the whole recording on one channel"
                onChange={(e) => setReplayChannel(e.target.value)}
              >
                <option value="">As recorded</option>
                {Object.keys(channels).map((ch) => (
                  <option key={ch} value={ch}>
                    All on {ch}
                  </option>
                ))}
              </select>
              {status.replaying && (
                <button
                  id="btn-stop-replay"
                  type="button"
                  className="btn btn-stop btn-xs"
                  onClick={async () => {
                    await api.stopReplay();
                    setReplayNotice(null);
                    await onStatusChange();
                  }}
                >
                  Stop Replay
                </button>
              )}
            </div>
          </div>

          <ReplayNoticeBanner notice={replayNotice} />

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
                    No log files yet. Start a recording above or click &quot;Import Log&quot; to load an external {LOG_FORMAT_CHOICE} file.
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
