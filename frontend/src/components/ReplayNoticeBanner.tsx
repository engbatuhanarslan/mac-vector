import React from 'react';

export interface ReplayNotice {
  text: string;
  kind: 'info' | 'error';
  /** What the replay leaves out of the recording. */
  warning?: string | null;
}

/** Shows the result of the last replay start next to the replay controls. */
export const ReplayNoticeBanner: React.FC<{ notice: ReplayNotice | null }> = ({ notice }) =>
  notice && (
    <>
      <div
        id="replay-status"
        role={notice.kind === 'error' ? 'alert' : 'status'}
        className={`notice-banner ${notice.kind === 'error' ? 'notice-banner-error' : ''}`}
      >
        {notice.text}
      </div>
      {notice.warning && (
        <div id="replay-warning" role="alert" className="notice-banner notice-banner-warn">
          <strong>The replay is not complete.</strong> {notice.warning}
        </div>
      )}
    </>
  );
