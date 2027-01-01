import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

const batch = await loadTsModule('src/utils/txBatch.ts');
const { TxMessageList } = await loadTsModule('src/components/TxMessageList.tsx');
const { TxConfirmDialog } = await loadTsModule('src/components/TxConfirmDialog.tsx');

const message = (id, changes = {}) => ({
  id, name: id, channel: 'CAN1', arbitration_id: 0x100 + id.charCodeAt(0), id_hex: `0x${(0x100 + id.charCodeAt(0)).toString(16)}`,
  is_extended: false, is_fd: false, periodic: true, period_ms: 100, mode: 'raw', data_hex: '11 22', ...changes,
});
const channel = (id, changes = {}) => ({
  id, interface: 'virtual', hardware_channel: 'vcan0', enabled: true, bitrate: 500000, data_bitrate: 2000000,
  fd: false, dbc_ids: [], simulator_profile: 'none', ...changes,
});
const real = { interface: 'pcan', hardware_channel: 'PCAN_USBBUS1' };
const snapshot = (definitions, changes = {}) => ({
  definitions,
  channels: { CAN1: channel('CAN1'), CAN2: channel('CAN2', real) },
  status: { running: true, channels: { CAN1: { status: 'connected' }, CAN2: { status: 'connected' } } },
  jobs: [],
  ...changes,
});
const jobFor = (def, changes = {}) => ({
  ...def, job_id: def.id, active: def.periodic, sent_count: 1, attempt_count: 1, failed_count: 0, ...changes,
});

/** A backend with the same token rule as tx_confirmation.py: one token, one message, one use. */
function fakeBackend(state, { fail = {}, beforeStart } = {}) {
  const log = [];
  const tokens = new Map();
  let issued = 0;
  return {
    log,
    calls: {
      readCurrent: async () => structuredClone({
        definitions: state.definitions, channels: state.channels, status: state.status,
      }),
      confirm: async (id) => {
        log.push(`confirm ${id}`);
        const confirmation_token = `token-${++issued}`;
        tokens.set(confirmation_token, id);
        return { confirmation_token, expires_in_s: 120 };
      },
      start: async (id, token) => {
        log.push(`start ${id}${token ? ` ${token}` : ''}`);
        beforeStart?.(id);
        const def = state.definitions.find((item) => item.id === id);
        if (state.channels[def.channel].interface === 'pcan') {
          assert.equal(tokens.get(token), id, 'each start needs its own unused token');
          tokens.delete(token);
        }
        if (fail[id]) throw new Error(fail[id]);
        return jobFor(def);
      },
      isCancelled: () => false,
    },
  };
}

test('start selected starts cyclic messages and sends the others once, in list order', async () => {
  const state = snapshot([message('a'), message('b', { periodic: false }), message('c'), message('d')]);
  const plan = batch.planStart(['c', 'b', 'a'], state);
  assert.equal(batch.needsConfirmation(plan), false);
  const { calls, log } = fakeBackend(state);
  const result = await batch.runStart(plan, calls);
  assert.deepEqual(log, ['start a', 'start b', 'start c']);
  assert.deepEqual(batch.summarizeStart(result), { text: '2 started, 1 sent once.', kind: 'ok' });
});

test('one failed start does not stop the rest and is named in the result', async () => {
  const state = snapshot([message('a'), message('b'), message('c'), message('d')]);
  const { calls } = fakeBackend(state, { fail: { b: 'queue is full' } });
  const failed = [];
  const result = await batch.runStart(batch.planStart(['a', 'b', 'c', 'd'], state), {
    ...calls, onFailed: (def, reason) => failed.push([def.id, reason]),
  });
  assert.deepEqual(batch.summarizeStart(result), { text: '3 started, 1 failed: b, queue is full.', kind: 'warn' });
  assert.deepEqual(failed, [['b', 'queue is full']]);
});

test('a write that the driver refused is not reported as sent', async () => {
  const state = snapshot([message('a', { periodic: false })]);
  const { calls } = fakeBackend(state);
  const result = await batch.runStart(batch.planStart(['a'], state), {
    ...calls, start: async () => jobFor(state.definitions[0], { failed_count: 1, last_error: 'bus off' }),
  });
  assert.deepEqual(batch.summarizeStart(result), { text: '0 started, 1 failed: a, bus off.', kind: 'error' });
});

test('one failed stop does not prevent the others', async () => {
  const tried = [];
  const jobs = ['a', 'b', 'c'].map((id) => ({ id, name: id }));
  const result = await batch.runStop(jobs, async (id) => {
    tried.push(id);
    if (id === 'a') throw new Error('no answer');
  });
  assert.deepEqual(tried, ['a', 'b', 'c']);
  assert.deepEqual(batch.summarizeStop(result), { text: '2 stopped, 1 failed: a, no answer.', kind: 'warn' });
});

test('running, blocked and duplicate messages are skipped with a reason', async () => {
  const definitions = [
    message('a'), message('b', { channel: 'CAN3' }), message('c'), message('d', { arbitration_id: message('c').arbitration_id }),
    message('e'),
  ];
  const state = snapshot(definitions, { jobs: [jobFor(definitions[0])] });
  state.channels.CAN3 = channel('CAN3', { enabled: false });
  const plan = batch.planStart(definitions.map((def) => def.id), state);
  assert.deepEqual(plan.items.map((item) => item.def.id), ['c', 'e']);
  assert.deepEqual(plan.skipped.map((item) => item.id), ['a', 'b', 'd']);
  const { calls, log } = fakeBackend(state);
  const { text, kind } = batch.summarizeStart(await batch.runStart(plan, calls));
  assert.deepEqual(log, ['start c', 'start e']);
  assert.match(text, /^2 started\. 3 skipped: a, already running; b, .+; d, .+ is already sent every 100 ms on CAN1\.$/);
  assert.equal(kind, 'warn');
});

test('nothing can start while the measurement is stopped', () => {
  const state = snapshot([message('a')], { status: { running: false, channels: {} } });
  const plan = batch.planStart(['a'], state);
  assert.equal(plan.items.length, 0);
  assert.ok(plan.skipped[0].reason);
});

test('each physical message gets its own token just before its start', async () => {
  const state = snapshot([message('a', { channel: 'CAN2' }), message('b'), message('c', { channel: 'CAN2' })]);
  const plan = batch.planStart(['a', 'b', 'c'], state);
  assert.equal(batch.needsConfirmation(plan), true);
  const { calls, log } = fakeBackend(state, { fail: { a: 'bus off' } });
  const first = await batch.runStart(plan, calls);
  assert.deepEqual(log, ['confirm a', 'start a token-1', 'start b', 'confirm c', 'start c token-2']);
  assert.equal(first.started, 2);
  log.length = 0;
  await batch.runStart(batch.planStart(['a'], state), calls);
  assert.deepEqual(log, ['confirm a', 'start a token-3'], 'a later start never reuses a token');
});

test('a message or connection changed after the confirmation is not confirmed or sent', async () => {
  for (const change of [
    (state) => { state.definitions[1].data_hex = 'FF'; },
    (state) => { state.definitions[1].period_ms = 10; },
    (state) => { state.definitions.splice(1, 1); },
    (state) => { state.channels.CAN2.bitrate = 250000; },
    (state) => { state.channels.CAN2.hardware_channel = 'PCAN_USBBUS2'; },
    (state) => { state.status.channels.CAN2.status = 'error'; },
  ]) {
    const state = snapshot([message('a', { channel: 'CAN2' }), message('b', { channel: 'CAN2' })]);
    const plan = structuredClone(batch.planStart(['a', 'b'], state));
    const { calls, log } = fakeBackend(state, { beforeStart: (id) => id === 'a' && change(state) });
    // `a` itself is already starting when the change happens.
    const result = await batch.runStart(plan, calls);
    assert.deepEqual(log, ['confirm a', 'start a token-1']);
    assert.deepEqual(result.failed.map((item) => item.id), ['b']);
    assert.match(result.failed[0].reason, /changed after you confirmed/);
  }
});

test('the open dialog notices every change that the user would have to read again', () => {
  const before = snapshot([message('a', { channel: 'CAN2' }), message('b')]);
  const signature = (state) => batch.planSignature(batch.planStart(['a', 'b'], state));
  const shown = signature(before);
  assert.equal(signature(structuredClone(before)), shown);
  for (const change of [
    (state) => { state.definitions[0].name = 'other'; },
    (state) => { state.definitions[0].data_hex = 'FF'; },
    (state) => { state.definitions[1].period_ms = 10; },
    (state) => { state.definitions.pop(); },
    (state) => { state.channels.CAN2.hardware_channel = 'PCAN_USBBUS2'; },
    (state) => { state.channels.CAN2.bitrate = 250000; },
    (state) => { state.status.running = false; },
    (state) => { state.jobs.push(jobFor(state.definitions[0])); },
  ]) {
    const state = structuredClone(before);
    change(state);
    assert.notEqual(signature(state), shown, String(change));
  }
});

test('stop during a batch starts nothing more and asks for no more tokens', async () => {
  const state = snapshot([message('a', { channel: 'CAN2' }), message('b', { channel: 'CAN2' })]);
  const { calls, log } = fakeBackend(state);
  let cancelled = false;
  const result = await batch.runStart(batch.planStart(['a', 'b'], state), {
    ...calls, isCancelled: () => cancelled, onStarted: () => { cancelled = true; },
  });
  assert.deepEqual(log, ['confirm a', 'start a token-1']);
  assert.match(batch.summarizeStart(result).text, /^1 started\. 1 skipped: b, you stopped/);

  // Stop that arrives while the token is being requested
  cancelled = false;
  log.length = 0;
  await batch.runStart(batch.planStart(['a'], state), {
    ...calls, isCancelled: () => cancelled,
    confirm: async (id) => { cancelled = true; return calls.confirm(id); },
  });
  assert.deepEqual(log, ['confirm a']);
});

test('duplicate keeps every field, gets a free name and carries no saved id', () => {
  const signals = message('a', { name: 'Speed', mode: 'signals', dbc_id: 'dbc', signal_values: { Speed: 5 }, data_hex: '05' });
  const copy = batch.duplicateDraft(signals, [signals, message('b', { name: 'Speed copy' })]);
  assert.equal(copy.name, 'Speed copy 2');
  assert.equal('id' in copy, false);
  assert.deepEqual([copy.dbc_id, copy.signal_values, copy.period_ms], ['dbc', { Speed: 5 }, 100]);
  const long = message('c', { name: 'x'.repeat(128) });
  assert.equal(batch.duplicateDraft(long, [long]).name.length, 128);
});

test('a cycle time must be a whole number that the engine accepts', () => {
  for (const [text, value] of [['10', 10], [' 60000 ', 60000], ['9', null], ['60001', null], ['20.5', null], ['', null], ['fast', null]]) {
    assert.equal(batch.parsePeriodMs(text), value, text);
  }
});

const renderList = (state, changes = {}) => renderToStaticMarkup(React.createElement(TxMessageList, {
  ...state, unsavedJobs: [], dbcDetails: {}, outcomes: {}, notice: null, selected: new Set(), editingId: null,
  starting: false, stopping: false, busyId: null, ...changes,
}));

test('an empty list shows the three steps and a button for the first one', () => {
  const html = renderList(snapshot([]));
  assert.equal(html.match(/<li>/g).length, 3);
  assert.match(html, /id="btn-tx-add-first"/);
  assert.doesNotMatch(html, /<table/);
});

test('the list says what a start will do and shows an error on the collapsed row', () => {
  const state = snapshot([message('a'), message('b', { periodic: false })]);
  const html = renderList(state, {
    selected: new Set(['a', 'b']),
    jobs: [jobFor(state.definitions[0])],
    outcomes: { b: { sentCount: 0, attemptCount: 1, failedCount: 1, lastError: 'queue is full' } },
  });
  for (const text of ['starts 1 cyclic, sends 1 once', 'Start selected (2)', 'Stop all (1)', 'queue is full', 'aria-label="Stop a"', 'aria-label="Send b once"']) {
    assert.ok(html.includes(text), text);
  }
  assert.doesNotMatch(html, /tx-detail-row/);
  assert.match(renderList(state), /id="btn-tx-start-selected"[^>]*aria-disabled="true"/, 'nothing is selected by default');
});

test('the confirmation lists every message with its connection and what is left out', () => {
  const state = snapshot([message('a', { channel: 'CAN2', period_ms: 50 }), message('b', { periodic: false }), message('c')]);
  const plan = batch.planStart(['a', 'b', 'c'], { ...state, jobs: [jobFor(state.definitions[2])] });
  const html = renderToStaticMarkup(React.createElement(TxConfirmDialog, { plan, onConfirm() {}, onCancel() {} }));
  for (const text of ['pcan:PCAN_USBBUS1', '500 kbit/s', '0x161', '11 22', 'every 50 ms', 'once', 'c (already running)', 'Confirm and start 2 messages']) {
    assert.ok(html.includes(text), text);
  }
});
