export type PlotLayoutMode = 'separate' | 'grouped' | 'overlay';
export type GridLineStyle = 'solid' | 'dashed' | 'dotted';

export interface GraphicsDisplaySettings {
  layoutMode: PlotLayoutMode;
  gridVisible: boolean;
  subGridVisible: boolean;
  gridXDivisions: number;
  gridYDivisions: number;
  gridStyle: GridLineStyle;
  gridColor: string;
  gridOpacity: number;
  canvasBgColor: string;
  cursorAColor: string;
  cursorBColor: string;
  lineWidth: number;
}

export interface GraphicsThemePreset {
  id: string;
  name: string;
  canvasBgColor: string;
  gridColor: string;
  gridOpacity: number;
  cursorAColor: string;
  cursorBColor: string;
}

export const GRAPHICS_SETTINGS_STORAGE_KEY = 'macvector.graphicsSettings.v1';
export const SIGNAL_COLORS_STORAGE_KEY = 'macvector.signalColors.v1';

export const GRAPHICS_TIME_SPAN_OPTIONS = [
  5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60,
] as const;

export const DARK_GRAPHICS_THEME_COLORS = {
  canvasBgColor: '#0c1017',
  gridColor: '#94a3b8',
  gridOpacity: 0.16,
  cursorAColor: '#38bdf8',
  cursorBColor: '#fbbf24',
} as const;

export const LIGHT_GRAPHICS_THEME_COLORS = {
  canvasBgColor: '#f8fafc',
  gridColor: '#64748b',
  gridOpacity: 0.25,
  cursorAColor: '#0284c7',
  cursorBColor: '#d97706',
} as const;

export const TRACE_COLORS = [
  '#38bdf8',
  '#34d399',
  '#fbbf24',
  '#fb923c',
  '#2dd4bf',
  '#f87171',
  '#a3e635',
  '#60a5fa',
  '#f472b6',
  '#e2e8f0',
];

export const DEFAULT_GRAPHICS_SETTINGS: GraphicsDisplaySettings = {
  layoutMode: 'separate',
  gridVisible: true,
  subGridVisible: false,
  gridXDivisions: 6,
  gridYDivisions: 4,
  gridStyle: 'solid',
  gridColor: '#94a3b8',
  gridOpacity: 0.16,
  canvasBgColor: '#0c1017',
  cursorAColor: '#38bdf8',
  cursorBColor: '#fbbf24',
  lineWidth: 1.8,
};

export const GRAPHICS_THEME_PRESETS: GraphicsThemePreset[] = [
  {
    id: 'macvector-dark',
    name: 'MacVector Dark',
    canvasBgColor: '#0c1017',
    gridColor: '#94a3b8',
    gridOpacity: 0.16,
    cursorAColor: '#38bdf8',
    cursorBColor: '#fbbf24',
  },
  {
    id: 'oscilloscope-crt',
    name: 'Scope Green',
    canvasBgColor: '#05110d',
    gridColor: '#34d399',
    gridOpacity: 0.22,
    cursorAColor: '#38bdf8',
    cursorBColor: '#fbbf24',
  },
  {
    id: 'obsidian-contrast',
    name: 'High Contrast',
    canvasBgColor: '#040609',
    gridColor: '#cbd5e1',
    gridOpacity: 0.26,
    cursorAColor: '#22d3ee',
    cursorBColor: '#f59e0b',
  },
  {
    id: 'vector-light',
    name: 'Vector Light',
    canvasBgColor: '#f8fafc',
    gridColor: '#64748b',
    gridOpacity: 0.25,
    cursorAColor: '#0284c7',
    cursorBColor: '#d97706',
  },
];

export const GRID_DENSITY_PRESETS = [
  { label: 'Coarse', x: 4, y: 3, sub: false },
  { label: 'Normal', x: 6, y: 4, sub: false },
  { label: 'Fine', x: 10, y: 6, sub: false },
  { label: 'Dense', x: 12, y: 8, sub: true },
] as const;

export function adaptGraphicsSettingsForTheme(
  settings: GraphicsDisplaySettings,
  theme: 'dark' | 'light'
): GraphicsDisplaySettings {
  const from = theme === 'light' ? DARK_GRAPHICS_THEME_COLORS : LIGHT_GRAPHICS_THEME_COLORS;
  const to = theme === 'light' ? LIGHT_GRAPHICS_THEME_COLORS : DARK_GRAPHICS_THEME_COLORS;
  if (settings.canvasBgColor.toLowerCase() !== from.canvasBgColor) {
    return settings;
  }
  const sameHex = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const sameOpacity = (a: number, b: number) => Math.abs(a - b) < 1e-6;
  return {
    ...settings,
    canvasBgColor: to.canvasBgColor,
    gridColor: sameHex(settings.gridColor, from.gridColor) ? to.gridColor : settings.gridColor,
    gridOpacity: sameOpacity(settings.gridOpacity, from.gridOpacity)
      ? to.gridOpacity
      : settings.gridOpacity,
    cursorAColor: sameHex(settings.cursorAColor, from.cursorAColor)
      ? to.cursorAColor
      : settings.cursorAColor,
    cursorBColor: sameHex(settings.cursorBColor, from.cursorBColor)
      ? to.cursorBColor
      : settings.cursorBColor,
  };
}

export function loadGraphicsSettings(): GraphicsDisplaySettings {
  try {
    const raw = window.localStorage.getItem(GRAPHICS_SETTINGS_STORAGE_KEY);
    if (!raw) return DEFAULT_GRAPHICS_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<GraphicsDisplaySettings>;
    return {
      ...DEFAULT_GRAPHICS_SETTINGS,
      ...parsed,
      layoutMode:
        parsed.layoutMode === 'overlay'
          ? 'overlay'
          : parsed.layoutMode === 'grouped'
          ? 'grouped'
          : 'separate',
      gridStyle:
        parsed.gridStyle === 'dashed' || parsed.gridStyle === 'dotted' ? parsed.gridStyle : 'solid',
      gridXDivisions: clampInt(parsed.gridXDivisions ?? DEFAULT_GRAPHICS_SETTINGS.gridXDivisions, 2, 24),
      gridYDivisions: clampInt(parsed.gridYDivisions ?? DEFAULT_GRAPHICS_SETTINGS.gridYDivisions, 2, 16),
      gridOpacity: clampNum(parsed.gridOpacity ?? DEFAULT_GRAPHICS_SETTINGS.gridOpacity, 0.04, 0.8),
      lineWidth: clampNum(parsed.lineWidth ?? DEFAULT_GRAPHICS_SETTINGS.lineWidth, 1, 4),
    };
  } catch {
    return DEFAULT_GRAPHICS_SETTINGS;
  }
}

export function saveGraphicsSettings(settings: GraphicsDisplaySettings): void {
  try {
    window.localStorage.setItem(GRAPHICS_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore storage quota errors
  }
}

export function loadSignalColorOverrides(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(SIGNAL_COLORS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return parsed as Record<string, string>;
    }
    return {};
  } catch {
    return {};
  }
}

export function saveSignalColorOverrides(overrides: Record<string, string>): void {
  try {
    window.localStorage.setItem(SIGNAL_COLORS_STORAGE_KEY, JSON.stringify(overrides));
  } catch {
    // ignore storage quota errors
  }
}

export function hexToRgba(hex: string, alpha: number): string {
  const cleaned = hex.replace('#', '').trim();
  const full =
    cleaned.length === 3
      ? cleaned
          .split('')
          .map((c) => c + c)
          .join('')
      : cleaned;
  if (full.length !== 6) return `rgba(148, 163, 184, ${alpha})`;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) {
    return `rgba(148, 163, 184, ${alpha})`;
  }
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function isLightColor(hex: string): boolean {
  const cleaned = hex.replace('#', '').trim();
  const full =
    cleaned.length === 3
      ? cleaned
          .split('')
          .map((c) => c + c)
          .join('')
      : cleaned;
  if (full.length !== 6) return false;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return false;
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.55;
}

function clampInt(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(v)));
}

function clampNum(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}
