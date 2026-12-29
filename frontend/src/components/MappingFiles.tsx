import { useState } from 'react';
import type { VssTreeNode } from '../types';
import type { MappingProps } from './VssMappings';
import { dbcSources, mappingError } from './vssMapping';
import { encodeMappings, readVersion, restoreMappings, savedVersions, saveVersion } from './vssStorage';

function versions() {
  try { return savedVersions(localStorage); } catch { return []; }
}

export function VssStorage({ mappings, onChange, sources, targets }: Pick<MappingProps, 'mappings' | 'onChange'> & {
  sources: ReturnType<typeof dbcSources>; targets: VssTreeNode[];
}) {
  const [list, setList] = useState(versions);
  const [selected, setSelected] = useState(list[0] ?? '');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const disabled = !mappings.length || mappings.some(m => mappingError(m, sources, targets, []));
  function run(action: () => string) {
    setError('');
    setStatus('');
    try { setStatus(action()); } catch (e) { setError(e instanceof Error ? e.message : 'Operation failed.'); }
  }

  return <>
    <div className="vss-controls">
      <button className="btn" disabled={disabled} onClick={() => run(() => {
        const version = new Date().toISOString();
        saveVersion(localStorage, encodeMappings(mappings), version);
        setList(versions());
        setSelected(version);
        return 'Saved a new local copy.';
      })}>Save locally</button>
      <button className="btn" disabled={disabled} onClick={() => run(() => {
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([encodeMappings(mappings)], { type: 'application/json' }));
        link.download = `vss-mappings-${Date.now()}.json`;
        try { link.click(); } finally { setTimeout(() => URL.revokeObjectURL(link.href), 30000); }
        return 'JSON download requested.';
      })}>Export JSON</button>
      {list.length > 0 && <>
        <label>Local copies
          <select className="input" value={selected} onChange={e => setSelected(e.target.value)}>
            {list.map(v => <option key={v} value={v}>{v}</option>)}
          </select>
        </label>
        <button className="btn" onClick={() => run(() => {
          onChange(restoreMappings(readVersion(localStorage, selected), sources, targets, mappings));
          return 'Added saved mappings.';
        })}>Load copy</button>
      </>}
    </div>
    {status && <p role="status">{status}</p>}
    {error && <p role="alert">{error}</p>}
  </>;
}
