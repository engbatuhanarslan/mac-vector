import { useRef, useState } from 'react';
import { getApiBase } from '../api/client';
import type { ChannelConfig, DbcDetail, DbcSummary, EngineStatusSnapshot } from '../types';
import {
  buildProjectView,
  normalizeProjectViewToWorkspace,
  validateProjectView,
  type FullWorkspaceState,
  type ProjectView,
} from '../utils/workspacePersistence';

export { validateProjectView, type ProjectView };

interface RestoredSession {
  configs: Record<string, ChannelConfig>;
  databases: DbcSummary[];
  details: Record<string, DbcDetail>;
  status: EngineStatusSnapshot;
}

async function projectRequest(body?: unknown) {
  const res = await fetch(getApiBase() + '/api/project', body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  } : { cache: 'no-store' });
  const data = await res.json();
  if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Invalid or unsupported project file.');
  return data;
}

export function ProjectControls({ workspace, status, restore }: {
  workspace: FullWorkspaceState;
  status: EngineStatusSnapshot;
  restore: (project: RestoredSession, workspace: FullWorkspaceState) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [fileName, setFileName] = useState('MacVector.mvproj');
  const locked = status.running || status.recording || status.replaying;
  async function transfer(file?: File) {
    if (busy) return;
    setBusy(true);
    try {
      if (file) {
        const { view: loaded, ...project } = JSON.parse(await file.text());
        const normalizedWorkspace = normalizeProjectViewToWorkspace(loaded);
        if (!window.confirm('Open ' + file.name + '? This replaces unsaved channels, databases, TX messages, Trace and Graphics views, derived signals, limits, dashboard layout and VSS mappings, and clears the trace. Measurement, recording and TX will stay stopped.')) return;
        const session = await projectRequest(project);
        restore(session, normalizedWorkspace);
        setFileName(file.name);
      } else {
        const content = {
          ...await projectRequest(),
          view: buildProjectView(workspace),
        };
        const link = document.createElement('a');
        link.download = fileName;
        link.href = URL.createObjectURL(new Blob([JSON.stringify(content)], { type: 'application/json' }));
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(link.href), 10000);
      }
    } catch (e) {
      window.alert(e instanceof Error ? e.message : 'Project transfer failed.');
    } finally { setBusy(false); }
  }
  return (
    <div role="group" aria-label="Project files" className="pulse-project-stack">
      <button type="button" className="btn" disabled={busy} onClick={() => void transfer()}
        title={'Download channels, DBCs, TX definitions, all Trace/Graphics views, derived signals, limits, dashboard layout and VSS mappings to ' + fileName}>Save Project</button>
      <span style={{ display: 'contents' }} title={locked ? 'Stop measurement, recording and replay to open a project.' : 'Open a .mvproj file'}>
        <button type="button" className="btn" disabled={busy || locked} onClick={() => input.current?.click()}>Open Project</button>
      </span>
      <input ref={input} type="file" accept=".mvproj,.json" hidden aria-label="Open project file"
        onChange={e => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) void transfer(file);
        }} />
    </div>
  );
}
