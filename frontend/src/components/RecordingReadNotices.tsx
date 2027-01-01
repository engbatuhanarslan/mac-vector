import React from 'react';
import type { RecordingReadReport } from '../types';
import { describeRecordingSource } from '../utils/recordingSource';

/** Marks a label whose values come from wrong times. The banner explains the sign. */
export const WrongTimeMark: React.FC<{ reading: RecordingReadReport }> = ({ reading }) =>
  reading.relative_times ? (
    <span className="wrong-time-mark" role="img" aria-label="(wrong time)" title="Based on wrong times">
      {' '}
      ⚠
    </span>
  ) : null;

/** Everything in a result that depends on time is wrong when the file has relative times. */
export const RelativeTimesBanner: React.FC<{
  idPrefix: string;
  reading: RecordingReadReport;
  children: React.ReactNode;
}> = ({ idPrefix, reading, children }) =>
  reading.relative_times ? (
    <div id={`${idPrefix}-relative-times`} className="notice-banner notice-banner-error relative-times-banner">
      <strong>⚠ The times in this result are wrong.</strong> This ASC file stores each time relative to
      the previous event (“timestamps relative”), and MacVector does not convert it. {children} Values
      marked with ⚠ are affected. Record or export the log with absolute timestamps to analyze its
      timing.
    </div>
  ) : null;

/** What an imported .trc or .log file says about itself. This is information and not an error. */
export const RecordingSourceInfo: React.FC<{
  id: string;
  reading: RecordingReadReport | undefined;
  filename?: string;
  className?: string;
}> = ({ id, reading, filename, className = 'notice-banner text-xs' }) =>
  reading?.source ? (
    <div id={id} className={className}>
      <strong>
        {filename && `${filename}: `}
        {reading.source.layout}.
      </strong>{' '}
      {[...describeRecordingSource(reading), ...reading.source.notes].join(' ')}
    </div>
  ) : null;
