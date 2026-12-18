import React, { useState } from 'react';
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
  onRefreshHardware,
}) => {
  const [savingId, setSavingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string>('');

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
    const nextIds = cfg.dbc_ids.includes(dbcId)
      ? cfg.dbc_ids.filter((id) => id !== dbcId)
      : [...cfg.dbc_ids, dbcId];
    await handleFieldChange(cfg, { dbc_ids: nextIds });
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
            id="btn-refresh-hardware"
            type="button"
            className="btn btn-xs"
            onClick={onRefreshHardware}
          >
            Rescan USB / Serial Hardware
          </button>
          <button
            id="btn-load-sample-ev"
            type="button"
            className="btn btn-xs"
            onClick={() => onLoadSampleDbc('powertrain_ev', 'CAN1')}
          >
            Reload EV Powertrain DBC
          </button>
          <button
            id="btn-load-sample-j1939"
            type="button"
            className="btn btn-xs"
            onClick={() => onLoadSampleDbc('j1939_heavy_duty', 'CAN2')}
          >
            Reload J1939 Fleet DBC
          </button>
          <button
            id="btn-add-can-channel"
            type="button"
            className="btn btn-primary btn-xs"
            onClick={handleAddChannel}
          >
            + Add CAN Channel
          </button>
        </div>
      </div>

      <div className="panel-body" style={{ padding: '14px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
        {feedback && (
          <div
            role="status"
            style={{
              padding: '8px 12px',
              background: 'var(--accent-sky-dim)',
              border: '1px solid hsla(199, 88%, 54%, 0.35)',
              borderRadius: 'var(--radius-sm)',
              color: 'var(--accent-sky)',
              fontSize: '12px',
            }}
          >
            {feedback}
          </div>
        )}

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(420px, 1fr))', gap: '14px' }}>
          {Object.values(channels).map((cfg) => {
            const st = status.channels[cfg.id];
            const selectedHw = interfaces.find((i) => i.interface === cfg.interface);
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
                    <strong className="mono" style={{ fontSize: '15px' }}>
                      {cfg.id}
                    </strong>
                    <span
                      className={`badge ${
                        st?.status === 'connected' ? 'badge-emerald' : st?.status === 'error' ? 'badge-coral' : ''
                      }`}
                    >
                      {st?.status?.toUpperCase() || 'DISCONNECTED'}
                    </span>
                    {savingId === cfg.id && <span className="badge badge-amber">Applying...</span>}
                  </div>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px' }}>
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

                <div>
                  <div style={{ fontSize: '11px', color: 'var(--text-secondary)', marginBottom: '6px', fontWeight: 600 }}>
                    Channel-to-DBC Database Bindings
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                    {dbcs.map((dbc) => {
                      const bound = cfg.dbc_ids.includes(dbc.dbc_id);
                      return (
                        <button
                          key={dbc.dbc_id}
                          id={`btn-bind-${cfg.id}-${dbc.dbc_id}`}
                          type="button"
                          className={`btn btn-xs ${bound ? 'btn-active' : ''}`}
                          onClick={() => handleToggleDbc(cfg, dbc.dbc_id)}
                        >
                          {bound ? '✓ ' : '+ '}
                          {dbc.filename} ({dbc.message_count} msgs)
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div
                  className="mono"
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    fontSize: '11px',
                    color: 'var(--text-muted)',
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
          <h3 style={{ fontSize: '12.5px', margin: '4px 0 8px 0', color: 'var(--text-secondary)' }}>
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
