import type {
  ChannelConfig,
  DbcDetail,
  EngineStatusSnapshot,
  SignalSamplePoint,
} from '../types';
import {
  ACTIVE_SIGNAL_WINDOW_MS,
  formatSignalLastSeenAge,
  type ActiveCatalogSignal,
  type ActiveSignalTrackerEntry,
} from './activeSignalCatalog';
import type { DerivedSignalDefinition } from './derivedSignals';
import type { SignalLimitState } from './signalLimits';

export const DASHBOARD_STORAGE_PREFIX = 'macvector.signalDashboard.v1.';
export const DASHBOARD_STORAGE_INDEX_KEY = 'macvector.signalDashboard.v1.__index__';
export const DASHBOARD_SCHEMA_VERSION = 1;
export const MAX_DASHBOARD_CARDS = 48;
export const MAX_PERSISTED_SCOPES = 12;
export const MAX_CARD_LABEL_LENGTH = 48;
export const DASHBOARD_REFRESH_INTERVAL_MS = 125; // 8 Hz bounded UI readout cadence
export const SPARKLINE_SAMPLE_LIMIT = 24;

export type DashboardDensity = 'standard' | 'compact';

export interface DashboardCardConfig {
  key: string;
  channel: string;
  message: string;
  signal: string;
  unit: string;
  customLabel?: string;
}

export interface DashboardLayoutConfig {
  version: typeof DASHBOARD_SCHEMA_VERSION;
  density: DashboardDensity;
  cards: DashboardCardConfig[];
}

export type DashboardCatalogSource = 'active' | 'dbc' | 'derived';

export interface DashboardCatalogItem {
  key: string;
  channel: string;
  message: string;
  signal: string;
  unit: string;
  source: DashboardCatalogSource;
  isActive: boolean;
  lastSeenMonoMs?: number;
  minimum?: number | null;
  maximum?: number | null;
}

export type DashboardCardStatus =
  | 'live'
  | 'replay'
  | 'stale'
  | 'missing'
  | 'stopped'
  | 'disconnected'
  | 'channel_error'
  | 'channel_disconnected'
  | 'channel_disabled'
  | 'channel_missing';

export interface DashboardCardReading {
  key: string;
  status: DashboardCardStatus;
  isLive: boolean;
  statusLabel: string;
  statusSymbol: string;
  detailText: string;
  value: number | null;
  formattedValue: string;
  unit: string;
  ageText: string;
  sparkline: number[];
  rangePct: number | null;
  limitBreached: boolean;
  limitDirection: 'high' | 'low' | null;
}

export interface DashboardScopeSignature {
  scopeId: string;
  storageKey: string;
  canonical: string;
}

export interface EvaluateCardReadingContext {
  signalBuffers: ReadonlyMap<string, readonly SignalSamplePoint[]>;
  activeTracker: ReadonlyMap<string, ActiveSignalTrackerEntry>;
  lastLiveMonoMsByKey?: ReadonlyMap<string, number>;
  channels: Readonly<Record<string, ChannelConfig>>;
  status: EngineStatusSnapshot;
  wsConnected: boolean;
  nowMonoMs: number;
  staleAfterMs?: number;
  derivedByKey?: ReadonlyMap<string, DerivedSignalDefinition>;
  dbcBoundsByKey?: ReadonlyMap<string, { min: number | null; max: number | null; unit: string }>;
  limitStates?: Readonly<Record<string, SignalLimitState>>;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function createEmptyDashboardLayout(
  density: DashboardDensity = 'standard'
): DashboardLayoutConfig {
  return {
    version: DASHBOARD_SCHEMA_VERSION,
    density,
    cards: [],
  };
}

/**
 * Deterministic 32-bit FNV-1a hex hash for compact, safe localStorage scope keys.
 */
function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Computes a deterministic workspace/project persistence scope from configured
 * channels and their bound DBC filenames/IDs. Never includes live telemetry.
 */
export function computeDashboardScope(
  channels: Readonly<Record<string, ChannelConfig>>,
  dbcDetails: Readonly<Record<string, DbcDetail>>
): DashboardScopeSignature {
  const channelIds = Object.keys(channels).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true })
  );
  if (channelIds.length === 0) {
    return {
      scopeId: 'default',
      storageKey: `${DASHBOARD_STORAGE_PREFIX}default`,
      canonical: 'default',
    };
  }

  const parts = channelIds.map((chId) => {
    const ch = channels[chId];
    const dbcNames = (ch?.dbc_ids || [])
      .map((dbcId) => {
        const filename = dbcDetails[dbcId]?.filename?.trim();
        return (filename || dbcId).toLowerCase();
      })
      .sort((a, b) => a.localeCompare(b));
    return `${chId}:[${dbcNames.join(',')}]`;
  });

  const canonical = parts.join('|');
  const scopeId = fnv1aHex(canonical);
  return {
    scopeId,
    storageKey: `${DASHBOARD_STORAGE_PREFIX}${scopeId}`,
    canonical,
  };
}

export function sanitizeCardCustomLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/\s+/g, ' ').trim().slice(0, MAX_CARD_LABEL_LENGTH).trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Parses key parts safely (e.g. "CAN1.Inverter_Status.MotorRPM" or "MATH.PackPower").
 */
export function parseSignalKeyParts(key: string): {
  channel: string;
  message: string;
  signal: string;
} {
  const trimmed = key.trim();
  const parts = trimmed.split('.');
  if (parts.length >= 3) {
    return {
      channel: parts[0],
      message: parts.slice(1, -1).join('.'),
      signal: parts[parts.length - 1],
    };
  }
  if (parts.length === 2) {
    return {
      channel: parts[0],
      message: parts[0] === 'MATH' ? 'Derived' : parts[0],
      signal: parts[1],
    };
  }
  return {
    channel: 'BUS',
    message: 'Signal',
    signal: trimmed || 'Signal',
  };
}

/**
 * Strictly sanitizes a single persisted card entry, whitelisting ONLY structural
 * configuration fields so live values, timestamps, or statuses can never leak in.
 */
export function sanitizeDashboardCardConfig(raw: unknown): DashboardCardConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.key !== 'string') return null;
  const key = obj.key.trim();
  if (!key || key.length > 256) return null;

  const parsed = parseSignalKeyParts(key);
  const channel =
    typeof obj.channel === 'string' && obj.channel.trim()
      ? obj.channel.trim().slice(0, 64)
      : parsed.channel;
  const message =
    typeof obj.message === 'string' && obj.message.trim()
      ? obj.message.trim().slice(0, 128)
      : parsed.message;
  const signal =
    typeof obj.signal === 'string' && obj.signal.trim()
      ? obj.signal.trim().slice(0, 128)
      : parsed.signal;
  const unit = typeof obj.unit === 'string' ? obj.unit.trim().slice(0, 32) : '';
  const customLabel = sanitizeCardCustomLabel(obj.customLabel);

  const clean: DashboardCardConfig = {
    key,
    channel,
    message,
    signal,
    unit,
  };
  if (customLabel) {
    clean.customLabel = customLabel;
  }
  return clean;
}

export function sanitizeDashboardLayout(raw: unknown): DashboardLayoutConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== DASHBOARD_SCHEMA_VERSION) return null;
  if (!Array.isArray(obj.cards)) return null;

  const density: DashboardDensity = obj.density === 'compact' ? 'compact' : 'standard';
  const seen = new Set<string>();
  const cards: DashboardCardConfig[] = [];
  for (const item of obj.cards) {
    if (cards.length >= MAX_DASHBOARD_CARDS) break;
    const clean = sanitizeDashboardCardConfig(item);
    if (!clean || seen.has(clean.key)) continue;
    seen.add(clean.key);
    cards.push(clean);
  }

  return {
    version: DASHBOARD_SCHEMA_VERSION,
    density,
    cards,
  };
}

/**
 * Serializes ONLY structural dashboard configuration (never live values/samples).
 */
export function serializeDashboardLayout(layout: DashboardLayoutConfig): string {
  const sanitized = sanitizeDashboardLayout(layout) ?? createEmptyDashboardLayout();
  return JSON.stringify(sanitized);
}

function readScopeIndex(storage: StorageLike): string[] {
  try {
    const raw = storage.getItem(DASHBOARD_STORAGE_INDEX_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (k): k is string => typeof k === 'string' && k.startsWith(DASHBOARD_STORAGE_PREFIX)
    );
  } catch {
    return [];
  }
}

export function loadScopedDashboardLayout(
  storage: StorageLike | null | undefined,
  scope: DashboardScopeSignature
): { layout: DashboardLayoutConfig; found: boolean } {
  if (!storage) {
    return { layout: createEmptyDashboardLayout(), found: false };
  }
  try {
    const raw = storage.getItem(scope.storageKey);
    if (!raw) {
      return { layout: createEmptyDashboardLayout(), found: false };
    }
    const parsed: unknown = JSON.parse(raw);
    const sanitized = sanitizeDashboardLayout(parsed);
    if (!sanitized) {
      return { layout: createEmptyDashboardLayout(), found: false };
    }
    return { layout: sanitized, found: true };
  } catch {
    return { layout: createEmptyDashboardLayout(), found: false };
  }
}

export function saveScopedDashboardLayout(
  storage: StorageLike | null | undefined,
  scope: DashboardScopeSignature,
  layout: DashboardLayoutConfig
): boolean {
  if (!storage) return false;
  try {
    const payload = serializeDashboardLayout(layout);
    storage.setItem(scope.storageKey, payload);

    // Maintain a bounded LRU index of persisted scopes so storage stays compact.
    const existingIndex = readScopeIndex(storage).filter((k) => k !== scope.storageKey);
    const nextIndex = [scope.storageKey, ...existingIndex];
    while (nextIndex.length > MAX_PERSISTED_SCOPES) {
      const evicted = nextIndex.pop();
      if (evicted && evicted !== scope.storageKey) {
        try {
          storage.removeItem(evicted);
        } catch {
          // ignore eviction error
        }
      }
    }
    storage.setItem(DASHBOARD_STORAGE_INDEX_KEY, JSON.stringify(nextIndex));
    return true;
  } catch {
    return false;
  }
}

export function addDashboardCard(
  cards: readonly DashboardCardConfig[],
  item: Pick<DashboardCardConfig, 'key' | 'channel' | 'message' | 'signal' | 'unit'>
): DashboardCardConfig[] {
  if (cards.length >= MAX_DASHBOARD_CARDS) return [...cards];
  if (cards.some((c) => c.key === item.key)) return [...cards];
  const clean = sanitizeDashboardCardConfig(item);
  if (!clean) return [...cards];
  return [...cards, clean];
}

export function removeDashboardCard(
  cards: readonly DashboardCardConfig[],
  key: string
): DashboardCardConfig[] {
  const next = cards.filter((c) => c.key !== key);
  return next.length === cards.length ? [...cards] : next;
}

export function reorderDashboardCards(
  cards: readonly DashboardCardConfig[],
  fromIndex: number,
  toIndex: number
): DashboardCardConfig[] {
  if (
    !Number.isInteger(fromIndex) ||
    !Number.isInteger(toIndex) ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= cards.length ||
    toIndex >= cards.length ||
    fromIndex === toIndex
  ) {
    return [...cards];
  }
  const next = [...cards];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

export function moveDashboardCardByKey(
  cards: readonly DashboardCardConfig[],
  key: string,
  delta: -1 | 1
): DashboardCardConfig[] {
  const idx = cards.findIndex((c) => c.key === key);
  if (idx < 0) return [...cards];
  return reorderDashboardCards(cards, idx, idx + delta);
}

export function renameDashboardCard(
  cards: readonly DashboardCardConfig[],
  key: string,
  rawLabel: string
): DashboardCardConfig[] {
  const cleaned = sanitizeCardCustomLabel(rawLabel);
  let changed = false;
  const next = cards.map((card) => {
    if (card.key !== key) return card;
    const nextLabel = cleaned && cleaned !== card.signal ? cleaned : undefined;
    if (card.customLabel === nextLabel) return card;
    changed = true;
    if (nextLabel) {
      return { ...card, customLabel: nextLabel };
    }
    const { customLabel: _drop, ...rest } = card;
    return rest;
  });
  return changed ? next : [...cards];
}

export function getCardDisplayLabel(card: DashboardCardConfig): string {
  return card.customLabel || card.signal;
}

/**
 * Builds a unified, deduplicated signal catalog from:
 * 1) Live active catalog signals (highest metadata priority)
 * 2) Bound DBC signals across configured channels (selectable even when stopped)
 * 3) Workspace derived signals (MATH.*)
 */
export function buildDashboardSignalCatalog(params: {
  activeSignals: readonly ActiveCatalogSignal[];
  channels: Readonly<Record<string, ChannelConfig>>;
  dbcDetails: Readonly<Record<string, DbcDetail>>;
  derivedSignals?: readonly DerivedSignalDefinition[];
}): {
  items: DashboardCatalogItem[];
  dbcBoundsByKey: Map<string, { min: number | null; max: number | null; unit: string }>;
} {
  const byKey = new Map<string, DashboardCatalogItem>();
  const dbcBoundsByKey = new Map<string, { min: number | null; max: number | null; unit: string }>();

  // 1. Add DBC signals bound to configured channels first
  const sortedChannels = Object.values(params.channels).sort((a, b) =>
    a.id.localeCompare(b.id, undefined, { numeric: true })
  );
  for (const ch of sortedChannels) {
    for (const dbcId of ch.dbc_ids || []) {
      const detail = params.dbcDetails[dbcId];
      if (!detail) continue;
      for (const msg of detail.messages || []) {
        for (const sig of msg.signals || []) {
          const key = `${ch.id}.${msg.name}.${sig.name}`;
          const unit = sig.unit || '';
          dbcBoundsByKey.set(key, {
            min: typeof sig.minimum === 'number' && Number.isFinite(sig.minimum) ? sig.minimum : null,
            max: typeof sig.maximum === 'number' && Number.isFinite(sig.maximum) ? sig.maximum : null,
            unit,
          });
          if (!byKey.has(key)) {
            byKey.set(key, {
              key,
              channel: ch.id,
              message: msg.name,
              signal: sig.name,
              unit,
              source: 'dbc',
              isActive: false,
              minimum: sig.minimum,
              maximum: sig.maximum,
            });
          }
        }
      }
    }
  }

  // 2. Overlay live active signals (marks matching DBC entries active, or adds newly decoded live entries)
  for (const active of params.activeSignals) {
    const existing = byKey.get(active.key);
    if (existing) {
      existing.isActive = true;
      existing.lastSeenMonoMs = active.lastSeenMonoMs;
      if (active.unit) existing.unit = active.unit;
    } else {
      byKey.set(active.key, {
        key: active.key,
        channel: active.channel,
        message: active.message,
        signal: active.signal,
        unit: active.unit || '',
        source: 'active',
        isActive: true,
        lastSeenMonoMs: active.lastSeenMonoMs,
      });
    }
  }

  // 3. Add workspace derived signals (MATH.*)
  const activeKeySet = new Set(params.activeSignals.map((s) => s.key));
  for (const def of params.derivedSignals || []) {
    const isActive = activeKeySet.has(def.operandAKey) && activeKeySet.has(def.operandBKey);
    byKey.set(def.key, {
      key: def.key,
      channel: 'MATH',
      message: `${def.operandAKey.split('.').pop() || 'A'} ${def.operator} ${
        def.operandBKey.split('.').pop() || 'B'
      }`,
      signal: def.name,
      unit: def.unit || '',
      source: 'derived',
      isActive,
    });
  }

  const items = Array.from(byKey.values()).sort((a, b) => {
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
    const chCmp = a.channel.localeCompare(b.channel, undefined, { numeric: true });
    if (chCmp !== 0) return chCmp;
    const msgCmp = a.message.localeCompare(b.message, undefined, { numeric: true });
    if (msgCmp !== 0) return msgCmp;
    return a.signal.localeCompare(b.signal, undefined, { numeric: true });
  });

  return { items, dbcBoundsByKey };
}

export function filterDashboardCatalog(
  items: readonly DashboardCatalogItem[],
  options: {
    query?: string;
    channel?: string;
    activeOnly?: boolean;
  } = {}
): DashboardCatalogItem[] {
  const q = (options.query || '').trim().toLowerCase();
  const channel = options.channel && options.channel !== 'ALL' ? options.channel : null;
  const activeOnly = Boolean(options.activeOnly);

  return items.filter((item) => {
    if (activeOnly && !item.isActive) return false;
    if (channel && item.channel !== channel) return false;
    if (!q) return true;
    return (
      item.signal.toLowerCase().includes(q) ||
      item.message.toLowerCase().includes(q) ||
      item.channel.toLowerCase().includes(q) ||
      item.unit.toLowerCase().includes(q) ||
      item.key.toLowerCase().includes(q)
    );
  });
}

/**
 * Formats a finite numeric signal value without conflating 0 / -0 with missing.
 */
export function formatDashboardValue(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return '—';
  }
  const normalized = Object.is(value, -0) || Math.abs(value) < 1e-12 ? 0 : value;
  if (normalized === 0) return '0';
  const abs = Math.abs(normalized);
  if (Number.isInteger(normalized) && abs < 1e7) {
    return String(normalized);
  }
  if (abs >= 1e6 || abs < 1e-3) {
    return normalized.toExponential(2);
  }
  if (abs >= 1000) return normalized.toFixed(1);
  if (abs >= 10) return normalized.toFixed(2);
  return normalized.toFixed(3);
}

function extractRecentSparkline(
  points: readonly SignalSamplePoint[] | undefined,
  limit = SPARKLINE_SAMPLE_LIMIT
): number[] {
  if (!points || points.length < 2) return [];
  const start = Math.max(0, points.length - limit);
  const values: number[] = [];
  for (let i = start; i < points.length; i++) {
    const v = points[i].v;
    if (Number.isFinite(v)) {
      values.push(Object.is(v, -0) ? 0 : v);
    }
  }
  return values.length >= 2 ? values : [];
}

function computeRangePct(
  value: number | null,
  bounds?: { min: number | null; max: number | null }
): number | null {
  if (value === null || !bounds) return null;
  if (
    typeof bounds.min !== 'number' ||
    typeof bounds.max !== 'number' ||
    !Number.isFinite(bounds.min) ||
    !Number.isFinite(bounds.max) ||
    bounds.max <= bounds.min
  ) {
    return null;
  }
  const pct = ((value - bounds.min) / (bounds.max - bounds.min)) * 100;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

function resolveLastSeenMonoMs(
  card: DashboardCardConfig,
  ctx: EvaluateCardReadingContext
): number | undefined {
  const derivedDef = ctx.derivedByKey?.get(card.key);
  if (derivedDef) {
    const entryA = ctx.activeTracker.get(derivedDef.operandAKey);
    const entryB = ctx.activeTracker.get(derivedDef.operandBKey);
    if (entryA && entryB) {
      return Math.min(entryA.lastSeenMonoMs, entryB.lastSeenMonoMs);
    }
    return undefined;
  }
  return ctx.activeTracker.get(card.key)?.lastSeenMonoMs;
}

/**
 * Evaluates the live reading and status of a single dashboard card.
 * Guarantees that disconnected, stopped, channel-error, missing, and stale states
 * are NEVER presented as live, while genuine zero values (0 / -0) render as live.
 */
export function evaluateDashboardCardReading(
  card: DashboardCardConfig,
  ctx: EvaluateCardReadingContext
): DashboardCardReading {
  const staleAfterMs = ctx.staleAfterMs ?? ACTIVE_SIGNAL_WINDOW_MS;
  const activeEntry = ctx.activeTracker.get(card.key);
  const dbcMeta = ctx.dbcBoundsByKey?.get(card.key);
  const unit = activeEntry?.unit || dbcMeta?.unit || card.unit || '';
  const limitState = ctx.limitStates?.[card.key];
  const isDerived = card.channel === 'MATH' || Boolean(ctx.derivedByKey?.has(card.key));

  const makeNonLive = (
    status: DashboardCardStatus,
    statusLabel: string,
    statusSymbol: string,
    detailText: string,
    value: number | null = null,
    ageText = '—'
  ): DashboardCardReading => ({
    key: card.key,
    status,
    isLive: false,
    statusLabel,
    statusSymbol,
    detailText,
    value,
    formattedValue: formatDashboardValue(value),
    unit,
    ageText,
    sparkline: [],
    rangePct: null,
    limitBreached: false,
    limitDirection: null,
  });

  // 1. Stream disconnected (highest priority — never display stale values as live)
  if (!ctx.wsConnected) {
    return makeNonLive('disconnected', 'DISCONNECTED', '✕', 'Engine stream lost');
  }

  // 2. Measurement stopped and not replaying
  const isRunning = Boolean(ctx.status.running);
  const isReplaying = Boolean(ctx.status.replaying);
  if (!isRunning && !isReplaying) {
    return makeNonLive('stopped', 'STOPPED', '■', 'Measurement stopped');
  }

  // 3. Channel health check (for non-derived bus signals)
  if (!isDerived) {
    const chCfg = ctx.channels[card.channel];
    const chStat = ctx.status.channels[card.channel];
    if (!chCfg) {
      return makeNonLive('channel_missing', 'NO CHANNEL', '○', `${card.channel} not configured`);
    }
    if (!chCfg.enabled && !isReplaying) {
      return makeNonLive('channel_disabled', 'DISABLED', '○', `${card.channel} disabled`);
    }
    if (isRunning && chStat?.status === 'error') {
      return makeNonLive(
        'channel_error',
        'CH ERROR',
        '⚠',
        chStat.error_message ? `${card.channel}: ${chStat.error_message}` : `${card.channel} error`
      );
    }
    if (isRunning && !isReplaying && chStat && chStat.status === 'disconnected') {
      return makeNonLive(
        'channel_disconnected',
        'CH OFF',
        '✕',
        `${card.channel} disconnected`
      );
    }
  }

  // 4. Inspect live signal sample buffer
  const pts = ctx.signalBuffers.get(card.key);
  let latestValue: number | null = null;
  if (pts && pts.length > 0) {
    const last = pts[pts.length - 1];
    if (last && typeof last.v === 'number' && Number.isFinite(last.v)) {
      latestValue = Object.is(last.v, -0) || Math.abs(last.v) < 1e-12 ? 0 : last.v;
    }
  }

  if (latestValue === null) {
    return makeNonLive(
      'missing',
      'WAITING',
      '○',
      isReplaying ? 'No replay sample yet' : 'Waiting for frames'
    );
  }

  // 5. Freshness check using local monotonic arrival time (distinguishes stale/snapshot from live)
  const lastSeenMonoMs = resolveLastSeenMonoMs(card, ctx);
  const isFresh =
    typeof lastSeenMonoMs === 'number' &&
    Number.isFinite(lastSeenMonoMs) &&
    ctx.nowMonoMs - lastSeenMonoMs <= staleAfterMs;

  if (!isFresh) {
    const rememberedMonoMs = lastSeenMonoMs ?? ctx.lastLiveMonoMsByKey?.get(card.key);
    const staleAge =
      typeof rememberedMonoMs === 'number' && Number.isFinite(rememberedMonoMs)
        ? formatSignalLastSeenAge(rememberedMonoMs, ctx.nowMonoMs)
        : `>${Math.round(staleAfterMs / 1000)}s ago`;
    return makeNonLive(
      'stale',
      'STALE',
      '◐',
      `Last seen ${staleAge}`,
      latestValue,
      staleAge
    );
  }

  // 6. Fresh live or replay reading
  const ageText = formatSignalLastSeenAge(lastSeenMonoMs, ctx.nowMonoMs);
  const modeStatus: DashboardCardStatus = !isRunning && isReplaying ? 'replay' : 'live';
  const limitBreached = Boolean(limitState?.breached);
  const limitDirection = limitBreached ? (limitState?.direction ?? null) : null;

  return {
    key: card.key,
    status: modeStatus,
    isLive: true,
    statusLabel: modeStatus === 'replay' ? 'REPLAY' : 'LIVE',
    statusSymbol: modeStatus === 'replay' ? '▶' : '●',
    detailText: ageText,
    value: latestValue,
    formattedValue: formatDashboardValue(latestValue),
    unit,
    ageText,
    sparkline: extractRecentSparkline(pts),
    rangePct: computeRangePct(latestValue, dbcMeta),
    limitBreached,
    limitDirection,
  };
}

export function evaluateDashboardReadings(
  cards: readonly DashboardCardConfig[],
  ctx: EvaluateCardReadingContext
): DashboardCardReading[] {
  return cards.map((card) => evaluateDashboardCardReading(card, ctx));
}

export function areDashboardReadingsEqual(
  prev: readonly DashboardCardReading[],
  next: readonly DashboardCardReading[]
): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (
      a.key !== b.key ||
      a.status !== b.status ||
      a.formattedValue !== b.formattedValue ||
      a.unit !== b.unit ||
      a.detailText !== b.detailText ||
      a.rangePct !== b.rangePct ||
      a.limitBreached !== b.limitBreached ||
      a.limitDirection !== b.limitDirection ||
      a.sparkline.length !== b.sparkline.length
    ) {
      return false;
    }
    if (
      a.sparkline.length > 0 &&
      (a.sparkline[a.sparkline.length - 1] !== b.sparkline[b.sparkline.length - 1] ||
        a.sparkline[0] !== b.sparkline[0])
    ) {
      return false;
    }
  }
  return true;
}

export function buildSparklinePolyline(
  values: readonly number[],
  width = 120,
  height = 24,
  padY = 2
): string {
  if (values.length < 2) return '';
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const span = max - min;
  const usableH = Math.max(2, height - padY * 2);
  const stepX = width / (values.length - 1);
  const coords: string[] = [];
  for (let i = 0; i < values.length; i++) {
    const x = (i * stepX).toFixed(1);
    const norm = span > 1e-9 ? (values[i] - min) / span : 0.5;
    const y = (padY + (1 - norm) * usableH).toFixed(1);
    coords.push(`${x},${y}`);
  }
  return coords.join(' ');
}
