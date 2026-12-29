import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

const { VssResults } = await loadTsModule('src/components/VssSignalTree.tsx');
const speed = (parent, unit, description) => ({
  name: 'Speed', path: parent + '.Speed', type: 'sensor', datatype: 'float',
  description, unit, children: [],
});
const branch = (path, children) => ({
  path, name: path.split('.').at(-1), type: 'branch', children,
  datatype: null, unit: null, description: '',
});
const engine = 'Vehicle.Powertrain.CombustionEngine';
const sample = {
  loaded: true, version: 'v6.1', signal_count: 2,
  roots: [branch('Vehicle', [
    speed('Vehicle', 'km/h', 'Vehicle speed.'),
    branch('Vehicle.Powertrain', [branch(engine, [
      speed(engine, 'rpm', 'Engine speed measured as rotations per minute.'),
    ])]),
  ])],
};
const render = (query = '', model = sample) =>
  renderToStaticMarkup(React.createElement(VssResults, { model, query }));

test('VSS distinguishes no model and a loaded model without signals', () => {
  const empty = { loaded: false, version: null, signal_count: 0, roots: [] };
  assert.match(render('', empty), /No local VSS model loaded/);
  assert.match(render('', { ...empty, loaded: true }), /contains no signals/);
});

test('VSS keeps both Speed paths and units in a read-only hierarchy', () => {
  const html = render('  ');
  assert.match(html, /Vehicle\.Speed.*km\/h/);
  assert.match(html, /Powertrain<.*CombustionEngine<.*CombustionEngine\.Speed.*rpm/);
  assert.doesNotMatch(html, /<button|<input/);
});

test('VSS matches paths, units and descriptions, retaining only relevant ancestors', () => {
  for (const query of [' powerTRAIN ', 'RPM', 'rotations per minute']) {
    assert.match(render(query), /Powertrain<.*CombustionEngine\.Speed/);
    assert.doesNotMatch(render(query), /Vehicle\.Speed/);
  }
  assert.doesNotMatch(render('km/h'), /Powertrain/);
  assert.match(render('Speed'), /Vehicle\.Speed.*CombustionEngine\.Speed/);
});

test('VSS reports no results and clearing restores the tree', () => {
  assert.match(render('unmatched'), /No matching signals/);
  assert.match(render(), /Vehicle\.Speed.*CombustionEngine\.Speed/);
});
