import type {
  J1939ControlUnit,
  J1939DiagnosticsResponse,
  J1939Fault,
  J1939LampName,
  J1939Lamps,
  J1939NameFields,
  J1939TimelineEvent,
} from '../types';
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
  id: 'no-frames' | 'no-j1939' | 'no-dm1' | 'dm1-unreadable' | 'no-faults' | 'some-without-dm1';
  tone: 'warn' | 'info';
  title: string;
  detail: string;
}

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** Says what the result does and does not prove about faults. */
export function buildJ1939Notices(result: J1939DiagnosticsResponse): J1939Notice[] {
  const { summary, control_units: units, faults } = result;
  const where = summary.channel_filter ? ` on ${summary.channel_filter}` : '';
  const part = summary.truncated ? ' in the part that was read' : '';

  if (summary.total_frames === 0) {
    return [{
      id: 'no-frames',
      tone: 'warn',
      title: 'No CAN frames.',
      detail: `${summary.filename} has no CAN frames${where}${part}.`,
    }];
  }
  if (summary.j1939_frames === 0) {
    return [{
      id: 'no-j1939',
      tone: 'warn',
      title: 'No J1939 traffic.',
      detail:
        `None of the ${plural(summary.total_frames, 'frame')}${where}${part} uses a 29-bit J1939 ID. ` +
        'This says nothing about faults.',
    }];
  }

  const incomplete = summary.incomplete_transfer_count;
  const incompleteText = incomplete
    ? ` ${plural(incomplete, 'multi-packet message')} did not arrive completely, so a DM1 may be missing.`
    : '';

  if (summary.dm1_message_count === 0) {
    return [{
      id: 'no-dm1',
      tone: 'warn',
      title: 'No DM1 seen.',
      detail:
        `No control unit sent its active fault list (DM1)${where}${part}. ` +
        `Whether there were active faults is unknown.${incompleteText}`,
    }];
  }
  if (summary.valid_dm1_message_count === 0) {
    const reason = result.malformed_messages.find((m) => m.message_type === 'DM1')?.reason;
    return [{
      id: 'dm1-unreadable',
      tone: 'warn',
      title: 'DM1 seen, but not readable.',
      detail:
        `All ${plural(summary.dm1_message_count, 'DM1 message')} have a wrong format, so the fault list is not reliable.` +
        (reason ? ` First reason: ${reason}` : ''),
    }];
  }

  const notices: J1939Notice[] = [];
  const silent = units.filter((u) => !u.dm1_seen).length;
  const silentText = silent
    ? `${plural(silent, 'control unit')} sent no DM1. Whether ${silent === 1 ? 'it' : 'they'} had active faults is unknown.`
    : '';
  if (!faults.some((f) => f.dm_type === 'DM1')) {
    notices.push({
      id: 'no-faults',
      tone: silent || incomplete || summary.truncated ? 'warn' : 'info',
      title: 'No active faults reported.',
      detail:
        `${plural(units.filter((u) => u.valid_dm1_count > 0).length, 'control unit')} sent DM1 with an empty fault list${where}${part}.` +
        (silentText ? ` ${silentText}` : '') +
        incompleteText,
    });
  } else if (silentText) {
    notices.push({
      id: 'some-without-dm1',
      tone: 'info',
      title: 'Not every control unit sent DM1.',
      detail: silentText,
    });
  }
  return notices;
}

export function describeUnitDm1(unit: J1939ControlUnit): string {
  if (!unit.dm1_seen) return 'No DM1 seen';
  if (unit.active_fault_count || unit.cleared_fault_count) {
    const parts = [];
    if (unit.active_fault_count) parts.push(`${unit.active_fault_count} last seen`);
    if (unit.cleared_fault_count) parts.push(`${unit.cleared_fault_count} cleared`);
    return parts.join(' · ');
  }
  return unit.valid_dm1_count > 0 ? 'None reported' : 'DM1 not readable';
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

export function describeUnitIdentity(unit: J1939ControlUnit): J1939Identity {
  if (unit.current_name) {
    return {
      label: unit.current_name.name_hex,
      known: true,
      detail: formatNameFields(unit.current_name),
    };
  }
  const last = unit.name_history[unit.name_history.length - 1];
  if (last) {
    return {
      label: 'No current holder',
      known: false,
      detail: `Last NAME ${last.name_hex}, ${formatNameFields(last.fields)}`,
    };
  }
  return { label: 'Identity unknown', known: false, detail: 'No address claim in this log' };
}

/** The device a fault belongs to, and whether it was already known when the fault appeared. */
export function describeFaultIdentity(
  fault: J1939Fault,
  units: readonly J1939ControlUnit[]
): J1939Identity {
  const nameHex = fault.device_name_hex ?? fault.first_seen_name?.name_hex ?? null;
  if (!nameHex) {
    return { label: 'Identity unknown', known: false, detail: 'No address claim before this fault' };
  }
  let fields: J1939NameFields | null =
    fault.first_seen_name?.name_hex === nameHex ? fault.first_seen_name : null;
  for (const unit of units) {
    if (fields) break;
    if (unit.channel !== fault.channel) continue;
    fields = unit.name_history.find((h) => h.name_hex === nameHex)?.fields ?? null;
  }
  const detail = [
    fields ? formatNameFields(fields) : null,
    fault.first_seen_name ? null : 'claimed after the fault appeared',
  ].filter(Boolean);
  return { label: nameHex, known: true, detail: detail.join(' · ') || null };
}

export function describeFaultState(fault: J1939Fault): { label: string; timeS: number | null } {
  if (fault.state === 'cleared') return { label: 'Cleared at', timeS: fault.cleared_rel_s };
  // DM1 that stops proves nothing about the fault, so this is never called cleared or active.
  if (fault.state === 'last_seen') return { label: 'Last seen at', timeS: fault.last_rel_s };
  return { label: 'Previously active, last reported at', timeS: fault.last_rel_s };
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

export function describeTimelineEvent(ev: J1939TimelineEvent): { title: string; detail: string } {
  switch (ev.kind) {
    case 'fault_interval':
      return {
        title: formatDtc(ev),
        detail:
          ev.state === 'cleared'
            ? `Cleared at ${formatJ1939Time(ev.end_rel_s)}`
            : `Last seen at ${formatJ1939Time(ev.last_seen_rel_s)}`,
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
