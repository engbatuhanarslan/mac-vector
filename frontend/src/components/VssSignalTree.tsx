import { useEffect, useState } from 'react';
import { VssMappings, type MappingProps } from './VssMappings';
import { api } from '../api/client';
import type { VssCatalogSnapshot, VssTreeNode } from '../types';
import './VssSignalTree.css';

function matchingBranches(nodes: VssTreeNode[], term: string): VssTreeNode[] {
  return nodes.flatMap(node => {
    if (node.type !== 'branch') {
      return [node.path, node.description, node.unit, node.datatype, node.type]
        .some(value => value?.toLowerCase().includes(term)) ? [node] : [];
    }
    const children = matchingBranches(node.children, term);
    return children.length ? [{ ...node, children }] : [];
  });
}

function Branches({ nodes }: { nodes: VssTreeNode[] }) {
  return <ul>{nodes.map(node => (
    <li key={node.path}>
      {node.type === 'branch' ? (
        <details open>
          <summary title={node.description}>{node.name}</summary>
          <Branches nodes={node.children} />
        </details>
      ) : (
        <div className="vss-leaf">
          <strong className="mono">{node.path}</strong>
          <span>{[node.type, node.datatype, node.unit].filter(Boolean).join(' · ')}</span>
          {node.description && <small>{node.description}</small>}
        </div>
      )}
    </li>
  ))}</ul>;
}

export function VssResults({ model, query }: { model: VssCatalogSnapshot; query: string }) {
  if (!model.loaded) return <p>No local VSS model loaded. Refresh after loading a model.</p>;
  if (!model.signal_count) return <p>This VSS model contains no signals.</p>;
  const term = query.trim().toLowerCase();
  const nodes = term ? matchingBranches(model.roots, term) : model.roots;
  if (!nodes.length) return <p role="status">No matching signals. Try another path or unit.</p>;
  return <Branches key={term} nodes={nodes} />;
}

export function VssSignalTree(props: MappingProps) {
  const [model, setModel] = useState<VssCatalogSnapshot | null>(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let current = true;
    setError('');
    setModel(null);
    api.getVssModel().then(snapshot => {
      if (current) setModel(snapshot);
    }).catch(reason => {
      if (current) setError(reason.message || 'Request failed');
    });
    return () => { current = false; };
  }, [revision]);

  return (
    <section className="panel vss-tree" aria-label="VSS signals">
      <div className="panel-header">
        <div className="panel-title-group">
          <h2 className="panel-title">VSS Signals</h2>
          {model?.loaded && <span>{model.version && `${model.version} · `}{model.signal_count} total</span>}
        </div>
        <div className="panel-toolbar">
          <input className="input" type="search" aria-label="Search VSS signals"
            placeholder="Search path, description or unit" value={query}
            onChange={event => setQuery(event.target.value)} />
          <button className="btn" type="button" onClick={() => setRevision(n => n + 1)}>Refresh</button>
        </div>
      </div>
      <div className="panel-body">
        {error ? <p role="alert">Could not read the local VSS model. {error}</p>
          : model ? <>
            {model.loaded ? <VssMappings {...props} roots={model.roots} />
              : <button className="btn" onClick={() => {
                setModel(null);
                api.loadSampleVss().then(setModel).catch(reason => setError(reason.message || 'Request failed'));
              }}>Load sample VSS</button>}
            <VssResults model={model} query={query} />
          </>
          : <p role="status">Loading VSS model…</p>}
      </div>
    </section>
  );
}
