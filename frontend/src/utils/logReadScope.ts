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

/** Every frame of the file is in the result. Other limits only shorten a list. */
export const isReadCompletely = (limits: ReadLimits): boolean =>
  !hasUnreadRest(limits) && limits.reading.skipped_line_count === 0;

/**
 * The part of the file that a statement covers, or '' for the whole file. An unread rest is one
 * part at the end. Skipped lines are single lost lines anywhere in the part that was read.
 */
export function describeReadPart(limits: ReadLimits, rest = 'the part that was read'): string {
  const parts = [
    limits.reading.skipped_line_count > 0 ? 'the readable lines' : '',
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

/** Why data is missing from the file itself. '' when only a limit or nothing shortened the reading. */
export function describeLostData({ reading }: ReadLimits): string {
  const lines = reading.skipped_line_count;
  return [
    reading.incomplete ? 'The end of the recording is missing, so what came later is unknown.' : '',
    lines
      ? `${lines.toLocaleString('en-US')} damaged ${lines === 1 ? 'line was' : 'lines were'} skipped. ` +
        `What ${lines === 1 ? 'it' : 'they'} contained is unknown.`
      : '',
  ]
    .filter(Boolean)
    .join(' ');
}
