import { mappingError, type DbcVssMapping, type dbcSources } from './vssMapping';
import type { VssTreeNode } from '../types';

const prefix = 'macvector.vss.mappings.v1.';
const fields = ['dbc_message', 'dbc_signal', 'source_unit', 'vss_path'] as const;

export function encodeMappings(mappings: DbcVssMapping[]) {
  return JSON.stringify({ version: 1, mappings }, null, 2);
}

export function restoreMappings(text: string, sources: ReturnType<typeof dbcSources>,
  targets: VssTreeNode[], current: DbcVssMapping[]) {
  const data = JSON.parse(text);
  if (data?.version !== 1 || !Array.isArray(data.mappings) || !data.mappings.length)
    throw new Error('Expected a version 1 mapping file.');
  const next = [...current];
  for (const row of data.mappings) {
    if (!row || Object.keys(row).length !== fields.length ||
      !fields.every(f => typeof row[f] === 'string' && row[f].trim()))
      throw new Error('Invalid mapping fields.');
    const error = mappingError(row, sources, targets, next);
    if (error) throw new Error(error);
    next.push(row);
  }
  return next;
}

export function savedVersions(storage: Storage) {
  return Object.keys(storage).filter(k => k.startsWith(prefix)).sort().reverse().map(k => k.slice(prefix.length));
}

export function saveVersion(storage: Storage, text: string, version: string) {
  if (storage.getItem(prefix + version) !== null) throw new Error('Version already exists.');
  storage.setItem(prefix + version, text);
}

export function readVersion(storage: Storage, version: string) {
  const text = storage.getItem(prefix + version);
  if (!text) throw new Error('Saved mappings unavailable.');
  return text;
}
