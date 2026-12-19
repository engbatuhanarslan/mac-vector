import React, { useRef, useState } from 'react';
import type {
  ChannelConfig,
  DbcSummary,
  EngineStatusSnapshot,
  HardwareInterfaceInfo,
} from '../types';

interface BusConfigPanelProps {
  channels: Record<string, ChannelConfig>;
  status: EngineStatusSnapshot;
  interfaces: HardwareInterfaceInfo[];
  dbcs: DbcSummary[];
  onSaveChannel: (cfg: ChannelConfig) => Promise<void>;
  onLoadSampleDbc: (sample: 'powertrain_ev' | 'j1939_heavy_duty', bindChannel?: string) => Promise<void>;
  onUploadDbc: (filename: string, content: string, targetChannel?: string) => Promise<string | void>;
  onDeleteDbc: (dbcId: string) => Promise<void>;
  onInspectDbc: (dbcId: string) => void;
  onRefreshHardware: () => Promise<void>;
}

const BITRATES = [125000, 250000, 500000, 1000000];
const FD_BITRATES = [2000000, 4000000, 5000000, 8000000];

export const BusConfigPanel: React.FC<BusConfigPanelProps> = ({
  channels,
  status,
  interfaces,
  dbcs,
  onSaveChannel,
  onLoadSampleDbc,
  onUploadDbc,
  onDeleteDbc,
  onInspectDbc,
  onRefreshHardware,
}) => {
  const [savingId, setSavingId] = useState<string | null>(null);
  const [deletingDbcId, setDeletingDbcId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string>('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pendingTargetChannelRef = useRef<string | undefined>(undefined);

  const channelList = Object.values(channels);

  const handleFieldChange = async (cfg: ChannelConfig, patch: Partial<ChannelConfig>) => {
    const updated: ChannelConfig = { ...cfg, ...patch };
    setSavingId(cfg.id);
    try {
      await onSaveChannel(updated);
      setFeedback(`Saved ${cfg.id} configuration (${updated.interface} @ ${updated.bitrate / 1000} kbps)`);
    } catch (err) {
      setFeedback(`Error updating ${cfg.id}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingId(null);
    }
  };

  const handleToggleDbc = async (cfg: ChannelConfig, dbcId: string) => {
    const wasBound = cfg.dbc_ids.includes(dbcId);
    const nextIds = wasBound
      ? cfg.dbc_ids.filter((id) => id !== dbcId)
      : [...cfg.dbc_ids, dbcId];
    const dbcName = dbcs.find((d) => d.dbc_id === dbcId)?.filename || dbcId;
    setSavingId(cfg.id);
    try {
      await onSaveChannel({ ...cfg, dbc_ids: nextIds });
      setFeedback(
        wasBound
          ? `Unbound ${dbcName} from ${cfg.id}`
          : `Bound ${dbcName} to ${cfg.id}`
      );
    } catch (err) {
      setFeedback(`Error updating ${cfg.id} bindings: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingId(null);
    }
  };

  const handlePickDbcFile = async (targetChannel?: string) => {
    if (window.macvectorDesktop?.openDbcDialog) {
      const picked = await window.macvectorDesktop.openDbcDialog();
      if (!picked) return;
      try {
        await onUploadDbc(picked.filename, picked.content, targetChannel);
        setFeedback(
          targetChannel
            ? `Imported ${picked.filename} and bound to ${targetChannel}`
            : `Imported ${picked.filename}`
        );
      } catch (err) {
        setFeedback(`Error importing ${picked.filename}: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    pendingTargetChannelRef.current = targetChannel;
    fileInputRef.current?.click();
  };

  const handleFileInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const targetChannel = pendingTargetChannelRef.current;
    pendingTargetChannelRef.current = undefined;
    try {
      const content = await file.text();
      await onUploadDbc(file.name, content, targetChannel);
      setFeedback(
        targetChannel
          ? `Imported ${file.name} and bound to ${targetChannel}`
          : `Imported ${file.name}`
      );
    } catch (err) {
      setFeedback(`Error importing ${file.name}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      e.target.value = '';
    }
  };

  const handleReloadSample = async (sample: 'powertrain_ev' | 'j1939_heavy_duty', bindChannel: string) => {
    const label = sample === 'powertrain_ev' ? 'EV Powertrain DBC' : 'J1939 Fleet DBC';
    try {
      await onLoadSampleDbc(sample, bindChannel);
      setFeedback(`Reloaded ${label} and bound to ${bindChannel}`);
    } catch (err) {
      setFeedback(`Error loading ${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleDeleteDbcClick = async (dbc: DbcSummary) => {
    setDeletingDbcId(dbc.dbc_id);
    try {
      await onDeleteDbc(dbc.dbc_id);
      setFeedback(`Removed ${dbc.filename} from workspace and unbound it from all channels`);
    } catch (err) {
      setFeedback(`Error removing ${dbc.filename}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDeletingDbcId(null);
    }
  };

  const handleRescanHardware = async () => {
    try {
      await onRefreshHardware();
      setFeedback('Rescanned USB / Serial CAN hardware interfaces');
    } catch (err) {
      setFeedback(`Error scanning hardware: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleAddChannel = async () => {
    const idx = Object.keys(channels).length + 1;
    const newId = `CAN${idx}`;
    await onSaveChannel({
      id: newId,
      enabled: true,
      interface: 'virtual',
      hardware_channel: `vcan_bus_${idx}`,
      bitrate: 500000,
      fd: false,
      data_bitrate: 2000000,
      protocol_hint: 'can',
      dbc_ids: [],
      simulator_profile: 'mixed',
    });
    setFeedback(`Added channel ${newId}`);
  };

  return (
    <section className="panel" aria-label="Bus and Hardware Configuration">
      <div className="panel-header">
        <div className="panel-title-group">
          <h2 className="panel-title">Bus & Hardware Configuration Manager</h2>
          <span className="badge badge-sky">macOS python-can Drivers</span>
        </div>
        <div className="panel-toolbar">
          <button
            id="btn-bus-import-dbc"
            type="button"
            className="btn btn-primary btn-xs"
            onClick={() => handlePickDbcFile()}
          >
            Import .dbc
          </button>
          <input
            ref={fileInputRef}
            id="inp-bus-dbc-file"
            type="file"
            accept=".dbc"
            style={{ display: 'none' }}
            onChange={handleFileInputChange}
          />
          <button
            id="btn-refresh-hardware"
            type="button"
            className="btn btn-xs"
            onClick={handleRescanHardware}
          >
            Rescan USB / Serial Hardware
          </button>
          <button
            id="btn-load-sample-ev"
            type="button"
            className="btn btn-xs"
            onClick={() => handleReloadSample('powertrain_ev', 'CAN1')}
          >
            Reload EV Powertrain DBC
          </button>
          <button
            id="btn-load-sample-j1939"
            type="button"
            className="btn btn-xs"
            onClick={() => handleReloadSample('j1939_heavy_duty', 'CAN2')}
          >
            Reload J1939 Fleet DBC
          </button>
          <button
            id="btn-add-can-channel"
            type="button"
            className="btn btn-xs"
            onClick={handleAddChannel}
          >
            + Add CAN Channel
          </button>
        </div>
      </div>

      <div className="panel-body" style={{ padding: '14px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
        {feedback && (
          <div role="status" className="notice-banner">
            {feedback}
          </div>
        )}

        {/* Dedicated Loaded DBC Databases Inventory */}
        <div className="dbc-inventory-card" aria-label="Loaded DBC Databases">
          <div className="dbc-inventory-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <h3 className="section-heading">Loaded DBC Databases</h3>
              <span className="badge badge-sky mono">{dbcs.length} loaded</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span className="text-muted-xs">
                Click channel chips to attach or detach a DBC across buses
              </span>
              <button
                id="btn-inventory-import-dbc"
                type="button"
                className="btn btn-xs"
                onClick={() => handlePickDbcFile()}
              >
                + Import .dbc
              </button>
            </div>
          </div>

          {dbcs.length === 0 ? (
            <div className="empty-state-box">
              <div style={{ marginBottom: '10px' }}>
                No DBC databases are currently loaded. Import a <code>.dbc</code> file or load a built-in sample database to decode CAN signals.
              </div>
              <div style={{ display: 'flex', justifyContent: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-primary btn-xs"
                  onClick={() => handlePickDbcFile()}
                >
                  Import .dbc File
                </button>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => handleReloadSample('powertrain_ev', 'CAN1')}
                >
                  Load EV Powertrain DBC
                </button>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => handleReloadSample('j1939_heavy_duty', 'CAN2')}
                >
                  Load J1939 Fleet DBC
                </button>
              </div>
            </div>
          ) : (
            <div className="dbc-inventory-list">
              {dbcs.map((dbc) => (
                <div key={dbc.dbc_id} className="dbc-inventory-row" id={`dbc-row-${dbc.dbc_id}`}>
                  <div className="dbc-inventory-meta">
                    <strong className="mono">{dbc.filename}</strong>
                    <span className="text-muted-xs mono">
                      {dbc.message_count} messages · {dbc.signal_count} signals · {dbc.node_count} ECUs
                    </span>
                  </div>

                  <div className="dbc-binding-group" aria-label={`Channel bindings for ${dbc.filename}`}>
                    {channelList.map((ch) => {
                      const bound = ch.dbc_ids.includes(dbc.dbc_id);
                      return (
                        <button
                          key={ch.id}
                          id={`btn-inv-bind-${dbc.dbc_id}-${ch.id}`}
                          type="button"
                          className={`dbc-chip ${bound ? 'dbc-chip-active' : 'dbc-chip-inactive'}`}
                          onClick={() => handleToggleDbc(ch, dbc.dbc_id)}
                          title={
                            bound
                              ? `Unbind ${dbc.filename} from ${ch.id}`
                              : `Bind ${dbc.filename} to ${ch.id}`
                          }
                        >
                          {bound ? '✓' : '+'} {ch.id}
                        </button>
                      );
                    })}
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <button
                      id={`btn-inspect-dbc-${dbc.dbc_id}`}
                      type="button"
                      className="btn btn-xs"
                      onClick={() => onInspectDbc(dbc.dbc_id)}
                      title={`Inspect ${dbc.filename} in CANdb++ Studio`}
                    >
                      Inspect
                    </button>
                    <button
                      id={`btn-remove-dbc-${dbc.dbc_id}`}
                      type="button"
                      className="btn btn-xs btn-danger-ghost"
                      disabled={deletingDbcId === dbc.dbc_id}
                      onClick={() => handleDeleteDbcClick(dbc)}
                      title={`Remove ${dbc.filename} from workspace`}
                    >
                      {deletingDbcId === dbc.dbc_id ? 'Removing...' : 'Remove'}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Per-Channel Hardware & DBC Configuration Cards */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(420px, 1fr))', gap: '14px' }}>
          {channelList.map((cfg) => {
            const st = status.channels[cfg.id];
            const selectedHw = interfaces.find((i) => i.interface === cfg.interface);
            const boundDbcs = dbcs.filter((d) => cfg.dbc_ids.includes(d.dbc_id));
            const unboundDbcs = dbcs.filter((d) => !cfg.dbc_ids.includes(d.dbc_id));

            return (
              <div
                key={cfg.id}
                style={{
                  background: 'var(--bg-canvas)',
                  border: '1px solid var(--border-default)',
                  borderRadius: 'var(--radius-md)',
                  padding: '14px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '12px',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <strong className="card-title mono">{cfg.id}</strong>
                    <span
                      className={`badge ${
                        st?.status === 'connected' ? 'badge-emerald' : st?.status === 'error' ? 'badge-coral' : ''
                      }`}
                    >
                      {st?.status?.toUpperCase() || 'DISCONNECTED'}
                    </span>
                    {savingId === cfg.id && <span className="badge badge-amber">Applying...</span>}
                  </div>
                  <label className="text-sm" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <input
                      id={`chk-enable-${cfg.id}`}
                      type="checkbox"
                      checked={cfg.enabled}
                      onChange={(e) => handleFieldChange(cfg, { enabled: e.target.checked })}
                    />
                    Channel Enabled
                  </label>
                </div>

                <div className="form-grid">
                  <div className="form-field">
                    <label htmlFor={`sel-interface-${cfg.id}`}>python-can Interface</label>
                    <select
                      id={`sel-interface-${cfg.id}`}
                      name={`${cfg.id}_interface`}
                      className="select"
                      value={cfg.interface}
                      onChange={(e) => {
                        const nextIface = e.target.value;
                        const hwInfo = interfaces.find((x) => x.interface === nextIface);
                        handleFieldChange(cfg, {
                          interface: nextIface,
                          hardware_channel: hwInfo?.detected_channels[0] || cfg.hardware_channel,
                          simulator_profile: nextIface === 'virtual' ? cfg.simulator_profile : 'none',
                        });
                      }}
                    >
                      {interfaces.map((hw) => (
                        <option key={hw.interface} value={hw.interface}>
                          {hw.interface} — {hw.title}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="form-field">
                    <label htmlFor={`inp-hw-chan-${cfg.id}`}>Adapter / Device Channel</label>
                    <input
                      id={`inp-hw-chan-${cfg.id}`}
                      name={`${cfg.id}_hardware_channel`}
                      className="input mono"
                      list={`list-hw-${cfg.id}`}
                      value={cfg.hardware_channel}
                      onChange={(e) => handleFieldChange(cfg, { hardware_channel: e.target.value })}
                    />
                    <datalist id={`list-hw-${cfg.id}`}>
                      {(selectedHw?.detected_channels || []).map((ch) => (
                        <option key={ch} value={ch} />
                      ))}
                    </datalist>
                  </div>

                  <div className="form-field">
                    <label htmlFor={`sel-bitrate-${cfg.id}`}>Nominal Bitrate</label>
                    <select
                      id={`sel-bitrate-${cfg.id}`}
                      name={`${cfg.id}_bitrate`}
                      className="select mono"
                      value={cfg.bitrate}
                      onChange={(e) => handleFieldChange(cfg, { bitrate: Number(e.target.value) })}
                    >
                      {BITRATES.map((b) => (
                        <option key={b} value={b}>
                          {b / 1000} kbps
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="form-field">
                    <label htmlFor={`sel-protocol-${cfg.id}`}>Protocol Profile</label>
                    <select
                      id={`sel-protocol-${cfg.id}`}
                      name={`${cfg.id}_protocol`}
                      className="select"
                      value={cfg.protocol_hint}
                      onChange={(e) =>
                        handleFieldChange(cfg, { protocol_hint: e.target.value as 'can' | 'j1939' })
                      }
                    >
                      <option value="can">Standard / Extended CAN (2.0A / 2.0B)</option>
                      <option value="j1939">SAE J1939 (29-bit PGN + Transport Protocol)</option>
                    </select>
                  </div>

                  <div className="form-field">
                    <label htmlFor={`chk-fd-${cfg.id}`}>CAN FD Mode</label>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', height: '29px' }}>
                      <input
                        id={`chk-fd-${cfg.id}`}
                        type="checkbox"
                        checked={cfg.fd}
                        onChange={(e) => handleFieldChange(cfg, { fd: e.target.checked })}
                      />
                      <select
                        id={`sel-fd-bitrate-${cfg.id}`}
                        name={`${cfg.id}_fd_bitrate`}
                        className="select mono"
                        disabled={!cfg.fd}
                        value={cfg.data_bitrate}
                        onChange={(e) => handleFieldChange(cfg, { data_bitrate: Number(e.target.value) })}
                      >
                        {FD_BITRATES.map((b) => (
                          <option key={b} value={b}>
                            Data {b / 1000000} Mbps
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {cfg.interface === 'virtual' && (
                    <div className="form-field">
                      <label htmlFor={`sel-sim-${cfg.id}`}>Built-in Virtual Traffic Simulator</label>
                      <select
                        id={`sel-sim-${cfg.id}`}
                        name={`${cfg.id}_simulator`}
                        className="select"
                        value={cfg.simulator_profile}
                        onChange={(e) =>
                          handleFieldChange(cfg, {
                            simulator_profile: e.target.value as ChannelConfig['simulator_profile'],
                          })
                        }
                      >
                        <option value="ev_powertrain">EV Powertrain & Chassis (11-bit + Mux + Motorola)</option>
                        <option value="j1939_fleet">SAE J1939 Heavy-Duty + BAM/RTS-CTS Multi-Packet TP</option>
                        <option value="mixed">Mixed EV + SAE J1939 Traffic</option>
                        <option value="none">Silent Virtual Bus (Manual Transmit Only)</option>
                      </select>
                    </div>
                  )}
                </div>

                {/* Per-Channel DBC Bindings */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                    <span className="text-xs" style={{ color: 'var(--text-secondary)', fontWeight: 600 }}>
                      Channel-to-DBC Database Bindings
                    </span>
                    <button
                      id={`btn-import-dbc-${cfg.id}`}
                      type="button"
                      className="btn btn-xs"
                      onClick={() => handlePickDbcFile(cfg.id)}
                    >
                      + Import .dbc for {cfg.id}
                    </button>
                  </div>

                  {/* Bound DBCs */}
                  <div className="dbc-binding-group">
                    {boundDbcs.length === 0 ? (
                      <span className="text-muted-xs">No DBC bound — raw hex frames only</span>
                    ) : (
                      boundDbcs.map((dbc) => (
                        <span
                          key={dbc.dbc_id}
                          id={`chip-bound-${cfg.id}-${dbc.dbc_id}`}
                          className="dbc-chip dbc-chip-active"
                          title={`${dbc.filename} (${dbc.message_count} messages, ${dbc.signal_count} signals)`}
                        >
                          <span>
                            {dbc.filename} ({dbc.message_count})
                          </span>
                          <button
                            id={`btn-unbind-${cfg.id}-${dbc.dbc_id}`}
                            type="button"
                            className="dbc-chip-remove"
                            aria-label={`Unbind ${dbc.filename} from ${cfg.id}`}
                            title={`Unbind ${dbc.filename} from ${cfg.id}`}
                            onClick={() => handleToggleDbc(cfg, dbc.dbc_id)}
                          >
                            ×
                          </button>
                        </span>
                      ))
                    )}
                  </div>

                  {/* Available Unbound DBCs */}
                  {unboundDbcs.length > 0 && (
                    <div className="dbc-binding-group">
                      <span className="text-muted-xs">Available:</span>
                      {unboundDbcs.map((dbc) => (
                        <button
                          key={dbc.dbc_id}
                          id={`btn-bind-${cfg.id}-${dbc.dbc_id}`}
                          type="button"
                          className="dbc-chip dbc-chip-inactive"
                          onClick={() => handleToggleDbc(cfg, dbc.dbc_id)}
                          title={`Attach ${dbc.filename} (${dbc.message_count} msgs) to ${cfg.id}`}
                        >
                          + {dbc.filename}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div
                  className="mono text-muted-xs"
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    paddingTop: '8px',
                    borderTop: '1px solid var(--border-subtle)',
                  }}
                >
                  <span>Rx: {st?.rx_count ?? 0}</span>
                  <span>Tx: {st?.tx_count ?? 0}</span>
                  <span>Bus Load: {(st?.bus_load_pct ?? 0).toFixed(2)}%</span>
                  <span>Errors: {st?.error_count ?? 0}</span>
                </div>
              </div>
            );
          })}
        </div>

        {/* Detected macOS Hardware Matrix */}
        <div>
          <h3 className="section-heading" style={{ margin: '4px 0 8px 0', color: 'var(--text-secondary)' }}>
            macOS Hardware & Driver Readiness Matrix (Apple Silicon & Intel — Zero Vector XL DLL Dependency)
          </h3>
          <table className="data-table">
            <thead>
              <tr>
                <th>Interface</th>
                <th>Adapter Family</th>
                <th>macOS Native</th>
                <th>Driver Status</th>
                <th>Detected Channels</th>
                <th>Notes</th>
              </tr>
            </thead>
            <tbody>
              {interfaces.map((hw) => (
                <tr key={hw.interface}>
                  <td className="mono">
                    <strong>{hw.interface}</strong>
                  </td>
                  <td>{hw.title}</td>
                  <td>
                    <span className={`badge ${hw.macos_supported ? 'badge-emerald' : ''}`}>
                      {hw.macos_supported ? 'macOS Native' : 'Bridge / VM'}
                    </span>
                  </td>
                  <td>
                    <span className={`badge ${hw.driver_available ? 'badge-sky' : 'badge-amber'}`}>
                      {hw.driver_available ? 'Ready' : 'Optional Driver'}
                    </span>
                  </td>
                  <td className="mono">{hw.detected_channels.join(', ')}</td>
                  <td style={{ color: 'var(--text-muted)' }}>{hw.notes}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
};
