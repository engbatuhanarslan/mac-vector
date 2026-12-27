import type {
  ChannelConfig,
  ChannelStats,
  DbcDetail,
  DbcMessageSchema,
  EngineStatusSnapshot,
  TransmitJobInfo,
  TransmitMessageDefinition,
} from '../types';
import { summarizeChannelConnection } from './hardwareDiagnostics';

export function formatCanIdHex(arbitrationId: number, isExtended = false): string {
  const safeId = Number.isFinite(arbitrationId) && arbitrationId >= 0 ? Math.trunc(arbitrationId) : 0;
  return `0x${safeId
    .toString(16)
    .toUpperCase()
    .padStart(isExtended ? 8 : 3, '0')}`;
}

export function formatCanFrameFormatBadge(isExtended = false, isFd = false): string {
  if (isFd) {
    return isExtended ? 'FD Ext (29b)' : 'FD Std (11b)';
  }
  return isExtended ? 'Ext (29b)' : 'Std (11b)';
}

export function countPayloadHexBytes(dataHex?: string | null): number {
  const cleaned = (dataHex || '')
    .replace(/0x/gi, '')
    .replace(/,/g, ' ')
    .replace(/\s+/g, '')
    .trim();
  if (!cleaned) return 0;
  return Math.floor(cleaned.length / 2);
}

export function normalizeDisplayDataHex(dataHex?: string | null): string {
  const cleaned = (dataHex || '')
    .replace(/0x/gi, '')
    .replace(/,/g, ' ')
    .replace(/\s+/g, '')
    .trim()
    .toUpperCase();
  if (!cleaned) return '';
  const bytes: string[] = [];
  for (let i = 0; i + 1 < cleaned.length; i += 2) {
    bytes.push(cleaned.slice(i, i + 2));
  }
  return bytes.join(' ');
}

export function buildDefaultSignalValuesForMessage(msg: DbcMessageSchema): Record<string, number> {
  const defaults: Record<string, number> = {};
  for (const sig of msg.signals) {
    defaults[sig.name] = sig.minimum !== null && sig.minimum > 0 ? sig.minimum : 0;
  }
  return defaults;
}

export function coerceSavedSignalValues(
  msg: DbcMessageSchema | null,
  savedValues?: Record<string, number | string> | null
): Record<string, number> {
  const base = msg ? buildDefaultSignalValuesForMessage(msg) : {};
  if (!savedValues) return base;

  const out: Record<string, number> = { ...base };
  for (const [key, raw] of Object.entries(savedValues)) {
    const num = typeof raw === 'number' ? raw : Number(raw);
    if (Number.isFinite(num)) {
      out[key] = num;
    }
  }
  return out;
}

export function resolveDefinitionDbcMessage(
  def: Pick<TransmitMessageDefinition, 'mode' | 'dbc_id' | 'arbitration_id'>,
  dbcDetails: Record<string, DbcDetail>
): { dbc: DbcDetail | null; message: DbcMessageSchema | null } {
  if (def.mode !== 'signals') {
    return { dbc: null, message: null };
  }
  const dbc = (def.dbc_id ? dbcDetails[def.dbc_id] : null) || null;
  if (!dbc) {
    return { dbc: null, message: null };
  }
  const message = dbc.messages.find((m) => m.frame_id === def.arbitration_id) || null;
  return { dbc, message };
}

export function summarizeSignalValuesPreview(
  def: TransmitMessageDefinition,
  dbcDetails: Record<string, DbcDetail>,
  maxItems = 3
): string | null {
  if (def.mode !== 'signals') return null;
  const { message } = resolveDefinitionDbcMessage(def, dbcDetails);
  const rawEntries = Object.entries(def.signal_values || {});
  if (rawEntries.length === 0) return null;

  const unitMap = new Map<string, string>();
  if (message) {
    for (const sig of message.signals) {
      if (sig.unit) unitMap.set(sig.name, sig.unit);
    }
  }

  const parts = rawEntries.slice(0, maxItems).map(([sigName, val]) => {
    const unit = unitMap.get(sigName);
    return `${sigName}=${val}${unit ? ` ${unit}` : ''}`;
  });
  const extra = rawEntries.length > maxItems ? ` +${rawEntries.length - maxItems} more` : '';
  return `${parts.join(', ')}${extra}`;
}

/**
 * Computes a deterministic signature of a TX message row + target channel configuration
 * and live connection state so per-row physical TX confirmations automatically invalidate
 * whenever the row definition is edited, the channel disconnects, measurement stops, or
 * channel settings (interface, device channel, bitrate, FD) change.
 */
export function buildRowPhysicalConfirmToken(
  def: TransmitMessageDefinition,
  channelCfg: ChannelConfig | undefined,
  status: EngineStatusSnapshot,
  channelStats?: ChannelStats
): string | null {
  if (!channelCfg) return null;
  const conn = summarizeChannelConnection(channelCfg, status, channelStats);
  if (!conn.canTransmit) return null;

  const normalizedSignals =
    def.mode === 'signals' && def.signal_values
      ? Object.keys(def.signal_values)
          .sort()
          .map((k) => `${k}:${def.signal_values![k]}`)
          .join('|')
      : '';

  return [
    def.id,
    def.channel,
    channelCfg.interface,
    channelCfg.hardware_channel,
    channelCfg.bitrate,
    channelCfg.fd ? `fd:${channelCfg.data_bitrate}` : 'classic',
    def.mode,
    def.arbitration_id,
    Boolean(def.is_extended) ? 'ext' : 'std',
    Boolean(def.is_fd) ? 'fd' : 'classic',
    def.periodic ? `cyclic:${def.period_ms}` : 'single',
    normalizeDisplayDataHex(def.data_hex),
    def.dbc_id || '',
    normalizedSignals,
  ].join('::');
}

/**
 * Prunes any row confirmation entries whose token no longer matches current row/channel/connection state.
 */
export function pruneStaleRowConfirmations(
  currentMap: Record<string, string>,
  definitions: TransmitMessageDefinition[],
  channels: Record<string, ChannelConfig>,
  status: EngineStatusSnapshot
): Record<string, string> {
  let changed = false;
  const next: Record<string, string> = {};

  const byId = new Map(definitions.map((d) => [d.id, d]));
  for (const [rowId, savedToken] of Object.entries(currentMap)) {
    const def = byId.get(rowId);
    if (!def) {
      changed = true;
      continue;
    }
    const chCfg = channels[def.channel];
    const validToken = buildRowPhysicalConfirmToken(def, chCfg, status, status.channels[def.channel]);
    if (!validToken || validToken !== savedToken) {
      changed = true;
      continue;
    }
    next[rowId] = savedToken;
  }

  return changed ? next : currentMap;
}

/**
 * Checks whether another active cyclic job is already running on the same
 * channel + arbitration_id + standard or extended identifier.
 */
export function findConflictingActiveJob(
  target: {
    excludeJobId?: string | null;
    channel: string;
    arbitration_id: number;
    is_extended?: boolean;
    is_fd?: boolean;
  },
  jobs: TransmitJobInfo[]
): TransmitJobInfo | null {
  const targetExt = Boolean(target.is_extended);

  return (
    jobs.find(
      (j) =>
        j.active &&
        (!target.excludeJobId || j.job_id !== target.excludeJobId) &&
        j.channel === target.channel &&
        j.arbitration_id === target.arbitration_id &&
        Boolean(j.is_extended) === targetExt
    ) || null
  );
}
