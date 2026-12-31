import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { loadTsModule } from './loadTsModule.mjs';

test('minimum window 1024x680 compacts side panels by default while keeping both accessible as overlays', async () => {
  const { isCompactViewportWidth, resolveShellPanelState } = await loadTsModule(
    'src/utils/responsiveLayout.ts'
  );

  assert.equal(isCompactViewportWidth(1024), true);
  assert.equal(isCompactViewportWidth(1440), false);

  // At 1024px default: both panels collapsed so main workspace gets ~94% width
  const compactDefault = resolveShellPanelState({
    viewportWidth: 1024,
    wideSidebarCollapsed: false,
    wideRailCollapsed: false,
    compactSidebarOpen: false,
    compactRailOpen: false,
  });
  assert.equal(compactDefault.isCompactViewport, true);
  assert.equal(compactDefault.sidebarCollapsed, true);
  assert.equal(compactDefault.railCollapsed, true);
  assert.equal(compactDefault.sidebarOverlay, false);
  assert.equal(compactDefault.railOverlay, false);

  // Side panels remain accessible on demand as overlay drawers
  const compactSidebar = resolveShellPanelState({
    viewportWidth: 1024,
    wideSidebarCollapsed: false,
    wideRailCollapsed: false,
    compactSidebarOpen: true,
    compactRailOpen: false,
  });
  assert.equal(compactSidebar.sidebarCollapsed, false);
  assert.equal(compactSidebar.sidebarOverlay, true);

  const compactRail = resolveShellPanelState({
    viewportWidth: 1024,
    wideSidebarCollapsed: false,
    wideRailCollapsed: false,
    compactSidebarOpen: false,
    compactRailOpen: true,
  });
  assert.equal(compactRail.railCollapsed, false);
  assert.equal(compactRail.railOverlay, true);

  // Wide desktop 1440x900 honors persisted 3-column layout without overlays
  const wideDefault = resolveShellPanelState({
    viewportWidth: 1440,
    wideSidebarCollapsed: false,
    wideRailCollapsed: false,
    compactSidebarOpen: false,
    compactRailOpen: false,
  });
  assert.equal(wideDefault.isCompactViewport, false);
  assert.equal(wideDefault.sidebarCollapsed, false);
  assert.equal(wideDefault.railCollapsed, false);
  assert.equal(wideDefault.sidebarOverlay, false);
  assert.equal(wideDefault.railOverlay, false);
});

test('Trace columns compact cleanly at 1024x680 so TYPE, PGN, DLC, COUNT, and DATA all fit on screen', async () => {
  const { computeEffectiveTraceColumnWidths, getDefaultTraceColumns } = await loadTsModule(
    'src/components/traceConfig.ts'
  );

  const cols = getDefaultTraceColumns();
  const preferredSum = cols.reduce((acc, c) => acc + c.width, 0);

  // At 1024x680 with compact 56px sidebar and 20px workspace padding, Trace viewport is ~942px
  const viewport1024 = 942;
  const compactWidths = computeEffectiveTraceColumnWidths(cols, viewport1024);
  const compactSum = cols.reduce((acc, c) => acc + compactWidths[c.id], 0);

  assert.ok(
    compactSum <= viewport1024,
    `Expected all 12 Trace columns (${compactSum}px) to fit within ${viewport1024}px viewport`
  );
  assert.ok(compactWidths.type >= 52, 'TYPE column must remain readable');
  assert.ok(compactWidths.j1939 >= 116, 'J1939 PGN column must remain readable');
  assert.ok(compactWidths.dlc >= 38, 'DLC column must remain readable');
  assert.ok(compactWidths.count >= 54, 'COUNT column must remain readable');
  assert.ok(compactWidths.data >= 230, 'DATA column must stay wide enough for 8-byte hex payload');

  // At wide 1440x900+, preferred column widths are preserved unchanged
  const wideWidths = computeEffectiveTraceColumnWidths(cols, preferredSum + 100);
  for (const col of cols) {
    assert.equal(wideWidths[col.id], col.width);
  }

  // Narrow split pane clamps at compact floors instead of collapsing columns to zero
  const splitWidths = computeEffectiveTraceColumnWidths(cols, 420);
  assert.ok(splitWidths.data >= 230);
  assert.ok(splitWidths.can_id >= 86);
});

test('ScriptEditorPanel and shell CSS include responsive compact rules for 1024x680 viewports', () => {
  const indexCss = fs.readFileSync(
    fileURLToPath(new URL('../src/styles/index.css', import.meta.url)),
    'utf-8'
  );
  const scriptCss = fs.readFileSync(
    fileURLToPath(new URL('../src/components/ScriptEditorPanel.css', import.meta.url)),
    'utf-8'
  );

  assert.match(indexCss, /\.pulse-shell\.is-compact-viewport/);
  assert.match(indexCss, /\.pulse-shell\.is-compact-viewport\.sidebar-overlay-open/);
  assert.match(indexCss, /\.pulse-shell\.is-compact-viewport\.rail-overlay-open/);
  assert.match(scriptCss, /container-type:\s*inline-size/);
  assert.match(scriptCss, /@container\s*\(max-width:\s*760px\)/);
  assert.match(scriptCss, /@media\s*\(max-width:\s*1180px\)/);
});
