import React from 'react';
import type { CycleCheckMessage, CycleCheckMoment, CycleCheckResult, TrafficAnalysisResponse } from '../types';
import {
  CYCLE_RESULT_LABELS,
  buildCycleNotices,
  describeCycleGap,
  describeCycleReason,
  describeCycleSource,
  formatCycleMs,
  formatTolerance,
  groupCycleMessages,
  toRecordingGap,
} from '../utils/cycleCheck';
import { formatReviewTime, type RecordingGap } from '../utils/recordingReview';
import './CycleCheck.css';

const BADGES: Record<CycleCheckResult, string> = {
  late: 'badge-coral',
  missing: 'badge-amber',
  not_checked: '',
  within_limits: 'badge-emerald',
};
const NOTICE_TONES = { warn: 'notice-banner-warn', ok: 'notice-banner-ok', info: '' };
const RESULTS = Object.keys(BADGES) as CycleCheckResult[];
const COLUMNS = 8;

interface CycleCheckSectionProps {
  result: TrafficAnalysisResponse;
  /** The tolerance field no longer matches this result. */
  outdated: boolean;
  /** Opens a recording at an absolute log time, with the whole interval. */
  onOpenMoment?: (filename: string, timestamp: number, gap: RecordingGap) => void;
}

/** Received messages against the cycle times of the DBC. */
export const CycleCheckSection: React.FC<CycleCheckSectionProps> = ({ result, outdated, onOpenMoment }) => {
  const { cycle_check: check, summary } = result;
  const tolerance = formatTolerance(check.tolerance_pct);

  const open = (m: CycleCheckMessage, moment: CycleCheckMoment) =>
    onOpenMoment?.(
      summary.filename,
      moment.timestamp,
      toRecordingGap(m, moment, summary.reading.recording_pause_count)
    );

  const gapText = (m: CycleCheckMessage, moment: CycleCheckMoment, which: 'Worst' | 'First') => {
    const text = `${which}: ${describeCycleGap(moment)}`;
    if (!onOpenMoment) return text;
    return (
      <button
        type="button"
        className="j1939-moment cycle-moment"
        aria-label={`Open ${which.toLowerCase()} late interval of ${m.message_name}, ${describeCycleSource(m)}, ${describeCycleGap(moment)}, in Recording Review`}
        onClick={(e) => {
          e.stopPropagation();
          open(m, moment);
        }}
      >
        {text}
      </button>
    );
  };

  return (
    <section id="cycle-check" className="panel" aria-label="Cycle Times">
      <div className="panel-header">
        <div className="panel-title-group">
          <h3 className="panel-title">Cycle Times · checked with {tolerance} tolerance</h3>
          {outdated && <span className="badge badge-amber">Not the entered tolerance</span>}
          {onOpenMoment && check.counts.late > 0 && (
            <span className="text-muted-xs">Select a late message to open its longest interval</span>
          )}
        </div>
      </div>

      <div className="cycle-overview">
        <ul className="cycle-counts" aria-label="Messages per result">
          {RESULTS.map((r) => (
            <li key={r} id={`cycle-count-${r}`}>
              <strong>{check.counts[r].toLocaleString('en-US')}</strong> {CYCLE_RESULT_LABELS[r]}
            </li>
          ))}
        </ul>
        {check.channels.length > 0 && (
          <p id="cycle-dbc-coverage" className="cycle-coverage">
            {check.channels
              .map((c) => `${c.channel}: ${c.dbc_messages_received} of ${c.dbc_message_count} DBC messages received`)
              .join(' · ')}
          </p>
        )}
        {buildCycleNotices(check, summary).map((n) => (
          <div key={n.id} id={`cycle-${n.id}`} className={`notice-banner text-xs ${NOTICE_TONES[n.tone]}`}>
            <strong>{n.title}</strong> {n.detail}
          </div>
        ))}
      </div>

      {check.messages.length > 0 && (
        <div className="stats-scroll cycle-scroll" tabIndex={0} role="region" aria-label="Cycle time table">
          <table id="cycle-table" aria-label="Cycle times">
            <thead>
              <tr>
                <th>Result</th>
                <th>Message</th>
                <th className="num">Expected</th>
                <th className="num">Limit</th>
                <th className="num">Median</th>
                <th className="num">Longest</th>
                <th className="num" title="Number of intervals longer than the limit">Late</th>
                <th>Details</th>
              </tr>
            </thead>
            {groupCycleMessages(check.messages).map((g) => (
              <tbody key={g.result} className={`cycle-group-${g.result}`}>
                <tr className="cycle-group">
                  <th scope="rowgroup" colSpan={COLUMNS}>
                    {g.label} · {g.messages.length} <span>{g.meaning}</span>
                  </th>
                </tr>
                {g.messages.map((m) => {
                  const worst = m.worst_late;
                  const first = m.first_late;
                  const canOpen = Boolean(onOpenMoment && worst);
                  return (
                    <tr
                      key={`${m.channel}:${m.dbc_filename}:${m.arbitration_id}:${m.is_extended}:${m.destination_address}`}
                      className={canOpen ? 'cycle-row-link' : undefined}
                      onClick={canOpen && worst ? () => open(m, worst) : undefined}
                    >
                      <td>
                        <span className={`badge ${BADGES[m.result]}`}>{CYCLE_RESULT_LABELS[m.result]}</span>
                      </td>
                      <td>
                        <div className="cycle-wrap" title={m.dbc_filename ? `From ${m.dbc_filename}` : undefined}>
                          <strong>{m.message_name}</strong>
                          <div className="j1939-sub">
                            {describeCycleSource(m).replace(/(PGN|SA|DA) /g, '$1\u00a0')}
                          </div>
                        </div>
                      </td>
                      <td className="num">
                        {formatCycleMs(m.expected_ms)}
                        {m.expected_is_dbc_default && <div className="j1939-sub">DBC default</div>}
                      </td>
                      <td className="num">{formatCycleMs(m.limit_ms)}</td>
                      <td className="num">{formatCycleMs(m.median_interval_ms)}</td>
                      <td className="num">{formatCycleMs(m.longest_interval_ms)}</td>
                      <td className="num">{m.late_interval_count?.toLocaleString('en-US') ?? '—'}</td>
                      <td>
                        <div className="cycle-wrap">
                          {worst && <div>{gapText(m, worst, 'Worst')}</div>}
                          {worst && first && first.timestamp !== worst.timestamp && (
                            <div>{gapText(m, first, 'First')}</div>
                          )}
                          {m.silent_at_end_ms !== null && (
                            <div className="j1939-sub">
                              Silent for {formatCycleMs(m.silent_at_end_ms)}{' '}
                              {summary.reading.recording_pause_count > 0
                                ? 'before the recording ended or paused'
                                : `until ${formatReviewTime(summary.duration_s)}, the end of what was read`}
                            </div>
                          )}
                          {m.reason_text && (
                            <div className="cycle-reason">{describeCycleReason(m, summary.reading)}</div>
                          )}
                          {!worst && !m.reason_text && m.silent_at_end_ms === null && '—'}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            ))}
          </table>
        </div>
      )}

      <p className="stats-footnote">
        {check.note}
        {check.messages.some((m) => m.expected_is_dbc_default) &&
          ' “DBC default” means that the message has no cycle time of its own, so the default value of the DBC file was used.'}
        {summary.channel_filter &&
          check.counts.late > 0 &&
          ` Times start at the first frame on ${summary.channel_filter}. Recording Review counts from the first frame of the whole file.`}
      </p>
    </section>
  );
};
