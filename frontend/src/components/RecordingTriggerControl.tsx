import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import type {
  ChannelConfig,
  DbcDetail,
  EngineStatusSnapshot,
  RecordingLogFormat,
  RecordingTriggerOperator,
  RecordingTriggerState,
} from '../types';
import type { ActiveCatalogSignal } from '../utils/activeSignalCatalog';
import {
  buildTriggerPayload,
  collectAvailableTriggerSignalOptions,
  describeTriggerStatusBadge,
  parseRecordingTriggerThreshold,
  validateRecordingTriggerDraft,
} from '../utils/recordingTrigger';

interface RecordingTriggerControlProps {
  status?: EngineStatusSnapshot;
  availableSignals?: ActiveCatalogSignal[];
  channels?: Record<string, ChannelConfig>;
  dbcDetails?: Record<string, DbcDetail>;
  compact?: boolean;
  onTriggerStateChange?: (state: RecordingTriggerState) => void;
}

export const RecordingTriggerControl: React.FC<RecordingTriggerControlProps> = ({
  status,
  availableSignals = [],
  channels,
  dbcDetails,
  compact = false,
  onTriggerStateChange,
}) => {
  const [triggerState, setTriggerState] = useState<RecordingTriggerState | null>(null);
  const [sigKey, setSigKey] = useState<string>('CAN2.EEC1.EngineSpeed');
  const [op, setOp] = useState<RecordingTriggerOperator>('>');
  const [thresholdText, setThresholdText] = useState<string>('3000');
  const [format, setFormat] = useState<RecordingLogFormat>('asc');
  const [busy, setBusy] = useState<boolean>(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [dirty, setDirty] = useState<boolean>(false);

  const signalOptions = useMemo(
    () => collectAvailableTriggerSignalOptions(availableSignals, channels, dbcDetails),
    [availableSignals, channels, dbcDetails]
  );

  const syncFromServer = useCallback(
    async (overwriteDraft: boolean) => {
      try {
        const res = await api.getLoggingTrigger();
        setTriggerState(res);
        onTriggerStateChange?.(res);
        if (overwriteDraft) {
          if (res.key) setSigKey(res.key);
          setOp(res.op || '>');
          if (Number.isFinite(res.threshold)) setThresholdText(String(res.threshold));
          if (res.format) setFormat(res.format);
          setDirty(false);
        }
      } catch {
        // Endpoint may not be running in static tests or before backend starts
      }
    },
    [onTriggerStateChange]
  );

  useEffect(() => {
    void syncFromServer(true);
  }, [syncFromServer]);

  // Poll trigger status while armed or measurement running so fired/error transitions show live
  useEffect(() => {
    if (!triggerState?.enabled && !status?.running) return;
    const timer = window.setInterval(() => {
      void syncFromServer(!dirty);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [triggerState?.enabled, status?.running, dirty, syncFromServer]);

  const handleApply = async (targetEnabled: boolean) => {
    const parsedThreshold = parseRecordingTriggerThreshold(thresholdText);
    if (targetEnabled) {
      const validationErr = validateRecordingTriggerDraft({
        key: sigKey,
        op,
        threshold: thresholdText,
        format,
      });
      if (validationErr) {
        setLocalError(validationErr);
        return;
      }
    }

    setBusy(true);
    setLocalError(null);
    try {
      const safeDisarmThreshold = Number.isFinite(parsedThreshold)
        ? parsedThreshold
        : triggerState?.threshold ?? 0;
      const payload = buildTriggerPayload(
        {
          key: sigKey.trim() || triggerState?.key || 'CAN2.EEC1.EngineSpeed',
          op,
          threshold: targetEnabled ? parsedThreshold : safeDisarmThreshold,
          format,
        },
        targetEnabled
      );
      const updated = await api.saveLoggingTrigger(payload);
      setTriggerState(updated);
      onTriggerStateChange?.(updated);
      if (updated.key) setSigKey(updated.key);
      setOp(updated.op);
      setThresholdText(String(updated.threshold));
      setFormat(updated.format);
      setDirty(false);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const badge = describeTriggerStatusBadge(triggerState, Boolean(status?.recording));
  const datalistId = compact ? 'datalist-trigger-signals-compact' : 'datalist-trigger-signals-full';

  return (
    <div
      className="trigger-control-card"
      role="region"
      aria-label="Recording Trigger Configuration"
      style={{
        background: 'var(--bg-canvas)',
        border: '1px solid var(--border-subtle)',
        borderRadius: 'var(--radius-sm)',
        padding: compact ? '8px 10px' : '12px',
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
      }}
    >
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
          <h3 className="section-heading">Auto-Record Signal Trigger</h3>
          <span className={`badge ${badge.badgeClass}`} title={badge.detail}>
            {badge.label}
          </span>
        </div>

        <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
          {triggerState?.enabled ? (
            <>
              <button
                id={compact ? 'btn-trigger-update-compact' : 'btn-trigger-update'}
                type="button"
                className="btn btn-xs btn-primary"
                disabled={busy}
                onClick={() => void handleApply(true)}
                title="Update armed trigger condition"
              >
                {busy ? 'Saving…' : 'Update Armed'}
              </button>
              <button
                id={compact ? 'btn-trigger-disarm-compact' : 'btn-trigger-disarm'}
                type="button"
                className="btn btn-xs btn-stop"
                disabled={busy}
                onClick={() => void handleApply(false)}
              >
                Disarm
              </button>
            </>
          ) : (
            <button
              id={compact ? 'btn-trigger-arm-compact' : 'btn-trigger-arm'}
              type="button"
              className="btn btn-xs btn-start"
              disabled={busy}
              onClick={() => void handleApply(true)}
            >
              {busy ? 'Arming…' : '● Arm Trigger'}
            </button>
          )}
        </div>
      </div>

      <div className="text-muted-xs">{badge.detail}</div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: compact
            ? 'minmax(150px, 1.8fr) 70px minmax(82px, 100px) 84px'
            : 'minmax(180px, 2fr) 78px minmax(90px, 120px) 92px',
          gap: '6px',
          alignItems: 'end',
        }}
      >
        <div className="form-field">
          <label htmlFor={compact ? 'inp-trigger-key-compact' : 'inp-trigger-key'}>
            Signal (channel.message.signal)
          </label>
          <input
            id={compact ? 'inp-trigger-key-compact' : 'inp-trigger-key'}
            list={datalistId}
            type="text"
            className="input input-xs mono"
            placeholder="CAN2.EEC1.EngineSpeed"
            value={sigKey}
            onChange={(e) => {
              setSigKey(e.target.value);
              setDirty(true);
            }}
          />
          <datalist id={datalistId}>
            {signalOptions.map((opt) => (
              <option key={opt.key} value={opt.key}>
                {opt.label}
              </option>
            ))}
          </datalist>
        </div>

        <div className="form-field">
          <label htmlFor={compact ? 'sel-trigger-op-compact' : 'sel-trigger-op'}>Cross</label>
          <select
            id={compact ? 'sel-trigger-op-compact' : 'sel-trigger-op'}
            className="select select-xs mono"
            value={op}
            onChange={(e) => {
              setOp(e.target.value as RecordingTriggerOperator);
              setDirty(true);
            }}
          >
            <option value=">">&gt; Above</option>
            <option value="<">&lt; Below</option>
          </select>
        </div>

        <div className="form-field">
          <label htmlFor={compact ? 'inp-trigger-threshold-compact' : 'inp-trigger-threshold'}>
            Threshold
          </label>
          <input
            id={compact ? 'inp-trigger-threshold-compact' : 'inp-trigger-threshold'}
            type="number"
            step="any"
            className="input input-xs mono"
            value={thresholdText}
            onChange={(e) => {
              setThresholdText(e.target.value);
              setDirty(true);
            }}
          />
        </div>

        <div className="form-field">
          <label htmlFor={compact ? 'sel-trigger-format-compact' : 'sel-trigger-format'}>
            Log Format
          </label>
          <select
            id={compact ? 'sel-trigger-format-compact' : 'sel-trigger-format'}
            className="select select-xs mono"
            value={format}
            onChange={(e) => {
              setFormat(e.target.value as RecordingLogFormat);
              setDirty(true);
            }}
          >
            <option value="asc">.asc</option>
            <option value="blf">.blf</option>
            <option value="csv">.csv</option>
          </select>
        </div>
      </div>

      {(localError || triggerState?.error) && (
        <div className="notice-banner notice-banner-error text-xs">
          {localError || triggerState?.error}
        </div>
      )}
    </div>
  );
};
