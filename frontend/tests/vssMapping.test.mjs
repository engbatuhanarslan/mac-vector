import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTsModule } from './loadTsModule.mjs';

const { mappingError, leaves, dbcSources } = await loadTsModule('src/components/vssMapping.ts');
const sources = dbcSources({ sample: { dbc_id: 'sample', messages: [
  { name: 'CCVS1', signals: [{ name: 'WheelBasedVehicleSpeed', unit: 'km/h' }] },
] } });
const targets = leaves([{ type: 'branch', path: 'Vehicle', children: [
  { type: 'sensor', path: 'Vehicle.Speed', datatype: 'float', unit: 'km/h' },
] }]);
const row = { dbc_message: 'CCVS1', dbc_signal: 'WheelBasedVehicleSpeed', source_unit: 'km/h', vss_path: 'Vehicle.Speed' };

test('manual mapping validates explicit source and leaf, rejecting stale, ambiguous and occupied selections', () => {
  assert.equal(mappingError(row, sources, targets, []), '');
  assert.match(mappingError(row, [], targets, []), /missing/);
  assert.match(mappingError(row, sources.concat(sources), targets, []), /Ambiguous/);
  assert.match(mappingError({ ...row, vss_path: 'Vehicle' }, sources, targets, []), /available/);
  assert.match(mappingError(row, sources, targets, [row]), /already/);
  assert.match(mappingError(row, sources, [{ ...targets[0], unit: 'rpm' }], []), /Incompatible/);
});
