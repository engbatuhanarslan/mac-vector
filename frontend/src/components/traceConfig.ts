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
  | 'data';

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
  | 'count';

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
    defaultWidth: 260,
    minWidth: 120,
    maxWidth: 640,
    defaultVisible: true,
    sortable: false,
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
    description: 'All timing, channel, CAN ID, J1939 PGN, DLC, count, and payload columns',
    order: DEFAULT_COLUMN_ORDER,
    visible: DEFAULT_COLUMN_ORDER,
  },
  {
    id: 'vector_overwrite',
    name: 'Classic Overwrite',
    description: 'Channel, CAN ID, Cycle Time, Count, and Data first',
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
      'j1939',
      'type',
    ],
  },
  {
    id: 'j1939_heavy_duty',
    name: 'SAE J1939 Focus',
    description: 'Prioritize J1939 PGN, SA→DA, Cycle Time, DLC, Count, and Data',
    order: [
      'sig',
      'channel',
      'can_id',
      'j1939',
      'cycle',
      'dt',
      'dlc',
      'count',
      'data',
      'time',
      'dir',
      'type',
    ],
    visible: ['sig', 'channel', 'can_id', 'j1939', 'cycle', 'dlc', 'count', 'data'],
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
      'time',
      'dt',
      'dir',
      'type',
      'dlc',
      'count',
    ],
    visible: ['sig', 'channel', 'can_id', 'cycle', 'data'],
  },
];

const TRACE_COLUMNS_STORAGE_KEY = 'macvector.traceColumns.v1';

export const COMPACT_TRACE_COLUMN_WIDTHS: Record<TraceColumnId, number> = {
  sig: 36,
  time: 66,
  dt: 56,
  cycle: 68,
  channel: 50,
  dir: 42,
  can_id: 86,
  type: 52,
  j1939: 118,
  dlc: 40,
  count: 54,
  data: 230,
};

/**
 * Computes effective rendered column widths for the available Trace viewport width.
 * - When the viewport is wide enough for all preferred column widths, returns them unchanged.
 * - When the viewport is narrower (such as at the 1024x680 minimum window size),
 *   proportionally compacts columns down toward COMPACT_TRACE_COLUMN_WIDTHS so TYPE,
 *   J1939 PGN, DLC, COUNT, and DATA remain visible on screen without horizontal cutoff.
 * - Never shrinks a column below its compact floor; very narrow panes (e.g. split view)
 *   fall back cleanly to horizontal scrolling inside the Trace viewport.
 */
export function computeEffectiveTraceColumnWidths(
  visibleColumns: ReadonlyArray<TraceColumnState>,
  viewportWidth: number
): Record<TraceColumnId, number> {
  const result = {} as Record<TraceColumnId, number>;
  if (visibleColumns.length === 0) return result;

  const preferredTotal = visibleColumns.reduce((acc, col) => acc + col.width, 0);
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0 || viewportWidth >= preferredTotal) {
    for (const col of visibleColumns) {
      result[col.id] = col.width;
    }
    return result;
  }

  const floors = visibleColumns.map((col) =>
    Math.min(col.width, COMPACT_TRACE_COLUMN_WIDTHS[col.id] ?? col.width)
  );
  const floorTotal = floors.reduce((acc, w) => acc + w, 0);

  if (viewportWidth <= floorTotal) {
    visibleColumns.forEach((col, idx) => {
      result[col.id] = floors[idx];
    });
    return result;
  }

  const extraBudget = viewportWidth - floorTotal;
  const totalReducible = Math.max(1, preferredTotal - floorTotal);
  let assigned = 0;

  visibleColumns.forEach((col, idx) => {
    const floor = floors[idx];
    const reducible = Math.max(0, col.width - floor);
    const w = Math.floor(floor + (reducible / totalReducible) * extraBudget);
    result[col.id] = w;
    assigned += w;
  });

  // Give any sub-pixel rounding remainder to the DATA column (or last column)
  const remainder = Math.floor(viewportWidth) - assigned;
  if (remainder > 0) {
    const dataCol = visibleColumns.find((col) => col.id === 'data') ?? visibleColumns[visibleColumns.length - 1];
    result[dataCol.id] += remainder;
  }

  return result;
}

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
