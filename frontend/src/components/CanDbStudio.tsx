import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/client';
import type {
  ChannelConfig,
  DbcDetail,
  DbcMessageSchema,
  DbcSignalDiscoveryResponse,
  DbcSignalSchema,
  DbcSummary,
  DiscoveredSignalCandidate,
} from '../types';
import {
  SignalDiscoveryPanel,
  buildCandidateDraft,
  buildDiscoveryContextKey,
  isDiscoveryResultStale,
  pickDefaultDiscoveryChannel,
} from './SignalDiscoveryPanel';

interface CanDbStudioProps {
  dbcs: DbcSummary[];
  dbcDetails: Record<string, DbcDetail>;
  channels?: Record<string, ChannelConfig>;
  focusedDbcId?: string | null;
  onUploadDbc: (filename: string, content: string, targetChannel?: string) => Promise<string | void>;
  onDeleteDbc?: (dbcId: string) => Promise<void>;
  onDbcUpdated: (detail: DbcDetail) => void;
}

const EMPTY_SIGNAL: DbcSignalSchema = {
  name: 'NewSignal',
  start_bit: 48,
  length: 8,
  byte_order: 'little_endian',
  value_type: 'unsigned',
  scale: 1,
  offset: 0,
  minimum: 0,
  maximum: 255,
  unit: '',
  receivers: [],
  is_multiplexer: false,
  multiplexer_ids: null,
  multiplexer_signal: null,
  spn: null,
  choices: null,
  comment: '',
};

export const CanDbStudio: React.FC<CanDbStudioProps> = ({
  dbcs,
  dbcDetails,
  channels,
  focusedDbcId,
  onUploadDbc,
  onDeleteDbc,
  onDbcUpdated,
}) => {
  const [selectedDbcId, setSelectedDbcId] = useState<string>(
    focusedDbcId || dbcs[0]?.dbc_id || ''
  );
  const [sectionTab, setSectionTab] = useState<'messages' | 'nodes' | 'valuetables' | 'attributes'>('messages');
  const [selectedFrameId, setSelectedFrameId] = useState<number | null>(null);
  const [selectedSignalName, setSelectedSignalName] = useState<string | null>(null);
  const [isCreatingNew, setIsCreatingNew] = useState<boolean>(false);
  const [deleting, setDeleting] = useState<boolean>(false);
  const [draft, setDraft] = useState<DbcSignalSchema>(EMPTY_SIGNAL);
  const [muxInput, setMuxInput] = useState<string>('');
  const [statusMsg, setStatusMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [discoveryChannel, setDiscoveryChannel] = useState<string>('');
  const [discoveryState, setDiscoveryState] = useState<{
    contextKey: string;
    result: DbcSignalDiscoveryResponse;
  } | null>(null);
  const [discoveryLoading, setDiscoveryLoading] = useState<boolean>(false);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [reviewingCandidateId, setReviewingCandidateId] = useState<string | null>(null);
  const discoveryRequestSeqRef = useRef<number>(0);
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (focusedDbcId && dbcs.some((d) => d.dbc_id === focusedDbcId)) {
      setSelectedDbcId(focusedDbcId);
      setSelectedFrameId(null);
      setIsCreatingNew(false);
      setStatusMsg(null);
    }
  }, [focusedDbcId, dbcs]);

  useEffect(() => {
    if (dbcs.length === 0) {
      if (selectedDbcId !== '') {
        setSelectedDbcId('');
        setSelectedFrameId(null);
      }
      return;
    }
    if (!dbcDetails[selectedDbcId] && dbcs.length > 0) {
      setSelectedDbcId(dbcs[0].dbc_id);
    }
  }, [dbcs, dbcDetails, selectedDbcId]);

  const currentDbc = dbcDetails[selectedDbcId];

  const channelList = useMemo(
    () => (channels ? Object.values(channels) : []),
    [channels]
  );

  const boundChannels = useMemo(() => {
    if (!currentDbc || !channels) return [];
    return Object.values(channels)
      .filter((ch) => ch.dbc_ids.includes(currentDbc.dbc_id))
      .map((ch) => ch.id);
  }, [currentDbc, channels]);

  useEffect(() => {
    const preferred = pickDefaultDiscoveryChannel(channelList, boundChannels);
    setDiscoveryChannel((prev) => {
      if (prev && channelList.some((ch) => ch.id === prev)) {
        return prev;
      }
      return preferred;
    });
  }, [channelList, boundChannels]);

  useEffect(() => {
    const preferred = pickDefaultDiscoveryChannel(channelList, boundChannels);
    if (preferred) {
      setDiscoveryChannel(preferred);
    }
  }, [selectedDbcId]);

  const activeMessage: DbcMessageSchema | null = useMemo(() => {
    if (!currentDbc || currentDbc.messages.length === 0) return null;
    const found = currentDbc.messages.find((m) => m.frame_id === selectedFrameId);
    return found || currentDbc.messages[0];
  }, [currentDbc, selectedFrameId]);

  const discoveryContextKey = useMemo(
    () =>
      buildDiscoveryContextKey(
        currentDbc?.dbc_id || '',
        activeMessage?.frame_id ?? null,
        discoveryChannel,
        activeMessage?.signals || []
      ),
    [currentDbc?.dbc_id, activeMessage?.frame_id, discoveryChannel, activeMessage?.signals]
  );

  useEffect(() => {
    discoveryRequestSeqRef.current += 1;
    setDiscoveryState(null);
    setDiscoveryError(null);
    setDiscoveryLoading(false);
    setReviewingCandidateId(null);
  }, [discoveryContextKey]);

  const visibleDiscoveryResult =
    discoveryState &&
    discoveryState.contextKey === discoveryContextKey &&
    !isDiscoveryResultStale(discoveryState.result, {
      dbcId: currentDbc?.dbc_id || '',
      frameId: activeMessage?.frame_id ?? null,
      channel: discoveryChannel,
    })
      ? discoveryState.result
      : null;

  const reviewingBitSet = useMemo(() => {
    if (!visibleDiscoveryResult || !reviewingCandidateId) return null;
    const cand = visibleDiscoveryResult.candidates.find((c) => c.id === reviewingCandidateId);
    return cand ? new Set(cand.changing_bit_indices) : null;
  }, [visibleDiscoveryResult, reviewingCandidateId]);

  useEffect(() => {
    if (!activeMessage) return;
    if (selectedFrameId !== activeMessage.frame_id) {
      setSelectedFrameId(activeMessage.frame_id);
    }
    if (!isCreatingNew) {
      const sig =
        activeMessage.signals.find((s) => s.name === selectedSignalName) || activeMessage.signals[0];
      if (sig) {
        setSelectedSignalName(sig.name);
        setDraft(sig);
        setMuxInput(
          sig.is_multiplexer
            ? 'M'
            : sig.multiplexer_ids
            ? `m${sig.multiplexer_ids.join(',')}`
            : ''
        );
      }
    }
  }, [activeMessage, selectedSignalName, isCreatingNew, selectedFrameId]);

  const handleSelectSignal = (sig: DbcSignalSchema) => {
    setIsCreatingNew(false);
    setReviewingCandidateId(null);
    setSelectedSignalName(sig.name);
    setDraft(sig);
    setMuxInput(
      sig.is_multiplexer ? 'M' : sig.multiplexer_ids ? `m${sig.multiplexer_ids.join(',')}` : ''
    );
    setStatusMsg(null);
  };

  const handleStartNewSignal = () => {
    setIsCreatingNew(true);
    setReviewingCandidateId(null);
    setSelectedSignalName(null);
    setDraft({ ...EMPTY_SIGNAL, name: `CustomSig_${Math.floor(Math.random() * 90 + 10)}` });
    setMuxInput('');
    setStatusMsg(null);
  };

  const handleRunDiscovery = async () => {
    if (!currentDbc || !activeMessage || !discoveryChannel) return;
    const reqId = ++discoveryRequestSeqRef.current;
    const capturedContextKey = discoveryContextKey;
    const capturedDbcId = currentDbc.dbc_id;
    const capturedFrameId = activeMessage.frame_id;
    const capturedChannel = discoveryChannel;

    setDiscoveryLoading(true);
    setDiscoveryError(null);
    try {
      const res = await api.discoverSignals(capturedDbcId, capturedFrameId, capturedChannel);
      if (
        discoveryRequestSeqRef.current !== reqId ||
        isDiscoveryResultStale(res, {
          dbcId: capturedDbcId,
          frameId: capturedFrameId,
          channel: capturedChannel,
        })
      ) {
        return;
      }
      setDiscoveryState({ contextKey: capturedContextKey, result: res });
      setReviewingCandidateId(null);
    } catch (err) {
      if (discoveryRequestSeqRef.current !== reqId) return;
      setDiscoveryError(err instanceof Error ? err.message : String(err));
    } finally {
      if (discoveryRequestSeqRef.current === reqId) {
        setDiscoveryLoading(false);
      }
    }
  };

  const handleClearDiscovery = () => {
    discoveryRequestSeqRef.current += 1;
    setDiscoveryState(null);
    setDiscoveryError(null);
    setDiscoveryLoading(false);
    setReviewingCandidateId(null);
  };

  const handleReviewCandidate = (candidate: DiscoveredSignalCandidate) => {
    setIsCreatingNew(true);
    setSelectedSignalName(null);
    setReviewingCandidateId(candidate.id);
    setDraft(buildCandidateDraft(candidate));
    setMuxInput('');
    setStatusMsg({
      kind: 'ok',
      text: `Loaded discovered range '${candidate.suggested_name}' into Signal Editor for review. Nothing is saved until you click 'Add Signal to Message'.`,
    });
  };

  const handleSaveSignal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentDbc || !activeMessage) return;

    let isMux = false;
    let muxIds: number[] | null = null;
    let muxSig: string | null = draft.multiplexer_signal;
    const trimmedMux = muxInput.trim();
    if (trimmedMux === 'M') {
      isMux = true;
    } else if (trimmedMux.toLowerCase().startsWith('m')) {
      const nums = trimmedMux
        .slice(1)
        .split(',')
        .map((x) => parseInt(x.trim(), 10))
        .filter((n) => !Number.isNaN(n));
      if (nums.length > 0) {
        muxIds = nums;
        const master = activeMessage.signals.find((s) => s.is_multiplexer);
        muxSig = master ? master.name : muxSig;
      }
    }

    const payload: DbcSignalSchema = {
      ...draft,
      is_multiplexer: isMux,
      multiplexer_ids: muxIds,
      multiplexer_signal: muxSig,
    };

    try {
      const updated = isCreatingNew
        ? await api.createSignal(currentDbc.dbc_id, activeMessage.frame_id, payload)
        : await api.updateSignal(
            currentDbc.dbc_id,
            activeMessage.frame_id,
            selectedSignalName || payload.name,
            payload
          );
      onDbcUpdated(updated);
      setIsCreatingNew(false);
      setReviewingCandidateId(null);
      setSelectedSignalName(payload.name);
      setStatusMsg({
        kind: 'ok',
        text: `Saved signal '${payload.name}' in ${activeMessage.name} (${currentDbc.filename})`,
      });
    } catch (err) {
      setStatusMsg({
        kind: 'err',
        text: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleExportDbc = async () => {
    if (!currentDbc) return;
    try {
      const text = await api.exportDbcText(currentDbc.dbc_id);
      if (window.macvectorDesktop?.saveDbcDialog) {
        const saved = await window.macvectorDesktop.saveDbcDialog(currentDbc.filename, text);
        if (saved) {
          setStatusMsg({ kind: 'ok', text: `Exported ${currentDbc.filename}` });
        }
        return;
      }
      const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = currentDbc.filename;
      a.click();
      URL.revokeObjectURL(url);
      setStatusMsg({ kind: 'ok', text: `Downloaded modified DBC '${currentDbc.filename}'` });
    } catch (err) {
      setStatusMsg({
        kind: 'err',
        text: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleImportClick = async () => {
    if (window.macvectorDesktop?.openDbcDialog) {
      const picked = await window.macvectorDesktop.openDbcDialog();
      if (!picked) return;
      try {
        await onUploadDbc(picked.filename, picked.content);
        setStatusMsg({ kind: 'ok', text: `Imported ${picked.filename}` });
      } catch (err) {
        setStatusMsg({
          kind: 'err',
          text: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }
    fileRef.current?.click();
  };

  const handleFileImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const content = await file.text();
      await onUploadDbc(file.name, content);
      setStatusMsg({ kind: 'ok', text: `Imported ${file.name}` });
    } catch (err) {
      setStatusMsg({
        kind: 'err',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      e.target.value = '';
    }
  };

  const handleRemoveDbc = async () => {
    if (!currentDbc || !onDeleteDbc) return;
    const filename = currentDbc.filename;
    setDeleting(true);
    try {
      await onDeleteDbc(currentDbc.dbc_id);
      setStatusMsg({ kind: 'ok', text: `Removed ${filename} from workspace` });
    } catch (err) {
      setStatusMsg({
        kind: 'err',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setDeleting(false);
    }
  };

  return (
    <section className="panel" aria-label="CANdb++ Database Inspector and Bit-Layout Editor">
      <div className="panel-header">
        <div className="panel-title-group">
          <h2 className="panel-title">CANdb++ Studio — DBC Viewer, 8×8 Bit Matrix & Signal Editor</h2>
          {currentDbc && (
            <span className="badge badge-teal mono">
              {currentDbc.messages.length} Messages · {currentDbc.nodes.length} ECUs
            </span>
          )}
          {currentDbc && (
            <span className={`badge mono ${boundChannels.length > 0 ? 'badge-sky' : ''}`}>
              {boundChannels.length > 0 ? `Bound: ${boundChannels.join(', ')}` : 'Unbound'}
            </span>
          )}
        </div>

        <div className="panel-toolbar">
          <select
            id="sel-candb-database"
            name="candb_database"
            className="select"
            value={selectedDbcId}
            disabled={dbcs.length === 0}
            onChange={(e) => {
              setSelectedDbcId(e.target.value);
              setSelectedFrameId(null);
              setStatusMsg(null);
            }}
          >
            {dbcs.length === 0 ? (
              <option value="">No DBC loaded</option>
            ) : (
              dbcs.map((d) => (
                <option key={d.dbc_id} value={d.dbc_id}>
                  {d.filename} ({d.message_count} msgs, {d.signal_count} sigs)
                </option>
              ))
            )}
          </select>

          <button
            id="btn-candb-import"
            type="button"
            className="btn btn-xs"
            onClick={handleImportClick}
          >
            Import .dbc
          </button>
          <input
            ref={fileRef}
            id="inp-candb-file"
            type="file"
            accept=".dbc"
            style={{ display: 'none' }}
            onChange={handleFileImport}
          />

          <button
            id="btn-candb-export"
            type="button"
            className="btn btn-primary btn-xs"
            disabled={!currentDbc}
            onClick={handleExportDbc}
          >
            Export / Save .dbc
          </button>

          {onDeleteDbc && (
            <button
              id="btn-candb-remove"
              type="button"
              className="btn btn-xs btn-danger-ghost"
              disabled={!currentDbc || deleting}
              onClick={handleRemoveDbc}
              title="Remove currently selected DBC from workspace"
            >
              {deleting ? 'Removing...' : 'Remove DBC'}
            </button>
          )}
        </div>
      </div>

      {dbcs.length === 0 ? (
        <div className="panel-body" style={{ padding: '24px' }}>
          <div className="empty-state-box">
            <div style={{ marginBottom: '12px' }}>
              No DBC database is loaded. Import a <code>.dbc</code> file to inspect messages, edit signal definitions, and view the 8×8 bit-layout matrix.
            </div>
            <button
              id="btn-candb-empty-import"
              type="button"
              className="btn btn-primary btn-xs"
              onClick={handleImportClick}
            >
              Import .dbc File
            </button>
          </div>
        </div>
      ) : (
      <div className="candb-layout">
        {/* Left Tree: ECUs / Messages / Value Tables / Attributes */}
        <aside className="candb-tree" aria-label="DBC Object Tree">
          <div style={{ display: 'flex', gap: '4px', marginBottom: '10px', flexWrap: 'wrap' }}>
            <button
              id="btn-candb-tab-messages"
              type="button"
              className={`btn btn-xs ${sectionTab === 'messages' ? 'btn-primary' : ''}`}
              onClick={() => setSectionTab('messages')}
            >
              Messages
            </button>
            <button
              id="btn-candb-tab-nodes"
              type="button"
              className={`btn btn-xs ${sectionTab === 'nodes' ? 'btn-primary' : ''}`}
              onClick={() => setSectionTab('nodes')}
            >
              Nodes
            </button>
            <button
              id="btn-candb-tab-valuetables"
              type="button"
              className={`btn btn-xs ${sectionTab === 'valuetables' ? 'btn-primary' : ''}`}
              onClick={() => setSectionTab('valuetables')}
            >
              Enums
            </button>
            <button
              id="btn-candb-tab-attributes"
              type="button"
              className={`btn btn-xs ${sectionTab === 'attributes' ? 'btn-primary' : ''}`}
              onClick={() => setSectionTab('attributes')}
            >
              Attrs
            </button>
          </div>

          {currentDbc && sectionTab === 'messages' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
              {currentDbc.messages.map((msg) => {
                const isSelected = activeMessage?.frame_id === msg.frame_id;
                return (
                  <button
                    key={msg.frame_id}
                    id={`btn-candb-msg-${msg.name}`}
                    type="button"
                    className={`btn ${isSelected ? 'btn-primary' : ''}`}
                    style={{
                      justifyContent: 'space-between',
                      width: '100%',
                      padding: '7px 9px',
                      textAlign: 'left',
                    }}
                    onClick={() => {
                      setSelectedFrameId(msg.frame_id);
                      setIsCreatingNew(false);
                      setSelectedSignalName(msg.signals[0]?.name || null);
                    }}
                  >
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      <strong>{msg.name}</strong>
                      <span
                        className="mono text-xs"
                        style={{ display: 'block', opacity: 0.85 }}
                      >
                        {msg.id_hex} {msg.pgn ? `· PGN ${msg.pgn}` : ''} · {msg.dlc}B
                      </span>
                    </span>
                    <span className="badge mono">{msg.signals.length}</span>
                  </button>
                );
              })}
            </div>
          )}

          {currentDbc && sectionTab === 'nodes' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {currentDbc.nodes.map((node) => (
                <div
                  key={node.name}
                  style={{
                    padding: '8px',
                    background: 'var(--bg-panel)',
                    border: '1px solid var(--border-subtle)',
                    borderRadius: 'var(--radius-sm)',
                  }}
                >
                  <strong className="mono" style={{ color: 'var(--accent-sky)' }}>
                    ECU: {node.name}
                  </strong>
                  <div className="text-xs" style={{ color: 'var(--text-secondary)', marginTop: '3px' }}>
                    {node.comment || 'Network ECU Node'}
                  </div>
                </div>
              ))}
            </div>
          )}

          {currentDbc && sectionTab === 'valuetables' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {currentDbc.value_tables.map((vt) => (
                <div
                  key={vt.name}
                  style={{
                    padding: '8px',
                    background: 'var(--bg-panel)',
                    border: '1px solid var(--border-subtle)',
                    borderRadius: 'var(--radius-sm)',
                  }}
                >
                  <strong className="mono text-xs" style={{ color: 'var(--accent-amber)' }}>
                    {vt.name}
                  </strong>
                  <div className="mono text-xs" style={{ marginTop: '4px', color: 'var(--text-secondary)' }}>
                    {Object.entries(vt.choices).map(([val, label]) => (
                      <div key={val}>
                        {val} → "{label}"
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}

          {currentDbc && sectionTab === 'attributes' && (
            <div className="text-xs" style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <div
                style={{
                  padding: '8px',
                  background: 'var(--bg-panel)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: 'var(--radius-sm)',
                }}
              >
                <strong>Database Comment</strong>
                <p style={{ margin: '4px 0 0', color: 'var(--text-secondary)' }}>
                  {currentDbc.comment || '—'}
                </p>
              </div>
              {Object.entries(currentDbc.attributes).map(([k, v]) => (
                <div
                  key={k}
                  className="mono"
                  style={{
                    padding: '6px 8px',
                    background: 'var(--bg-panel)',
                    border: '1px solid var(--border-subtle)',
                    borderRadius: 'var(--radius-sm)',
                  }}
                >
                  {k} = <strong style={{ color: 'var(--accent-sky)' }}>{v}</strong>
                </div>
              ))}
            </div>
          )}
        </aside>

        {/* Center Pane: Vector CANdb++ 8x8 Byte/Bit Matrix + Signals Table */}
        <div className="candb-center">
          {statusMsg && (
            <div
              role="status"
              className="text-sm"
              style={{
                padding: '8px 12px',
                borderRadius: 'var(--radius-sm)',
                background:
                  statusMsg.kind === 'ok' ? 'var(--accent-emerald-dim)' : 'var(--accent-coral-dim)',
                color: statusMsg.kind === 'ok' ? 'var(--accent-emerald)' : 'var(--accent-coral)',
                border: `1px solid ${
                  statusMsg.kind === 'ok'
                    ? 'hsla(154, 70%, 45%, 0.4)'
                    : 'hsla(4, 80%, 58%, 0.4)'
                }`,
              }}
            >
              {statusMsg.text}
            </div>
          )}

          {activeMessage && (
            <>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                <div>
                  <h3 className="card-title">
                    {activeMessage.name}{' '}
                    <span className="mono" style={{ color: 'var(--accent-sky)' }}>
                      ({activeMessage.id_hex})
                    </span>
                  </h3>
                  <div className="text-xs" style={{ color: 'var(--text-secondary)', marginTop: '2px' }}>
                    DLC: {activeMessage.dlc} Bytes · Sender:{' '}
                    {activeMessage.senders.join(', ') || 'Vector__XXX'}
                    {activeMessage.cycle_time ? ` · Cycle: ${activeMessage.cycle_time} ms` : ''}
                    {activeMessage.pgn ? ` · J1939 PGN ${activeMessage.pgn} (${activeMessage.pgn_hex})` : ''}
                    {activeMessage.comment ? ` — ${activeMessage.comment}` : ''}
                  </div>
                </div>

                <button
                  id="btn-candb-add-signal"
                  type="button"
                  className="btn btn-primary btn-xs"
                  onClick={handleStartNewSignal}
                >
                  + New Signal
                </button>
              </div>

              {/* 8x8 Byte/Bit Layout Matrix */}
              <div>
                <div className="text-xs" style={{ fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '6px' }}>
                  Bit-Layout Matrix ({activeMessage.bit_matrix.num_bytes} × 8 Byte/Bit Grid — Click any signal cell to inspect/edit)
                </div>
                <table className="bit-matrix-table" aria-label="CANdb++ 8x8 Bit Layout Matrix">
                  <thead>
                    <tr>
                      <th>Byte</th>
                      {[7, 6, 5, 4, 3, 2, 1, 0].map((bitCol) => (
                        <th key={bitCol}>Bit {bitCol}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {activeMessage.bit_matrix.cells.slice(0, 12).map((row, byteIdx) => (
                      <tr key={byteIdx}>
                        <td className="byte-label">Byte {byteIdx}</td>
                        {[7, 6, 5, 4, 3, 2, 1, 0].map((bitInByte) => {
                          const bitNum = byteIdx * 8 + bitInByte;
                          const occupants = row[bitInByte] || [];
                          const primary = occupants[0];
                          const isSelectedSig =
                            primary && primary.signal === selectedSignalName && !isCreatingNew;
                          const isCandidateBit = !primary && Boolean(reviewingBitSet?.has(bitNum));
                          return (
                            <td
                              key={bitInByte}
                              className={`bit-cell ${primary ? 'occupied' : ''} ${
                                isCandidateBit ? 'bit-cell-candidate' : ''
                              }`}
                              style={{
                                background: primary
                                  ? `${primary.color}${isSelectedSig ? '48' : '24'}`
                                  : undefined,
                                outline: isSelectedSig ? `1.5px solid ${primary.color}` : undefined,
                              }}
                            >
                              <div className="bit-cell-inner">
                                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                                  <span className="bit-num">{bitNum}</span>
                                  {primary && (primary.is_msb || primary.is_lsb) && (
                                    <span className="bit-cell-edge" style={{ color: primary.color }}>
                                      {primary.is_msb ? 'MSB' : 'LSB'}
                                    </span>
                                  )}
                                </div>
                                {primary && (
                                  <button
                                    id={`btn-bitcell-${byteIdx}-${bitInByte}`}
                                    type="button"
                                    className="bit-cell-btn"
                                    onClick={() => {
                                      const target = activeMessage.signals.find(
                                        (s) => s.name === primary.signal
                                      );
                                      if (target) handleSelectSignal(target);
                                    }}
                                    style={{ color: primary.color }}
                                    title={`${primary.signal} ${
                                      occupants.length > 1
                                        ? `(Mux shared with ${occupants.map((o) => o.signal).join(', ')})`
                                        : ''
                                    }`}
                                  >
                                    {primary.mux ? `[${primary.mux}] ` : ''}
                                    {primary.signal}
                                  </button>
                                )}
                              </div>
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Observed RX Signal Discovery */}
              <SignalDiscoveryPanel
                channels={channelList}
                selectedChannel={discoveryChannel}
                onSelectChannel={setDiscoveryChannel}
                messageName={activeMessage.name}
                idHex={activeMessage.id_hex}
                loading={discoveryLoading}
                error={discoveryError}
                result={visibleDiscoveryResult}
                activeCandidateId={reviewingCandidateId}
                onScan={handleRunDiscovery}
                onClear={handleClearDiscovery}
                onReviewCandidate={handleReviewCandidate}
              />

              {/* Signals Table */}
              <div>
                <div className="text-xs" style={{ fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '6px' }}>
                  Signal Definitions ({activeMessage.signals.length})
                </div>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Signal Name</th>
                      <th>Start | Len</th>
                      <th>Byte Order</th>
                      <th>Type</th>
                      <th>Factor, Offset</th>
                      <th>Min .. Max</th>
                      <th>Unit</th>
                      <th>Mux / SPN</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activeMessage.signals.map((sig) => (
                      <tr
                        key={sig.name}
                        className={
                          !isCreatingNew && selectedSignalName === sig.name ? 'row-selected' : ''
                        }
                      >
                        <td className="mono">
                          <strong>{sig.name}</strong>
                        </td>
                        <td className="mono">
                          {sig.start_bit} | {sig.length}
                        </td>
                        <td>
                          <span className="badge">
                            {sig.byte_order === 'little_endian' ? 'Intel (LE)' : 'Motorola (BE)'}
                          </span>
                        </td>
                        <td className="mono">{sig.value_type}</td>
                        <td className="mono">
                          ({sig.scale}, {sig.offset})
                        </td>
                        <td className="mono">
                          [{sig.minimum ?? '—'} .. {sig.maximum ?? '—'}]
                        </td>
                        <td className="mono">{sig.unit || '—'}</td>
                        <td className="mono">
                          {sig.is_multiplexer
                            ? 'M'
                            : sig.multiplexer_ids
                            ? `m${sig.multiplexer_ids.join(',')}`
                            : sig.spn
                            ? `SPN ${sig.spn}`
                            : '—'}
                        </td>
                        <td>
                          <button
                            id={`btn-edit-sig-${sig.name}`}
                            type="button"
                            className="btn btn-xs"
                            onClick={() => handleSelectSignal(sig)}
                          >
                            Inspect / Edit
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>

        {/* Right Inspector: Signal Editor Form */}
        <aside className="candb-inspector" aria-label="Signal Definition Editor">
          <h3 className="section-heading" style={{ marginBottom: '10px' }}>
            {isCreatingNew ? 'Create New Signal' : `Edit Signal: ${selectedSignalName || ''}`}
          </h3>

          {isCreatingNew && reviewingCandidateId && (
            <div className="text-xs candb-discovery-editor-note">
              Reviewing discovered candidate (unsaved). Verify byte order, signedness, scaling, and
              unit before applying.
            </div>
          )}

          <form onSubmit={handleSaveSignal} style={{ display: 'flex', flexDirection: 'column', gap: '9px' }}>
            <div className="form-field">
              <label htmlFor="inp-sig-name">Signal Name</label>
              <input
                id="inp-sig-name"
                name="signal_name"
                className="input mono"
                required
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </div>

            <div className="form-grid">
              <div className="form-field">
                <label htmlFor="inp-sig-start">Start Bit</label>
                <input
                  id="inp-sig-start"
                  name="signal_start_bit"
                  type="number"
                  min={0}
                  max={511}
                  className="input mono"
                  value={draft.start_bit}
                  onChange={(e) => setDraft({ ...draft, start_bit: Number(e.target.value) })}
                />
              </div>
              <div className="form-field">
                <label htmlFor="inp-sig-length">Bit Length</label>
                <input
                  id="inp-sig-length"
                  name="signal_length"
                  type="number"
                  min={1}
                  max={64}
                  className="input mono"
                  value={draft.length}
                  onChange={(e) => setDraft({ ...draft, length: Number(e.target.value) })}
                />
              </div>

              <div className="form-field">
                <label htmlFor="sel-sig-endian">Byte Order</label>
                <select
                  id="sel-sig-endian"
                  name="signal_byte_order"
                  className="select"
                  value={draft.byte_order}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      byte_order: e.target.value as 'little_endian' | 'big_endian',
                    })
                  }
                >
                  <option value="little_endian">Intel (Little Endian @1)</option>
                  <option value="big_endian">Motorola (Big Endian @0)</option>
                </select>
              </div>

              <div className="form-field">
                <label htmlFor="sel-sig-valtype">Value Type</label>
                <select
                  id="sel-sig-valtype"
                  name="signal_value_type"
                  className="select"
                  value={draft.value_type}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      value_type: e.target.value as 'unsigned' | 'signed' | 'float',
                    })
                  }
                >
                  <option value="unsigned">Unsigned (+)</option>
                  <option value="signed">Signed (-)</option>
                  <option value="float">IEEE Float</option>
                </select>
              </div>

              <div className="form-field">
                <label htmlFor="inp-sig-scale">Factor (Scale)</label>
                <input
                  id="inp-sig-scale"
                  name="signal_scale"
                  type="number"
                  step="any"
                  className="input mono"
                  value={draft.scale}
                  onChange={(e) => setDraft({ ...draft, scale: Number(e.target.value) })}
                />
              </div>
              <div className="form-field">
                <label htmlFor="inp-sig-offset">Offset</label>
                <input
                  id="inp-sig-offset"
                  name="signal_offset"
                  type="number"
                  step="any"
                  className="input mono"
                  value={draft.offset}
                  onChange={(e) => setDraft({ ...draft, offset: Number(e.target.value) })}
                />
              </div>

              <div className="form-field">
                <label htmlFor="inp-sig-min">Minimum</label>
                <input
                  id="inp-sig-min"
                  name="signal_min"
                  type="number"
                  step="any"
                  className="input mono"
                  value={draft.minimum ?? ''}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      minimum: e.target.value === '' ? null : Number(e.target.value),
                    })
                  }
                />
              </div>
              <div className="form-field">
                <label htmlFor="inp-sig-max">Maximum</label>
                <input
                  id="inp-sig-max"
                  name="signal_max"
                  type="number"
                  step="any"
                  className="input mono"
                  value={draft.maximum ?? ''}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      maximum: e.target.value === '' ? null : Number(e.target.value),
                    })
                  }
                />
              </div>

              <div className="form-field">
                <label htmlFor="inp-sig-unit">Physical Unit</label>
                <input
                  id="inp-sig-unit"
                  name="signal_unit"
                  className="input mono"
                  placeholder="rpm, km/h, V, Nm..."
                  value={draft.unit}
                  onChange={(e) => setDraft({ ...draft, unit: e.target.value })}
                />
              </div>

              <div className="form-field">
                <label htmlFor="inp-sig-mux">Multiplexing</label>
                <input
                  id="inp-sig-mux"
                  name="signal_mux"
                  className="input mono"
                  placeholder="Empty, M, m0, m1"
                  value={muxInput}
                  onChange={(e) => setMuxInput(e.target.value)}
                />
              </div>
            </div>

            <div className="form-field">
              <label htmlFor="inp-sig-comment">Signal Comment</label>
              <input
                id="inp-sig-comment"
                name="signal_comment"
                className="input"
                value={draft.comment}
                onChange={(e) => setDraft({ ...draft, comment: e.target.value })}
              />
            </div>

            {draft.choices && (
              <div
                className="mono text-xs"
                style={{
                  padding: '7px',
                  background: 'var(--bg-panel)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: 'var(--radius-xs)',
                }}
              >
                <div style={{ color: 'var(--text-secondary)', marginBottom: '3px' }}>
                  Value Table (Enum):
                </div>
                {Object.entries(draft.choices).map(([k, v]) => (
                  <div key={k}>
                    {k}: <span style={{ color: 'var(--accent-amber)' }}>{v}</span>
                  </div>
                ))}
              </div>
            )}

            <button id="btn-save-signal" type="submit" className="btn btn-primary">
              {isCreatingNew ? 'Add Signal to Message' : 'Apply Signal Changes'}
            </button>
          </form>
        </aside>
      </div>
      )}
    </section>
  );
};
