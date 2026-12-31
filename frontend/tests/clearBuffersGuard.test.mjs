import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTsModule } from './loadTsModule.mjs';

test('Ctrl+K while typing in input, textarea, select, or contentEditable never triggers Clear', async () => {
  const { shouldTriggerClearBuffersShortcut, isEditableEventTarget } = await loadTsModule(
    'src/utils/clearBuffersGuard.ts'
  );

  const typingTargets = [
    { tagName: 'INPUT' },
    { tagName: 'TEXTAREA' },
    { tagName: 'SELECT' },
    { tagName: 'DIV', isContentEditable: true },
    {
      tagName: 'SPAN',
      closest: (selector) => (selector.includes('contenteditable') ? {} : null),
    },
  ];

  for (const target of typingTargets) {
    assert.equal(isEditableEventTarget(target), true);
    // Ctrl+K on macOS and non-macOS must never clear while typing
    assert.equal(
      shouldTriggerClearBuffersShortcut(
        { key: 'k', ctrlKey: true, metaKey: false, altKey: false, target },
        true
      ),
      false
    );
    assert.equal(
      shouldTriggerClearBuffersShortcut(
        { key: 'k', ctrlKey: true, metaKey: false, altKey: false, target },
        false
      ),
      false
    );
    // Cmd+K while typing in a text field must also not trigger Clear
    assert.equal(
      shouldTriggerClearBuffersShortcut(
        { key: 'k', ctrlKey: false, metaKey: true, altKey: false, target },
        true
      ),
      false
    );
  }
});

test('Cmd+K outside typing triggers Clear on macOS while Ctrl+K does not', async () => {
  const { shouldTriggerClearBuffersShortcut } = await loadTsModule(
    'src/utils/clearBuffersGuard.ts'
  );
  const bodyTarget = { tagName: 'BODY', isContentEditable: false };

  // macOS: Cmd+K triggers; Ctrl+K does not
  assert.equal(
    shouldTriggerClearBuffersShortcut(
      { key: 'k', metaKey: true, ctrlKey: false, altKey: false, target: bodyTarget },
      true
    ),
    true
  );
  assert.equal(
    shouldTriggerClearBuffersShortcut(
      { key: 'K', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, target: bodyTarget },
      true
    ),
    true
  );
  assert.equal(
    shouldTriggerClearBuffersShortcut(
      { key: 'k', metaKey: false, ctrlKey: true, altKey: false, target: bodyTarget },
      true
    ),
    false
  );

  // Non-macOS: Ctrl+K outside typing triggers
  assert.equal(
    shouldTriggerClearBuffersShortcut(
      { key: 'k', metaKey: false, ctrlKey: true, altKey: false, target: bodyTarget },
      false
    ),
    true
  );
  // Alt or Shift modifiers do not trigger
  assert.equal(
    shouldTriggerClearBuffersShortcut(
      { key: 'k', metaKey: true, ctrlKey: false, altKey: true, target: bodyTarget },
      true
    ),
    false
  );
  assert.equal(
    shouldTriggerClearBuffersShortcut(
      { key: 'k', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, target: bodyTarget },
      true
    ),
    false
  );
});

test('captureClearBuffersSnapshot clones frames, overwrite entries, and signal buffers for undo', async () => {
  const {
    captureClearBuffersSnapshot,
    formatClearSnapshotSummary,
    hasClearableBufferData,
  } = await loadTsModule('src/utils/clearBuffersGuard.ts');

  assert.equal(hasClearableBufferData([], new Map(), new Map()), false);

  const frames = [
    {
      seq: 1,
      timestamp: 100.5,
      channel: 'CAN1',
      direction: 'Rx',
      arbitration_id: 0x100,
      id_hex: '0x100',
      is_extended: false,
      is_fd: false,
      is_remote: false,
      is_error: false,
      dlc: 8,
      data_hex: '01 02 03 04 05 06 07 08',
    },
  ];
  const overwrite = new Map([
    [
      'CAN1:Rx:std:256',
      {
        key: 'CAN1:Rx:std:256',
        frame: frames[0],
        count: 3,
        deltaMs: 10,
        cycleMs: 10,
        changedBytes: new Set([0]),
      },
    ],
  ]);
  const signals = new Map([
    ['CAN1.Motor.RPM', [{ t: 100.5, v: 1500 }]],
    ['CAN1.Empty.Sig', []],
  ]);

  assert.equal(hasClearableBufferData(frames, overwrite, signals), true);
  const snap = captureClearBuffersSnapshot(frames, overwrite, signals, 999);

  // Mutating original collections after capture must not corrupt the undo snapshot
  frames.length = 0;
  overwrite.clear();
  signals.clear();

  assert.equal(snap.frameCount, 1);
  assert.equal(snap.uniqueIdCount, 1);
  assert.equal(snap.signalSeriesCount, 1);
  assert.equal(snap.scrollFrames.length, 1);
  assert.equal(snap.overwriteMap.size, 1);
  assert.deepEqual(snap.signalBuffers.get('CAN1.Motor.RPM'), [{ t: 100.5, v: 1500 }]);
  assert.equal(snap.signalBuffers.has('CAN1.Empty.Sig'), false);
  assert.equal(
    formatClearSnapshotSummary(snap),
    '1 frame, 1 unique ID, 1 signal series'
  );
});

test('Clear Undo restores frames, signal buffers, active signal catalog, and limit states without duplicating samples', async () => {
  const fs = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const {
    captureClearBuffersSnapshot,
    restoreClearBuffersSnapshot,
  } = await loadTsModule('src/utils/clearBuffersGuard.ts');

  const frame1 = {
    seq: 1,
    timestamp: 10.0,
    channel: 'CAN1',
    direction: 'Rx',
    arbitration_id: 0x100,
    id_hex: '0x100',
    is_extended: false,
    is_fd: false,
    is_remote: false,
    is_error: false,
    dlc: 8,
    data_hex: '01 02 03 04 05 06 07 08',
  };
  const frame2 = { ...frame1, seq: 2, timestamp: 11.0 };

  const overwrite = new Map([
    [
      'CAN1:Rx:std:256',
      {
        key: 'CAN1:Rx:std:256',
        frame: frame1,
        count: 5,
        firstRelTime: 1.0,
        lastCycleMs: 20,
        avgCycleMs: 20,
        minCycleMs: 19,
        maxCycleMs: 21,
        changedByteMask: [],
      },
    ],
  ]);
  const signals = new Map([
    ['CAN1.Motor.RPM', [{ t: 10.0, v: 3200 }]],
  ]);
  const activeTracker = new Map([
    [
      'CAN1.Motor.RPM',
      {
        key: 'CAN1.Motor.RPM',
        channel: 'CAN1',
        message: 'Motor',
        signal: 'RPM',
        unit: 'rpm',
        lastValue: 3200,
        lastSeenMonoMs: 1000,
      },
    ],
  ]);
  const limitStates = {
    'CAN1.Motor.RPM': {
      key: 'CAN1.Motor.RPM',
      breached: true,
      direction: 'high',
      value: 3200,
      threshold: 3000,
      breachedSinceMs: 5000,
      transientBreach: true,
      transientDirection: 'high',
      transientPeakValue: 3200,
      transientThreshold: 3000,
      transientUntilMs: 9000,
    },
  };

  const snap = captureClearBuffersSnapshot([frame1], overwrite, signals, 6000, {
    activeSignalsTracker: activeTracker,
    limitStates,
    nowMonoMs: 1500,
  });

  // Simulate clear wiping live state, then one new frame arriving before Undo
  const restored = restoreClearBuffersSnapshot({
    snapshot: snap,
    currentScrollFrames: [frame2],
    currentOverwriteMap: new Map(),
    currentSignalBuffers: new Map([['CAN1.Motor.RPM', [{ t: 11.0, v: 3300 }]]]),
    currentActiveSignalsTracker: new Map(),
    currentLimitStates: {},
    maxScrollBuffer: 3000,
    maxSignalSamples: 3600,
    activeWindowMs: 5000,
    nowMs: 8000,
    nowMonoMs: 3500,
  });

  // Exact merge with zero duplicate samples
  assert.deepEqual(
    restored.scrollFrames.map((f) => f.seq),
    [1, 2]
  );
  assert.deepEqual(restored.signalBuffers.get('CAN1.Motor.RPM'), [
    { t: 10.0, v: 3200 },
    { t: 11.0, v: 3300 },
  ]);
  assert.equal(restored.overwriteMap.get('CAN1:Rx:std:256').count, 5);

  // Active signal catalog and limit states are restored with pause-shifted expiry
  assert.equal(restored.activeSignalsTracker.has('CAN1.Motor.RPM'), true);
  assert.equal(restored.activeCatalogSignals.length, 1);
  assert.equal(restored.activeCatalogSignals[0].key, 'CAN1.Motor.RPM');
  assert.equal(restored.limitStates['CAN1.Motor.RPM'].breached, true);
  assert.equal(restored.limitStates['CAN1.Motor.RPM'].transientUntilMs, 11000);

  // App.tsx handleUndoClearBuffers must not mutate refs or call setters inside a React state updater
  const appSource = fs.readFileSync(
    fileURLToPath(new URL('../src/App.tsx', import.meta.url)),
    'utf-8'
  );
  const undoMatch = appSource.match(
    /const handleUndoClearBuffers = useCallback\(\(\) => \{[\s\S]*?\}, \[pushActivity\]\);/
  );
  assert.ok(undoMatch, 'handleUndoClearBuffers must exist in App.tsx');
  assert.doesNotMatch(
    undoMatch[0],
    /setClearUndoSnapshot\(\(/,
    'handleUndoClearBuffers must not execute side effects inside a setClearUndoSnapshot updater'
  );
});
