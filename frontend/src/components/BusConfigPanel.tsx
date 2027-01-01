import React, { useEffect, useRef, useState } from 'react';
import type {
  ChannelConfig,
  DbcSummary,
  EngineStatusSnapshot,
  HardwareInterfaceInfo,
} from '../types';
import {
  describeBusWarningOrTxError,
  getChannelTxCounters,
  getHardwareChannelPlaceholder,
  getInterfaceModeLabel,
  getInterfaceShortBadge,
  isPhysicalHardwareInterface,
  isStaleVirtualChannelName,
  summarizeChannelConnection,
} from '../utils/hardwareDiagnostics';
import {
  describeEmptyHardwareChannels,
  getFdControlState,
  getHardwareChannelHelp,
  getMacOsSupportBadge,
  normalizeFdForInterfaceSwitch,
} from '../utils/hardwareStatusUi';
import {
  getPlatformDisplayName,
  getPlatformSupportColumnHeader,
  resolvePlatform,
} from '../utils/platformGuidance';

interface BusConfigPanelProps {
  channels: Record<string, ChannelConfig>;
  status: EngineStatusSnapshot;
  interfaces: HardwareInterfaceInfo[];
  /** Message of the last hardware scan if it failed. `interfaces` then holds the last good scan. */
  hardwareScanError?: string | null;
  dbcs: DbcSummary[];
  onSaveChannel: (cfg: ChannelConfig) => Promise<void>;
  onLoadSampleDbc: (sample: 'powertrain_ev' | 'j1939_heavy_duty', bindChannel?: string) => Promise<void>;
  onUploadDbc: (filename: string, content: string, targetChannel?: string) => Promise<string | void>;
  onDeleteDbc: (dbcId: string) => Promise<void>;
  onInspectDbc: (dbcId: string) => void;
  onRefreshHardware: () => Promise<void>;
  onReconnect: (id: string) => Promise<EngineStatusSnapshot>;
}

const BITRATES = [125000, 250000, 500000, 1000000];
const FD_BITRATES = [2000000, 4000000, 5000000, 8000000];

export const BusConfigPanel: React.FC<BusConfigPanelProps> = ({
  channels,
  status,
  interfaces,
  hardwareScanError = null,
  dbcs,
  onSaveChannel,
  onLoadSampleDbc,
  onUploadDbc,
  onDeleteDbc,
  onInspectDbc,
  onRefreshHardware, onReconnect,
}) => {
  const [savingId, setSavingId] = useState<string | null>(null);
  const [deletingDbcId, setDeletingDbcId] = useState<string | null>(null);
  const [rescanning, setRescanning] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{ text: string; kind: 'info' | 'ok' | 'warn' | 'error' } | null>(null);
  const [hwDrafts, setHwDrafts] = useState<Record<string, string>>({});
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pendingTargetChannelRef = useRef<string | undefined>(undefined);

  const channelList = Object.values(channels);
  const [reconnecting, setReconnecting] = useState<string | null>(null);
  const refreshRef = useRef(onRefreshHardware);
  refreshRef.current = onRefreshHardware;
  useEffect(() => {
    let cancelled = false;
    let timer: number;
    const scan = async () => {
      if (!document.hidden) {
        try {
          await refreshRef.current();
        } catch {
          // The owner keeps the error in hardwareScanError.
        }
      }
      if (!cancelled) timer = window.setTimeout(scan, 3000);
    };
    void scan();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, []);

  const reconnect = async (cfg: ChannelConfig) => {
    if (reconnecting) return;
    setReconnecting(cfg.id);
    try {
      const snapshot = await onReconnect(cfg.id);
      const channel = snapshot.channels[cfg.id];
      const connected = channel?.status === 'connected';
      setFeedback({
        text: connected ? `${cfg.id} reconnected. TX jobs remain stopped.` :
          `Could not reconnect ${cfg.id}. ${channel?.error_message || 'Check the PCAN adapter.'}`,
        kind: connected ? 'ok' : 'error',
      });
    } catch (e) {
      setFeedback({text: e instanceof Error ? e.message : 'Reconnect failed.', kind:'error'});
    } finally { setReconnecting(null); }
  };

  useEffect(() => {
    setHwDrafts((prev) => {
      const next = { ...prev };
      for (const ch of Object.values(channels)) {
        next[ch.id] = ch.hardware_channel;
      }
      return next;
    });
  }, [channels]);

  const handleFieldChange = async (cfg: ChannelConfig, patch: Partial<ChannelConfig>) => {
    const updated: ChannelConfig = { ...cfg, ...patch };
    setSavingId(cfg.id);
    try {
      await onSaveChannel(updated);
      const targetDesc = updated.hardware_channel.trim()
        ? `${updated.interface}:${updated.hardware_channel}`
        : `${updated.interface} (no device channel selected)`;
      setFeedback({
        text: `Saved ${cfg.id}: ${targetDesc} @ ${updated.bitrate / 1000} kbps`,
        kind: updated.hardware_channel.trim() ? 'ok' : 'warn',
      });
    } catch (err) {
      setFeedback({
        text: `Error updating ${cfg.id}: ${err instanceof Error ? err.message : String(err)}`,
        kind: 'error',
      });
    } finally {
      setSavingId(null);
    }
  };

  const commitHardwareChannelDraft = async (cfg: ChannelConfig, rawValue?: string) => {
    const nextVal = (rawValue ?? hwDrafts[cfg.id] ?? cfg.hardware_channel).trim();
    setHwDrafts((prev) => ({ ...prev, [cfg.id]: nextVal }));
    if (nextVal === cfg.hardware_channel) return;
    await handleFieldChange(cfg, { hardware_channel: nextVal });
  };

  const handleInterfaceSwitch = async (cfg: ChannelConfig, nextIface: string) => {
    const hwInfo = interfaces.find((x) => x.interface === nextIface);
    const detected = hwInfo?.detected_channels ?? [];

    let nextHwChannel = '';
    if (nextIface === 'virtual') {
      nextHwChannel = isStaleVirtualChannelName(cfg.hardware_channel)
        ? cfg.hardware_channel
        : detected[0] || `vcan_bus_${cfg.id.replace(/\D+/g, '') || '1'}`;
    } else if (detected.length > 0) {
      // Only keep current channel if it is actually among detected channels for the selected interface;
      // never carry over vcan_* or another adapter's channel string when switching to physical hardware.
      nextHwChannel = detected.includes(cfg.hardware_channel) ? cfg.hardware_channel : detected[0];
    } else {
      // No channels detected (e.g. PCAN selected when PCBUSB missing or no adapter enumerated):
      // explicitly clear hardware_channel instead of inheriting vcan_bus_1 or inventing placeholders.
      nextHwChannel = '';
    }

    const nextSimProfile: ChannelConfig['simulator_profile'] =
      nextIface === 'virtual'
        ? cfg.simulator_profile === 'none'
          ? 'ev_powertrain'
          : cfg.simulator_profile
        : 'none';

    setHwDrafts((prev) => ({ ...prev, [cfg.id]: nextHwChannel }));
    await handleFieldChange(cfg, {
      interface: nextIface,
      fd: normalizeFdForInterfaceSwitch(cfg.fd, hwInfo),
      listen_only: (nextIface === 'pcan' || nextIface === 'virtual') && Boolean(cfg.listen_only),
      hardware_channel: nextHwChannel,
      simulator_profile: nextSimProfile,
    });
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
      setFeedback({
        text: wasBound ? `Unbound ${dbcName} from ${cfg.id}` : `Bound ${dbcName} to ${cfg.id}`,
        kind: 'info',
      });
    } catch (err) {
      setFeedback({
        text: `Error updating ${cfg.id} bindings: ${err instanceof Error ? err.message : String(err)}`,
        kind: 'error',
      });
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
        setFeedback({
          text: targetChannel
            ? `Imported ${picked.filename} and bound to ${targetChannel}`
            : `Imported ${picked.filename}`,
          kind: 'ok',
        });
      } catch (err) {
        setFeedback({
          text: `Error importing ${picked.filename}: ${err instanceof Error ? err.message : String(err)}`,
          kind: 'error',
        });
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
      setFeedback({
        text: targetChannel
          ? `Imported ${file.name} and bound to ${targetChannel}`
          : `Imported ${file.name}`,
        kind: 'ok',
      });
    } catch (err) {
      setFeedback({
        text: `Error importing ${file.name}: ${err instanceof Error ? err.message : String(err)}`,
        kind: 'error',
      });
    } finally {
      e.target.value = '';
    }
  };

  const handleReloadSample = async (sample: 'powertrain_ev' | 'j1939_heavy_duty', bindChannel: string) => {
    const label = sample === 'powertrain_ev' ? 'EV Powertrain DBC' : 'J1939 Fleet DBC';
    try {
      await onLoadSampleDbc(sample, bindChannel);
      setFeedback({
        text: `Reloaded ${label} and bound to ${bindChannel}`,
        kind: 'ok',
      });
    } catch (err) {
      setFeedback({
        text: `Error loading ${label}: ${err instanceof Error ? err.message : String(err)}`,
        kind: 'error',
      });
    }
  };

  const handleDeleteDbcClick = async (dbc: DbcSummary) => {
    setDeletingDbcId(dbc.dbc_id);
    try {
      await onDeleteDbc(dbc.dbc_id);
      setFeedback({
        text: `Removed ${dbc.filename} from workspace and unbound it from all channels`,
        kind: 'info',
      });
    } catch (err) {
      setFeedback({
        text: `Error removing ${dbc.filename}: ${err instanceof Error ? err.message : String(err)}`,
        kind: 'error',
      });
    } finally {
      setDeletingDbcId(null);
    }
  };

  const caps = status.platform_capabilities;
  const platform = resolvePlatform(caps);
  const platformName = getPlatformDisplayName(caps);

  const handleRescanHardware = async () => {
    setRescanning(true);
    try {
      await onRefreshHardware();
      setFeedback({
        text: platformName
          ? `Rescanned ${platformName} python-can drivers and detected adapter channels.`
          : 'Rescanned python-can drivers and detected adapter channels.',
        kind: 'ok',
      });
    } catch (err) {
      setFeedback({
        text: `Error scanning hardware: ${err instanceof Error ? err.message : String(err)}`,
        kind: 'error',
      });
    } finally {
      setRescanning(false);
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
    setFeedback({ text: `Added virtual channel ${newId}`, kind: 'ok' });
  };

  const pcanInfo = interfaces.find((i) => i.interface === 'pcan');
  const openPcan = channelList.filter(c => c.interface === 'pcan' && status.running &&
    status.channels[c.id]?.status === 'connected').map(c => c.hardware_channel);
  const activePhysicalChannels = channelList.filter(
    (c) => c.enabled && isPhysicalHardwareInterface(c.interface)
  );
  const activeVirtualChannels = channelList.filter(
    (c) => c.enabled && !isPhysicalHardwareInterface(c.interface)
  );

  return (
    <section className="panel bus-config" aria-label="Bus and Hardware Configuration">
      <div className="panel-header">
        <div className="panel-title-group">
          <h2 className="panel-title">Bus & Hardware Configuration Manager</h2>
          <span className="badge badge-sky">
            {platformName ? `${platformName} python-can Drivers` : 'python-can Drivers'}
          </span>
          {activePhysicalChannels.length > 0 ? (
            <span className="badge badge-teal">
              {activePhysicalChannels.length} Physical Bus Configured
            </span>
          ) : (
            <span className="badge badge-amber">
              {activeVirtualChannels.some((c) => c.interface === 'udp_multicast')
                ? 'Network bridge enabled'
                : activeVirtualChannels.length ? 'Virtual only' : 'All channels disabled'}
            </span>
          )}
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
            disabled={rescanning}
            onClick={handleRescanHardware}
          >
            {rescanning ? 'Scanning...' : 'Rescan USB / Serial Hardware'}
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
          <div
            role="status"
            className={`notice-banner ${
              feedback.kind === 'error'
                ? 'notice-banner-error'
                : feedback.kind === 'warn'
                ? 'notice-banner-warn'
                : feedback.kind === 'ok'
                ? 'notice-banner-ok'
                : ''
            }`}
          >
            {feedback.text}
          </div>
        )}

        {/* Quick Hardware vs Simulation Readiness Summary (including PEAK PCAN-USB / PCBUSB diagnostics) */}
        <div
          className="dbc-inventory-card"
          aria-label="Hardware and Bus Mode Diagnostics"
          style={{ gap: '8px' }}
        >
          <div className="dbc-inventory-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <h3 className="section-heading">Bus Mode & Adapter Diagnostics</h3>
              <span className={`badge ${status.running ? 'badge-emerald' : 'badge-amber'}`}>
                {status.running ? 'ENGINE RUNNING' : 'ENGINE STOPPED'}
              </span>
              <span className="text-muted-xs">
                Enabled buses: {activePhysicalChannels.length} physical · {activeVirtualChannels.length} virtual/bridge
              </span>
            </div>
            <button
              type="button"
              className="btn btn-xs"
              disabled={rescanning}
              onClick={handleRescanHardware}
            >
              {rescanning ? 'Scanning...' : '↻ Refresh Adapter Detection'}
            </button>
          </div>

          {hardwareScanError && (
            <div id="hardware-scan-error" role="alert" className="diag-callout diag-callout-error">
              <strong>Hardware scan failed.</strong>
              <div>
                {hardwareScanError}{' '}
                {interfaces.length > 0
                  ? 'The adapters shown are from the last successful scan.'
                  : 'No adapter information is available yet.'}{' '}
                Channels and DBCs are not affected. The scan repeats automatically.
              </div>
            </div>
          )}

          {pcanInfo && (
            <div
              className={`diag-callout ${
                !pcanInfo.driver_available
                  ? 'diag-callout-error'
                  : !openPcan.length && pcanInfo.detected_channels.length === 0
                  ? 'diag-callout-warn'
                  : 'diag-callout-ok'
              }`}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <strong className="mono">PEAK PCAN-USB (pcan)</strong>
                <span className="text-muted-xs" role="status">
                  {hardwareScanError ? 'Scan failed · last known devices shown' : 'Auto-scan every 3 s'}
                </span>
                {!!openPcan.length && <span className="badge badge-emerald">Open: {openPcan.join(', ')}</span>}
                <span className={`badge ${pcanInfo.driver_available ? 'badge-emerald' : 'badge-coral'}`}>
                  {platform === 'macos'
                    ? pcanInfo.driver_available
                      ? 'PCBUSB Driver Library Loaded'
                      : 'PCBUSB Unavailable'
                    : pcanInfo.driver_available
                    ? 'PCAN Driver Library Loaded'
                    : 'PCAN Driver Unavailable'}
                </span>
                <span
                  className={`badge ${
                    pcanInfo.detected_channels.length > 0 ? 'badge-sky' : 'badge-amber'
                  }`}
                >
                  {pcanInfo.detected_channels.length > 0
                    ? `Detected: ${pcanInfo.detected_channels.join(', ')}`
                    : openPcan.length ? 'No additional channels listed' : '0 PCAN Channels Detected'}
                </span>
              </div>
              <div>
                {!pcanInfo.driver_available
                  ? platform === 'macos'
                    ? 'USB detection alone is insufficient. Install or repair MacCAN PCBUSB, then rescan.'
                    : pcanInfo.notes || 'PCAN driver library is unavailable. Install the required PCAN driver and rescan.'
                  : !openPcan.length && pcanInfo.detected_channels.length === 0
                  ? pcanInfo.notes
                  : 'Select a channel and verify its bitrate before starting measurement. Check Rx for incoming frames.'}
              </div>
            </div>
          )}
        </div>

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
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 430px), 1fr))', gap: '14px' }}>
          {channelList.map((cfg) => {
            const st = status.channels[cfg.id];
            const selectedHw = interfaces.find((i) => i.interface === cfg.interface);
            const detectedChannels = selectedHw?.detected_channels ?? [];
            const boundDbcs = dbcs.filter((d) => cfg.dbc_ids.includes(d.dbc_id));
            const unboundDbcs = dbcs.filter((d) => !cfg.dbc_ids.includes(d.dbc_id));
            const modeBadge = getInterfaceShortBadge(cfg);
            const connSummary = summarizeChannelConnection(cfg, status, st);
            const txCounters = getChannelTxCounters(st);
            const busAlert = describeBusWarningOrTxError(st?.bus_warning, st?.last_tx_error);
            const isPhysical = isPhysicalHardwareInterface(cfg.interface);
            const hasStaleVirtualName =
              cfg.interface !== 'virtual' && isStaleVirtualChannelName(cfg.hardware_channel);
            const draftValue = hwDrafts[cfg.id] ?? cfg.hardware_channel;
            const isCurrentDetected =
              Boolean(cfg.hardware_channel.trim()) && detectedChannels.includes(cfg.hardware_channel);
            const fdControl = getFdControlState(cfg.fd, selectedHw, {
              running: status.running,
              isPhysical,
            });
            const channelHelp = getHardwareChannelHelp(cfg.interface, caps);
            const emptyHwCallout =
              selectedHw &&
              selectedHw.driver_available &&
              st?.status !== 'connected' &&
              isPhysical &&
              detectedChannels.length === 0
                ? describeEmptyHardwareChannels(selectedHw)
                : null;

            return (
              <div
                key={cfg.id}
                style={{
                  background: 'var(--bg-canvas)',
                  border: `1px solid ${
                    st?.status === 'error' || hasStaleVirtualName
                      ? 'hsla(4, 80%, 58%, 0.45)'
                      : isPhysical && cfg.enabled
                      ? 'hsla(174, 72%, 46%, 0.4)'
                      : 'var(--border-default)'
                  }`,
                  borderRadius: 'var(--radius-md)',
                  padding: '14px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '12px',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                    <strong className="card-title mono">{cfg.id}</strong>
                    <span className={`badge ${modeBadge.badgeClass}`} title={getInterfaceModeLabel(cfg)}>
                      {getInterfaceModeLabel(cfg)}
                    </span>
                    <span className={`badge ${connSummary.badgeClass}`}>
                      {connSummary.stateLabel}
                    </span>
                    {busAlert && (
                      <span className={`badge ${busAlert.badgeClass}`} title={busAlert.headline}>
                        ⚠ {busAlert.shortBadge}
                      </span>
                    )}
                    {savingId === cfg.id && <span className="badge badge-amber">Applying...</span>}
                  </div>
                  <label className="text-sm" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <input
                      id={`chk-enable-${cfg.id}`}
                      type="checkbox"
                      disabled={status.running && isPhysical && !cfg.enabled}
                      checked={cfg.enabled}
                      onChange={(e) => handleFieldChange(cfg, { enabled: e.target.checked })}
                    />
                    Channel Enabled
                  </label>
                </div>

                {(cfg.interface === 'pcan' || cfg.interface === 'virtual') && (
                  <div style={{display:'flex', alignItems:'center', gap:10, flexWrap:'wrap'}}>
                    <label style={{display:'flex', alignItems:'center', gap:6}}>
                      <input id={`listen-only-${cfg.id}`} type="checkbox" checked={!!cfg.listen_only}
                        disabled={status.running || savingId === cfg.id}
                        onChange={e => void handleFieldChange(cfg, {listen_only:e.target.checked})} />
                      Listen Only
                    </label>
                    <span className="text-muted-xs">
                      {status.running ? 'Stop measurement to change this mode.' :
                        cfg.interface === 'virtual' ? 'Receive only. Pauses the simulator and blocks TX.' :
                        'Passive PCAN reception. Blocks single and cyclic TX.'}
                    </span>
                  </div>
                )}

                {cfg.interface === 'pcan' && (
                  <div style={{display:'flex', alignItems:'center', gap:8, flexWrap:'wrap'}}>
                    <strong className="mono">{cfg.hardware_channel || 'No channel selected'}</strong>
                    <span className="text-muted-xs" role="status">
                      {st?.status === 'connected' ? 'Open in MacVector' : !cfg.hardware_channel ? 'Choose an adapter below.' :
                        isCurrentDetected ? 'Detected · ready to open' : 'Not listed · unplugged or in use'}
                    </span>
                    {status.running && cfg.enabled && st?.status !== 'connected' && (
                      <button type="button" className="btn btn-primary btn-xs"
                        disabled={!!reconnecting || !cfg.hardware_channel.trim() || !!savingId}
                        title="Reopen only this channel. TX jobs stay stopped."
                        onClick={() => void reconnect(cfg)}>
                        {reconnecting === cfg.id ? 'Connecting…' : 'Reconnect ' + cfg.id}
                      </button>
                    )}
                  </div>
                )}

                {/* Clear diagnostic callouts for driver / detection / connection errors */}
                {st?.status === 'error' && (
                  <div className="diag-callout diag-callout-error" role="alert">
                    <strong>Connection Error on {cfg.id} ({cfg.interface}):</strong>
                    <span className="mono">{st.error_message || 'Failed to open python-can transport.'}</span>
                    {selectedHw && !selectedHw.driver_available && (
                      <span>Driver missing: {selectedHw.notes}</span>
                    )}
                  </div>
                )}

                {busAlert && st?.status !== 'error' && (
                  <div className={`diag-callout ${busAlert.calloutClass}`} role="alert">
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <span className={`badge ${busAlert.badgeClass}`}>{busAlert.shortBadge}</span>
                      <strong>
                        Live Bus / TX Alert on {cfg.id}: {busAlert.headline}
                      </strong>
                    </div>
                    <span>{busAlert.guidance}</span>
                    {st?.bus_warning && st?.last_tx_error && (
                      <span className="mono text-xs">Last TX write error: {st.last_tx_error}</span>
                    )}
                  </div>
                )}

                {selectedHw && !selectedHw.driver_available && st?.status !== 'error' && (
                  <div className="diag-callout diag-callout-error" role="status">
                    <strong>Driver Unavailable for {selectedHw.interface}:</strong>
                    <span>
                      {selectedHw.notes ||
                        (platform === 'macos'
                          ? 'Required native driver library is not installed on this Mac.'
                          : 'Required native driver library is not installed on this system.')}
                    </span>
                  </div>
                )}

                {emptyHwCallout && (
                  <div className={`diag-callout ${emptyHwCallout.calloutClass}`} role="status">
                    <strong>{emptyHwCallout.title}</strong>
                    <span>
                      {emptyHwCallout.detail}{' '}
                      {!emptyHwCallout.isScanFailure && (
                        <>
                          Plug in the adapter and click <strong>Rescan USB / Serial Hardware</strong>, or enter a manual
                          channel identifier below.
                        </>
                      )}
                    </span>
                  </div>
                )}

                {hasStaleVirtualName && (
                  <div className="diag-callout diag-callout-error" role="alert">
                    <strong>Invalid Virtual Channel Name on Physical Interface:</strong>
                    <span>
                      <code className="mono">{cfg.hardware_channel}</code> is a virtual simulator channel name and cannot
                      open <code className="mono">{cfg.interface}</code>. Clear or select a real device channel.
                    </span>
                  </div>
                )}

                <div className="form-grid">
                  <div className="form-field">
                    <label htmlFor={`sel-interface-${cfg.id}`}>python-can Interface</label>
                    <select
                      id={`sel-interface-${cfg.id}`}
                      name={`${cfg.id}_interface`}
                      className="select"
                      disabled={status.running || savingId === cfg.id}
                      aria-describedby={status.running ? 'interface-help-' + cfg.id : undefined}
                      value={cfg.interface}
                      onChange={(e) => handleInterfaceSwitch(cfg, e.target.value)}
                    >
                      {!selectedHw && <option value={cfg.interface}>{cfg.interface} [not scanned]</option>}
                      {interfaces.map((hw) => {
                        const detLabel =
                          hw.interface === 'virtual'
                            ? 'Sim / Loopback'
                            : !hw.driver_available
                            ? 'Driver missing'
                            : hw.detected_channels.length > 0
                            ? `${hw.detected_channels.length} detected`
                            : '0 detected';
                        return (
                          <option key={hw.interface} value={hw.interface}>
                            {hw.interface} — {hw.title} [{detLabel}]
                          </option>
                        );
                      })}
                    </select>
                    {status.running && <span className="text-muted-xs" id={`interface-help-${cfg.id}`}>Stop measurement to change the interface.</span>}
                  </div>

                  <div className="form-field">
                    <label htmlFor={`inp-hw-chan-${cfg.id}`}>
                      Adapter / Device Channel{' '}
                      {cfg.interface !== 'virtual' && (
                        <span className="mono" style={{ color: isCurrentDetected ? 'var(--accent-emerald)' : 'var(--accent-amber)' }}>
                          ({st?.status === 'connected' ? 'open' : detectedChannels.length > 0 ? `${detectedChannels.length} detected` : selectedHw ? 'none detected' : 'not scanned'})
                        </span>
                      )}
                    </label>
                    <div style={{ display: 'flex', gap: '6px' }}>
                      <input
                        id={`inp-hw-chan-${cfg.id}`}
                        name={`${cfg.id}_hardware_channel`}
                        className="input mono"
                        style={{ flex: 1 }}
                        disabled={savingId === cfg.id || (status.running && isPhysical)}
                        list={`list-hw-${cfg.id}`}
                        placeholder={getHardwareChannelPlaceholder(cfg.interface, caps)}
                        value={draftValue}
                        onChange={(e) =>
                          setHwDrafts((prev) => ({ ...prev, [cfg.id]: e.target.value }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            void commitHardwareChannelDraft(cfg);
                          }
                        }}
                      />
                      {draftValue.trim() !== cfg.hardware_channel && (
                        <button
                          type="button"
                          className="btn btn-primary btn-xs"
                          disabled={savingId === cfg.id || (status.running && isPhysical)}
                          onClick={() => void commitHardwareChannelDraft(cfg)}
                        >
                          Apply
                        </button>
                      )}
                    </div>
                    <datalist id={`list-hw-${cfg.id}`}>
                      {detectedChannels.map((ch) => (
                        <option key={ch} value={ch} />
                      ))}
                    </datalist>
                    {detectedChannels.length > 0 ? (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap', marginTop: '2px' }}>
                        <span className="text-muted-xs">Detected:</span>
                        {detectedChannels.map((ch) => (
                          <button
                            key={ch}
                            disabled={savingId === cfg.id || (status.running && isPhysical)}
                            type="button"
                            className={`dbc-chip ${cfg.hardware_channel === ch ? 'dbc-chip-active' : 'dbc-chip-inactive'}`}
                            style={{ padding: '1px 6px' }}
                            onClick={() => {
                              setHwDrafts((prev) => ({ ...prev, [cfg.id]: ch }));
                              void handleFieldChange(cfg, { hardware_channel: ch });
                            }}
                            title={`Use detected channel ${ch} on ${cfg.id}`}
                          >
                            {ch}
                          </button>
                        ))}
                      </div>
                    ) : (
                      <span className="text-muted-xs">
                        {!selectedHw
                          ? 'Hardware channels are not known, because there is no scan result.'
                          : !selectedHw.driver_available
                          ? 'No channels detected (driver library missing).'
                          : emptyHwCallout?.isScanFailure
                          ? 'Scan failed — see error above.'
                          : emptyHwCallout
                          ? 'No channels detected — enter a channel manually or rescan.'
                          : 'No hardware channels detected for this interface.'}
                      </span>
                    )}
                    {channelHelp && (
                      <span className="text-muted-xs" id={`channel-help-${cfg.id}`}>
                        {channelHelp}
                      </span>
                    )}
                  </div>

                  <div className="form-field">
                    <label htmlFor={`sel-bitrate-${cfg.id}`}>Nominal Bitrate</label>
                    <select
                      id={`sel-bitrate-${cfg.id}`}
                      name={`${cfg.id}_bitrate`}
                      className="select mono"
                      disabled={status.running && isPhysical}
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
                        disabled={fdControl.checkboxDisabled}
                        checked={fdControl.checked}
                        aria-describedby={fdControl.helpText ? `fd-help-${cfg.id}` : undefined}
                        onChange={(e) => handleFieldChange(cfg, { fd: e.target.checked })}
                      />
                      <select
                        id={`sel-fd-bitrate-${cfg.id}`}
                        name={`${cfg.id}_fd_bitrate`}
                        className="select mono"
                        disabled={fdControl.bitrateDisabled}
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
                    {fdControl.helpText && (
                      <span
                        className="text-muted-xs"
                        id={`fd-help-${cfg.id}`}
                        style={fdControl.mustTurnOff ? { color: 'var(--accent-amber)' } : undefined}
                      >
                        {fdControl.helpText}
                      </span>
                    )}
                  </div>

                  {cfg.interface === 'virtual' ? (
                    <div className="form-field">
                      <label htmlFor={`sel-sim-${cfg.id}`}>Built-in Virtual Traffic Simulator</label>
                      <select
                        id={`sel-sim-${cfg.id}`}
                        name={`${cfg.id}_simulator`}
                        className="select"
                        disabled={!!cfg.listen_only}
                        value={cfg.listen_only ? 'none' : cfg.simulator_profile}
                        onChange={(e) =>
                          handleFieldChange(cfg, {
                            simulator_profile: e.target.value as ChannelConfig['simulator_profile'],
                          })
                        }
                      >
                        <option value="ev_powertrain">EV Powertrain & Chassis (11-bit + Mux + Motorola)</option>
                        <option value="j1939_fleet">SAE J1939 Heavy-Duty + BAM/RTS-CTS Multi-Packet TP</option>
                        <option value="mixed">Mixed EV + SAE J1939 Traffic</option>
                        <option value="none">{cfg.listen_only ? 'Simulator paused (Listen Only)' : 'Silent Virtual Bus (Manual Transmit Only)'}</option>
                      </select>
                    </div>
                  ) : (
                    <div className="form-field">
                      <label>Traffic Source</label>
                      <div
                        className="mono text-xs"
                        style={{
                          height: '29px',
                          display: 'flex',
                          alignItems: 'center',
                          padding: '0 9px',
                          borderRadius: 'var(--radius-sm)',
                          background: 'var(--bg-input)',
                          border: '1px solid var(--border-subtle)',
                          color: 'var(--accent-teal)',
                        }}
                      >
                        Simulator OFF · Live {cfg.interface} Bus Only
                      </div>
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

                {/* Per-Channel Live Telemetry Counters (Rx vs Tx Attempts / Driver-Accepted / Failed vs Errors) */}
                <div
                  className="diag-grid mono"
                  style={{
                    paddingTop: '8px',
                    borderTop: '1px solid var(--border-subtle)',
                  }}
                >
                  <div className="diag-kv">
                    <span className="diag-kv-label">Rx Frames (In)</span>
                    <span className="diag-kv-val" style={{ color: 'var(--accent-sky)' }}>
                      {st?.rx_count ?? 0}
                    </span>
                  </div>
                  <div
                    className="diag-kv"
                    title="Frames accepted into python-can / adapter TX queue (does not confirm wire delivery or peer ACK)"
                  >
                    <span className="diag-kv-label">Tx Driver-Accepted</span>
                    <span className="diag-kv-val" style={{ color: 'var(--accent-amber)' }}>
                      {txCounters.accepted}
                    </span>
                    {txCounters.hasAttemptBreakdown && (
                      <span className="text-muted-xs">
                        {txCounters.attempts} att ·{' '}
                        <span
                          style={{
                            color: txCounters.failed > 0 ? 'var(--accent-coral)' : 'var(--text-muted)',
                          }}
                        >
                          {txCounters.failed} fail
                        </span>
                      </span>
                    )}
                  </div>
                  <div className="diag-kv">
                    <span className="diag-kv-label">Rate / Bus Load</span>
                    <span className="diag-kv-val">
                      {st?.fps ?? 0} fps · {(st?.bus_load_pct ?? 0).toFixed(1)}%
                    </span>
                  </div>
                  <div className="diag-kv">
                    <span className="diag-kv-label">Bus Error / Status</span>
                    <span
                      className="diag-kv-val"
                      style={{
                        color:
                          (st?.error_count ?? 0) > 0 || Boolean(busAlert)
                            ? 'var(--accent-coral)'
                            : 'var(--text-secondary)',
                      }}
                    >
                      {st?.error_count ?? 0}
                      {busAlert ? ` · ${busAlert.shortBadge}` : ''}
                    </span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Detected macOS Hardware Matrix */}
        <div>
          <h3 className="section-heading" style={{ margin: '4px 0 8px 0', color: 'var(--text-secondary)' }}>
            Hardware and driver status
          </h3>
          <table className="data-table hardware-table">
            <thead>
              <tr>
                <th>Interface</th>
                <th>Bus Type</th>
                <th>Adapter Family</th>
                <th>{getPlatformSupportColumnHeader(caps)}</th>
                <th>Driver Library</th>
                <th>Detected Channels</th>
                <th>Diagnostic Notes</th>
              </tr>
            </thead>
            <tbody>
              {interfaces.length === 0 && (
                <tr>
                  <td colSpan={7}>
                    {hardwareScanError ? 'Unknown, the hardware scan failed.' : 'Scanning for hardware…'}
                  </td>
                </tr>
              )}
              {interfaces.map((hw) => {
                const isVirtual = hw.interface === 'virtual';
                const isBridge = hw.interface === 'udp_multicast';
                const hasDetected = hw.detected_channels.length > 0;
                const macosBadge = getMacOsSupportBadge(hw, caps);

                return (
                  <tr key={hw.interface}>
                    <td className="mono">
                      <strong>{hw.interface}</strong>
                    </td>
                    <td>
                      <span
                        className={`badge ${
                          isVirtual ? 'badge-sky' : isBridge ? 'badge-amber' : 'badge-teal'
                        }`}
                      >
                        {isVirtual ? 'Simulation' : isBridge ? 'UDP Bridge' : 'Physical HW'}
                      </span>
                    </td>
                    <td>{hw.title}</td>
                    <td>
                      <span className={`badge ${macosBadge.badgeClass}`}>
                        {macosBadge.label}
                      </span>
                    </td>
                    <td>
                      <span className={`badge ${hw.driver_available ? 'badge-emerald' : 'badge-coral'}`}>
                        {hw.driver_available ? 'Loaded / Ready' : 'Missing Driver'}
                      </span>
                    </td>
                    <td className="mono">
                      {isVirtual ? (
                        <span style={{ color: 'var(--accent-sky)' }}>
                          {hw.detected_channels.join(', ') || 'virtual loopback'}
                        </span>
                      ) : hasDetected ? (
                        <span style={{ color: 'var(--accent-emerald)' }}>
                          {hw.detected_channels.join(', ')}
                        </span>
                      ) : (
                        <span style={{ color: 'var(--text-muted)' }}>None detected (0)</span>
                      )}
                    </td>
                    <td style={{ color: hw.driver_available ? 'var(--text-secondary)' : 'var(--accent-amber)', whiteSpace: 'normal' }}>
                      {hw.notes || '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
};
