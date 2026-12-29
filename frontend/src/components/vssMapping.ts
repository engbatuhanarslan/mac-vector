import type { DbcDetail, VssTreeNode } from '../types';

export interface DbcVssMapping {
  dbc_message: string;
  dbc_signal: string;
  source_unit: string;
  vss_path: string;
}

export function dbcSources(details: Record<string, DbcDetail>) {
  return Object.values(details).flatMap(db => db.messages.flatMap(message =>
    message.signals.map(signal => ({
      dbcId: db.dbc_id, key: JSON.stringify([db.dbc_id, message.frame_id, signal.name]),
      filename: db.filename, message: message.name, signal: signal.name, unit: signal.unit.trim(),
    }))));
}

export function leaves(nodes: VssTreeNode[]): VssTreeNode[] {
  return nodes.flatMap(node => node.type === 'branch' ? leaves(node.children) : [node]);
}

// Same physical dimensions and aliases as macvector.vss.converter.
const speed = ['km/h', 'kmh', 'kph', 'km/hr', 'm/s', 'mps', 'm/sec', 'mph', 'mi/h'];
export const rotation = ['rpm', 'rev/min', 'r/min', '1/min', 'rps', 'rev/s', 'r/s', 'hz', '1/s', 'rad/s', 'rad/sec'];

export function mappingError(row: DbcVssMapping, sources: ReturnType<typeof dbcSources>,
  targets: VssTreeNode[], existing: DbcVssMapping[]) {
  const matches = sources.filter(s => s.message === row.dbc_message && s.signal === row.dbc_signal);
  if (matches.length > 1) return 'Ambiguous DBC signal. Keep only one matching database loaded.';
  if (!matches.length || matches[0].unit !== row.source_unit) return 'DBC signal missing or unit changed.';
  const target = targets.find(t => t.path === row.vss_path && t.type !== 'branch');
  if (!target) return 'Select an available VSS signal.';
  if (!['float', 'double'].includes(target.datatype ?? '')) return 'Select a float or double VSS signal.';
  if (![speed, rotation].some(group => group.includes(row.source_unit.toLowerCase())
    && group.includes(target.unit?.trim().toLowerCase() ?? ''))) return 'Incompatible or unsupported units.';
  if (existing.some(m => m.vss_path === row.vss_path)) return 'Target already mapped. Remove its mapping first.';
  return '';
}
