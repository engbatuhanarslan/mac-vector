import type {
  TrafficAnomalyType,
  TrafficIdStat,
  TrafficTimelineBucket,
} from '../types';

export type TrafficIdSortField =
  | 'frame_count'
  | 'share_pct'
  | 'avg_hz'
  | 'arbitration_id'
  | 'mean_interval_ms'
  | 'max_interval_ms'
  | 'interval_variation_ms'
  | 'changing_byte_count';

export type TrafficIdSortDir = 'asc' | 'desc';

export interface TrafficIdFilterOptions {
  query: string;
  direction: 'all' | 'Rx' | 'Tx';
  onlyAnomalies: boolean;
  sortField: TrafficIdSortField;
  sortDir: TrafficIdSortDir;
}

export function formatIntervalMs(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return '—';
  }
  if (value === 0) return '0.0 ms';
  if (value < 0.1) return `${value.toFixed(2)} ms`;
  return `${value.toFixed(1)} ms`;
}

export function formatBusLoadPct(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return '—';
  }
  return `${value.toFixed(2)}%`;
}

export function filterAndSortTrafficIds(
  rows: ReadonlyArray<TrafficIdStat>,
  options: TrafficIdFilterOptions
): TrafficIdStat[] {
  const q = options.query.trim().toLowerCase();
  const filtered = rows.filter((row) => {
    if (options.direction !== 'all' && row.direction !== options.direction) {
      return false;
    }
    if (options.onlyAnomalies && row.anomaly_flags.length === 0) {
      return false;
    }
    if (!q) return true;
    const haystack = [
      row.channel,
      row.id_hex,
      row.direction,
      row.dbc_message_name ?? '',
      row.anomaly_flags.join(' '),
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });

  const mult = options.sortDir === 'asc' ? 1 : -1;
  return [...filtered].sort((a, b) => {
    const va = a[options.sortField];
    const vb = b[options.sortField];
    if (va === null && vb === null) return a.arbitration_id - b.arbitration_id;
    if (va === null) return 1;
    if (vb === null) return -1;
    if (va !== vb) return (va - vb) * mult;
    return a.arbitration_id - b.arbitration_id;
  });
}

export function selectTopTalkers(
  rows: ReadonlyArray<TrafficIdStat>,
  limit = 8
): TrafficIdStat[] {
  return [...rows]
    .sort((a, b) => b.frame_count - a.frame_count || a.arbitration_id - b.arbitration_id)
    .slice(0, Math.max(0, limit));
}

function escapeCsvCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function buildTrafficIdsCsv(rows: ReadonlyArray<TrafficIdStat>): string {
  const headers = [
    'channel',
    'id_hex',
    'arbitration_id',
    'is_extended',
    'direction',
    'dbc_message_name',
    'frame_count',
    'share_pct',
    'avg_hz',
    'min_dlc',
    'max_dlc',
    'dlc_varied',
    'changing_byte_count',
    'min_interval_ms',
    'mean_interval_ms',
    'p95_interval_ms',
    'max_interval_ms',
    'interval_variation_ms',
    'anomaly_flags',
  ];

  const lines = [headers.join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.channel,
        r.id_hex,
        r.arbitration_id,
        r.is_extended,
        r.direction,
        r.dbc_message_name ?? '',
        r.frame_count,
        r.share_pct,
        r.avg_hz,
        r.min_dlc,
        r.max_dlc,
        r.dlc_varied,
        r.changing_byte_count,
        r.min_interval_ms ?? '',
        r.mean_interval_ms ?? '',
        r.p95_interval_ms ?? '',
        r.max_interval_ms ?? '',
        r.interval_variation_ms ?? '',
        r.anomaly_flags.join(';'),
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  }
  return lines.join('\r\n') + '\r\n';
}

export function buildTimelineSvgPath(
  buckets: ReadonlyArray<TrafficTimelineBucket>,
  width: number,
  height: number,
  maxFps: number
): string {
  if (buckets.length === 0) return '';
  const padX = 8;
  const padY = 10;
  const innerW = Math.max(1, width - padX * 2);
  const innerH = Math.max(1, height - padY * 2);
  const denom = Math.max(1e-6, maxFps);

  if (buckets.length === 1) {
    const y = padY + innerH - (Math.min(denom, Math.max(0, buckets[0].fps)) / denom) * innerH;
    return `M ${padX} ${y.toFixed(1)} L ${(width - padX).toFixed(1)} ${y.toFixed(1)}`;
  }

  return buckets
    .map((b, idx) => {
      const x = padX + (idx / (buckets.length - 1)) * innerW;
      const clamped = Math.max(0, Math.min(denom, b.fps));
      const y = padY + innerH - (clamped / denom) * innerH;
      return `${idx === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(' ');
}

export function getAnomalyBadgeClass(type: TrafficAnomalyType): string {
  switch (type) {
    case 'error_cluster':
      return 'badge-coral';
    case 'burst_window':
    case 'interval_gap':
    case 'dlc_change':
      return 'badge-amber';
  }
}

export function formatAnomalyTypeLabel(type: TrafficAnomalyType): string {
  switch (type) {
    case 'burst_window':
      return 'Burst Window';
    case 'error_cluster':
      return 'Error Cluster';
    case 'interval_gap':
      return 'Interval Gap';
    case 'dlc_change':
      return 'DLC Change';
  }
}
