import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTsModule } from './loadTsModule.mjs';

const { encodeMappings, restoreMappings, savedVersions, saveVersion, readVersion } =
  await loadTsModule('src/components/vssStorage.ts');
const row = { dbc_message: 'CCVS1', dbc_signal: 'WheelBasedVehicleSpeed', source_unit: 'km/h', vss_path: 'Vehicle.Speed' };
const sources = [{ message: row.dbc_message, signal: row.dbc_signal, unit: row.source_unit }];
const targets = [{ path: row.vss_path, type: 'sensor', unit: 'km/h', datatype: 'float' }];

test('JSON export and local copies round-trip without replacing previous or unrelated data', () => {
  const storage = {
    other: 'untouched',
    getItem(key) { return this[key] ?? null; },
    setItem(key, value) { this[key] = value; },
  };
  const text = encodeMappings([row]);
  saveVersion(storage, text, 'a');
  saveVersion(storage, text, 'b');
  assert.throws(() => saveVersion(storage, 'replacement', 'a'), /exists/);
  assert.deepEqual(savedVersions(storage), ['b', 'a']);
  assert.equal(storage.other, 'untouched');
  const restored = restoreMappings(readVersion(storage, 'a'), sources, targets, []);
  assert.deepEqual(restored, [row]);
  assert.equal(encodeMappings(restored), text);
});

test('conflicting, malformed or stale copies leave the current workspace intact', () => {
  const current = [{ ...row }];
  for (const text of ['{', '{}', encodeMappings([row]), encodeMappings([{}])])
    assert.throws(() => restoreMappings(text, sources, targets, current));
  assert.deepEqual(current, [row]);
  assert.throws(() => restoreMappings(encodeMappings([row]), [], targets, []), /missing/);
});
