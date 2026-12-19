export type TraceColumnId =
  | 'sig'
  | 'time'
  | 'dt'
  | 'cycle'
  | 'channel'
  | 'dir'
  | 'can_id'
  | 'type'
  | 'j1939'
  | 'dlc'
  | 'count'
  | 'data'
  | 'message';

export type TraceSortField =
  | 'time'
  | 'dt'
  | 'cycle'
  | 'channel'
  | 'dir'
  | 'can_id'
  | 'type'
  | 'j1939'
  | 'dlc'
  | 'count'
  | 'message';

export type TraceSortDirection = 'asc' | 'desc';

export type CycleFilterPreset =
  | 'ALL'
  | 'FAST'      // < 50 ms
  | 'MEDIUM'    // 50 - 260 ms
  | 'SLOW'      // > 260 ms
  | 'VERY_SLOW' // >= 1000 ms
  | 'CUSTOM';

export interface TraceColumnDefinition {
  id: TraceColumnId;
  label: string;
  shortLabel: string;
  description: string;
  defaultWidth: number;
  minWidth: number;
  maxWidth: number;
  defaultVisible: boolean;
  sortable: boolean;
  sortField?: TraceSortField;
}

export interface TraceColumnState {
  id: TraceColumnId;
  visible: boolean;
  width: number;
}

export const TRACE_COLUMN_DEFINITIONS: Record<TraceColumnId, TraceColumnDefinition> = {
  sig: {
    id: 'sig',
    label: 'Sig',
    shortLabel: 'Sig',
    description: 'Expand decoded DBC / J1939 SPN signals drawer',
    defaultWidth: 42,
    minWidth: 36,
    maxWidth: 72,
    defaultVisible: true,
    sortable: false,
  },
  time: {
    id: 'time',
    label: 'Time',
    shortLabel: 'Time',
    description: 'Frame timestamp (Relative s, Δt ms, or Absolute UTC)',
    defaultWidth: 92,
    minWidth: 68,
    maxWidth: 180,
    defaultVisible: true,
    sortable: true,
    sortField: 'time',
  },
  dt: {
    id: 'dt',
    label: 'Δt (ms)',
    shortLabel: 'Δt (ms)',
    description: 'Inter-frame delta time in milliseconds',
    defaultWidth: 80,
    minWidth: 60,
    maxWidth: 160,
    defaultVisible: true,
    sortable: true,
    sortField: 'dt',
  },
  cycle: {
    id: 'cycle',
    label: 'Cycle',
    shortLabel: 'Cycle',
    description: 'Measured per-ID / PGN EMA cycle period (ms / Hz)',
    defaultWidth: 88,
    minWidth: 68,
    maxWidth: 160,
    defaultVisible: true,
    sortable: true,
    sortField: 'cycle',
  },
  channel: {
    id: 'channel',
    label: 'Ch',
    shortLabel: 'Channel',
    description: 'CAN bus channel identifier (CAN1, CAN2, ...)',
    defaultWidth: 64,
    minWidth: 50,
    maxWidth: 120,
    defaultVisible: true,
    sortable: true,
    sortField: 'channel',
  },
  dir: {
    id: 'dir',
    label: 'Dir',
    shortLabel: 'Dir',
    description: 'Frame direction (Rx or Tx)',
    defaultWidth: 62,
    minWidth: 50,
    maxWidth: 100,
    defaultVisible: true,
    sortable: true,
    sortField: 'dir',
  },
  can_id: {
    id: 'can_id',
    label: 'CAN ID',
    shortLabel: 'CAN ID',
    description: '11-bit Standard or 29-bit Extended Arbitration ID',
    defaultWidth: 108,
    minWidth: 76,
    maxWidth: 190,
    defaultVisible: true,
    sortable: true,
    sortField: 'can_id',
  },
  type: {
    id: 'type',
    label: 'Type',
    shortLabel: 'Type',
    description: 'Frame format (Std, Ext, FD Std, FD Ext, RTR, ERR)',
    defaultWidth: 74,
    minWidth: 56,
    maxWidth: 120,
    defaultVisible: true,
    sortable: true,
    sortField: 'type',
  },
  j1939: {
    id: 'j1939',
    label: 'J1939 PGN / SA→DA',
    shortLabel: 'J1939 PGN',
    description: 'SAE J1939 Parameter Group Number, Priority, Source/Destination & TP info',
    defaultWidth: 238,
    minWidth: 130,
    maxWidth: 440,
    defaultVisible: true,
    sortable: true,
    sortField: 'j1939',
  },
  dlc: {
    id: 'dlc',
    label: 'DLC',
    shortLabel: 'DLC',
    description: 'Data Length Code / payload byte count',
    defaultWidth: 64,
    minWidth: 50,
    maxWidth: 100,
    defaultVisible: true,
    sortable: true,
    sortField: 'dlc',
  },
  count: {
    id: 'count',
    label: 'Count',
    shortLabel: 'Count',
    description: 'Total received/transmitted frame count for this ID / PGN',
    defaultWidth: 84,
    minWidth: 62,
    maxWidth: 150,
    defaultVisible: true,
    sortable: true,
    sortField: 'count',
  },
  data: {
    id: 'data',
    label: 'Data',
    shortLabel: 'Data (Hex)',
    description: 'Raw payload bytes in hexadecimal (with live byte-change highlight)',
    defaultWidth: 244,
    minWidth: 120,
    maxWidth: 560,
    defaultVisible: true,
    sortable: false,
  },
  message: {
    id: 'message',
    label: 'Message & Decoded Signals',
    shortLabel: 'Message & Signals',
    description: 'DBC message name and inline decoded physical signal preview',
    defaultWidth: 420,
    minWidth: 180,
    maxWidth: 960,
    defaultVisible: true,
    sortable: true,
    sortField: 'message',
  },
};

export const DEFAULT_COLUMN_ORDER: TraceColumnId[] = [
  'sig',
  'time',
  'dt',
  'cycle',
  'channel',
  'dir',
  'can_id',
  'type',
  'j1939',
  'dlc',
  'count',
  'data',
  'message',
];

export interface TraceColumnPreset {
  id: string;
  name: string;
  description: string;
  order: TraceColumnId[];
  visible: TraceColumnId[];
}

export const TRACE_COLUMN_PRESETS: TraceColumnPreset[] = [
  {
    id: 'full_engineering',
    name: 'Full Analyzer',
    description: 'All timing, channel, CAN ID, J1939 PGN, payload, and signal columns',
    order: DEFAULT_COLUMN_ORDER,
    visible: DEFAULT_COLUMN_ORDER,
  },
  {
    id: 'vector_overwrite',
    name: 'Vector Overwrite',
    description: 'Channel, CAN ID, Cycle Time, Count, Data & Signals first',
    order: [
      'sig',
      'channel',
      'dir',
      'can_id',
      'cycle',
      'time',
      'count',
      'dlc',
      'data',
      'message',
      'j1939',
      'type',
      'dt',
    ],
    visible: [
      'sig',
      'channel',
      'dir',
      'can_id',
      'cycle',
      'time',
      'count',
      'dlc',
      'data',
      'message',
      'j1939',
      'type',
    ],
  },
  {
    id: 'j1939_heavy_duty',
    name: 'SAE J1939 Focus',
    description: 'Prioritize J1939 PGN, SA→DA, Cycle Time, and SPN signals',
    order: [
      'sig',
      'channel',
      'can_id',
      'j1939',
      'cycle',
      'dt',
      'dlc',
      'count',
      'message',
      'data',
      'time',
      'dir',
      'type',
    ],
    visible: ['sig', 'channel', 'can_id', 'j1939', 'cycle', 'dlc', 'count', 'message', 'data'],
  },
  {
    id: 'compact_split',
    name: 'Compact Split',
    description: 'Streamlined columns for side-by-side Split Trace + Graphics view',
    order: [
      'sig',
      'channel',
      'can_id',
      'cycle',
      'j1939',
      'data',
      'message',
      'time',
      'dt',
      'dir',
      'type',
      'dlc',
      'count',
    ],
    visible: ['sig', 'channel', 'can_id', 'cycle', 'data', 'message'],
  },
];

const TRACE_COLUMNS_STORAGE_KEY = 'macvector.traceColumns.v1';

export function getDefaultTraceColumns(): TraceColumnState[] {
  return DEFAULT_COLUMN_ORDER.map((id) => {
    const def = TRACE_COLUMN_DEFINITIONS[id];
    return {
      id,
      visible: def.defaultVisible,
      width: def.defaultWidth,
    };
  });
}

export function loadTraceColumns(): TraceColumnState[] {
  const defaults = getDefaultTraceColumns();
  try {
    const raw = window.localStorage.getItem(TRACE_COLUMNS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return defaults;

    const seen = new Set<TraceColumnId>();
    const restored: TraceColumnState[] = [];

    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const candidate = item as Partial<TraceColumnState>;
      if (!candidate.id || !(candidate.id in TRACE_COLUMN_DEFINITIONS)) continue;
      if (seen.has(candidate.id)) continue;
      const def = TRACE_COLUMN_DEFINITIONS[candidate.id];
      const rawWidth = typeof candidate.width === 'number' ? candidate.width : def.defaultWidth;
      const clampedWidth = Math.max(def.minWidth, Math.min(def.maxWidth, Math.round(rawWidth)));
      restored.push({
        id: candidate.id,
        visible: typeof candidate.visible === 'boolean' ? candidate.visible : def.defaultVisible,
        width: clampedWidth,
      });
      seen.add(candidate.id);
    }

    for (const defState of defaults) {
      if (!seen.has(defState.id)) {
        restored.push(defState);
      }
    }

    // Ensure at least one column remains visible
    if (!restored.some((c) => c.visible)) {
      return defaults;
    }

    return restored;
  } catch {
    return defaults;
  }
}

export function saveTraceColumns(columns: TraceColumnState[]): void {
  try {
    window.localStorage.setItem(TRACE_COLUMNS_STORAGE_KEY, JSON.stringify(columns));
  } catch {
    // ignore storage errors
  }
}

export function parseCanIdQuery(raw: string): ((arbitrationId: number, idHex: string) => boolean) | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const parseNum = (token: string): number | null => {
    const t = token.trim().toLowerCase();
    if (!t) return null;
    if (t.startsWith('0x')) {
      const n = Number.parseInt(t.slice(2), 16);
      return Number.isFinite(n) ? n : null;
    }
    if (/^[0-9a-f]+$/i.test(t) && /[a-f]/i.test(t)) {
      const n = Number.parseInt(t, 16);
      return Number.isFinite(n) ? n : null;
    }
    // Check if user typed hex digits like "100" — match either hex 0x100 or decimal 100 for single value,
    // while for ranges treat hex-looking tokens consistently.
    const dec = Number.parseInt(t, 10);
    return Number.isFinite(dec) ? dec : null;
  };

  const parseHexOrDecRangeBound = (token: string, preferHex: boolean): number | null => {
    const t = token.trim().toLowerCase();
    if (!t) return null;
    if (t.startsWith('0x')) {
      const n = Number.parseInt(t.slice(2), 16);
      return Number.isFinite(n) ? n : null;
    }
    const n = Number.parseInt(t, preferHex ? 16 : 10);
    return Number.isFinite(n) ? n : null;
  };

  const parts = trimmed
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;

  const matchers = parts.map((part) => {
    const rangeIdx = part.indexOf('-');
    if (rangeIdx > 0) {
      const leftRaw = part.slice(0, rangeIdx).trim();
      const rightRaw = part.slice(rangeIdx + 1).trim();
      const preferHex =
        leftRaw.toLowerCase().startsWith('0x') ||
        rightRaw.toLowerCase().startsWith('0x') ||
        /[a-f]/i.test(leftRaw) ||
        /[a-f]/i.test(rightRaw);
      const lo = parseHexOrDecRangeBound(leftRaw, preferHex);
      const hi = parseHexOrDecRangeBound(rightRaw, preferHex);
      if (lo !== null && hi !== null) {
        const minVal = Math.min(lo, hi);
        const maxVal = Math.max(lo, hi);
        return (arbId: number) => arbId >= minVal && arbId <= maxVal;
      }
    }

    const q = part.toLowerCase();
    const cleanHex = q.startsWith('0x') ? q.slice(2) : q;
    const exactNum = parseNum(part);

    return (arbId: number, idHex: string) => {
      const normHex = idHex.toLowerCase();
      const rawHexDigits = normHex.startsWith('0x') ? normHex.slice(2) : normHex;
      if (normHex.includes(q) || rawHexDigits.includes(cleanHex)) return true;
      if (exactNum !== null && arbId === exactNum) return true;
      return false;
    };
  });

  return (arbId: number, idHex: string) => matchers.some((fn) => fn(arbId, idHex));
}
