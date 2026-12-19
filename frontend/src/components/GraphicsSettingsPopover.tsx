import React from 'react';
import {
  DEFAULT_GRAPHICS_SETTINGS,
  GRAPHICS_THEME_PRESETS,
  GRID_DENSITY_PRESETS,
  TRACE_COLORS,
  type GraphicsDisplaySettings,
  type GridLineStyle,
} from './graphicsConfig';
import type { PlottedSignalConfig } from './GraphicsWindow';

interface GraphicsSettingsPopoverProps {
  settings: GraphicsDisplaySettings;
  selectedSignals: PlottedSignalConfig[];
  onChange: (next: GraphicsDisplaySettings) => void;
  onChangeSignalColor: (key: string, color: string) => void;
  onClose: () => void;
}

export const GraphicsSettingsPopover: React.FC<GraphicsSettingsPopoverProps> = ({
  settings,
  selectedSignals,
  onChange,
  onChangeSignalColor,
  onClose,
}) => {
  const patch = (partial: Partial<GraphicsDisplaySettings>) => {
    onChange({ ...settings, ...partial });
  };

  return (
    <div
      className="graphics-settings-popover"
      role="dialog"
      aria-label="Graphics Grid and Color Settings"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="graphics-settings-header">
        <span className="graphics-settings-title">Display, Grid & Colors</span>
        <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
          <button
            id="btn-graphics-settings-reset"
            type="button"
            className="btn btn-xs"
            onClick={() =>
              onChange({
                ...DEFAULT_GRAPHICS_SETTINGS,
                layoutMode: settings.layoutMode,
              })
            }
            title="Reset grid and colors to defaults"
          >
            Reset
          </button>
          <button
            id="btn-graphics-settings-close"
            type="button"
            className="btn btn-xs"
            onClick={onClose}
            aria-label="Close display settings"
          >
            ✕
          </button>
        </div>
      </div>

      {/* Theme Presets */}
      <div className="graphics-settings-section">
        <div className="graphics-settings-label">Canvas Theme Presets</div>
        <div className="graphics-preset-row">
          {GRAPHICS_THEME_PRESETS.map((preset) => {
            const active =
              settings.canvasBgColor.toLowerCase() === preset.canvasBgColor.toLowerCase() &&
              settings.gridColor.toLowerCase() === preset.gridColor.toLowerCase();
            return (
              <button
                key={preset.id}
                type="button"
                className={`btn btn-xs ${active ? 'btn-primary' : ''}`}
                onClick={() =>
                  patch({
                    canvasBgColor: preset.canvasBgColor,
                    gridColor: preset.gridColor,
                    gridOpacity: preset.gridOpacity,
                    cursorAColor: preset.cursorAColor,
                    cursorBColor: preset.cursorBColor,
                  })
                }
              >
                <span
                  className="preset-swatch"
                  style={{
                    background: preset.canvasBgColor,
                    borderColor: preset.gridColor,
                  }}
                />
                {preset.name}
              </button>
            );
          })}
        </div>
      </div>

      {/* Grid Density & Style */}
      <div className="graphics-settings-section">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span className="graphics-settings-label">Grid Density & Lines</span>
          <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
            <label className="graphics-check-label">
              <input
                id="chk-grid-visible"
                type="checkbox"
                checked={settings.gridVisible}
                onChange={(e) => patch({ gridVisible: e.target.checked })}
              />
              Grid
            </label>
            <label className="graphics-check-label">
              <input
                id="chk-subgrid-visible"
                type="checkbox"
                checked={settings.subGridVisible}
                disabled={!settings.gridVisible}
                onChange={(e) => patch({ subGridVisible: e.target.checked })}
              />
              Sub-grid
            </label>
          </div>
        </div>

        <div className="graphics-preset-row">
          {GRID_DENSITY_PRESETS.map((dp) => {
            const active =
              settings.gridXDivisions === dp.x &&
              settings.gridYDivisions === dp.y &&
              settings.subGridVisible === dp.sub;
            return (
              <button
                key={dp.label}
                type="button"
                className={`btn btn-xs ${active ? 'btn-active' : ''}`}
                disabled={!settings.gridVisible}
                onClick={() =>
                  patch({
                    gridXDivisions: dp.x,
                    gridYDivisions: dp.y,
                    subGridVisible: dp.sub,
                  })
                }
              >
                {dp.label} ({dp.x}×{dp.y})
              </button>
            );
          })}
        </div>

        <div className="graphics-slider-grid">
          <label className="graphics-slider-row">
            <span>X Divisions (Time)</span>
            <input
              id="rng-grid-x"
              type="range"
              min={2}
              max={24}
              step={1}
              value={settings.gridXDivisions}
              disabled={!settings.gridVisible}
              onChange={(e) => patch({ gridXDivisions: Number(e.target.value) })}
            />
            <span className="mono">{settings.gridXDivisions}</span>
          </label>

          <label className="graphics-slider-row">
            <span>Y Divisions (Amp)</span>
            <input
              id="rng-grid-y"
              type="range"
              min={2}
              max={16}
              step={1}
              value={settings.gridYDivisions}
              disabled={!settings.gridVisible}
              onChange={(e) => patch({ gridYDivisions: Number(e.target.value) })}
            />
            <span className="mono">{settings.gridYDivisions}</span>
          </label>

          <label className="graphics-slider-row">
            <span>Grid Opacity</span>
            <input
              id="rng-grid-opacity"
              type="range"
              min={4}
              max={75}
              step={1}
              value={Math.round(settings.gridOpacity * 100)}
              disabled={!settings.gridVisible}
              onChange={(e) => patch({ gridOpacity: Number(e.target.value) / 100 })}
            />
            <span className="mono">{Math.round(settings.gridOpacity * 100)}%</span>
          </label>

          <label className="graphics-slider-row">
            <span>Trace Width</span>
            <input
              id="rng-trace-width"
              type="range"
              min={10}
              max={40}
              step={2}
              value={Math.round(settings.lineWidth * 10)}
              onChange={(e) => patch({ lineWidth: Number(e.target.value) / 10 })}
            />
            <span className="mono">{settings.lineWidth.toFixed(1)}px</span>
          </label>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
          <span className="graphics-settings-sublabel">Grid Line Style</span>
          <div style={{ display: 'flex', gap: '4px' }}>
            {(['solid', 'dashed', 'dotted'] as GridLineStyle[]).map((style) => (
              <button
                key={style}
                type="button"
                className={`btn btn-xs ${settings.gridStyle === style ? 'btn-primary' : ''}`}
                disabled={!settings.gridVisible}
                onClick={() => patch({ gridStyle: style })}
              >
                {style[0].toUpperCase() + style.slice(1)}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Canvas, Grid & Cursor Colors */}
      <div className="graphics-settings-section">
        <div className="graphics-settings-label">Canvas, Grid & Cursor Colors</div>
        <div className="graphics-color-grid">
          <label className="graphics-color-item">
            <input
              id="clr-canvas-bg"
              type="color"
              className="color-swatch-input"
              value={settings.canvasBgColor}
              onChange={(e) => patch({ canvasBgColor: e.target.value })}
            />
            <span>Background</span>
          </label>

          <label className="graphics-color-item">
            <input
              id="clr-grid-line"
              type="color"
              className="color-swatch-input"
              value={settings.gridColor}
              onChange={(e) => patch({ gridColor: e.target.value })}
            />
            <span>Grid Lines</span>
          </label>

          <label className="graphics-color-item">
            <input
              id="clr-cursor-a"
              type="color"
              className="color-swatch-input"
              value={settings.cursorAColor}
              onChange={(e) => patch({ cursorAColor: e.target.value })}
            />
            <span>Cursor A</span>
          </label>

          <label className="graphics-color-item">
            <input
              id="clr-cursor-b"
              type="color"
              className="color-swatch-input"
              value={settings.cursorBColor}
              onChange={(e) => patch({ cursorBColor: e.target.value })}
            />
            <span>Cursor B</span>
          </label>
        </div>
      </div>

      {/* Active Signal Trace Colors */}
      {selectedSignals.length > 0 && (
        <div className="graphics-settings-section">
          <div className="graphics-settings-label">Signal Trace Colors</div>
          <div className="graphics-signal-color-list">
            {selectedSignals.map((sig) => (
              <div key={sig.key} className="graphics-signal-color-row">
                <input
                  type="color"
                  className="color-swatch-input"
                  value={sig.color}
                  title={`Change color for ${sig.label}`}
                  onChange={(e) => onChangeSignalColor(sig.key, e.target.value)}
                />
                <span className="mono graphics-signal-color-name" title={sig.key}>
                  {sig.label}
                </span>
                <div className="graphics-quick-palette">
                  {TRACE_COLORS.slice(0, 6).map((c) => (
                    <button
                      key={c}
                      type="button"
                      className={`palette-dot ${sig.color.toLowerCase() === c.toLowerCase() ? 'active' : ''}`}
                      style={{ background: c }}
                      title={`Set ${sig.label} to ${c}`}
                      onClick={() => onChangeSignalColor(sig.key, c)}
                    />
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
