import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { VssTreeNode } from '../types';
import { mappingError, type dbcSources, type DbcVssMapping } from './vssMapping';

export interface Suggestion extends DbcVssMapping {
  vss_unit: string;
  ambiguous: boolean;
  score: number;
  unit_compatibility: 'exact' | 'convertible';
  already_mapped: boolean;
}

type ReviewProps = {
  sources: ReturnType<typeof dbcSources>;
  targets: VssTreeNode[];
  mappings: DbcVssMapping[];
  onSelect: (key: string, path: string) => void;
};

export function draftMapping(sources: ReviewProps['sources'], key: string, path: string) {
  const source = sources.find(s => s.key === key);
  return source && path ? {
    dbc_message: source.message, dbc_signal: source.signal, source_unit: source.unit, vss_path: path,
  } : null;
}

export function SuggestionList({ suggestions, sources, targets, mappings, onSelect }:
  ReviewProps & { suggestions: Suggestion[] }) {
  if (!suggestions.length) return <p>No suggestions. Choose a source and target manually.</p>;
  return <>
    <p>Select a suggestion to fill the fields below. Edit either field before choosing Add mapping.</p>
    <ul>{suggestions.map(s => {
      const source = sources.find(x => x.message === s.dbc_message && x.signal === s.dbc_signal);
      const issue = s.already_mapped ? 'Already mapped on the server.' : mappingError(s, sources, targets, mappings);
      return <li className="vss-controls" key={JSON.stringify([s.dbc_message, s.dbc_signal, s.vss_path])}>
        <span>{s.dbc_message}.{s.dbc_signal} ({s.source_unit}) → {s.vss_path} ({s.vss_unit})</span>
        <span>{Math.round(s.score * 100)}% match · {s.unit_compatibility} units
          {s.ambiguous && ' · Multiple candidates'}
          {issue && ' · ' + issue}</span>
        <button className="btn" disabled={!source || !!issue}
          aria-label={`Select ${s.dbc_message}.${s.dbc_signal} for ${s.vss_path}`}
          onClick={() => source && !issue && onSelect(source.key, s.vss_path)}>Select</button>
      </li>;
    })}</ul>
  </>;
}

export function VssSuggestions(props: ReviewProps) {
  const [items, setItems] = useState<Suggestion[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    api.getVssSuggestions().then(report => {
      if (active) setItems(report.suggestions);
    }).catch(() => {
      if (active) setError('Suggestions unavailable. Choose manually or refresh.');
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);
  return <details open>
    <summary>Suggested mappings ({items.length})</summary>
    {loading ? <p role="status">Checking names and units…</p>
      : error ? <p role="status">{error}</p> : <SuggestionList {...props} suggestions={items} />}
  </details>;
}
