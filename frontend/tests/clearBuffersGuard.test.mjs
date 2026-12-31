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
