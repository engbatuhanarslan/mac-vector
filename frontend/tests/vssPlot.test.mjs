import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTsModule } from './loadTsModule.mjs';

const { vssPlot, appendMappedFrame } = await loadTsModule('src/components/vssPlot.ts');
const row = { dbc_message: 'CCVS1', dbc_signal: 'WheelBasedVehicleSpeed', source_unit: 'km/h', vss_path: 'Vehicle.Speed' };
const node = { path: row.vss_path, datatype: 'float', unit: 'km/h' };
const frame = { channel: 'CAN2', message_name: row.dbc_message, rel_time: 1.5,
  signals: { WheelBasedVehicleSpeed: { value: 88.5, unit: 'km/h' } } };

test('virtual CCVS1 input produces a channel-specific Graphics series with VSS label and units', () => {
  const plot = vssPlot('CAN2', row, node);
  const buffers = new Map();
  assert.equal(plot.label, 'CAN2 · Vehicle.Speed');
  assert.equal(plot.unit, 'km/h');
  appendMappedFrame(plot, frame, buffers, 2);
  for (const patch of [{ is_remote: true }, { is_error: true }, { channel: 'CAN1' },
    { signals: { WheelBasedVehicleSpeed: { value: 1, unit: 'mph' } } }])
    appendMappedFrame(plot, { ...frame, ...patch }, buffers, 2);
  assert.deepEqual(buffers.get(plot.key), [{ t: 1.5, v: 88.5 }]);
  for (const rel_time of [2, 3]) appendMappedFrame(plot, { ...frame, rel_time }, buffers, 2);
  assert.deepEqual(buffers.get(plot.key).map(p => p.t), [2, 3]);
});

test('converted plot units, limits and invalid samples', () => {
  const speed = vssPlot('CAN1', { ...row, source_unit: 'm/s' }, { ...node, max: 100 });
  assert.deepEqual(speed.convert({ t: 0, v: 25 }), [{ t: 0, v: 90 }]);
  assert.deepEqual(speed.convert({ t: 0, v: 30 }), []);
  const rpm = vssPlot('CAN1', { ...row, source_unit: 'Hz' }, { ...node, unit: 'rpm' });
  assert.deepEqual(rpm.convert({ t: 0, v: 25 }), [{ t: 0, v: 1500 }]);
  for (const v of [-1, NaN, Infinity]) assert.deepEqual(rpm.convert({ t: 0, v }), []);
});

function checkRpmSeries(message, signal, values, expected) {
  const path = 'Vehicle.Powertrain.CombustionEngine.Speed';
  const plot = vssPlot('CAN2',
    { dbc_message: message, dbc_signal: signal, source_unit: 'rpm', vss_path: path },
    { path, datatype: 'float', unit: 'rpm' });
  const samples = values.map((v, t) => ({ t, v }));
  assert.deepEqual(samples.flatMap(plot.convert), expected, 'historical data');

  const buffers = new Map();
  for (const { t, v } of samples) {
    appendMappedFrame(plot, {
      channel: 'CAN2', message_name: message, rel_time: t,
      signals: { [signal]: { value: v, unit: 'rpm' } },
    }, buffers, 100);
  }
  assert.deepEqual(buffers.get(plot.key), expected, 'live data');
}

test('EEC1 keeps the last valid SPN 190 value, skips reserved bands and resumes', () => {
  checkRpmSeries('EEC1', 'EngineSpeed', [8031.875, 8032, 8128, 8160, 8191.875, 1850],
    [{ t: 0, v: 8031.875 }, { t: 5, v: 1850 }]);
});

test('non-J1939 motor speed has no SPN 190 cap on the same VSS target', () => {
  checkRpmSeries('Inverter_Status', 'MotorRPM', [8032, 8128, 12000],
    [{ t: 0, v: 8032 }, { t: 1, v: 8128 }, { t: 2, v: 12000 }]);
});
