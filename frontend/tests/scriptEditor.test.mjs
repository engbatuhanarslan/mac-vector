import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

test('scriptEditor utils: validates script filenames and rejects path traversal', async () => {
  const { validateScriptFilename } = await loadTsModule('src/utils/scriptEditor.ts');

  const ok = validateScriptFilename('bus_health_check.py');
  assert.equal(ok.valid, true);
  assert.equal(ok.normalized, 'bus_health_check.py');
  assert.equal(ok.error, null);

  const autoExt = validateScriptFilename('custom_audit');
  assert.equal(autoExt.valid, true);
  assert.equal(autoExt.normalized, 'custom_audit.py');

  for (const bad of ['', '   ', '../escape.py', 'sub/dir.py', 'a\\b.py', '-bad.py', 'bad name.py']) {
    const res = validateScriptFilename(bad);
    assert.equal(res.valid, false, `Expected '${bad}' to be rejected`);
    assert.ok(res.error);
  }
});

test('scriptEditor utils: computes line numbers, error lines, tab indent, and status badges', async () => {
  const {
    collectErrorLines,
    computeLineNumbers,
    formatRunStatusBadge,
    insertTabIndentation,
  } = await loadTsModule('src/utils/scriptEditor.ts');

  assert.deepEqual(computeLineNumbers('a = 1\nb = 2\nc = 3'), [1, 2, 3]);
  assert.deepEqual(computeLineNumbers(''), [1]);

  const indented = insertTabIndentation('if True:\npass', 9, 9);
  assert.equal(indented.nextValue, 'if True:\n    pass');
  assert.equal(indented.nextCursor, 13);

  const lines = collectErrorLines(
    [{ line: 2, col: 1, kind: 'policy', message: 'blocked' }],
    {
      status: 'runtime_error',
      duration_ms: 4.2,
      stdout: '',
      truncated: false,
      metrics: [],
      alerts: [],
      error: 'boom',
      error_line: 5,
      diagnostics: [],
    }
  );
  assert.equal(lines.has(2), true);
  assert.equal(lines.has(5), true);

  assert.deepEqual(formatRunStatusBadge('ok'), { label: 'OK', tone: 'ok' });
  assert.deepEqual(formatRunStatusBadge('policy_error'), { label: 'POLICY BLOCKED', tone: 'error' });
  assert.deepEqual(formatRunStatusBadge('syntax_error'), { label: 'SYNTAX ERROR', tone: 'error' });
  assert.deepEqual(formatRunStatusBadge('runtime_error'), { label: 'RUNTIME ERROR', tone: 'error' });
  assert.deepEqual(formatRunStatusBadge('timeout'), { label: 'TIMEOUT', tone: 'warn' });
});

test('ScriptEditorPanel SSR: renders templates, validation diagnostics, and run output metrics/alerts/stdout', async () => {
  const { ScriptEditorPanel } = await loadTsModule('src/components/ScriptEditorPanel.tsx');

  const html = renderToStaticMarkup(
    React.createElement(ScriptEditorPanel, {
      initialScripts: [{ name: 'fleet_check.py', size_bytes: 256, updated_at: 1700000000 }],
      initialTemplates: [
        {
          name: 'live_bus_health_audit.py',
          title: 'Live Bus Health Audit',
          description: 'Inspect active channels and bus load.',
          code: 'mv.log("ok")\n',
        },
      ],
      initialLogFiles: [
        { filename: 'drive_01.asc', format: 'asc', size_bytes: 1024, modified_at: 1700000000 },
      ],
      initialCode: 'import os\nmv.log("hi")\n',
      initialFilename: 'fleet_check.py',
      initialValidation: {
        valid: false,
        errors: [
          {
            line: 1,
            col: 1,
            kind: 'policy',
            message: "Import 'os' is blocked by sandbox policy.",
          },
        ],
      },
      initialRunResult: {
        status: 'ok',
        duration_ms: 12.5,
        stdout: 'Scanned 42 frames\n',
        truncated: false,
        metrics: [{ name: 'frames_scanned', value: 42, unit: 'frames' }],
        alerts: [{ severity: 'warn', message: 'CAN1 bus load elevated' }],
        error: null,
        error_line: null,
        diagnostics: [],
      },
    })
  );

  assert.match(html, /Read-Only Sandbox · No CAN TX/);
  assert.match(html, /Live Bus Health Audit/);
  assert.match(html, /fleet_check\.py/);
  assert.match(html, /drive_01\.asc/);
  assert.match(html, /Line 1:1 \[POLICY\]/);
  assert.match(html, /frames_scanned/);
  assert.match(html, /42 frames/);
  assert.match(html, /CAN1 bus load elevated/);
  assert.match(html, /Scanned 42 frames/);
  assert.match(html, /12\.5 ms/);
});

test('PulseSidebar SSR: exposes Scripts view with #tab-scripts and Cmd+7 shortcut', async () => {
  const { PulseSidebar } = await loadTsModule('src/components/PulseSidebar.tsx');

  const html = renderToStaticMarkup(
    React.createElement(PulseSidebar, {
      collapsed: false,
      onToggleCollapsed: () => {},
      theme: 'dark',
      onToggleTheme: () => {},
      status: {
        running: false,
        recording: false,
        replaying: false,
        channels: {},
        platform_capabilities: {
          platform: 'macos',
          scripts: { available: true, reason: null },
          ets2: { available: true, reason: null },
        },
      },
      activeTab: 'scripts',
      onSelectTab: () => {},
      onToggleMeasurement: () => {},
      onOpenDbc: () => {},
      onClearBuffers: () => {},
      searchInputRef: { current: null },
      searchValue: '',
      onSearchChange: () => {},
      onSearchSubmit: () => {},
      activePlotCount: 0,
      activeLimitAlertCount: 0,
      timingAlertCount: 0,
      errorFrameCount: 0,
      dbcCount: 2,
    })
  );

  assert.match(html, /id="tab-scripts"/);
  assert.match(html, /Scripts/);
  assert.match(html, /⌘7/);
});

test('ScriptEditorPanel SSR: disables Run Script and displays reason when scripts are unavailable', async () => {
  const { ScriptEditorPanel } = await loadTsModule('src/components/ScriptEditorPanel.tsx');
  const reason = 'Automation scripts are available on macOS only until a Linux sandbox is added.';
  const html = renderToStaticMarkup(
    React.createElement(ScriptEditorPanel, {
      platformCapabilities: {
        platform: 'linux',
        scripts: { available: false, reason },
        ets2: { available: false, reason: 'ETS2 unavailable.' },
      },
      initialScripts: [],
      initialTemplates: [],
      initialLogFiles: [],
    })
  );

  assert.match(html, /id="script-platform-unavailable-notice"/);
  assert.ok(html.includes(reason));
  assert.match(html, /id="btn-script-run"[^>]*disabled=""/);
});

test('scriptEditor draft preservation: tracks dirty state across edits, saves, templates, and remounts', async () => {
  const {
    applyLoadedScriptToDraft,
    applyNewScriptToDraft,
    applySavedScriptToDraft,
    applyTemplateToDraft,
    createInitialScriptDraft,
    describePendingScriptAction,
    isScriptDraftDirty,
  } = await loadTsModule('src/utils/scriptEditor.ts');
  const { ScriptEditorPanel } = await loadTsModule('src/components/ScriptEditorPanel.tsx');

  const initial = createInitialScriptDraft({
    code: 'mv.log("base")\n',
    filename: 'audit.py',
    activeScriptName: 'audit.py',
    initializedFromServer: true,
  });
  assert.equal(isScriptDraftDirty(initial), false);

  const edited = { ...initial, code: 'mv.log("unsaved edit")\n' };
  assert.equal(isScriptDraftDirty(edited), true);

  // Controlled draft survives unmount/remount with unsaved indicator and confirmation prompt
  const html = renderToStaticMarkup(
    React.createElement(ScriptEditorPanel, {
      draft: edited,
      onChangeDraft: () => {},
      initialScripts: [{ name: 'other.py', size_bytes: 32, updated_at: 1700000000 }],
      initialTemplates: [],
      initialLogFiles: [],
      initialPendingAction: { kind: 'load_script', name: 'other.py' },
    })
  );
  assert.match(html, /id="script-dirty-badge"/);
  assert.match(html, /Unsaved/);
  assert.match(html, /unsaved edit/);
  assert.match(html, /id="script-unsaved-confirm"/);
  assert.match(html, /Discard &amp; Load Script/);

  // Filename change alone marks draft dirty until saved
  const renamed = { ...initial, filenameDraft: 'audit_v2.py' };
  assert.equal(isScriptDraftDirty(renamed), true);

  const saved = applySavedScriptToDraft(edited, 'audit.py', edited.code);
  assert.equal(isScriptDraftDirty(saved), false);

  const loaded = applyLoadedScriptToDraft(edited, { name: 'other.py', code: 'mv.log("other")\n' });
  assert.equal(isScriptDraftDirty(loaded), false);
  assert.equal(loaded.activeScriptName, 'other.py');

  const templated = applyTemplateToDraft(edited, { name: 'tpl.py', code: 'mv.log("tpl")\n' });
  assert.equal(isScriptDraftDirty(templated), false);
  assert.equal(templated.activeScriptName, '');

  const fresh = applyNewScriptToDraft(edited);
  assert.equal(isScriptDraftDirty(fresh), false);
  assert.equal(fresh.filenameDraft, 'custom_check.py');

  assert.equal(
    describePendingScriptAction({ kind: 'new_script' }).confirmLabel,
    'Discard & Start New'
  );
  assert.equal(
    describePendingScriptAction({
      kind: 'load_template',
      template: { name: 't.py', title: 'Health Audit', description: '', code: '' },
    }).summary,
    'load template "Health Audit"'
  );
});

test('scriptEditor regression: typing while Save is in flight preserves newer text and keeps draft dirty', async () => {
  const {
    applySavedScriptToDraft,
    createInitialScriptDraft,
    isScriptDraftDirty,
  } = await loadTsModule('src/utils/scriptEditor.ts');

  const submittedCode = 'x = 1\n';
  const beforeSave = createInitialScriptDraft({
    code: submittedCode,
    filename: 'audit.py',
    activeScriptName: 'audit.py',
    initializedFromServer: true,
  });

  // User types newer code while Save('x = 1\n') is still in flight
  const editedDuringSave = { ...beforeSave, code: 'x = 1\ny = 2\n' };
  const afterSaveResponse = applySavedScriptToDraft(
    editedDuringSave,
    'audit.py',
    submittedCode,
    'audit.py'
  );

  assert.equal(afterSaveResponse.code, 'x = 1\ny = 2\n');
  assert.equal(afterSaveResponse.savedBaselineCode, 'x = 1\n');
  assert.equal(afterSaveResponse.activeScriptName, 'audit.py');
  assert.equal(isScriptDraftDirty(afterSaveResponse), true);

  // If user also edited filename during save, preserve the newer filenameDraft too
  const renamedDuringSave = { ...beforeSave, filenameDraft: 'audit_v2.py' };
  const afterSaveWithRename = applySavedScriptToDraft(
    renamedDuringSave,
    'audit.py',
    submittedCode,
    'audit.py'
  );
  assert.equal(afterSaveWithRename.filenameDraft, 'audit_v2.py');
  assert.equal(afterSaveWithRename.savedBaselineFilename, 'audit.py');
  assert.equal(isScriptDraftDirty(afterSaveWithRename), true);
});

test('scriptEditor regression: deleting the active script marks leftover editor code as unsaved', async () => {
  const {
    applyDeletedScriptToDraft,
    applySavedScriptToDraft,
    createInitialScriptDraft,
    isScriptDraftDirty,
  } = await loadTsModule('src/utils/scriptEditor.ts');

  const savedDraft = createInitialScriptDraft({
    code: 'mv.log("keep me")\n',
    filename: 'audit.py',
    activeScriptName: 'audit.py',
    initializedFromServer: true,
  });
  assert.equal(isScriptDraftDirty(savedDraft), false);

  // Deleting an unrelated script must not mark the active script dirty
  const afterOtherDelete = applyDeletedScriptToDraft(savedDraft, 'other.py');
  assert.equal(afterOtherDelete.activeScriptName, 'audit.py');
  assert.equal(isScriptDraftDirty(afterOtherDelete), false);

  // Deleting the active script leaves its code in the editor as unsaved so New/Load must prompt
  const afterActiveDelete = applyDeletedScriptToDraft(savedDraft, 'audit.py');
  assert.equal(afterActiveDelete.activeScriptName, '');
  assert.equal(afterActiveDelete.code, 'mv.log("keep me")\n');
  assert.equal(isScriptDraftDirty(afterActiveDelete), true);

  // Saving the leftover code clears dirty state again
  const reSaved = applySavedScriptToDraft(
    afterActiveDelete,
    'audit.py',
    afterActiveDelete.code,
    afterActiveDelete.filenameDraft
  );
  assert.equal(isScriptDraftDirty(reSaved), false);
});
