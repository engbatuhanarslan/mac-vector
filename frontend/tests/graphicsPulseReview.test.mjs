import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

test('shared time span options cover every 5s wheel step through 60s in PulseHeader and GraphicsWindow', async () => {
  const { GRAPHICS_TIME_SPAN_OPTIONS } = await loadTsModule('src/components/graphicsConfig.ts');
  const { PulseHeader } = await loadTsModule('src/components/PulseHeader.tsx');
  const { GraphicsWindow } = await loadTsModule('src/components/GraphicsWindow.tsx');

  assert.deepEqual(
    Array.from(GRAPHICS_TIME_SPAN_OPTIONS),
    [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60]
  );

  const headerHtml = renderToStaticMarkup(
    React.createElement(PulseHeader, {
      activeTab: 'graphics',
      status: { running: true, recording: false, replaying: false, channels: {} },
      onToggleMeasurement: () => {},
      onClearBuffers: () => {},
      graphicsWindowSec: 10,
      onChangeGraphicsWindowSec: () => {},
      activeLimitAlertCount: 0,
      timingAlertCount: 0,
      alarmsMuted: false,
      onToggleAlarmsMuted: () => {},
      onOpenLimits: () => {},
      railCollapsed: false,
      onToggleRail: () => {},
    })
  );

  const graphicsHtml = renderToStaticMarkup(
    React.createElement(GraphicsWindow, {
      signalBuffersRef: { current: new Map() },
      availableSignals: [],
      selectedSignals: [],
      onToggleSignal: () => {},
      onChangeAxis: () => {},
      onChangeColor: () => {},
      onToggleVisible: () => {},
      onChangeYBounds: () => {},
      timeWindowSec: 10,
      onChangeTimeWindowSec: () => {},
      theme: 'dark',
    })
  );

  for (const sec of GRAPHICS_TIME_SPAN_OPTIONS) {
    assert.match(headerHtml, new RegExp(`<option value="${sec}"[^>]*>Last ${sec}s</option>`));
    assert.match(graphicsHtml, new RegExp(`<option value="${sec}"[^>]*>Span: ${sec}s</option>`));
  }
  assert.match(headerHtml, /<option value="10" selected="">Last 10s<\/option>/);
  assert.match(graphicsHtml, /<option value="10" selected="">Span: 10s<\/option>/);
});

test('adaptGraphicsSettingsForTheme swaps untouched defaults while preserving custom grid, cursor, and canvas choices', async () => {
  const {
    DEFAULT_GRAPHICS_SETTINGS,
    DARK_GRAPHICS_THEME_COLORS,
    LIGHT_GRAPHICS_THEME_COLORS,
    adaptGraphicsSettingsForTheme,
  } = await loadTsModule('src/components/graphicsConfig.ts');

  // Untouched dark defaults switch cleanly to light defaults and back
  const toLight = adaptGraphicsSettingsForTheme(DEFAULT_GRAPHICS_SETTINGS, 'light');
  assert.equal(toLight.canvasBgColor, LIGHT_GRAPHICS_THEME_COLORS.canvasBgColor);
  assert.equal(toLight.gridColor, LIGHT_GRAPHICS_THEME_COLORS.gridColor);
  assert.equal(toLight.gridOpacity, LIGHT_GRAPHICS_THEME_COLORS.gridOpacity);
  assert.equal(toLight.cursorAColor, LIGHT_GRAPHICS_THEME_COLORS.cursorAColor);
  assert.equal(toLight.cursorBColor, LIGHT_GRAPHICS_THEME_COLORS.cursorBColor);

  const backToDark = adaptGraphicsSettingsForTheme(toLight, 'dark');
  assert.deepEqual(backToDark, DEFAULT_GRAPHICS_SETTINGS);

  // User keeps default canvas background but customizes grid and cursor choices
  const customOnDefaultBg = {
    ...DEFAULT_GRAPHICS_SETTINGS,
    gridColor: '#10b981',
    gridOpacity: 0.42,
    cursorAColor: '#ff00aa',
  };
  const customToLight = adaptGraphicsSettingsForTheme(customOnDefaultBg, 'light');
  assert.equal(customToLight.canvasBgColor, LIGHT_GRAPHICS_THEME_COLORS.canvasBgColor);
  assert.equal(customToLight.gridColor, '#10b981');
  assert.equal(customToLight.gridOpacity, 0.42);
  assert.equal(customToLight.cursorAColor, '#ff00aa');
  assert.equal(customToLight.cursorBColor, LIGHT_GRAPHICS_THEME_COLORS.cursorBColor);

  const customBackToDark = adaptGraphicsSettingsForTheme(customToLight, 'dark');
  assert.equal(customBackToDark.canvasBgColor, DARK_GRAPHICS_THEME_COLORS.canvasBgColor);
  assert.equal(customBackToDark.gridColor, '#10b981');
  assert.equal(customBackToDark.gridOpacity, 0.42);
  assert.equal(customBackToDark.cursorAColor, '#ff00aa');
  assert.equal(customBackToDark.cursorBColor, DARK_GRAPHICS_THEME_COLORS.cursorBColor);

  // User selects a custom canvas background (e.g. Scope Green): nothing is altered on theme toggle
  const customBg = {
    ...DEFAULT_GRAPHICS_SETTINGS,
    canvasBgColor: '#05110d',
    gridColor: '#34d399',
    gridOpacity: 0.22,
  };
  assert.strictEqual(adaptGraphicsSettingsForTheme(customBg, 'light'), customBg);
});
