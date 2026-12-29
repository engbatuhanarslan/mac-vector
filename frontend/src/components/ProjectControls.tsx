import { useRef, useState } from 'react';
import { getApiBase } from '../api/client';
import type { ChannelConfig, DbcDetail, DbcSummary, EngineStatusSnapshot } from '../types';
import type { PlottedSignalConfig } from './GraphicsWindow';
import type { TraceFilters } from './TraceWindow';
import { DEFAULT_GRAPHICS_SETTINGS, loadGraphicsSettings, type GraphicsDisplaySettings } from './graphicsConfig';

interface ProjectView {
  plots: PlottedSignalConfig[];
  display: 'overwrite' | 'scroll';
  query: string;
  channel: string;
  filters: TraceFilters;
  graphics: GraphicsDisplaySettings;
}

interface RestoredSession {
  configs: Record<string, ChannelConfig>;
  databases: DbcSummary[];
  details: Record<string, DbcDetail>;
  status: EngineStatusSnapshot;
}

export function validateProjectView(view: ProjectView): void {
  const f = view?.filters;
  const g = view?.graphics;
  const color = (value: string) => /^#[0-9a-f]{6}$/i.test(value);
  if (!f || !g || !['scroll', 'overwrite'].includes(view.display) ||
      ![view.query, view.channel, f.canIdFilter, f.pgnFilter, f.customCycleMin, f.customCycleMax]
        .every(v => typeof v === 'string') ||
      !['ALL', 'Rx', 'Tx'].includes(f.dirFilter) ||
      !['ALL','FAST','MEDIUM','SLOW','VERY_SLOW','CUSTOM'].includes(f.cycleFilter) ||
      !Object.entries(DEFAULT_GRAPHICS_SETTINGS).every(([key, val]) =>
        typeof g[key as keyof GraphicsDisplaySettings] === typeof val) ||
      ![g.gridColor, g.canvasBgColor, g.cursorAColor, g.cursorBColor].every(color) ||
      !Array.isArray(view.plots) || !view.plots.every(p =>
        p && typeof p.key === 'string' && typeof p.label === 'string' && typeof p.unit === 'string' &&
        color(p.color) && ['Y1','Y2'].includes(p.axis) &&
        (p.visible == null || typeof p.visible === 'boolean') &&
        (p.pane == null || (Number.isInteger(p.pane) && p.pane >= 1)) &&
        [p.yMin,p.yMax].every(v => v == null || Number.isFinite(v))
      )) throw new Error('Invalid plot or filter settings. Project was not opened.');
}

async function projectRequest(body?: unknown) {
  const res = await fetch(getApiBase() + '/api/project', body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  } : {cache:'no-store'});
  const data = await res.json();
  if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Invalid or unsupported project file.');
  return data;
}

export function ProjectControls({view, status, restore}: {
  view: Omit<ProjectView, 'graphics'>;
  status: EngineStatusSnapshot;
  restore: (project: RestoredSession, view: ProjectView) => void;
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
        const {view: loaded, ...project} = JSON.parse(await file.text());
        validateProjectView(loaded);
        if (!window.confirm('Open ' + file.name + '? This replaces unsaved channels, databases, TX messages, plots and filters and clears the trace. Measurement and TX will stay stopped.')) return;
        const session = await projectRequest(project);
        restore(session, loaded);
        setFileName(file.name);
      } else {
        const content = { ...await projectRequest(), view: { ...view, graphics: loadGraphicsSettings() } };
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
        title={'Download channels, DBCs, TX definitions, filters and plots to ' + fileName}>Save Project</button>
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
