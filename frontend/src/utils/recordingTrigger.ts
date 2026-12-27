import type {
  ChannelConfig,
  DbcDetail,
  RecordingLogFormat,
  RecordingTriggerConfig,
  RecordingTriggerOperator,
  RecordingTriggerState,
} from '../types';
import type { ActiveCatalogSignal } from './activeSignalCatalog';

export interface TriggerSignalOption {
  key: string;
  label: string;
  unit: string;
}

export const DEFAULT_RECORDING_TRIGGER_CONFIG: RecordingTriggerConfig = {
  enabled: false,
  key: '',
  op: '>',
  threshold: 3000,
  format: 'asc',
};

export function isValidSignalKeyTriple(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed) return false;
  const parts = trimmed.split('.');
  return parts.length >= 3 && parts.every((p) => p.trim().length > 0);
}

export function parseRecordingTriggerThreshold(raw: string | number): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : Number.NaN;
  }
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return Number.NaN;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

export function validateRecordingTriggerDraft(draft: {
  key: string;
  op: string;
  threshold: number | string;
  format: string;
}): string | null {
  if (!isValidSignalKeyTriple(draft.key)) {
    return 'Signal key must use channel.message.signal format (e.g. CAN2.EEC1.EngineSpeed).';
  }
  if (draft.op !== '>' && draft.op !== '<') {
    return 'Operator must be ">" (crosses above) or "<" (crosses below).';
  }
  const parsedThreshold = parseRecordingTriggerThreshold(draft.threshold);
  if (!Number.isFinite(parsedThreshold)) {
    return 'Threshold must be a non-empty finite number.';
  }
  if (!['asc', 'blf', 'csv'].includes(draft.format)) {
    return 'Log format must be asc, blf, or csv.';
  }
  return null;
}

export function buildTriggerPayload(
  draft: {
    key: string;
    op: RecordingTriggerOperator;
    threshold: number;
    format: RecordingLogFormat;
  },
  enabled: boolean
): RecordingTriggerConfig {
  return {
    enabled,
    key: draft.key.trim(),
    op: draft.op,
    threshold: draft.threshold,
    format: draft.format,
  };
}

export function describeTriggerStatusBadge(
  state: RecordingTriggerState | null,
  recordingActive = false
): {
  label: string;
  badgeClass: 'badge' | 'badge-amber' | 'badge-coral' | 'badge-emerald' | 'badge-sky';
  detail: string;
} {
  if (!state) {
    return {
      label: 'DISARMED',
      badgeClass: 'badge',
      detail: 'Trigger service idle or not configured.',
    };
  }
  if (state.error) {
    return {
      label: 'TRIGGER ERROR',
      badgeClass: 'badge-coral',
      detail: state.error,
    };
  }
  if (state.fired) {
    return {
      label: recordingActive ? 'FIRED · RECORDING' : 'FIRED',
      badgeClass: recordingActive ? 'badge-coral' : 'badge-emerald',
      detail: `Triggered when ${state.key} crossed ${state.op} ${state.threshold} (.${state.format}).`,
    };
  }
  if (state.enabled) {
    return {
      label: 'ARMED',
      badgeClass: 'badge-amber',
      detail: `Waiting for ${state.key} ${state.op} ${state.threshold} to start .${state.format} recording.`,
    };
  }
  return {
    label: 'DISARMED',
    badgeClass: 'badge',
    detail: state.key
      ? `Disarmed (${state.key} ${state.op} ${state.threshold} · .${state.format}).`
      : 'Disarmed. Configure a signal condition and click Arm Trigger.',
  };
}

/**
 * Collects candidate `channel.message.signal` options from both active live signals and bound DBC schemas
 * so users can arm a recording trigger BEFORE starting measurement.
 */
export function collectAvailableTriggerSignalOptions(
  activeSignals: readonly ActiveCatalogSignal[],
  channels?: Readonly<Record<string, ChannelConfig>>,
  dbcDetails?: Readonly<Record<string, DbcDetail>>
): TriggerSignalOption[] {
  const map = new Map<string, TriggerSignalOption>();

  for (const s of activeSignals) {
    map.set(s.key, {
      key: s.key,
      label: `${s.key}${s.unit ? ` (${s.unit})` : ''}`,
      unit: s.unit || '',
    });
  }

  if (channels && dbcDetails) {
    for (const ch of Object.values(channels)) {
      for (const dbcId of ch.dbc_ids || []) {
        const dbc = dbcDetails[dbcId];
        if (!dbc) continue;
        for (const msg of dbc.messages) {
          for (const sig of msg.signals) {
            const key = `${ch.id}.${msg.name}.${sig.name}`;
            if (!map.has(key)) {
              map.set(key, {
                key,
                label: `${key}${sig.unit ? ` (${sig.unit})` : ''}`,
                unit: sig.unit || '',
              });
            }
          }
        }
      }
    }
  }

  return Array.from(map.values()).sort((a, b) =>
    a.key.localeCompare(b.key, undefined, { numeric: true })
  );
}
