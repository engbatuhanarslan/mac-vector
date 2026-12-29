import { VssStorage } from './MappingFiles';
import { useState } from 'react';
import type { ChannelConfig, DbcDetail, VssTreeNode } from '../types';
import { dbcSources, leaves, mappingError, type DbcVssMapping } from './vssMapping';
import { draftMapping, VssSuggestions } from './VssSuggestions';

export interface MappingProps {
  channels: Record<string, ChannelConfig>;
  onPlot: (channel: string, row: DbcVssMapping, node: VssTreeNode) => void;
  details: Record<string, DbcDetail>;
  mappings: DbcVssMapping[];
  onChange: (rows: DbcVssMapping[]) => void;
}

export function VssMappings({ channels, onPlot, details, mappings, onChange, roots }: MappingProps & { roots: VssTreeNode[] }) {
  const [key, setKey] = useState('');
  const [path, setPath] = useState('');
  const sources = dbcSources(details);
  const targets = leaves(roots);
  const source = sources.find(s => s.key === key);
  const row = draftMapping(sources, key, path);
  const issue = row && mappingError(row, sources, targets, mappings);
  return <section className="vss-mappings" aria-label="DBC to VSS mappings">
    <h3>DBC to VSS mappings</h3>
    {sources.length > 0 && <VssSuggestions key={JSON.stringify(Object.keys(details))}
      sources={sources} targets={targets} mappings={mappings}
      onSelect={(nextKey, nextPath) => { setKey(nextKey); setPath(nextPath); }} />}
    {sources.length ? <div className="vss-controls">
      <label>DBC signal
        <select className="input" value={source?.key ?? ''} onChange={e => setKey(e.target.value)}>
          <option value="">Select source</option>
          {sources.map(s => <option key={s.key} value={s.key}>
            {s.filename} · {s.message}.{s.signal} ({s.unit || 'no unit'})
          </option>)}
        </select>
      </label>
      <label>VSS signal
        <select className="input" value={path} onChange={e => setPath(e.target.value)}>
          <option value="">Select target</option>
          {targets.map(t => <option key={t.path} value={t.path}>{t.path} ({t.unit || 'no unit'})</option>)}
        </select>
      </label>
      <button className="btn" disabled={!row || !!issue} onClick={() => {
        if (row && !issue) { onChange([...mappings, row]); setPath(''); }
      }}>Add mapping</button>
    </div> : <p>Load a DBC with signals to start mapping.</p>}
    {issue && <p role="alert">{issue}</p>}
    <ul aria-live="polite">{mappings.map(m => {
      const error = mappingError(m, sources, targets, []);
      const db = sources.find(s => s.message === m.dbc_message && s.signal === m.dbc_signal);
      const bound = Object.values(channels).filter(ch => db && ch.dbc_ids.includes(db.dbcId));
      const target = targets.find(t => t.path === m.vss_path);
      return <li key={m.vss_path} className="vss-controls">
        <span>{m.dbc_message}.{m.dbc_signal} ({m.source_unit}) → {m.vss_path}</span>
        {error && <span role="alert">{error}</span>}
        {!error && !bound.length && <span>Bind this DBC to a channel to plot.</span>}
        {!error && target && bound.map(ch => <button className="btn" key={ch.id}
          onClick={() => onPlot(ch.id, m, target)}>Plot {ch.id} ({target.unit})</button>)}
        <button className="btn" aria-label={`Remove ${m.vss_path}`}
          onClick={() => onChange(mappings.filter(item => item !== m))}>Remove</button>
      </li>;
    })}</ul>
    <VssStorage mappings={mappings} onChange={onChange} sources={sources} targets={targets} />
  </section>;
}
