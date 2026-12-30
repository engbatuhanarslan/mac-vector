import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

const {
  SignalDiscoveryPanel,
  buildCandidateDraft,
  buildDiscoveryContextKey,
  isDiscoveryResultStale,
  pickDefaultDiscoveryChannel,
} = await loadTsModule('src/components/SignalDiscoveryPanel.tsx');

const sampleChannels = [
  {
    id: 'CAN1',
    enabled: true,
    interface: 'virtual',
    hardware_channel: 'vcan_bus_1',
    bitrate: 500000,
    fd: false,
    data_bitrate: 2000000,
    protocol_hint: 'can',
    dbc_ids: ['dbc_ev'],
    simulator_profile: 'ev_powertrain',
  },
  {
    id: 'CAN2',
    enabled: true,
    interface: 'virtual',
    hardware_channel: 'vcan_j1939',
    bitrate: 250000,
    fd: false,
    data_bitrate: 2000000,
    protocol_hint: 'j1939',
    dbc_ids: ['dbc_j1939'],
    simulator_profile: 'j1939_fleet',
  },
];

const sampleCandidate = {
  id: 'cand_b48_l8',
  suggested_name: 'Discovered_B48_L8',
  start_bit: 48,
  length: 8,
  end_bit: 55,
  byte_span: [6],
  spans_multiple_bytes: false,
  sample_count: 24,
  transition_count: 19,
  unique_value_count: 16,
  min_raw_le: 0,
  max_raw_le: 240,
  changing_bit_indices: [48, 49, 50, 51, 52, 53, 54, 55],
  evidence_summary:
    'Bits 48..55 (Byte 6) changed 19 time(s) across 24 RX frames (16 distinct pattern(s); raw unsigned 0..240). Semantics, signedness, scaling, and units are not inferred.',
  default_draft: {
    name: 'Discovered_B48_L8',
    start_bit: 48,
    length: 8,
    byte_order: 'little_endian',
    value_type: 'unsigned',
    scale: 1,
    offset: 0,
    minimum: null,
    maximum: null,
    unit: '',
    receivers: [],
    is_multiplexer: false,
    multiplexer_ids: null,
    multiplexer_signal: null,
    spn: null,
    choices: null,
    comment: '',
  },
};

const sampleResult = {
  dbc_id: 'dbc_ev',
  frame_id: 256,
  id_hex: '0x100',
  message_name: 'VCU_DriveCommand',
  channel: 'CAN1',
  is_extended: false,
  is_fd: false,
  expected_dlc: 8,
  status: 'ok',
  message: 'Found 1 changing unassigned bit range(s) across 24 valid RX frames on CAN1.',
  max_samples: 256,
  min_samples: 2,
  matched_rx_total: 24,
  sample_count: 24,
  excluded_counts: {
    tx: 2,
    wrong_format: 0,
    synthetic_or_invalid: 1,
    mismatched_length: 1,
  },
  total_bits: 64,
  covered_bit_count: 40,
  unassigned_bit_count: 24,
  changing_unassigned_bit_count: 8,
  is_multiplexed: false,
  warnings: [
    'Observed bit changes identify active unassigned bit ranges only; semantics, units, scaling, signedness, and endianness are not inferred.',
  ],
  candidates: [sampleCandidate],
};

test('pickDefaultDiscoveryChannel prefers bound channel and falls back cleanly', () => {
  assert.equal(pickDefaultDiscoveryChannel(sampleChannels, ['CAN2']), 'CAN2');
  assert.equal(pickDefaultDiscoveryChannel(sampleChannels, []), 'CAN1');
  assert.equal(pickDefaultDiscoveryChannel([], []), '');
});

test('stale result detection and context key invalidate on source or signal changes', () => {
  const sigA = [
    { name: 'GearSelector', start_bit: 0, length: 4, byte_order: 'little_endian', is_multiplexer: false, multiplexer_ids: null },
  ];
  const sigB = [
    ...sigA,
    { name: 'ObservedCounter', start_bit: 48, length: 8, byte_order: 'little_endian', is_multiplexer: false, multiplexer_ids: null },
  ];
  const keyBefore = buildDiscoveryContextKey('dbc_ev', 256, 'CAN1', sigA);
  const keyAfterApply = buildDiscoveryContextKey('dbc_ev', 256, 'CAN1', sigB);
  const keyOtherChannel = buildDiscoveryContextKey('dbc_ev', 256, 'CAN2', sigA);
  const keyOtherMsg = buildDiscoveryContextKey('dbc_ev', 512, 'CAN1', sigA);

  assert.notEqual(keyBefore, keyAfterApply);
  assert.notEqual(keyBefore, keyOtherChannel);
  assert.notEqual(keyBefore, keyOtherMsg);

  assert.equal(
    isDiscoveryResultStale(sampleResult, { dbcId: 'dbc_ev', frameId: 256, channel: 'CAN1' }),
    false
  );
  assert.equal(
    isDiscoveryResultStale(sampleResult, { dbcId: 'dbc_ev', frameId: 256, channel: 'CAN2' }),
    true
  );
  assert.equal(
    isDiscoveryResultStale(sampleResult, { dbcId: 'dbc_other', frameId: 256, channel: 'CAN1' }),
    true
  );
});

test('SignalDiscoveryPanel renders evidence and loads editable draft on deliberate review', () => {
  let reviewedDraft = null;
  const element = SignalDiscoveryPanel({
    channels: sampleChannels,
    selectedChannel: 'CAN1',
    onSelectChannel: () => {},
    messageName: 'VCU_DriveCommand',
    idHex: '0x100',
    loading: false,
    error: null,
    result: sampleResult,
    activeCandidateId: null,
    onScan: () => {},
    onClear: () => {},
    onReviewCandidate: (cand) => {
      reviewedDraft = buildCandidateDraft(cand);
    },
  });

  const html = renderToStaticMarkup(element);
  assert.match(html, /Samples: 24 \/ 256/);
  assert.match(html, /Excluded: 4/);
  assert.match(html, /Discovered_B48_L8/);
  assert.match(html, /Bits 48\.\.55/);
  assert.match(html, /not inferred/);
  assert.match(html, /Review in Editor/);
  assert.equal(reviewedDraft, null);

  function clickReview(node) {
    if (!React.isValidElement(node)) return;
    if (node.type === 'button' && node.props.id === 'btn-review-candidate-cand_b48_l8') {
      node.props.onClick();
      return;
    }
    React.Children.forEach(node.props.children, clickReview);
  }
  clickReview(element);

  assert.ok(reviewedDraft);
  assert.equal(reviewedDraft.name, 'Discovered_B48_L8');
  assert.equal(reviewedDraft.start_bit, 48);
  assert.equal(reviewedDraft.length, 8);
  assert.equal(reviewedDraft.unit, '');
  assert.equal(reviewedDraft.scale, 1);
  assert.equal(reviewedDraft.offset, 0);
  // Mutating the editable draft must not mutate the candidate fixture
  reviewedDraft.name = 'CustomReviewedName';
  assert.equal(sampleCandidate.default_draft.name, 'Discovered_B48_L8');
});

test('SignalDiscoveryPanel renders insufficient data and active candidate state cleanly', () => {
  const html = renderToStaticMarkup(
    React.createElement(SignalDiscoveryPanel, {
      channels: sampleChannels,
      selectedChannel: 'CAN1',
      onSelectChannel: () => {},
      messageName: 'VCU_DriveCommand',
      idHex: '0x100',
      loading: false,
      error: null,
      result: {
        ...sampleResult,
        status: 'insufficient_data',
        sample_count: 1,
        message: 'Observed 1 valid matching RX frame(s) on CAN1; at least 2 valid RX frames are required.',
        candidates: [],
      },
      activeCandidateId: null,
      onScan: () => {},
      onClear: () => {},
      onReviewCandidate: () => {},
    })
  );
  assert.match(html, /at least 2 valid RX frames are required/);
  assert.doesNotMatch(html, /Review in Editor/);

  const activeHtml = renderToStaticMarkup(
    React.createElement(SignalDiscoveryPanel, {
      channels: sampleChannels,
      selectedChannel: 'CAN1',
      onSelectChannel: () => {},
      messageName: 'VCU_DriveCommand',
      idHex: '0x100',
      loading: false,
      error: null,
      result: sampleResult,
      activeCandidateId: 'cand_b48_l8',
      onScan: () => {},
      onClear: () => {},
      onReviewCandidate: () => {},
    })
  );
  assert.match(activeHtml, /In Editor/);
});
