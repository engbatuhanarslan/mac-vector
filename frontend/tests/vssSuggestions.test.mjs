import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

const { draftMapping, SuggestionList } = await loadTsModule('src/components/VssSuggestions.tsx');
const { mappingError } = await loadTsModule('src/components/vssMapping.ts');
const sources = ['FL', 'FR'].map(key => ({ key, message: 'ABS_WheelSpeeds', signal: 'WheelSpeed' + key, unit: 'km/h' }));
const targets = [{ type: 'sensor', path: 'Vehicle.Speed', datatype: 'float', unit: 'km/h' }];
const suggestion = { ...draftMapping(sources, 'FL', 'Vehicle.Speed'), ambiguous: true, score: .75,
  unit_compatibility: 'exact', vss_unit: 'km/h', already_mapped: false };

test('suggestions stay pending and support manual override before Add mapping', () => {
  const mappings = [];
  let draft = null;
  const list = SuggestionList({ suggestions: [suggestion], sources, targets, mappings,
    onSelect: (key, path) => { draft = draftMapping(sources, key, path); } });
  const html = renderToStaticMarkup(list);
  assert.match(html, /Multiple candidates/);
  assert.match(html, /75% match/);
  assert.equal(draft, null);
  function clickSelect(element) {
    if (!React.isValidElement(element)) return;
    if (element.type === 'button') element.props.onClick();
    else React.Children.forEach(element.props.children, clickSelect);
  }
  clickSelect(list);
  assert.equal(draft.dbc_signal, 'WheelSpeedFL');
  assert.deepEqual(mappings, []);
  const manual = draftMapping(sources, 'FR', draft.vss_path);
  assert.equal(mappingError(manual, sources, targets, mappings), '');
  assert.equal(manual.dbc_signal, 'WheelSpeedFR');
  assert.equal(suggestion.dbc_signal, 'WheelSpeedFL');
  assert.match(renderToStaticMarkup(React.createElement(SuggestionList, {
    suggestions: [suggestion], sources, targets, mappings: [manual], onSelect: assert.fail,
  })), /disabled/);
});
