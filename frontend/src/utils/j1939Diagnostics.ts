import type {
  J1939ControlUnit,
  J1939DiagnosticsResponse,
  J1939DiagnosticsSummary,
  J1939Fault,
  J1939LampName,
  J1939Lamps,
  J1939NameFields,
  J1939TimelineEvent,
} from '../types';
import {
  describeLostData,
  describeReadPart,
  describeReadScope,
  hasUnreadRest,
  isReadCompletely,
  type ReadLimits,
} from './logReadScope';
import { formatReviewTime } from './recordingReview';

export const formatJ1939Time = (relS: number | null | undefined): string => formatReviewTime(relS);

export function unitKey(item: { channel: string; source_address: number }): string {
  return `${item.channel}:${item.source_address}`;
}

type DtcFields = Pick<J1939Fault, 'spn' | 'spn_ambiguous' | 'fmi'> & { conversion_method?: number };

/**
 * Conversion method 1 covers several SPN layouts, so the log alone does not give the SPN.
 * Such a fault never shows a number that looks certain.
 */
export function isSpnUncertain(dtc: DtcFields): boolean {
  return dtc.spn === null || dtc.spn_ambiguous || dtc.conversion_method === 1;
}

export function formatDtc(dtc: DtcFields): string {
  return `${isSpnUncertain(dtc) ? 'SPN unknown' : `SPN ${dtc.spn}`} · FMI ${dtc.fmi}`;
}

/** A DBC signal name, or the raw bytes when the SPN is uncertain. */
export function describeDtc(
  dtc: DtcFields & Pick<J1939Fault, 'spn_name' | 'raw_dtc_hex'>
): string | null {
  if (isSpnUncertain(dtc)) return `Conversion method 1, raw ${dtc.raw_dtc_hex}`;
  return dtc.spn_name;
}

export interface J1939Notice {
  id:
    | 'no-frames'
    | 'no-j1939'
    | 'no-dm1'
    | 'dm1-unreadable'
    | 'no-faults'
    | 'some-without-dm1'
    | 'faults-may-be-missing';
  tone: 'warn' | 'info';
  title: string;
  detail: string;
}

export const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

const sentences = (...parts: string[]) => parts.filter(Boolean).join(' ');

function listUnits(units: readonly J1939ControlUnit[]): string {
  const names = units.slice(0, 4).map((u) => `${u.channel} ${u.sa_hex}`);
  if (units.length > names.length) names.push(`${units.length - names.length} more`);
  return names.join(', ');
}

/** Limits a statement to what was read, when the result does not cover the whole file. */
const inReadPart = (limits: ReadLimits): string => {
  const part = describeReadPart(limits);
  return part && ` in ${part}`;
};

const unknownFaults = (n: number) => `Whether ${n === 1 ? 'it' : 'they'} had active faults is unknown.`;

/** The units with a non-zero value, the sum, and the unit names for a sentence. */
function tally(units: readonly J1939ControlUnit[], value: (u: J1939ControlUnit) => number) {
  const hit = units.filter((u) => value(u) > 0);
  return { count: hit.reduce((sum, u) => sum + value(u), 0), names: listUnits(hit) };
}

/** Why the DM1 messages of the log may not show every fault. One sentence group for each reason. */
function describeDm1Gaps(units: readonly J1939ControlUnit[], summary: J1939DiagnosticsSummary) {
  const inPart = inReadPart(summary);
  const silent = units.filter((u) => !u.dm1_seen);
  const leftOut = units.filter((u) => u.dm1_faults_left_out);
  // A damaged DM1 can still show some faults, so its unit is not simply unknown.
  const hasDm1Data = (u: J1939ControlUnit) =>
    u.valid_dm1_count > 0 || u.active_fault_count > 0 || u.cleared_fault_count > 0 || u.dm1_faults_left_out;
  const unreadable = units.filter((u) => u.valid_dm1_count < u.dm1_count && !hasDm1Data(u));
  const partly = tally(units.filter(hasDm1Data), (u) => u.dm1_count - u.valid_dm1_count);
  const cut = tally(units, (u) => u.incomplete_transfers);
  const open = tally(units, (u) => u.transfers_open_at_frame_limit);
  const stray = tally(units, (u) => u.data_packets_without_transfer);
  // The log does not say that a lost message was a DM1.
  const ifDm1 = (n: number) => `If ${n === 1 ? 'it' : 'one of them'} was a DM1, a fault may be missing.`;
  return {
    silent: silent.length
      ? `No DM1 was seen from ${plural(silent.length, 'control unit')}${inPart}. ${unknownFaults(silent.length)}`
      : '',
    leftOut: leftOut.length
      ? `The fault limit was reached, so DM1 faults of ${plural(leftOut.length, 'control unit')} were left out ` +
        `(${listUnits(leftOut)}).`
      : '',
    unreadable: unreadable.length
      ? `${plural(unreadable.length, 'control unit')} sent only unreadable DM1${inPart} (${listUnits(unreadable)}). ` +
        unknownFaults(unreadable.length)
      : '',
    partly: partly.count
      ? `${plural(partly.count, 'DM1 message')} could not be read completely (${partly.names}), so a fault may be missing.`
      : '',
    lost: sentences(
      cut.count
        ? `${plural(cut.count, 'multi-packet message')} ${cut.count === 1 ? 'is' : 'are'} incomplete (${cut.names}). ` +
            ifDm1(cut.count)
        : '',
      open.count
        ? `${plural(open.count, 'multi-packet message')} ${open.count === 1 ? 'was' : 'were'} not finished when the ` +
            `reading stopped (${open.names}). ${ifDm1(open.count)}`
        : '',
      stray.count
        ? `${plural(stray.count, 'data packet')} ${stray.count === 1 ? 'belongs' : 'belong'} to no open multi-packet ` +
            `message (${stray.names}). What ${stray.count === 1 ? 'it contains' : 'they contain'} is unknown, ` +
            'so a fault may be missing.'
        : ''
    ),
  };
}

/** Says what the result does and does not prove about faults. */
export function buildJ1939Notices(result: J1939DiagnosticsResponse): J1939Notice[] {
  const { summary, control_units: units, faults } = result;
  const where = ` ${describeReadScope(summary)}`;
  const inPart = inReadPart(summary);
  const lostData = describeLostData(summary);

  if (summary.total_frames === 0) {
    return [{
      id: 'no-frames',
      tone: 'warn',
      title: `No CAN frames${inPart}.`,
      detail: sentences(`There are no CAN frames${where}.`, lostData),
    }];
  }
  if (summary.j1939_frames === 0) {
    // Remote frames can have a 29-bit ID. They carry no data, so the analysis skips them.
    const { ignored_standard_frames: read, remote_frames: remote, error_frames: errors } = summary;
    return [{
      id: 'no-j1939',
      tone: 'warn',
      title: `${remote ? 'No J1939 data frames' : 'No J1939 traffic'}${inPart}.`,
      detail: sentences(
        read
          ? `No data frame${where} uses a 29-bit J1939 ID (${plural(read, 'data frame')} read).`
          : `There are no data frames${where}.`,
        remote
          ? `${plural(remote, 'remote frame')} ${remote === 1 ? 'was' : 'were'} not analyzed, because remote frames carry no data.`
          : '',
        errors ? `${plural(errors, 'error frame')} ${errors === 1 ? 'was' : 'were'} skipped.` : '',
        'This says nothing about faults.',
        lostData
      ),
    }];
  }

  const gaps = describeDm1Gaps(units, summary);

  if (summary.dm1_message_count === 0) {
    return [{
      id: 'no-dm1',
      tone: 'warn',
      title: `No DM1 seen${inPart}.`,
      detail: sentences(
        `No active fault list (DM1) was seen from any control unit${where}.`,
        'Whether there were active faults is unknown.',
        gaps.lost,
        lostData
      ),
    }];
  }
  if (summary.valid_dm1_message_count === 0) {
    const count = summary.dm1_message_count;
    const reason = result.malformed_messages.find((m) => m.message_type === 'DM1')?.reason;
    return [{
      id: 'dm1-unreadable',
      tone: 'warn',
      title: `DM1 seen${inPart}, but not readable.`,
      detail: sentences(
        count === 1
          ? `The only DM1 message${where} has a wrong format, so the fault list is not reliable.`
          : `All ${plural(count, 'DM1 message')}${where} have a wrong format, so the fault list is not reliable.`,
        reason ? `First reason: ${reason}` : '',
        gaps.leftOut,
        gaps.silent,
        gaps.lost,
        lostData
      ),
    }];
  }

  const unread = sentences(gaps.leftOut, gaps.unreadable, gaps.partly, gaps.lost);
  const isReliable = isReadCompletely(summary) && !summary.reading.relative_times;
  const noneListed = !faults.some((f) => f.dm_type === 'DM1');
  if (noneListed && !gaps.leftOut) {
    const empty = units.filter((u) => u.valid_dm1_count > 0).length;
    return [{
      id: 'no-faults',
      tone: unread || gaps.silent || !isReliable ? 'warn' : 'info',
      title: `${unread ? 'No active faults in the readable DM1 messages' : 'No active faults reported'}${inPart}.`,
      detail: sentences(
        `${plural(empty, 'control unit')} sent DM1 with an empty fault list${where}.`,
        unread,
        gaps.silent,
        lostData
      ),
    }];
  }
  if (unread || lostData) {
    return [{
      id: 'faults-may-be-missing',
      tone: 'warn',
      title: noneListed ? 'DM1 faults were reported, but none is listed.' : 'The fault list may not be complete.',
      detail: sentences(unread, gaps.silent, lostData),
    }];
  }
  if (gaps.silent) {
    return [{
      id: 'some-without-dm1',
      tone: 'info',
      title: `DM1 was not seen from every control unit${inPart}.`,
      detail: gaps.silent,
    }];
  }
  return [];
}

/** The number of DM1 faults in the result, or null when a fault can be missing and none is listed. */
export function describeDm1Total({ summary, control_units: units, faults }: J1939DiagnosticsResponse): string | null {
  const count = faults.filter((f) => f.dm_type === 'DM1').length;
  const { leftOut, unreadable, partly, lost } = describeDm1Gaps(units, summary);
  const isComplete =
    summary.valid_dm1_message_count > 0 && isReadCompletely(summary) && !leftOut && !unreadable && !partly && !lost;
  if (isComplete) return count.toLocaleString('en-US');
  if (count > 0 || leftOut) return `at least ${Math.max(count, 1).toLocaleString('en-US')}`;
  return null;
}

/** A multi-packet message of this unit was lost. It can be a DM1 or a DM2, so a missing fault proves nothing. */
const hasLostMessages = (unit: J1939ControlUnit): boolean =>
  unit.incomplete_transfers + unit.transfers_open_at_frame_limit + unit.data_packets_without_transfer > 0;

/** What the DM1 messages of a unit show. Each text covers only what was read. */
export function describeUnitDm1(
  unit: J1939ControlUnit,
  limits: ReadLimits
): string {
  const part = describeReadPart(limits, 'the part read');
  if (!unit.dm1_seen) return part ? `No DM1 in ${part}` : 'No DM1 seen';
  const counts = [];
  if (unit.active_fault_count) counts.push(`${unit.active_fault_count} last seen`);
  if (unit.cleared_fault_count) counts.push(`${unit.cleared_fault_count} cleared`);
  if (counts.length) {
    const text = `${counts.join(' · ')}${part && ` in ${part}`}`;
    return unit.dm1_faults_left_out ? `${text} · list not complete` : text;
  }
  if (unit.dm1_faults_left_out) return 'Reported, not listed';
  if (unit.valid_dm1_count === 0) return part ? `No readable DM1 in ${part}` : 'DM1 not readable';
  if (unit.valid_dm1_count < unit.dm1_count || hasLostMessages(unit)) {
    return part ? `None in readable DM1 of ${part}` : 'None in readable DM1';
  }
  return part ? `None in ${part}` : 'None reported';
}

/** The count is exact only when the whole log and every DM2 were read, and no message or fault was lost. */
export function describeUnitDm2(
  unit: J1939ControlUnit,
  limits: ReadLimits
): string {
  const count = unit.previously_active_fault_count;
  if (unit.dm2_faults_left_out) return `at least ${Math.max(count, 1)}`;
  const allRead =
    isReadCompletely(limits) && unit.valid_dm2_count > 0 && unit.valid_dm2_count >= unit.dm2_count;
  if (allRead && !hasLostMessages(unit)) return String(count);
  return count > 0 ? `at least ${count}` : '—';
}

/**
 * Each listed fault and each accepted address claim has a timeline event. Only the timeline limit
 * removes events, so a unit with one of them and no event in the result lost its events to that limit.
 */
export function hasTimelineEvents(unit: J1939ControlUnit): boolean {
  return (
    unit.active_fault_count + unit.cleared_fault_count + unit.previously_active_fault_count > 0 ||
    unit.name_history.length > 0
  );
}

export function formatNameFields(name: J1939NameFields): string {
  return `Mfr ${name.manufacturer_code} · Function ${name.function} · Identity ${name.identity_number}`;
}

export interface J1939Identity {
  /** NAME as hex, or a text that says it is not known. */
  label: string;
  known: boolean;
  detail: string | null;
}

const describeUnreadableClaims = (unit: J1939ControlUnit | undefined): string | null =>
  unit && unit.unreadable_address_claims > 0
    ? `${plural(unit.unreadable_address_claims, 'address claim')} could not be read`
    : null;

const joinDetail = (...parts: (string | null)[]) => parts.filter(Boolean).join(' · ') || null;

const logPart = (limits: ReadLimits) => {
  const part = describeReadPart(limits, 'the part of the log that was read');
  if (!part) return 'in this log';
  return `in ${part}${hasUnreadRest(limits) ? '' : ' of the log'}`;
};

export function describeUnitIdentity(
  unit: J1939ControlUnit,
  summary: ReadLimits
): J1939Identity {
  // An unreadable claim can come from another device, so it is also shown next to a known NAME.
  const unreadable = describeUnreadableClaims(unit);
  if (unit.current_name) {
    return {
      label: unit.current_name.name_hex,
      known: true,
      detail: joinDetail(formatNameFields(unit.current_name), unreadable),
    };
  }
  // The history is limited, so its last entry is not always the last NAME in the log.
  const earlier = unit.name_history[unit.name_history.length - 1];
  if (earlier) {
    return {
      label: 'No current holder',
      known: false,
      detail: joinDetail(`Earlier NAME ${earlier.name_hex}, ${formatNameFields(earlier.fields)}`, unreadable),
    };
  }
  return {
    label: 'Identity unknown',
    known: false,
    detail: unreadable ?? `No address claim ${logPart(summary)}`,
  };
}

/** The device a fault belongs to, and whether it was already known when the fault appeared. */
export function describeFaultIdentity(
  fault: J1939Fault,
  units: readonly J1939ControlUnit[],
  summary: ReadLimits
): J1939Identity {
  const unreadable = describeUnreadableClaims(units.find((u) => unitKey(u) === unitKey(fault)));
  const nameHex = fault.device_name_hex ?? fault.first_seen_name?.name_hex ?? null;
  if (!nameHex) {
    return {
      label: 'Identity unknown',
      known: false,
      detail: joinDetail(`No valid address claim ${logPart(summary)} at the time of this fault`, unreadable),
    };
  }
  let fields: J1939NameFields | null =
    fault.first_seen_name?.name_hex === nameHex ? fault.first_seen_name : null;
  for (const unit of units) {
    if (fields) break;
    if (unit.channel !== fault.channel) continue;
    fields = unit.name_history.find((h) => h.name_hex === nameHex)?.fields ?? null;
  }
  return {
    label: nameHex,
    known: true,
    detail: joinDetail(
      fields ? formatNameFields(fields) : null,
      fault.first_seen_name ? null : 'claimed after the fault appeared',
      fault.first_seen_name ? null : unreadable
    ),
  };
}

/** With `wrongTimes`, a label never presents the time as a fact. */
export function describeFaultState(
  fault: J1939Fault,
  wrongTimes = false
): { label: string; timeS: number | null } {
  const at = wrongTimes ? 'at wrong time' : 'at';
  if (fault.state === 'cleared') return { label: `Cleared ${at}`, timeS: fault.cleared_rel_s };
  // DM1 that stops proves nothing about the fault, so this is never called cleared or active.
  if (fault.state === 'last_seen') return { label: `Last seen ${at}`, timeS: fault.last_rel_s };
  return { label: `Previously active, last reported ${at}`, timeS: fault.last_rel_s };
}

const LAMPS: [J1939LampName, string][] = [
  ['red_stop', 'Red stop'],
  ['amber_warning', 'Amber warning'],
  ['malfunction_indicator', 'Malfunction'],
  ['protect', 'Protect'],
];

/** Lamps that are on. Lamps without a clear value are never shown as off. */
export function describeLamps(lamps: J1939Lamps): string {
  const on = LAMPS.filter(([key]) => lamps[key] === 'on').map(([key, label]) => {
    const flash = lamps[`${key}_flash`];
    return flash === 'slow' || flash === 'fast' ? `${label} (${flash} flash)` : label;
  });
  if (on.length > 0) return on.join(', ');
  const unknown = LAMPS.filter(([key]) => lamps[key] !== 'off').length;
  if (unknown === LAMPS.length) return '—';
  return unknown ? `None on, ${unknown} not reported` : 'All off';
}

const hexAddress = (sa: number) => `0x${sa.toString(16).toUpperCase().padStart(2, '0')}`;

export function describeTimelineEvent(
  ev: J1939TimelineEvent,
  wrongTimes = false
): { title: string; detail: string } {
  const at = wrongTimes ? 'at wrong time' : 'at';
  switch (ev.kind) {
    case 'fault_interval':
      return {
        title: formatDtc(ev),
        detail:
          ev.state === 'cleared'
            ? `Cleared ${at} ${formatJ1939Time(ev.end_rel_s)}`
            : `Last seen ${at} ${formatJ1939Time(ev.last_seen_rel_s)}`,
      };
    case 'dm2_snapshot':
      return { title: formatDtc(ev), detail: 'Previously active fault, reported in DM2' };
    case 'address_claimed':
      return { title: 'Address claimed', detail: ev.name_hex };
    case 'address_changed':
      return {
        title: 'Address changed',
        detail:
          ev.previous_source_address === null
            ? ev.name_hex
            : `${ev.name_hex} moved from ${hexAddress(ev.previous_source_address)}`,
      };
    case 'address_conflict':
      return { title: 'Address conflict', detail: `${ev.name_hex} claims an address in use` };
    case 'cannot_claim':
      return { title: 'Cannot claim an address', detail: ev.name_hex };
  }
}

export interface J1939LaneMark {
  type: 'cleared' | 'last_seen' | 'dm2' | 'address' | 'problem';
  leftPct: number;
  widthPct: number;
}

/** Positions of the events of each control unit on a shared time axis. */
export function buildTimelineLanes(
  timeline: readonly J1939TimelineEvent[],
  durationS: number
): { key: string; label: string; marks: J1939LaneMark[] }[] {
  const pct = (t: number) =>
    durationS > 0 && Number.isFinite(t) ? Math.max(0, Math.min(100, (t / durationS) * 100)) : 0;
  const lanes = new Map<string, { key: string; label: string; marks: J1939LaneMark[] }>();
  for (const ev of timeline) {
    const key = unitKey(ev);
    let lane = lanes.get(key);
    if (!lane) {
      lane = { key, label: `${ev.channel} ${ev.sa_hex}`, marks: [] };
      lanes.set(key, lane);
    }
    const leftPct = pct(ev.start_rel_s);
    if (ev.kind === 'fault_interval') {
      const cleared = ev.state === 'cleared';
      lane.marks.push({
        type: cleared ? 'cleared' : 'last_seen',
        leftPct,
        widthPct: Math.max(0, pct((cleared ? ev.end_rel_s : null) ?? ev.last_seen_rel_s) - leftPct),
      });
    } else {
      const problem = ev.kind === 'address_conflict' || ev.kind === 'cannot_claim';
      lane.marks.push({
        type: ev.kind === 'dm2_snapshot' ? 'dm2' : problem ? 'problem' : 'address',
        leftPct,
        widthPct: 0,
      });
    }
  }
  return [...lanes.values()].sort((a, b) => a.key.localeCompare(b.key, 'en', { numeric: true }));
}
