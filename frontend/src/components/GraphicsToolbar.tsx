import React, { useRef, useState } from 'react';
import type { CursorMode } from '../utils/cursorMode';
import {
  PLOT_SIZE_OPTIONS,
  Y_SCALE_OPTIONS,
  type PlotSize,
  type YScaleMode,
} from '../utils/plotScale';
import { useDismiss } from '../utils/useDismiss';
import { GRAPHICS_TIME_SPAN_OPTIONS, type PlotLayoutMode } from './graphicsConfig';
import { MenuButton } from './MenuButton';

interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  title?: string;
}

interface SegmentedProps<T extends string> {
  idPrefix: string;
  label: string;
  value: T;
  options: ReadonlyArray<SegmentedOption<T>>;
  onChange: (value: T) => void;
}

export function Segmented<T extends string>({
  idPrefix,
  label,
  value,
  options,
  onChange,
}: SegmentedProps<T>) {
  return (
    <div className="segmented-toggle" role="group" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          id={`${idPrefix}-${o.value}`}
          type="button"
          className={`segmented-btn ${value === o.value ? 'active' : ''}`}
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
          title={o.title}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

const LAYOUT_OPTIONS: ReadonlyArray<SegmentedOption<PlotLayoutMode>> = [
  { value: 'separate', label: 'Separate', title: 'Each signal has its own plot' },
  {
    value: 'grouped',
    label: 'Custom Panes',
    title: 'You choose the plot of each signal, under More in the signal list',
  },
  { value: 'overlay', label: 'Overlay', title: 'All signals share one plot' },
];

const CURSOR_OPTIONS: ReadonlyArray<SegmentedOption<CursorMode>> = [
  { value: 'off', label: 'Off', title: 'Remove the cursors (Esc on the chart)' },
  { value: 'one', label: 'One', title: 'Read every signal at one point in time' },
  { value: 'two', label: 'Two', title: 'Measure between two points in time' },
];

interface GraphicsToolbarProps {
  layoutMode: PlotLayoutMode;
  onChangeLayout: (mode: PlotLayoutMode) => void;
  windowSec: number;
  onChangeWindowSec: (sec: number) => void;
  atLiveEdge: boolean;
  onPanBack: () => void;
  onPanLive: () => void;
  plotSize: PlotSize;
  onChangePlotSize: (size: PlotSize) => void;
  yScaleMode: YScaleMode;
  onChangeYScaleMode: (mode: YScaleMode) => void;
  scaleHeld: boolean;
  onToggleScaleHeld: () => void;
  onFitY: () => void;
  cursorMode: CursorMode;
  onChangeCursorMode: (mode: CursorMode) => void;
  paused: boolean;
  onTogglePaused: () => void;
  hoverValues: boolean;
  onToggleHoverValues: () => void;
  alarmsMuted: boolean;
  onToggleAlarmsMuted: () => void;
  onExportPng: () => void;
  onExportCsv: () => void;
  /** Renders the grid and colour settings. They open from the More menu. */
  renderDisplaySettings: (close: () => void) => React.ReactNode;
}

export const GraphicsToolbar: React.FC<GraphicsToolbarProps> = (p) => {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsRef = useRef<HTMLDivElement | null>(null);
  useDismiss(settingsRef, settingsOpen, () => setSettingsOpen(false));

  return (
    <div className="panel-toolbar graphics-toolbar">
      <Segmented
        idPrefix="btn-graphics-layout"
        label="Plot layout"
        value={p.layoutMode}
        options={LAYOUT_OPTIONS}
        onChange={p.onChangeLayout}
      />

      <div className="toolbar-group" role="group" aria-label="Time">
        <select
          id="sel-graphics-window-sec"
          name="graphics_time_window"
          aria-label="Time span of the chart"
          className="select select-xs"
          value={p.windowSec}
          onChange={(e) => p.onChangeWindowSec(Number(e.target.value))}
        >
          {GRAPHICS_TIME_SPAN_OPTIONS.map((sec) => (
            <option key={sec} value={sec}>
              Span: {sec}s
            </option>
          ))}
        </select>
        <button id="btn-graphics-pan-back" type="button" className="btn btn-xs" onClick={p.onPanBack}>
          ◀ Earlier
        </button>
        <button
          id="btn-graphics-pan-live"
          type="button"
          className="btn btn-xs"
          disabled={p.atLiveEdge}
          onClick={p.onPanLive}
        >
          Latest ▶
        </button>
      </div>

      <div className="toolbar-group" role="group" aria-label="Scale">
        {p.layoutMode !== 'overlay' && (
          <select
            id="sel-graphics-plot-size"
            aria-label="Height of all plots"
            className="select select-xs"
            value={p.plotSize}
            onChange={(e) => p.onChangePlotSize(e.target.value as PlotSize)}
          >
            {PLOT_SIZE_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                Plot size: {o.label}
              </option>
            ))}
          </select>
        )}
        <select
          id="sel-graphics-y-scale"
          aria-label="Y scale of all plots"
          className="select select-xs"
          value={p.yScaleMode}
          onChange={(e) => p.onChangeYScaleMode(e.target.value as YScaleMode)}
        >
          {Y_SCALE_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              Y scale: {o.label}
            </option>
          ))}
        </select>
        {p.yScaleMode !== 'range' && (
          <button
            id="btn-graphics-autoscale"
            type="button"
            className={`btn btn-xs ${p.scaleHeld ? 'btn-active' : ''}`}
            aria-pressed={p.scaleHeld}
            onClick={p.onToggleScaleHeld}
            title="Keep the current Y scale instead of following the data"
          >
            {p.scaleHeld ? 'Y scale held' : 'Hold Y scale'}
          </button>
        )}
        {p.scaleHeld && p.yScaleMode !== 'range' && (
          <button
            id="btn-graphics-fit-y"
            type="button"
            className="btn btn-xs"
            onClick={p.onFitY}
            title="Fit the held Y scale once to the data on the chart"
          >
            Fit Y
          </button>
        )}
      </div>

      <div className="toolbar-group" role="group" aria-label="Cursors">
        <span className="toolbar-label">Cursors</span>
        <Segmented
          idPrefix="btn-graphics-cursors"
          label="Number of cursors"
          value={p.cursorMode}
          options={CURSOR_OPTIONS}
          onChange={p.onChangeCursorMode}
        />
      </div>

      <button
        id="btn-graphics-pause"
        type="button"
        className={`btn btn-xs ${p.paused ? 'btn-active' : ''}`}
        onClick={p.onTogglePaused}
      >
        {p.paused ? '▶ Resume' : '⏸ Pause'}
      </button>

      <div className="toolbar-more">
        <MenuButton id="btn-graphics-more" label="More">
          <button
            id="btn-graphics-hover-values"
            type="button"
            className="menu-item"
            aria-pressed={p.hoverValues}
            onClick={p.onToggleHoverValues}
          >
            {p.hoverValues ? 'Hide values at the mouse' : 'Show values at the mouse'}
          </button>
          <button
            id="btn-graphics-display-settings"
            type="button"
            className="menu-item"
            onClick={() => setSettingsOpen(true)}
          >
            Grid and colors…
          </button>
          <button
            id="btn-graphics-mute-alarms"
            type="button"
            className="menu-item"
            aria-pressed={p.alarmsMuted}
            onClick={p.onToggleAlarmsMuted}
          >
            {p.alarmsMuted ? 'Turn limit alarm sound on' : 'Turn limit alarm sound off'}
          </button>
          <button id="btn-graphics-export-png" type="button" className="menu-item" onClick={p.onExportPng}>
            Save chart as image (PNG)
          </button>
          <button id="btn-graphics-export-csv" type="button" className="menu-item" onClick={p.onExportCsv}>
            Save plotted data (CSV)
          </button>
        </MenuButton>
        {settingsOpen && (
          <div ref={settingsRef}>{p.renderDisplaySettings(() => setSettingsOpen(false))}</div>
        )}
      </div>
    </div>
  );
};
