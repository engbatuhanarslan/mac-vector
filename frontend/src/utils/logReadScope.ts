import type { RecordingReadReport } from '../types';

/** What limits the reading of a recording. Both analysis summaries have these fields. */
export interface ReadLimits {
  frame_limit_reached: boolean;
  reading: RecordingReadReport;
}

export interface LogReadScope extends ReadLimits {
  filename: string;
  channel_filter: string | null;
}

/** The rest of the file is unknown: the frame limit stopped the reading, or the file is cut off. */
export const hasUnreadRest = ({ frame_limit_reached, reading }: ReadLimits): boolean =>
  frame_limit_reached || reading.incomplete;

const count = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/**
 * Causes of missing frames that only imported .trc and .log files have. A loss report says how
 * often frames were lost. It does not say how many, so its count is never a number of frames.
 */
function describeSourceLosses({ source }: RecordingReadReport): string[] {
  const unsupported = source?.unsupported_frame_count ?? 0;
  const losses = source?.loss_report_count ?? 0;
  return [
    unsupported
      ? `${count(unsupported, 'CAN XL or long J1939 frame was', 'CAN XL or long J1939 frames were')} not read, ` +
        'because MacVector does not support them.'
      : '',
    losses
      ? `The file says ${count(losses, 'time', 'times')} that frames were lost during the recording. ` +
        'Which frames were lost is unknown.'
      : '',
  ].filter(Boolean);
}

const describeSkippedLines = (n: number) => `${count(n, 'damaged line was', 'damaged lines were')} skipped.`;

/** Every frame of the bus is in the result, as far as the file tells. Other limits only shorten a list. */
export const isReadCompletely = (limits: ReadLimits): boolean =>
  !hasUnreadRest(limits) &&
  limits.reading.skipped_line_count === 0 &&
  describeSourceLosses(limits.reading).length === 0;

/**
 * The part of the file that a statement covers, or '' for the whole file. An unread rest is one
 * part at the end. Skipped lines, unsupported frames and frames that the recorder lost are missing
 * anywhere in the part that was read.
 */
export function describeReadPart(limits: ReadLimits, rest = 'the part that was read'): string {
  const { skipped_line_count: skipped, source } = limits.reading;
  const parts = [
    source?.unsupported_frame_count || (skipped > 0 && source?.loss_report_count)
      ? 'the readable frames'
      : source?.loss_report_count
        ? 'the recorded frames'
        : skipped > 0
          ? 'the readable lines'
          : '',
    hasUnreadRest(limits) ? rest : '',
  ];
  return parts.filter(Boolean).join(' of ');
}

/** Where a statement about a recording applies, for example "on CAN1 in “drive.asc”". */
export function describeReadScope(scope: LogReadScope): string {
  const file = `“${scope.filename}”`;
  const on = scope.channel_filter ? `on ${scope.channel_filter} ` : '';
  const part = describeReadPart(scope, `the part of ${file} that was read`);
  if (!part) return `${on}in ${file}`;
  return `${on}in ${part}${hasUnreadRest(scope) ? '' : ` of ${file}`}`;
}

/** An imported file can also end at a second recording, so its own reason is given. */
function describeMissingEnd({ incomplete, incomplete_reason: reason, source }: RecordingReadReport): string {
  if (!incomplete) return '';
  if (!source || !reason) return 'The end of the recording is missing, so what came later is unknown.';
  return `The recording is incomplete: ${reason}`;
}

/** Why data is missing from the file itself. '' when only a limit or nothing shortened the reading. */
export function describeLostData({ reading }: Pick<ReadLimits, 'reading'>): string {
  const skipped = reading.skipped_line_count;
  return [
    describeMissingEnd(reading),
    skipped
      ? `${describeSkippedLines(skipped)} What ${skipped === 1 ? 'it' : 'they'} contained is unknown.`
      : '',
    ...describeSourceLosses(reading),
  ]
    .filter(Boolean)
    .join(' ');
}

/** The causes of missing frames in one text, or '' when skipped lines are the only possible cause. */
export function describeMissingFrames(reading: RecordingReadReport): string {
  const losses = describeSourceLosses(reading);
  if (!losses.length) return '';
  return [reading.skipped_line_count ? describeSkippedLines(reading.skipped_line_count) : '', ...losses]
    .filter(Boolean)
    .join(' ');
}
