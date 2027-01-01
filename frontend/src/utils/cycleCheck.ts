import type {
  CycleCheck,
  CycleCheckMessage,
  CycleCheckMoment,
  CycleCheckResult,
  RecordingReadReport,
  TrafficSummary,
} from '../types';
import { describeMissingFrames, describeReadPart, isReadCompletely } from './logReadScope';
import { formatReviewTime, type RecordingGap } from './recordingReview';

export const DEFAULT_CYCLE_TOLERANCE = '20';
const MAX_CYCLE_TOLERANCE = 1000;

export type ParsedTolerance = { value: number; error: null } | { value: null; error: string };

/** Reads the tolerance field. An invalid text is never replaced by another number. */
export function parseCycleTolerance(text: string): ParsedTolerance {
  const raw = text.trim();
  if (!raw) return { value: null, error: 'Enter a tolerance from 0 to 1000 %.' };
  if (!/^[+-]?\d+([.,]\d+)?$/.test(raw)) {
    return { value: null, error: 'Enter a number, for example 20 or 12.5.' };
  }
  const value = Number(raw.replace(',', '.'));
  if (value < 0 || value > MAX_CYCLE_TOLERANCE) {
    return { value: null, error: 'The tolerance must be from 0 to 1000 %.' };
  }
  return { value, error: null };
}

/** Up to 3 decimals, because a value just above a limit must not look equal to the limit. */
const number = (value: number) => value.toLocaleString('en-US', { maximumFractionDigits: 3 });

export const formatTolerance = (pct: number): string => `${number(pct)} %`;

export const formatCycleMs = (ms: number | null): string => (ms === null ? '—' : `${number(ms)} ms`);

export interface ToleranceNotice {
  id: 'tolerance-analyzing' | 'tolerance-not-analyzed';
  title: string;
  detail: string;
}

/** Says when the tolerance field and the shown result are not the same thing. */
export function describeTolerance(state: {
  tolerance: string;
  /** Tolerance of the analysis that runs now. */
  runningTolerance: number | null;
  running: unknown;
  result: { cycle_check: Pick<CycleCheck, 'tolerance_pct'> } | null;
}): ToleranceNotice | null {
  if (!state.result) return null;
  const shown = state.result.cycle_check.tolerance_pct;
  const { value } = parseCycleTolerance(state.tolerance);
  if (value === shown) return null;
  const detail = `The cycle times below are checked with ${formatTolerance(shown)}.`;
  if (value === null) {
    return { id: 'tolerance-not-analyzed', title: 'The tolerance field has no valid value.', detail };
  }
  if (state.running && state.runningTolerance === value) {
    return { id: 'tolerance-analyzing', title: `Analyzing with a tolerance of ${formatTolerance(value)}…`, detail };
  }
  return {
    id: 'tolerance-not-analyzed',
    title: `A tolerance of ${formatTolerance(value)} is not analyzed yet.`,
    detail,
  };
}

export interface CycleGroup {
  result: CycleCheckResult;
  label: string;
  meaning: string;
  messages: CycleCheckMessage[];
}

const GROUPS: Omit<CycleGroup, 'messages'>[] = [
  { result: 'late', label: 'Late', meaning: 'Received, but at least one interval is longer than the limit.' },
  {
    result: 'missing',
    label: 'Missing',
    meaning: 'In the DBC, but never received. This is no fault if the DBC belongs to another network.',
  },
  { result: 'not_checked', label: 'Not checked', meaning: 'No statement about the cycle time is possible.' },
  { result: 'within_limits', label: 'Within limits', meaning: 'No interval is longer than the limit.' },
];

export const CYCLE_RESULT_LABELS = Object.fromEntries(
  GROUPS.map((g) => [g.result, g.label])
) as Record<CycleCheckResult, string>;

/** Late and missing first. Inside a group, the order of the analysis stays: worst first. */
export function groupCycleMessages(messages: readonly CycleCheckMessage[]): CycleGroup[] {
  return GROUPS.map((g) => ({ ...g, messages: messages.filter((m) => m.result === g.result) })).filter(
    (g) => g.messages.length > 0
  );
}

const address = (sa: number) => `0x${sa.toString(16).toUpperCase().padStart(2, '0')}`;

/** Channel and identity. A J1939 message is identified by PGN and addresses, not by its CAN ID alone. */
export function describeCycleSource(m: CycleCheckMessage): string {
  if (m.pgn === null) return `${m.channel} · ${m.id_hex}`;
  return [
    m.channel,
    `PGN ${m.pgn} (0x${m.pgn.toString(16).toUpperCase().padStart(4, '0')})`,
    `SA ${m.source_address === null ? '—' : address(m.source_address)}`,
    ...(m.destination_address === null ? [] : [`DA ${address(m.destination_address)}`]),
  ].join(' · ');
}

/** The time of a moment is the END of the interval. This gives both ends. */
export function describeCycleGap(moment: CycleCheckMoment): string {
  const start = moment.relative_time - moment.interval_ms / 1000;
  return `${formatReviewTime(Math.max(0, start))} – ${formatReviewTime(moment.relative_time)}`;
}

/** Another interval can have the same length, so a match only means that the end may be open. */
const mayEndOpen = (m: CycleCheckMessage, moment: CycleCheckMoment) =>
  m.silent_at_end_ms !== null && m.silent_at_end_ms === moment.interval_ms;

/** The whole interval for Recording Review. */
export function toRecordingGap(
  m: CycleCheckMessage,
  moment: CycleCheckMoment,
  recordingPauseCount: number
): RecordingGap {
  return {
    start: moment.timestamp - moment.interval_ms / 1000,
    end: moment.timestamp,
    title: `Long interval of ${m.message_name} (${describeCycleSource(m)})`,
    note: [
      `${formatCycleMs(moment.interval_ms)}, limit ${formatCycleMs(m.limit_ms)}.`,
      mayEndOpen(m, moment)
        ? 'The message may not have come back, so there may be no frame of it at the end.'
        : '',
      // After a pause the wait starts with the first frame of the channel, not with this message.
      recordingPauseCount > 0
        ? 'The recording has pauses, so the interval can also start or end at a pause without a frame of this message.'
        : '',
    ]
      .filter(Boolean)
      .join(' '),
  };
}

/**
 * The reason text of a message. The analysis gives one reason for every kind of missing frame, and
 * its text names only damaged lines.
 */
export function describeCycleReason(
  m: Pick<CycleCheckMessage, 'reason' | 'reason_text'>,
  reading: RecordingReadReport
): string | null {
  return m.reason === 'lines_skipped' && describeMissingFrames(reading)
    ? 'Frames are missing in the recording, and the message can be one of them.'
    : m.reason_text;
}

export interface CycleNotice {
  id: string;
  tone: 'warn' | 'info' | 'ok';
  title: string;
  detail: string;
}

const messagesText = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'message' : 'messages'}`;

/** The channels of the result that have no DBC, so nothing on them was checked. */
export function channelsWithoutDbc(
  check: CycleCheck,
  summary: Pick<TrafficSummary, 'channel_filter' | 'channels_seen'>
): string[] {
  const analyzed = summary.channel_filter
    ? [summary.channel_filter]
    : summary.channels_seen.map((c) => c.channel);
  const withDbc = new Set(check.channels.map((c) => c.channel));
  return analyzed.filter((ch) => !withDbc.has(ch)).sort();
}

/** Says what the cycle check does and does not prove. */
export function buildCycleNotices(check: CycleCheck, summary: TrafficSummary): CycleNotice[] {
  const notices: CycleNotice[] = [];
  const { counts } = check;
  const pauses = summary.reading.recording_pause_count;
  const split = check.messages.filter((m) => m.reason === 'split_by_pauses').length;
  const checked = counts.late + counts.within_limits;
  const missing = describeMissingFrames(summary.reading);

  const noDbc = channelsWithoutDbc(check, summary);
  if (noDbc.length || !check.dbc_loaded) {
    const where = noDbc.length ? noDbc.join(', ') : 'any channel';
    notices.push({
      id: 'no-dbc',
      tone: 'warn',
      title: `No DBC is loaded for ${where}.`,
      detail:
        'Cycle times were not checked there. Load a DBC and bind it to the channel in Bus & Hardware Config, ' +
        'then analyze again.',
    });
  }
  if (check.dbc_loaded && checked + counts.missing === 0) {
    notices.push({
      id: 'nothing-checked',
      tone: 'warn',
      title: check.messages.length ? 'No cycle time could be checked.' : 'There is nothing to check.',
      detail: check.messages.length
        ? 'The table gives the reason for each message.'
        : 'No received message is in the DBC, and the DBC gives no cycle time for its other messages.',
    });
  }
  if (check.stream_limit_reached) {
    notices.push({
      id: 'stream-limit',
      tone: 'warn',
      title: 'Not every message was checked.',
      detail: 'The recording has more different messages than the check can follow. The others are not in this list.',
    });
  }
  if (check.late_uncertain) {
    notices.push({
      id: 'late-uncertain',
      tone: 'warn',
      title: 'Late results are uncertain.',
      detail: missing
        ? `${missing} A missing frame leaves a long interval that was not on the bus.`
        : 'Damaged lines were skipped. A frame in a skipped line leaves a long interval that was not on the bus.',
    });
  }
  if (pauses > 0) {
    notices.push({
      id: 'pauses',
      tone: split ? 'warn' : 'info',
      title: 'The time across a recording pause is not counted as an interval.',
      detail: split
        ? `${messagesText(split)} could not be checked, because the pauses leave fewer than two intervals.`
        : '',
    });
  }
  if (checked > 0 && counts.late + counts.missing === 0) {
    const part = describeReadPart(summary);
    const complete = isReadCompletely(summary) && !check.stream_limit_reached && !counts.not_checked;
    notices.push({
      id: 'within-limits',
      tone: complete && !noDbc.length ? 'ok' : 'info',
      title: `No late or missing message among ${messagesText(checked)} that could be checked${part && ` in ${part}`}.`,
      detail: counts.not_checked ? `${messagesText(counts.not_checked)} could not be checked.` : '',
    });
  }
  return notices;
}
