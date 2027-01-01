import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadTsModule } from './loadTsModule.mjs';

const { J1939DiagnosticsPanel } = await loadTsModule('src/components/J1939DiagnosticsPanel.tsx');
const { TrafficAnalysisPanel } = await loadTsModule('src/components/TrafficAnalysisPanel.tsx');
const utils = await loadTsModule('src/utils/j1939Diagnostics.ts');
const { describeLogAnalysisError } = await loadTsModule('src/utils/logAnalysisError.ts');

// Synthetic data. NAME bits follow backend/tests/test_j1939_diagnostics.py.
const FILE = { filename: 'synthetic.asc', format: 'asc', size_bytes: 1, modified_at: 1 };
const T0 = 1_700_000_000;
const NAME_HEX = '0xA6543C9D54A12345';
const FIELDS = {
  identity_number: 74565, manufacturer_code: 677, ecu_instance: 5, function_instance: 19, function: 60,
  reserved: 0, vehicle_system: 42, vehicle_system_instance: 6, industry_group: 2, arbitrary_address_capable: true,
};
const NAME = { name_hex: NAME_HEX, raw_hex: '4523A1549D3C54A6', ...FIELDS };
const LAMPS = {
  protect: 'off', amber_warning: 'on', red_stop: 'off', malfunction_indicator: 'not_available',
  protect_flash: 'not_available', amber_warning_flash: 'slow', red_stop_flash: 'not_available',
  malfunction_indicator_flash: 'not_available',
};

const unit = (over = {}) => ({
  channel: 'CAN1', source_address: 0, sa_hex: '0x00', first_seen: T0, last_seen: T0 + 9, first_rel_s: 0,
  last_rel_s: 9, frame_count: 90, dm1_seen: true, dm1_count: 9, valid_dm1_count: 9, dm2_seen: false,
  dm2_count: 0, valid_dm2_count: 0, active_fault_count: 0, cleared_fault_count: 0,
  previously_active_fault_count: 0, incomplete_transfers: 0, malformed_messages: 0, identity_known: true,
  cannot_claim: false, has_address_conflict: false, current_name: NAME,
  name_history: [{ name_hex: NAME_HEX, raw_hex: NAME.raw_hex, first_seen: T0, last_seen: T0, first_rel_s: 0, last_rel_s: 0, claim_count: 1, cannot_claim: false, fields: FIELDS }],
  ...over,
});
const fault = (over = {}) => ({
  channel: 'CAN1', source_address: 0, sa_hex: '0x00', dm_type: 'DM1', spn: 100, spn_name: null,
  spn_ambiguous: false, conversion_method: 0, fmi: 3, raw_dtc_hex: '64000301', first_seen: T0 + 2,
  last_seen: T0 + 5, first_rel_s: 2, last_rel_s: 5, message_count: 4, occurrence_count: 1,
  occurrence_changes: [], state: 'last_seen', cleared_at: null, cleared_rel_s: null, lamps: LAMPS,
  first_seen_name: NAME, device_name_hex: NAME_HEX, ...over,
});
const result = ({ summary = {}, units = [unit()], faults = [], timeline = [], malformed = [] } = {}) => ({
  summary: {
    filename: FILE.filename, channel_filter: null, duration_s: 10, first_timestamp: T0, last_timestamp: T0 + 10,
    total_frames: 100, j1939_frames: 90, ignored_standard_frames: 10, error_frames: 0, remote_frames: 0,
    control_unit_count: units.length, dm1_message_count: 9, valid_dm1_message_count: 9, dm2_message_count: 0,
    valid_dm2_message_count: 0, acl_message_count: 1, fault_count: faults.length, incomplete_transfer_count: 0,
    malformed_message_count: malformed.length, channels_seen: ['CAN1'], truncated: false, frame_limit_reached: false, truncation_reason: null,
    ...summary,
  },
  control_units: units, faults, timeline, malformed_messages: malformed,
});
const render = (props) =>
  renderToStaticMarkup(
    React.createElement(J1939DiagnosticsPanel, { initialFiles: [FILE], onOpenMoment: () => {}, ...props })
  );
const notice = (r) => {
  const list = utils.buildJ1939Notices(r);
  assert.equal(list.length, 1);
  return list[0];
};
const ids = (r) => utils.buildJ1939Notices(r).map((n) => n.id);

test('state: no recording', () => {
  const html = render({ initialFiles: [] });
  assert.match(html, /id="j1939-empty-logs"/);
  assert.match(html, /id="btn-run-j1939-analysis"[^>]*disabled/);
  assert.doesNotMatch(render({}), /id="j1939-empty-logs"/);
});

test('state: no frames and no J1939 traffic are separate and show no fault numbers', () => {
  const empty = render({ initialResult: result({ summary: { total_frames: 0, j1939_frames: 0 }, units: [] }) });
  assert.match(empty, /id="j1939-no-frames"/);
  const html = render({ initialResult: result({ summary: { j1939_frames: 0, dm1_message_count: 0 }, units: [] }) });
  assert.match(html, /id="j1939-no-j1939"/);
  assert.match(html, /No J1939 traffic/);
  assert.doesNotMatch(html, /pulse-kpi-grid|id="j1939-no-dm1"|id="j1939-no-faults"/);
});

test('state: control units without faults', () => {
  const html = render({ initialResult: result() });
  assert.match(html, /id="j1939-no-faults"/);
  assert.match(html, /None reported/);
  assert.doesNotMatch(html, /id="j1939-no-dm1"|No DM1 seen/);
});

test('state: no DM1 seen never reads as "no faults"', () => {
  const r = result({
    summary: { dm1_message_count: 0, valid_dm1_message_count: 0, incomplete_transfer_count: 1 },
    units: [unit({ dm1_seen: false, dm1_count: 0, valid_dm1_count: 0, incomplete_transfers: 1 })],
  });
  const html = render({ initialResult: r });
  assert.match(html, /id="j1939-no-dm1"/);
  assert.match(html, /Whether there were active faults is unknown/);
  assert.match(html, /multi-packet message is incomplete \(CAN1 0x00\)\. If it was a DM1, a fault may be missing/);
  assert.match(html, />No DM1 seen</);
  assert.match(html, /DM1 Faults<\/span><div class="pulse-kpi-value-row"><span class="pulse-kpi-value">—</);
  assert.doesNotMatch(html, /id="j1939-no-faults"|No active faults|None reported/);
});

test('state: a unit without DM1 stays unknown next to a unit that reports none', () => {
  const quiet = unit({ source_address: 1, sa_hex: '0x01', dm1_seen: false, dm1_count: 0, valid_dm1_count: 0 });
  const notices = utils.buildJ1939Notices(result({ units: [unit(), quiet] }));
  assert.deepEqual(notices.map((n) => [n.id, n.tone]), [['no-faults', 'warn']]);
  assert.match(notices[0].detail, /No DM1 was seen from 1 control unit\. Whether it had active faults is unknown/);
  assert.deepEqual(ids(result({ units: [unit(), quiet], faults: [fault()] })), ['some-without-dm1']);
});

test('state: DM1 that cannot be read is not "no faults"', () => {
  const r = result({
    summary: { valid_dm1_message_count: 0 },
    units: [unit({ valid_dm1_count: 0, malformed_messages: 9 })],
    malformed: [{ message_type: 'DM1', reason: 'Payload too short.' }],
  });
  assert.deepEqual(ids(r), ['dm1-unreadable']);
  const html = render({ initialResult: r });
  assert.match(html, /First reason: Payload too short\./);
  assert.match(html, /DM1 not readable/);
});

const UNREADABLE = { source_address: 0x20, sa_hex: '0x20', dm1_count: 1, valid_dm1_count: 0, malformed_messages: 1 };

test('an unreadable unit is named next to a unit that reports no faults', () => {
  const n = notice(result({ units: [unit(), unit(UNREADABLE)] }));
  assert.deepEqual([n.id, n.tone], ['no-faults', 'warn']);
  assert.match(n.title, /that could be read/);
  assert.match(n.detail, /1 control unit sent only unreadable DM1 \(CAN1 0x20\)\. Whether it had active faults is unknown/);
});

test('a unit with a lost transfer is named, and the lost message is not called a DM1', () => {
  const n = notice(result({ summary: { incomplete_transfer_count: 1 }, units: [unit({ incomplete_transfers: 1 })] }));
  assert.deepEqual([n.id, n.tone], ['no-faults', 'warn']);
  assert.match(n.detail, /1 multi-packet message is incomplete \(CAN1 0x00\)\. If it was a DM1, a fault may be missing/);
  assert.doesNotMatch(n.title + n.detail, /lost DM1|incomplete DM1/);
});

test('unreadable, lost and missing DM1 are also reported when another unit has faults', () => {
  const faulty = unit({ active_fault_count: 1 });
  const silent = unit({ source_address: 3, sa_hex: '0x03', dm1_seen: false, dm1_count: 0, valid_dm1_count: 0 });
  const lost = unit({ source_address: 0x10, sa_hex: '0x10', incomplete_transfers: 2 });
  const n = notice(result({ units: [faulty, unit(UNREADABLE), lost, silent], faults: [fault()] }));
  assert.deepEqual([n.id, n.tone], ['faults-may-be-missing', 'warn']);
  assert.match(n.detail, /only unreadable DM1 \(CAN1 0x20\)/);
  assert.match(n.detail, /2 multi-packet messages are incomplete \(CAN1 0x10\)\. If one of them was a DM1/);
  assert.match(n.detail, /No DM1 was seen from 1 control unit/);
  assert.deepEqual(ids(result({ units: [faulty], faults: [fault()] })), []);
});

test('a unit with readable and unreadable DM1 is not called silent or fully unknown', () => {
  const n = notice(result({ units: [unit({ dm1_count: 9, valid_dm1_count: 7 })] }));
  assert.match(n.detail, /2 DM1 messages could not be read completely \(CAN1 0x00\), so a fault may be missing/);
  // Trailing bytes make a DM1 malformed, but its first faults are still listed.
  const damaged = notice(result({
    units: [unit(), unit({ ...UNREADABLE, active_fault_count: 1 })], faults: [fault({ source_address: 0x20, sa_hex: '0x20' })],
  }));
  assert.match(damaged.detail, /1 DM1 message could not be read completely \(CAN1 0x20\)/);
  assert.doesNotMatch(damaged.detail, /only unreadable|unknown/);
});

test('when no DM1 is readable, units without DM1 and lost transfers are still mentioned', () => {
  const silent = unit({ source_address: 3, sa_hex: '0x03', dm1_seen: false, dm1_count: 0, valid_dm1_count: 0, incomplete_transfers: 1 });
  const n = notice(result({
    summary: { dm1_message_count: 1, valid_dm1_message_count: 0 }, units: [unit(UNREADABLE), silent],
  }));
  assert.equal(n.id, 'dm1-unreadable');
  assert.match(n.detail, /^The only DM1 message in “synthetic\.asc” has a wrong format/);
  assert.match(n.detail, /No DM1 was seen from 1 control unit.*1 multi-packet message is incomplete \(CAN1 0x03\)/);
});

test('DM2 faults are unknown without a valid DM2', () => {
  const cell = (over) =>
    render({ initialResult: result({ units: [unit({ dm2_seen: true, dm2_count: 1, ...over })] }) })
      .match(/None reported<\/td><td class="num">([^<]*)</)[1];
  assert.equal(cell({ valid_dm2_count: 0 }), '—');
  assert.equal(cell({ valid_dm2_count: 1 }), '0');
  assert.equal(cell({ valid_dm2_count: 1, previously_active_fault_count: 2 }), '2');
  assert.equal(cell({ valid_dm2_count: 0, previously_active_fault_count: 1 }), 'at least 1');
});

test('a fault after the address was released does not read as "never claimed"', () => {
  const released = unit({ current_name: null });
  const identity = utils.describeFaultIdentity(fault({ first_seen_name: null, device_name_hex: null }), [released]);
  assert.deepEqual(identity, {
    label: 'Identity unknown', known: false, detail: 'No valid address claim in this log at the time of this fault',
  });
});

test('state: unknown identity, and an identity that was claimed only later', () => {
  const nameless = unit({ identity_known: false, current_name: null, name_history: [] });
  const html = render({
    initialResult: result({ units: [nameless], faults: [fault({ first_seen_name: null, device_name_hex: null })] }),
  });
  assert.equal(html.match(/>Identity unknown</g).length, 2);
  assert.doesNotMatch(html, /Mfr/);

  const late = utils.describeFaultIdentity(fault({ first_seen_name: null }), [unit()]);
  assert.equal(late.label, NAME_HEX);
  assert.match(late.detail, /Mfr 677 · Function 60 · Identity 74565 · claimed after the fault appeared/);
  assert.equal(utils.describeUnitIdentity(unit({ current_name: null })).label, 'No current holder');
});

test('state: truncated result says why, also when no fault was found', () => {
  const html = render({
    initialResult: result({ summary: { truncated: true, frame_limit_reached: true, truncation_reason: 'Scan limited to 500000 CAN frames.' } }),
  });
  assert.match(html, /id="j1939-truncation-banner"/);
  assert.match(html, /Scan limited to 500000 CAN frames\./);
  assert.match(html, /empty fault list in the part of “synthetic\.asc” that was read/);
});

test('a fault whose DM1 stopped is "last seen at", only a proven one is "cleared"', () => {
  const open = render({ initialResult: result({ faults: [fault()] }) });
  assert.match(open, /Last seen at/);
  assert.doesNotMatch(open, /Cleared at/);
  assert.deepEqual(utils.describeFaultState(fault({ state: 'cleared', cleared_at: T0 + 6, cleared_rel_s: 6 })), {
    label: 'Cleared at',
    timeS: 6,
  });
  assert.match(utils.describeFaultState(fault({ state: 'snapshot' })).label, /^Previously active/);
});

test('conversion method 1 shows no SPN, even if a number or name arrives', () => {
  const html = render({
    initialResult: result({
      faults: [fault({ conversion_method: 1, spn_ambiguous: true, spn: 7777, spn_name: 'WrongName', raw_dtc_hex: '611E0381' })],
    }),
  });
  assert.match(html, /SPN unknown · FMI 3/);
  assert.match(html, /Conversion method 1, raw 611E0381/);
  assert.doesNotMatch(html, /7777|WrongName/);
});

test('a fault links its unit, identity and moment; times stay plain text without navigation', () => {
  const props = { initialResult: result({ faults: [fault({ occurrence_count: null })] }) };
  const html = render(props);
  assert.match(html, /Open first occurrence of SPN 100 · FMI 3 from 0x00 on CAN1 in Recording Review/);
  assert.match(html, /Mfr 677/);
  assert.match(html, /Amber warning \(slow flash\)/);
  assert.match(html, /<td class="num">—<\/td><td>Amber/);
  assert.doesNotMatch(render({ ...props, onOpenMoment: undefined }), /j1939-moment/);
});

test('lamps without a value are not shown as off', () => {
  const all = (v) => ({ ...LAMPS, protect: v, amber_warning: v, red_stop: v, malfunction_indicator: v });
  assert.equal(utils.describeLamps(all('off')), 'All off');
  assert.equal(utils.describeLamps(all('not_available')), '—');
  assert.equal(utils.describeLamps({ ...all('off'), protect: 'reserved' }), 'None on, 1 not reported');
});

test('timeline events, lanes and the channel filter note', () => {
  const base = { channel: 'CAN1', source_address: 0, sa_hex: '0x00', end_time: null, end_rel_s: null };
  const timeline = [
    { ...base, kind: 'address_claimed', state: 'claimed', start_time: T0, start_rel_s: 0, last_seen: T0, last_seen_rel_s: 0, name_hex: NAME_HEX, previous_source_address: null },
    { ...base, kind: 'fault_interval', state: 'cleared', start_time: T0 + 2, start_rel_s: 2, end_time: T0 + 6, end_rel_s: 6, last_seen: T0 + 5, last_seen_rel_s: 5, dm_type: 'DM1', spn: 100, spn_name: null, spn_ambiguous: false, fmi: 3, raw_dtc_hex: '', message_count: 1, occurrence_count: 1, first_seen_name_hex: null },
    { ...base, kind: 'address_changed', state: 'changed', source_address: 10, sa_hex: '0x0A', start_time: T0 + 8, start_rel_s: 8, last_seen: T0 + 8, last_seen_rel_s: 8, name_hex: NAME_HEX, previous_source_address: 0 },
  ];
  const lanes = utils.buildTimelineLanes(timeline, 10);
  assert.deepEqual(lanes.map((l) => l.label), ['CAN1 0x00', 'CAN1 0x0A']);
  assert.deepEqual(lanes[0].marks[1], { type: 'cleared', leftPct: 20, widthPct: 40 });
  assert.equal(utils.buildTimelineLanes(timeline, 0)[0].marks[1].leftPct, 0);

  const html = render({ initialResult: result({ timeline, summary: { channel_filter: 'CAN1' } }) });
  assert.match(html, /Cleared at 6\.000 s/);
  assert.match(html, /moved from 0x00/);
  assert.match(html, /id="j1939-time-note"/);
});

test('the analysis is still there after a visit to another tab', async () => {
  const { BusStatistics, createBusStatisticsMemory } = await loadTsModule('src/components/BusStatistics.tsx');
  const props = { channels: {}, status: { running: false, channels: {} }, snapshot: { messages: [], errors: [] }, error: '' };
  const memory = { ...createBusStatisticsMemory(), tab: 'j1939' };
  memory.j1939.update({ file: FILE.filename });
  await memory.j1939.run(async () => result({ faults: [fault()] }));
  const html = renderToStaticMarkup(React.createElement(BusStatistics, { ...props, memory }));
  assert.match(html, /id="tab-stats-j1939"[^>]*aria-selected="true"/);
  assert.match(html, /SPN 100 · FMI 3/);
  assert.match(renderToStaticMarkup(React.createElement(BusStatistics, props)), /id="tab-stats-live"[^>]*aria-selected="true"/);
});

// The same damaged BLF fails differently in the two log readers of the backend.
const DAMAGED = [
  { name: 'HTTP 500, plain text (Python reader)', init: [`Internal Server Error`, { status: 500, statusText: 'Internal Server Error' }], detail: /HTTP 500/ },
  { name: 'HTTP 400, parser text (Rust reader)', init: [JSON.stringify({ detail: 'failed to fill whole buffer' }), { status: 400 }], detail: /failed to fill whole buffer/ },
];
for (const { name, init, detail } of DAMAGED) {
  test(`damaged BLF is readable in both panels: ${name}`, async () => {
    const { api } = await loadTsModule('src/api/client.ts');
    const realFetch = globalThis.fetch;
    globalThis.window ??= { macvectorDesktop: { apiBaseUrl: 'http://127.0.0.1:9' } };
    globalThis.fetch = async () => new Response(...init);
    try {
      for (const [call, Panel, id] of [
        [() => api.analyzeJ1939Log({ filename: 'bad.blf' }), J1939DiagnosticsPanel, 'j1939-error-banner'],
        [() => api.analyzeTrafficLog({ filename: 'bad.blf' }), TrafficAnalysisPanel, 'traffic-error-banner'],
      ]) {
        const err = await call().then(() => assert.fail('must reject'), (e) => e);
        const html = renderToStaticMarkup(
          React.createElement(Panel, { initialFiles: [FILE], initialError: describeLogAnalysisError(err, 'bad.blf') })
        );
        assert.match(html, new RegExp(`id="${id}" role="alert"`));
        assert.match(html, /Could not analyze “bad\.blf”\./);
        assert.match(html, /probably damaged or cut off/);
        assert.match(html, detail);
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  });
}

test('clear backend messages and other failures are not blamed on a damaged file', () => {
  const info = (message, status) => describeLogAnalysisError(Object.assign(new Error(message), { status }), 'a.blf');
  const limit = info("Recording 'a.blf' exceeds the 512 MiB J1939 analysis limit.", 400);
  assert.match(limit.hint, /512 MiB/);
  assert.doesNotMatch(limit.hint, /damaged/);
  assert.match(info('Recording not found', 404).hint, /no longer exists/);
  const offline = describeLogAnalysisError(new TypeError('Failed to fetch'), 'a.blf');
  assert.match(offline.hint, /did not answer/);
});
