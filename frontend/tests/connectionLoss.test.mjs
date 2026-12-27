import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTsModule } from './loadTsModule.mjs';

const { connectionLosses } = await loadTsModule('src/components/ConnectionLossDialog.tsx');
const snapshot = (first, second = 'connected', running = true, wsConnected = true) => ({
  wsConnected,
  status: { running, channels: { CAN1: { status: first }, CAN2: { status: second } } },
});
const silent = { engine: false, channels: [] };
const live = snapshot('connected');
const stopped = snapshot('disconnected', 'disconnected', false);

test('initial errors, bus warnings and intentional stops are silent', () => {
  assert.deepEqual(connectionLosses(stopped, snapshot('error')), silent);
  assert.deepEqual(connectionLosses(live, stopped), silent);
  const warning = snapshot('connected');
  warning.status.channels.CAN1.bus_warning = 'BUSHEAVY';
  assert.deepEqual(connectionLosses(live, warning), silent);
});

test('channel loss fires once until reconnection, including when error changes to disconnected', () => {
  const failed = snapshot('error');
  const offline = snapshot('disconnected');
  const loss = { engine: false, channels: ['CAN1'] };
  assert.deepEqual(connectionLosses(live, failed), loss);
  assert.deepEqual(connectionLosses(failed, failed), silent);
  assert.deepEqual(connectionLosses(failed, offline), silent);
  assert.deepEqual(connectionLosses(offline, live), silent);
  assert.deepEqual(connectionLosses(live, offline), loss);
});

test('simultaneous losses are grouped and failed stream retries stay silent', () => {
  const down = snapshot('error', 'disconnected', true, false);
  assert.deepEqual(connectionLosses(live, down), { engine: true, channels: ['CAN1', 'CAN2'] });
  assert.deepEqual(connectionLosses(down, down), silent);
  assert.deepEqual(connectionLosses(down, live), silent);
  assert.deepEqual(connectionLosses(live, { ...live, wsConnected: false }), { engine: true, channels: [] });
});
